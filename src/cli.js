import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Client, ClientError, saveConfig, loadConfig, browserLogin, openBrowser } from './client.js';
import { addToken, listTokens, removeToken, setOwner, setScope } from './auth.js';
import { startServer, describe, readConfig } from './server.js';
import { startFront } from './front.js';
import { serveMcp } from './mcp.js';
import { NAME } from './name.js';

export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const HELP = `${NAME} ${VERSION}: version control for autonomous agents, on top of git.

Work is an intent. Agents take attempts at it on their own branches, under a lease. The queue merges each attempt onto
the newest base, checks its scope, runs the checks on that merge result, and then merges it, asks a person, or hands it
back to the agent. Every step lands in an append-only log in the repository.

Agents and people (DOCKET_URL and DOCKET_TOKEN, or ${NAME} login):
  ${NAME} login <url>                  sign in in the browser; a token for you is issued and saved
  ${NAME} login <url> <token>          or save a token you were given
  ${NAME} login <url> --agent <name> [--paths 'src/**'] [--max-lines 400] [--days 30] [--repos owner/name,...]
                                       issue a token for an agent on this machine (you approve it in the browser)
  ${NAME} mcp [--paths ..] [--max-lines N]
                                       MCP server for an agent session: it signs itself in through your single
                                       sign-on and gets its own token for the day (docket-<you>-agent-xxxx)
  ${NAME} mcp --as <name>              the same, as one named agent whose token is kept and reused
  ${NAME} whoami
  ${NAME} file "<title>" [--paths 'src/**,docs/**'] [--description ...] [--base main]
  ${NAME} ls [--status open|merged|...|all]
  ${NAME} show <id>                    an intent or an attempt
  ${NAME} start <intent> [--model <name>] [--switch]   --switch: also check out its branch here
  ${NAME} switch <attempt>             check out an attempt's branch in this repository
  ${NAME} submit <attempt> [--notes ...] [--wait]
  ${NAME} wait <attempt> [--timeout <seconds>]
  ${NAME} abandon <id> [--reason ...]
  ${NAME} approve <attempt>            people only
  ${NAME} reject <attempt> [--reason ...]
  ${NAME} revert <intent>              people only: a revert commit on the base
  ${NAME} queue
  ${NAME} log [--limit 50]
  ${NAME} mcp                          an MCP server on stdio, for agents (DOCKET_TOKEN: a remote agent's token)

The server:
  ${NAME} serve <git-url> [<git-url> ...] [--port 8788] [--host 127.0.0.1] [--data ./docket-data] [--every 5]
      one URL: this process serves that repository. Several (or DOCKET_REPOS): one server for all of them, with one
      sign-in and one set of tokens, and a worker process per repository. People and agents then work in the
      repository their clone is of; elsewhere, add --repo <owner>/<name> or set DOCKET_REPOSITORY.
      the git token goes in DOCKET_GIT_TOKEN, never in the URL; or run as a GitHub App:
      DOCKET_GITHUB_APP_ID and DOCKET_GITHUB_APP_PRIVATE_KEY_FILE (installation tokens, renewed automatically)
  ${NAME} token add <name> --agent|--human|--owner [--paths 'src/**'] [--max-lines 400] [--repos owner/name,...]
  ${NAME} token owner <name> [--off]   an owner is a human who may approve their own work (recorded as such)
  ${NAME} token scope <agent> approve-for [--off]
                                       let an agent carry a person's approval (approve with onBehalfOf)
  ${NAME} token ls
  ${NAME} token rm <name>

Add --json to any command for machine-readable output.`;

function parse(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { args.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (v !== undefined) flags[k] = v;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--') && !BOOL.has(k)) flags[k] = argv[++i];
      else flags[k] = true;
    } else args.push(a);
  }
  return { args, flags };
}
const BOOL = new Set(['json', 'no-browser', 'agent', 'human', 'owner', 'off', 'wait', 'help', 'switch', 'force', 'worker']);
const list = (s) => (typeof s === 'string' ? s.split(',').map((x) => x.trim()).filter(Boolean) : null);

const when = (ms) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) : '');

