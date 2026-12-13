import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { startServer } from '../src/server.js';
import { addToken } from '../src/auth.js';
import { Client } from '../src/client.js';

export const ENV = {
  GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
};
// A secret the server process holds. Checks must never see it.
process.env.DOCKET_GIT_TOKEN = 'SUPERSECRET-do-not-leak';

export function sh(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...ENV, HOME: cwd } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

export const POLICY = {
  checks: [
    { name: 'tests', run: 'sh check.sh', timeoutSec: 30 },
    // Fails if the server's secrets or its mirror are reachable from a check: the copy holds the base and the merge
    // result, nothing more.
    { name: 'sandbox', run: 'if env | grep -q SUPERSECRET; then echo leaked; exit 1; fi; test "$(git rev-list --all --count)" = 2 || { echo "saw the mirror history"; exit 1; }', timeoutSec: 30 },
  ],
  rules: [
    { paths: ['docket.json', '.github/**'], merge: 'never' },
    { paths: ['secure/**'], merge: 'human' },
    { paths: ['**'], merge: 'auto' },
  ],
  maxLines: 200,
  leaseHours: 1,
};

/** A bare "remote" with main holding a policy and some files, a running server, and tokens. */
export async function setup({ policy = POLICY, now, server: serverOptions = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'docket-test-'));
  const remote = join(root, 'remote.git');
  sh(['init', '-q', '--bare', '-b', 'main', remote], root);
  const seed = join(root, 'seed');
  sh(['clone', '-q', remote, seed], root);
  const files = {
    'docket.json': JSON.stringify(policy, null, 2),
    'check.sh': 'if [ -f FAIL ]; then echo "boom: FAIL exists"; exit 1; fi\necho ok\n',
    'src/app.txt': 'line 1\nline 2\nline 3\n',
    'secure/keys.txt': 'nothing here\n',
    'docs/readme.txt': 'docs\n',
  };
  for (const [p, c] of Object.entries(files)) { mkdirSync(dirname(join(seed, p)), { recursive: true }); writeFileSync(join(seed, p), c); }
  sh(['switch', '-q', '-c', 'main'], seed);
  sh(['add', '-A'], seed);
  sh(['commit', '-q', '-m', 'seed'], seed);
  sh(['push', '-q', 'origin', 'main'], seed);

  const dataDir = join(root, 'data');
  const clock = { t: now ?? Date.now() };
  const server = await startServer({ dataDir, url: remote, port: 0, everyMs: 3600_000, now: () => clock.t, ...serverOptions });
  const tokens = {
    bot: addToken(dataDir, { name: 'bot', kind: 'agent' }).token,
    bot2: addToken(dataDir, { name: 'bot2', kind: 'agent' }).token,
    docsbot: addToken(dataDir, { name: 'docsbot', kind: 'agent', paths: ['docs/**'] }).token,
    ana: addToken(dataDir, { name: 'ana', kind: 'human' }).token,
  };
  const as = (name) => new Client({ url: server.url, token: tokens[name] });
  let n = 0;
  /** An agent's clone: switch to the attempt's branch, write files, commit, push. */
  const work = (attempt, changes, { message = 'work' } = {}) => {
    const dir = join(root, `agent-${++n}`);
    sh(['clone', '-q', remote, dir], root);
    sh(['fetch', '-q', 'origin', attempt.branch], dir);
    sh(['switch', '-q', '-c', attempt.branch, `origin/${attempt.branch}`], dir);
    for (const [p, c] of Object.entries(changes)) {
      if (c === null) rmSync(join(dir, p));
      else { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), c); }
    }
    sh(['add', '-A'], dir);
    sh(['commit', '-q', '-m', message], dir);
    sh(['push', '-q', 'origin', attempt.branch], dir);
    return dir;
  };
  const remoteGit = (args) => sh(args, remote);
  const done = async () => { await server.stop(); rmSync(root, { recursive: true, force: true }); };
  return { root, remote, dataDir, server, tokens, as, work, remoteGit, clock, done };
}
