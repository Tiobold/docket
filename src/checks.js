import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from './git.js';

// Checks execute the change's own code, so they are treated as hostile:
//   - they run on a plain copy of the merge result (git archive), not a worktree of the server's mirror, so the server's
//     repository, config and data directory are not reachable through .git;
//   - they get a minimal environment (PATH, HOME, LANG, CI and DOCKET_*), never the server's own, so the git token and
//     anything else the server was started with is not there;
//   - when the server runs as root (the Docker image), they run as an unprivileged user (DOCKET_CHECK_USER, "runner" in the
//     image), which cannot read the data directory or the server's /proc/<pid>/environ, and everything it started is
//     killed after each run.
// What they still have is the network and the CPU: give the box nothing else worth stealing.

const tail = (text, lines = 40, chars = 4000) => text.trimEnd().split('\n').slice(-lines).join('\n').slice(-chars);

/** The user checks run as: { uid, gid, name } when the server can switch to one, else null. */
export function checkUser(name = process.env.DOCKET_CHECK_USER ?? 'runner') {
  if (process.platform === 'win32' || process.getuid?.() !== 0 || !name) return null;
  const uid = spawnSync('id', ['-u', name], { encoding: 'utf8' });
  const gid = spawnSync('id', ['-g', name], { encoding: 'utf8' });
  return uid.status === 0 && gid.status === 0 ? { name, uid: Number(uid.stdout), gid: Number(gid.stdout) } : null;
}

/** The environment a check sees. Nothing from the server's environment except what is named here. */
export function checkEnv({ home, extra = {}, passthrough = (process.env.DOCKET_CHECK_ENV ?? '').split(',') }) {
  const env = { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8', CI: 'true', TMPDIR: home };
  for (const k of passthrough.map((s) => s.trim()).filter(Boolean)) {
    if (process.env[k] !== undefined && !/TOKEN|SECRET|PASSWORD|KEY|CREDENTIAL/i.test(k)) env[k] = process.env[k];
  }
  return { ...env, ...extra };
}

function runOne(cmd, { cwd, timeoutSec, env, user }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, {
      shell: true, cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
      ...(user ? { uid: user.uid, gid: user.gid } : {}),
    });
    let output = '';
    const take = (d) => { output += d; if (output.length > 1 << 20) output = output.slice(-(1 << 19)); };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    let timedOut = false;
    const killGroup = () => { try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL'); } catch { /* already gone */ } };
    const timer = setTimeout(() => { timedOut = true; killGroup(); child.kill('SIGKILL'); }, timeoutSec * 1000);
    let finished = false;
    const finish = (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ code: timedOut ? null : code ?? 1, timedOut, ms: Date.now() - started, output: tail(output + (timedOut ? `\n(timed out after ${timeoutSec}s)` : '')) });
    };
    child.on('error', (e) => { output += `\n${e.message}`; finish(1); });
    // A check is over when its shell exits. Anything it left running (a dev server, a watcher) would hold the pipes
    // open and stall the queue until the timeout, so the whole process group goes with it.
    child.on('exit', (code) => {
      killGroup();
      const grace = setTimeout(() => finish(code), 1000);
      child.on('close', () => { clearTimeout(grace); finish(code); });
    });
  });
}

/**
 * A plain copy of `commit` in a fresh directory, as a small git repository (test suites and delta tools need git).
 * With `base` (the base branch's commit) and `baseName` (its branch name), the copy holds two commits: the base, then
 * the merge result on top of it, so a check can diff the change against the base (`git diff origin/<base>...HEAD`)
 * without the whole repository's history or the server's mirror. The base is at `refs/remotes/origin/<baseName>`,
 * where tools that default to origin/<branch> look, and HEAD is on the branch `docket/check`.
 * Returns the copy's own commit ids: `baseSha` is the base as a commit of the copy, not the id in the real repository.
 */
function materialize(commit, { cwd, user, base = null, baseName = null }) {
  const dir = mkdtempSync(join(tmpdir(), 'docket-ci-'));
  const work = join(dir, 'src');
  const home = join(dir, 'home');
  const tar = join(dir, 'src.tar');
  mkdirSync(work);
  mkdirSync(home);
  const env = {
    PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'docket', GIT_AUTHOR_EMAIL: 'docket@docket.invalid', GIT_COMMITTER_NAME: 'docket', GIT_COMMITTER_EMAIL: 'docket@docket.invalid',
  };
  const inCopy = (args) => {
    const r = spawnSync('git', args, { cwd: work, env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args[0]} in the check copy failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  const unpack = (rev, what) => {
    git(['archive', '--format=tar', '-o', tar, rev], { cwd });
    const x = spawnSync('tar', ['-xf', tar, '-C', work], { encoding: 'utf8' });
    if (x.status !== 0) throw new Error(`could not unpack the ${what}: ${x.stderr}`);
    rmSync(tar);
  };
  const snapshot = (message) => {
    inCopy(['add', '-A']);
    inCopy(['commit', '-q', '--no-verify', '--allow-empty', '-m', message]);
    return inCopy(['rev-parse', 'HEAD']);
  };
  inCopy(['init', '-q', '-b', 'docket/check']);
  let baseSha = null;
  if (base) {
    unpack(base, 'base');
    baseSha = snapshot(`docket base ${base}`);
    // The merge result over the base: remove what it deletes, then unpack it on top. Removing first also covers a
    // file that became a directory.
    const gone = git(['diff', '--name-only', '--no-renames', '--diff-filter=D', '-z', base, commit], { cwd }).split('\0').filter(Boolean);
    for (const p of gone) rmSync(join(work, p), { force: true });
    if (baseName) inCopy(['update-ref', `refs/remotes/origin/${baseName}`, baseSha]);
  }
  unpack(commit, 'merge result');
  const headSha = snapshot(`docket check of ${commit}`);
  if (user) spawnSync('chown', ['-R', `${user.uid}:${user.gid}`, dir]);
  return { dir, work, home, baseSha, headSha };
}

/**
 * Run the checks against `commit` (the merge result, never the branch alone). With `base`, the copy also holds the base
 * commit as its parent (see materialize). Stops at the first failure. Async, so the
 * server keeps answering while a long test suite runs.
 */
export async function runChecks(commit, checks, { cwd, env = {}, base = null, baseName = null }) {
  const user = checkUser();
  const { dir, work, home, baseSha } = materialize(commit, { cwd, user, base, baseName });
  // DOCKET_BASE_SHA is the base as a commit of the check's copy, so `git diff "$DOCKET_BASE_SHA" HEAD` is the change.
  const extra = { ...env, ...(baseSha ? { DOCKET_BASE_SHA: baseSha } : {}) };
  const results = [];
  try {
    for (const c of checks) {
      const r = await runOne(c.run, { cwd: work, timeoutSec: c.timeoutSec, env: checkEnv({ home, extra }), user });
      results.push({ name: c.name, ...r });
      if (r.timedOut || r.code !== 0) return { ok: false, isolated: !!user, results };
    }
    return { ok: true, isolated: !!user, results };
  } finally {
    if (user) spawnSync('pkill', ['-KILL', '-u', String(user.uid)]); // nothing a check started outlives it
    rmSync(dir, { recursive: true, force: true });
  }
}