function printAttempt(a, out) {
  out(`attempt ${a.id} on intent ${a.intent}: ${a.status}${a.reason ? ` (${a.reason})` : ''}`);
  out(`  branch ${a.branch}   agent ${a.agent}${a.model ? ` [${a.model}]` : ''}   lease until ${when(a.leaseExpiresAt)}`);
  if (a.conflict) out(`  conflicts with ${a.conflict.baseSha.slice(0, 10)} in: ${a.conflict.files.join(', ') || '(see git)'}`);
  if (a.evidence) {
    const e = a.evidence;
    const n = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
    out(`  evidence: ${n(e.fileCount ?? e.files?.length ?? 0, 'file')}, ${n(e.lines ?? 0, 'line')}${e.checks ? `; ${e.checks.map((c) => `${c.name} ${c.skipped ? 'skipped (did not run)' : c.code === 0 ? 'ok' : c.timedOut ? 'timed out' : `exit ${c.code}`}`).join(', ') || 'no checks'}` : ''}${e.verdict ? `; ${e.verdict}` : ''}`);
    for (const c of e.checks ?? []) if (c.output) out(c.output.split('\n').map((l) => `    | ${l}`).join('\n'));
  }
  if (a.approval) out(`  approved by ${a.approval.by}${a.approval.self ? ' (self, owner)' : ''}`);
  if (a.pull) out(`  pull request #${a.pull.number}${a.pull.url ? ` ${a.pull.url}` : ''}${a.status === 'landing' && a.landing ? `: ${a.landing.state}${a.landing.position ? `, position ${a.landing.position}` : ''}` : ''}`);
  if (a.ciPull) out(`  CI pull request #${a.ciPull.number}${a.ciPull.url ? ` ${a.ciPull.url}` : ''} (open while it waits; approve in ${NAME}, never merge it on GitHub)`);
  if (a.mergeCommit) out(`  merged as ${a.mergeCommit.slice(0, 10)}`);
  if (a.next) { out('  next:'); for (const s of a.next) out(`    ${s}`); }
}

function printIntent(i, out) {
  out(`intent ${i.id}: ${i.title}  [${i.status}]`);
  out(`  on ${i.base}${i.paths ? `, paths ${i.paths.join(', ')}` : ''}, filed by ${i.by} ${when(i.createdAt)}`);
  if (i.overlaps?.length) out(`  overlaps open intents: ${i.overlaps.join(', ')}`);
  if (i.description) out(i.description.split('\n').map((l) => `  ${l}`).join('\n'));
  for (const a of i.attempts ?? []) out(`  - attempt ${a.id} ${a.status}  ${a.agent}${a.model ? ` [${a.model}]` : ''}${a.reason ? `: ${a.reason}` : ''}`);
}

const gitHere = (args) => spawnSync('git', args, { encoding: 'utf8' });

/** Fetch an attempt's branch and check it out in the repository we are in. */
function checkout(a) {
  if (gitHere(['rev-parse', '--git-dir']).status !== 0) throw new ClientError(0, `not in a git repository: cd into your clone, then ${NAME} switch ${a.id}`);
  const f = gitHere(['fetch', '--quiet', 'origin', `+refs/heads/${a.branch}:refs/remotes/origin/${a.branch}`]);
  if (f.status !== 0) throw new ClientError(0, `could not fetch ${a.branch}: ${f.stderr.trim()}`);
  const s = gitHere(['switch', '--quiet', '-C', a.branch, '--track', `origin/${a.branch}`]);
  if (s.status !== 0) throw new ClientError(0, `could not switch to ${a.branch}: ${s.stderr.trim()}`);
}

/**
 * Catch the two easy mistakes before the server sees them: being on another attempt's branch, and committing without
 * pushing. Only when we are inside a clone; --force skips it.
 */
function guardSubmit(a) {
  const head = gitHere(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (head.status !== 0 || !a.branch) return;
  const here = head.stdout.trim();
  if (here.startsWith('docket/') && here !== a.branch) {
    throw new ClientError(0, `you are on ${here}, but attempt ${a.id} is ${a.branch}. Run ${NAME} switch ${a.id}, redo the change there, push, then submit (or --force)`);
  }
  if (here === a.branch) {
    const mine = gitHere(['rev-parse', 'HEAD']).stdout.trim();
    const remote = gitHere(['ls-remote', 'origin', `refs/heads/${a.branch}`]).stdout.split('\t')[0].trim();
    if (remote && mine !== remote && gitHere(['merge-base', '--is-ancestor', remote, mine]).status === 0) {
      throw new ClientError(0, `you have commits on ${a.branch} that are not pushed: git push origin ${a.branch}, then submit`);
    }
  }
}

export async function main(argv, { out = (s) => process.stdout.write(s + '\n'), err = (s) => process.stderr.write(s + '\n') } = {}) {
  const { args, flags } = parse(argv);
  const [cmd, ...rest] = args;
  const json = !!flags.json;
  const show = (data, pretty) => (json ? out(JSON.stringify(data, null, 2)) : pretty(data));

  try {
    if (!cmd || cmd === 'help' || flags.help) { out(HELP); return 0; }
    if (cmd === 'version' || cmd === '--version') { out(VERSION); return 0; }
    const dataDir = resolve(flags.data ?? process.env.DOCKET_DATA ?? `./${NAME}-data`);

    if (cmd === 'serve') {
      // One repository: this process serves it. Several: this process stands in front of one worker each (front.js).
      const saved = readConfig(dataDir);
      const fromEnv = (process.env.DOCKET_REPOS ?? '').split(/[\s,]+/).filter(Boolean);
      const urls = rest.length ? rest : fromEnv.length ? fromEnv : process.env.DOCKET_REPO ? [process.env.DOCKET_REPO] : saved?.repos ?? (saved?.url ? [saved.url] : []);
      const common = {
        dataDir,
        port: Number(flags.port ?? process.env.PORT ?? 8788),
        host: flags.host ?? process.env.DOCKET_HOST ?? '127.0.0.1',
        everyMs: Number(flags.every ?? process.env.DOCKET_EVERY ?? 5) * 1000,
      };
      let s;
      if (flags.worker) {
        const worker = { secret: process.env.DOCKET_WORKER_SECRET, key: process.env.DOCKET_WORKER_KEY };
        if (!worker.secret || !worker.key || !process.env.DOCKET_AUTH_DATA) throw new ClientError(0, `--worker is how ${NAME} serve starts one repository of several: it is not run by hand`);
        delete process.env.DOCKET_WORKER_SECRET;
        s = await startServer({ ...common, url: urls[0], authDir: process.env.DOCKET_AUTH_DATA, worker, log: out });
        out(`@@worker-ready ${s.url}`);
      } else if (urls.length > 1) {
        s = await startFront({ ...common, urls, log: (line) => out(`${new Date().toISOString()} ${line}`) });
        out(`${NAME} ${VERSION} serving ${s.repos.map((r) => r.key).join(', ')} on ${s.url} (data in ${dataDir})`);
        for (const r of s.repos) if (!r.up()) out(`${r.key} did not start: see its lines above; ${NAME} keeps trying`);
      } else {
        s = await startServer({ ...common, url: urls[0], log: (line) => out(`${new Date().toISOString()} ${line}`) });
        out(`${NAME} ${VERSION} serving ${readConfig(dataDir).url} on ${s.url} (data in ${dataDir})`);
      }
      if (!flags.worker && !listTokens(dataDir).length) out(`no tokens yet: ${NAME} token add <name> --human`);
      const bye = async () => { await s.stop(); process.exit(0); };
      process.on('SIGINT', bye);
      process.on('SIGTERM', bye);
      return new Promise(() => {});
    }

    if (cmd === 'token') {
      const [sub, name] = rest;
      if (sub === 'add') {
        const kind = flags.human || flags.owner ? 'human' : flags.agent ? 'agent' : null;
        if (!kind) throw new ClientError(0, `say who it is for: ${NAME} token add ${name ?? '<name>'} --agent, --human or --owner`);
        const t = addToken(dataDir, { name, kind, owner: !!flags.owner, paths: list(flags.paths), maxLines: flags['max-lines'] ?? null, repos: list(flags.repos) });
        show(t, () => { out(`${t.owner ? 'owner' : t.kind} token for ${t.name} (shown once, keep it secret):`); out(t.token); });
        return 0;
      }
      if (sub === 'owner') {
        const r = setOwner(dataDir, name, !flags.off);
        show(r, () => out(r.owner ? `${r.name} is an owner: they may approve their own work, and it is recorded as self-approved` : `${r.name} is no longer an owner`));
        return 0;
      }
      if (sub === 'scope') {
        const r = setScope(dataDir, name, rest[2], !flags.off);
        show(r, () => out(r.scopes.includes(rest[2]) ? `${r.name} may ${rest[2]}: its approvals are recorded as the person's, through ${r.name}` : `${r.name} may no longer ${rest[2]}`));
        return 0;
      }
      if (sub === 'ls') {
        const ts = listTokens(dataDir).map(({ hash, ...t }) => t);
        show(ts, () => { if (!ts.length) out('no tokens'); for (const t of ts) out(`${t.name.padEnd(20)} ${(t.owner ? 'owner' : t.kind).padEnd(6)} ${t.paths ? `paths ${t.paths.join(',')}` : 'all paths'}${t.maxLines ? `, max ${t.maxLines} lines` : ''}${t.repos ? `, in ${t.repos.join(',')}` : ''}${t.scopes?.length ? `, may ${t.scopes.join(', ')}` : ''}`); });
        return 0;
      }
      if (sub === 'rm') { const n = removeToken(dataDir, name); out(n ? `removed ${name}` : `no token called ${name}`); return n ? 0 : 1; }
      throw new ClientError(0, `${NAME} token add|owner|scope|ls|rm`);
    }

    if (cmd === 'mcp') {
      const agent = typeof flags.as === 'string' ? flags.as : process.env.DOCKET_AGENT || null;
      await serveMcp({ version: VERSION, agent, paths: list(flags.paths), maxLines: flags['max-lines'] ?? null });
      return 0;
    }

    if (cmd === 'login') {
      // docket login <url> [token]             you; with no token, sign in in the browser
      // docket login <url> --agent <name>      a token for an agent on this machine, issued by you in the browser
      const agent = typeof flags.agent === 'string' ? flags.agent : flags.agent ? rest[1] : null;
      const url = rest[0] ?? loadConfig().url;
      const token = agent ? null : rest[1];
      if (!url) throw new ClientError(0, `${NAME} login <url> [--agent <name>]`);
      if (agent && !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(agent)) throw new ClientError(0, `"${agent}" is not a usable agent name`);
      if (token) {
        const me = await new Client({ url, token }).whoami();
        const p = saveConfig({ url, token });
        show(me, () => out(`signed in to ${me.repo} as ${me.name} (${me.kind}); saved in ${p}`));
        return 0;
      }
      const t = await browserLogin({
        url, agent, paths: list(flags.paths), maxLines: flags['max-lines'] ?? null, days: flags.days ?? null, repos: list(flags.repos),
        open: flags['no-browser'] ? () => {} : openBrowser, say: err,
      });
      const p = saveConfig({ url, token: t.token, agent, expiresAt: t.expiresAt });
      const { token: _t, ...shown } = t;
      show(shown, () => out(agent
        ? `${t.name} has its own token on ${t.repo}, until ${when(t.expiresAt)}; saved in ${p}\nstart it with: ${NAME} mcp --as ${t.name}   (or DOCKET_AGENT=${t.name})`
        : `signed in to ${t.repo} as ${t.name}${t.owner ? ' (owner)' : ''} until ${when(t.expiresAt)}; saved in ${p}`));
      return 0;
    }

    const c = new Client({ ...loadConfig(), repo: typeof flags.repo === 'string' ? flags.repo : null });
    const need = (x, what) => { if (!x) throw new ClientError(0, `which ${what}? ${NAME} help`); return x; };
    switch (cmd) {
      case 'whoami': { const me = await c.whoami(); show(me, () => out(`${me.name} (${me.owner ? 'owner' : me.kind}) on ${me.repos?.length > 1 ? me.repos.join(', ') : me.repo}${me.paths ? `, paths ${me.paths.join(', ')}` : ''}`)); return 0; }
      case 'file': {
        const i = await c.file({ title: need(rest.join(' '), 'title'), description: flags.description, paths: list(flags.paths), base: flags.base });
        show(i, () => { printIntent(i, out); out(`start it: ${NAME} start ${i.id}`); });
        return 0;
      }
      case 'ls': {
        const st = flags.status === 'all' ? null : flags.status ?? 'open';
        const is = await c.intents(st);
        show(is, () => { if (!is.length) out(`no ${st ?? ''} intents`.replace('  ', ' ')); for (const i of is) out(`${i.id}  ${i.status.padEnd(9)} ${i.title}${i.attempts.length ? `  (${i.attempts.map((a) => `${a.id}:${a.status}`).join(' ')})` : ''}`); });
        return 0;
      }
      case 'show': {
        const id = need(rest[0], 'id');
        let r; let isAttempt = true;
        try { r = await c.attempt(id); } catch (e) { if (e.status !== 404) throw e; r = await c.intent(id); isAttempt = false; }
        show(r, () => (isAttempt ? printAttempt(r, out) : printIntent(r, out)));
        return 0;
      }
      case 'start': {
        const a = await c.start(need(rest[0], 'intent'), { model: flags.model });
        if (flags.switch) checkout(a);
        show(a, () => { printAttempt(a, out); if (flags.switch) out(`you are on ${a.branch} now`); });
        return 0;
      }
      case 'switch': {
        const a = await c.attempt(need(rest[0], 'attempt'));
        checkout(a);
        show(a, () => out(`on ${a.branch} (attempt ${a.id}, ${a.status})`));
        return 0;
      }
      case 'submit': {
        const id = need(rest[0], 'attempt');
        if (!flags.force) guardSubmit(await c.attempt(id));
        let a = await c.submit(id, { notes: flags.notes });
        if (flags.wait) a = await c.waitFor(id, { timeoutSec: Number(flags.timeout ?? 900) });
        show(a, () => printAttempt(a, out));
        return a.status === 'merged' || !flags.wait || a.status === 'queued' || a.status === 'verifying' || a.status === 'awaiting-approval' ? 0 : 2;
      }
      case 'wait': {
        const a = await c.waitFor(need(rest[0], 'attempt'), { timeoutSec: Number(flags.timeout ?? 600) });
        show(a, () => printAttempt(a, out));
        return 0;
      }
      case 'abandon': { const r = await c.abandon(need(rest[0], 'id'), { reason: flags.reason }); show(r, () => out(`${r.id} abandoned`)); return 0; }
      case 'approve': { const a = await c.approve(need(rest[0], 'attempt')); show(a, () => out(`approved ${a.id}: back in the queue, it merges if the checks still pass on the newest base`)); return 0; }
      case 'reject': { const a = await c.reject(need(rest[0], 'attempt'), { reason: flags.reason }); show(a, () => out(`rejected ${a.id}`)); return 0; }
      case 'revert': { const i = await c.revert(need(rest[0], 'intent')); show(i, () => out(`reverted ${i.id} with ${i.revertCommit.slice(0, 10)} on ${i.base}`)); return 0; }
      case 'queue': {
        const q = await c.queue();
        show(q, () => {
          out(q.queue.length ? 'in the queue:' : 'the queue is empty');
          for (const a of q.queue) out(`  ${a.id} ${a.status.padEnd(9)} intent ${a.intent}  ${a.agent}`);
          if (q.waiting.length) { out('waiting for a person:'); for (const a of q.waiting) out(`  ${a.id} intent ${a.intent}  ${a.agent}   ${NAME} show ${a.id}`); }
        });
        return 0;
      }
      case 'log': { const l = await c.log(Number(flags.limit ?? 50)); show(l, () => { for (const e of [...l].reverse()) out(`${when(e.at)}  #${e.seq} ${describe(e)}`); }); return 0; }
      default: throw new ClientError(0, `unknown command ${cmd}: ${NAME} help`);
    }
  } catch (e) {
    if (json) out(JSON.stringify({ error: e.message, status: e.status ?? null }));
    else err(`${NAME}: ${e.message}`);
    return 1;
  }
}
