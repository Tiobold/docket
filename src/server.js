import { createServer } from 'node:http';
import { readFileSync as readStatic } from 'node:fs';
import { makeNotifier } from './notify.js';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, run } from './git.js';
import { Engine, DocketError, ACTIVE } from './engine.js';
import { oidcConfigFromEnv } from './oidc.js';
import { makeAccounts } from './accounts.js';
import { ticketHookFromEnv } from './tickets.js';
import { send, bodyOf } from './http.js';
import { repoKey } from './repokey.js';
import { missingApprovals } from './policy.js';
import { NAME } from './name.js';
import { appConfigFromEnv, appIdentity, githubApp } from './ghapp.js';
import { githubRepo } from './github.js';

// docket serve <git-url>: one process for one repository, on any machine that can push to it. It keeps a bare mirror,
// owns all docket state (and pushes it to the remote under refs/docket/*), answers the API agents and people use, and
// runs the queue. With several repositories, front.js starts one of these per repository as a worker and stands in
// front of them: a worker listens on this machine only, takes the caller's identity from the front, and leaves sign-in
// and tokens to it.

export const REMOTE = 'origin';
const paths = (dataDir) => ({ repo: join(dataDir, 'repo.git'), config: join(dataDir, 'server.json') });

export function readConfig(dataDir) {
  try { return JSON.parse(readFileSync(paths(dataDir).config, 'utf8')); } catch { return null; }
}

/** Create or reuse the data directory: a bare mirror of the remote, plus server.json. */
export function initData({ dataDir, url }) {
  const p = paths(dataDir);
  url ||= readConfig(dataDir)?.url;
  if (!url) throw new Error(`which repository? ${NAME} serve <git-url>`);
  if (/^https?:\/\/[^/@]*:[^/@]*@/i.test(url)) throw new Error('put the token in DOCKET_GIT_TOKEN, not in the URL: URLs end up in config files and logs');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700); // a Docker volume starts out 755: checks (another user) must not get in
  if (!existsSync(p.repo)) {
    git(['init', '--quiet', '--bare', p.repo]);
    git(['remote', 'add', REMOTE, url], { cwd: p.repo });
  } else {
    git(['remote', 'set-url', REMOTE, url], { cwd: p.repo });
  }
  if (!run(['config', 'user.email'], { cwd: p.repo }).out.trim()) {
    git(['config', 'user.name', `${NAME} server`], { cwd: p.repo });
    git(['config', 'user.email', `${NAME}@localhost`], { cwd: p.repo });
  }
  git(['config', 'gc.auto', '0'], { cwd: p.repo });
  // The git token is never written down: git asks this helper, which reads DOCKET_GIT_TOKEN from the server's environment.
  // Checks run without that environment (see checks.js), so they cannot ask for it.
  git(['config', 'credential.helper', '!f() { test "$1" = get && test -n "$DOCKET_GIT_TOKEN" || exit 0; echo username=x-access-token; echo "password=$DOCKET_GIT_TOKEN"; }; f'], { cwd: p.repo });
  writeFileSync(p.config, JSON.stringify({ ...(readConfig(dataDir) ?? {}), url }, null, 2) + '\n', { mode: 0o600 });
  return p.repo;
}

const ID = /^[0-9a-f]{6}$/;

/**
 * Who the server's own commits name as committer: DOCKET_GIT_COMMITTER_NAME and _EMAIL when both are set, else the
 * GitHub App's bot identity, else whatever the repository already has. Set on every start, so a data directory made
 * before the App keeps no stale "docket server". A failed lookup is logged and changes nothing.
 */
async function setCommitter({ cwd, app, now, log, env = process.env }) {
  let who = null;
  if (env.DOCKET_GIT_COMMITTER_NAME && env.DOCKET_GIT_COMMITTER_EMAIL) who = { name: env.DOCKET_GIT_COMMITTER_NAME, email: env.DOCKET_GIT_COMMITTER_EMAIL };
  else if (env.DOCKET_GIT_COMMITTER_NAME || env.DOCKET_GIT_COMMITTER_EMAIL) throw new Error('set both DOCKET_GIT_COMMITTER_NAME and DOCKET_GIT_COMMITTER_EMAIL, or neither');
  else if (app) {
    try { who = await appIdentity({ ...app, now: now() }); } catch (e) { log(`github app: could not read its identity, commits keep the configured committer (${e.message})`); }
  }
  if (!who) return;
  git(['config', 'user.name', who.name], { cwd });
  git(['config', 'user.email', who.email], { cwd });
}

/** Start serving. Resolves to { url, engine, stop, drain } (drain: run the queue until it is empty, for tests). */
export async function startServer({
  dataDir, url, port = 8788, host = '127.0.0.1', everyMs = 5000, now = () => Date.now(), log = () => {},
  publicUrl = process.env.DOCKET_PUBLIC_URL ?? null, slackWebhook = process.env.DOCKET_SLACK_WEBHOOK ?? null,
  notifyEvents = process.env.DOCKET_NOTIFY_EVENTS ?? null, oidc = oidcConfigFromEnv(), app = appConfigFromEnv(),
  delegateDays = Number(process.env.DOCKET_DELEGATE_MAX_AGE_DAYS ?? 30), ticketHook = ticketHookFromEnv(),
  keepAliveSeconds = keepAliveFromEnv(),
  // Several repositories: where the shared tokens.json and people.json are, and what makes this a worker.
  authDir = null, worker = null,
}) {
  const cwd = initData({ dataDir, url });
  // As a GitHub App: put a fresh installation token in DOCKET_GIT_TOKEN before the first fetch, and keep it fresh.
  let renew = null;
  if (app) {
    const tokens = githubApp({ ...app, repo: githubRepo(cwd, REMOTE), now });
    process.env.DOCKET_GIT_TOKEN = await tokens.token();
    renew = setInterval(() => {
      tokens.token().then((t) => { process.env.DOCKET_GIT_TOKEN = t; }, (e) => log(`github app: ${e.message}`));
    }, 60_000);
    renew.unref?.();
  }
  await setCommitter({ cwd, app, now, log });
  let notify = () => {};
  const engine = new Engine({ cwd, remote: REMOTE, now, onEvent: (e) => { log(describe(e)); notify(e); } });
  notify = makeNotifier({ webhook: slackWebhook, publicUrl, events: notifyEvents, engine, log, pagePath: worker ? `/r/${worker.key}` : '' });
  engine.sync();
  engine.restore();
  engine.recover();
  const label = readConfig(dataDir).url.replace(/^[a-z+]+:\/\/([^@/]*@)?/i, '').replace(/\.git$/, '');

  // This repository's key, owner/name: requests may name it (/r/<owner>/<name>/v1/...), and a token may be limited to it.
  const key = worker?.key ?? repoKey(readConfig(dataDir).url);
  const accounts = makeAccounts({ ticketHook, dataDir: authDir ?? dataDir, oidc, publicUrl, now, log, delegateDays, emit: (type, data) => engine.emit(type, data), label, repos: [key] });

  // An approval: the caller's own, or, with onBehalfOf, a person's carried by an agent the server granted approve-for.
  // The person is checked as if they had clicked Approve themselves: known to this server, on the rule's approvers, and
  // not approving their own work unless an owner the policy lets do so. The agent must name the head it showed them.
  function approveFor(by, attemptId, b) {
    const headSha = b.headSha === undefined || b.headSha === null ? null : String(b.headSha);
    if (b.onBehalfOf === undefined || b.onBehalfOf === null) return engine.approve({ attemptId, by, headSha });
    if (by.kind !== 'agent') throw new DocketError(400, 'people approve as themselves: leave out onBehalfOf');
    if (!(by.scopes ?? []).includes('approve-for')) throw new DocketError(403, `${by.name} may not approve for people (${NAME} token scope ${by.name} approve-for, on the server)`);
    const person = accounts.person(b.onBehalfOf);
    if (!person) throw new DocketError(403, `${String(b.onBehalfOf).slice(0, 100)} is not a person this docket knows: they sign in on the page once (within ${delegateDays} days)`);
    return engine.approve({ attemptId, by: person, via: by.name, headSha });
  }

  async function api(req, res, path, q) {
    if (req.method === 'POST' && !/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) throw new DocketError(415, 'send JSON');
    let by;
    if (worker) {
      // The front server has already worked out who is calling, and refused cross-site writes.
      try { by = JSON.parse(Buffer.from(String(req.headers['x-docket-identity'] ?? ''), 'base64url').toString('utf8')); } catch { by = null; }
      if (!by?.name || !by.kind) throw new DocketError(401, 'the front server sent no identity');
    } else {
      if ((await accounts.open(req, res, path)) !== false) return;
      const caller = accounts.who(req);
      by = caller.by;
      if (!by) throw new DocketError(401, `send Authorization: Bearer <token> (${NAME} token add <name> on the server)`);
      // A cookie travels with any request the browser makes, so changes made with one must come from this page.
      if (caller.cookie && req.method !== 'GET' && !accounts.sameOrigin(req)) throw new DocketError(403, 'cross-site request refused');
      if ((await accounts.account(req, res, path, caller)) !== false) return;
    }
    if (by.repos && !by.repos.includes(key)) throw new DocketError(403, `${by.name}'s token is not for ${key}: it is for ${by.repos.join(', ')}`);
    const id = (s) => { if (!ID.test(s)) throw new DocketError(400, `"${s}" is not an id (6 hex characters)`); return s; };
    let m;
    const GET = req.method === 'GET';
    const POST = req.method === 'POST';

    if (GET && (m = path.match(/^\/v1\/attempts\/([^/]+)\/diff$/))) return send(res, 200, engine.diff(id(m[1])));
    if (GET && path === '/v1/intents') {
      const status = q.get('status') || null;
      return send(res, 200, { intents: engine.intents({ status }).slice(0, 200).map((i) => ({ ...i, attempts: engine.attempts({ intentId: i.id }).map(brief) })) });
    }
    if (POST && path === '/v1/intents') {
      const b = await bodyOf(req);
      return send(res, 201, engine.file({ title: b.title, description: b.description, paths: b.paths ?? null, base: b.base ?? null, by, leaseHours: b.leaseHours, maxAttempts: b.maxAttempts }));
    }
    if (GET && (m = path.match(/^\/v1\/intents\/([^/]+)$/))) return send(res, 200, engine.view(id(m[1])));
    if (POST && (m = path.match(/^\/v1\/intents\/([^/]+)\/attempts$/))) {
      const b = await bodyOf(req);
      return send(res, 201, withHowTo(engine.start({ intentId: id(m[1]), by, model: b.model ?? null }), readConfig(dataDir).url, by));
    }
    if (POST && (m = path.match(/^\/v1\/intents\/([^/]+)\/(abandon|revert)$/))) {
      const b = await bodyOf(req);
      return send(res, 200, m[2] === 'abandon' ? engine.abandon({ id: id(m[1]), by, reason: b.reason ?? '' }) : engine.revert({ intentId: id(m[1]), by }));
    }
    if (GET && (m = path.match(/^\/v1\/attempts\/([^/]+)$/))) {
      const a = engine.attempt(id(m[1]));
      if (!a) throw new DocketError(404, `no attempt ${m[1]}`);
      const mayApprove = a.status === 'awaiting-approval' && by.kind === 'human' ? { mayApprove: !missingApprovals(by, a.evidence?.approvers).length } : {};
      return send(res, 200, { ...withHowTo(a, readConfig(dataDir).url, by), ...mayApprove });
    }
    if (POST && (m = path.match(/^\/v1\/attempts\/([^/]+)\/(submit|approve|reject|abandon)$/))) {
      const b = await bodyOf(req);
      const attemptId = id(m[1]);
      const r = m[2] === 'submit' ? engine.submit({ attemptId, by, notes: b.notes ?? '' })
        : m[2] === 'approve' ? approveFor(by, attemptId, b)
          : m[2] === 'reject' ? engine.reject({ attemptId, by, reason: b.reason ?? '' })
            : engine.abandon({ id: attemptId, by, reason: b.reason ?? '' });
      kick();
      return send(res, 200, withHowTo(r, readConfig(dataDir).url, by));
    }
    if (GET && path === '/v1/events') {
      // Long-poll: ?after=<seq>&wait=<seconds>&intent=<id>&attempt=<id>. Agents wait here instead of polling.
      const after = Number(q.get('after') ?? engine.log.seq);
      const waitMs = Math.min(Math.max(Number(q.get('wait') ?? 0), 0), 60) * 1000;
      const intent = q.get('intent');
      const attempt = q.get('attempt');
      const events = await engine.log.wait({ after, waitMs, match: (e) => (!intent || e.intent === intent) && (!attempt || e.attempt === attempt) });
      return send(res, 200, { events, seq: engine.log.seq });
    }
    if (GET && path === '/v1/log') return send(res, 200, { log: engine.log.read(Math.min(Number(q.get('limit') ?? 50), 500)).map((e) => ({ ...e, text: describe(e) })) });
    if (GET && path === '/v1/queue') {
      const titled = (a) => ({ ...brief(a), title: engine.intent(a.intent)?.title ?? null, lines: a.evidence?.lines ?? null, files: a.evidence?.fileCount ?? null, because: a.evidence?.because ?? [], approvalSelf: by.owner && a.agent === by.name, ciPull: a.ciPull ?? null,
        ...(a.status === 'awaiting-approval' && by.kind === 'human' ? { mayApprove: !missingApprovals(by, a.evidence?.approvers).length } : {}) });
      return send(res, 200, { queue: engine.attempts({ status: ['queued', 'verifying', 'landing'] }).map(titled), waiting: engine.attempts({ status: 'awaiting-approval' }).map(titled), busy });
    }
    throw new DocketError(404, 'no such endpoint');
  }

  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    try {
      if (worker && req.headers['x-docket-internal'] !== worker.secret) return send(res, 403, { error: `this is ${key}'s worker: talk to the ${NAME} server in front of it` });
      if (u.pathname === '/healthz') return send(res, 200, { ok: true, repo: label, key, seq: engine.log.seq });
      // A request may name the repository it is for. Here there is one: anything else went to the wrong server.
      let path = u.pathname;
      const named = path.match(/^\/r\/([^/]+\/[^/]+)(\/v1\/.*)$/);
      if (named) {
        if (named[1].toLowerCase() !== key.toLowerCase()) return send(res, 404, { error: `this ${NAME} manages ${key}, not ${named[1]}` });
        path = named[2];
      }
      if (path.startsWith('/v1/')) return await api(req, res, path, u.searchParams);
      if (u.pathname.startsWith('/auth/') && req.method === 'GET') return await accounts.auth(req, res, u.pathname, u.searchParams);
      if (req.method === 'GET' && staticFile(res, u.pathname)) return;
      return send(res, 404, { error: `${NAME} speaks JSON under /v1/` });
    } catch (e) {
      const status = e instanceof DocketError ? e.status : 500;
      if (status >= 500) log(`error: ${req.method} ${u.pathname}: ${e.message}`);
      return send(res, status, { error: e.message });
    }
  });

  // The worker: expire leases, then work through the queue one attempt at a time. kick() runs it now instead of later.
  let stopped = false;
  let busy = false;
  let timer = null;
  let again = false;
  async function work() {
    if (busy) { again = true; return; }
    busy = true;
    try {
      do {
        again = false;
        engine.expire();
        while (!stopped && (await engine.step())) { /* next */ }
        if (!stopped) await engine.pollLanding();
      } while (again && !stopped);
    } catch (e) {
      log(`worker: ${e.message}`);
    } finally {
      busy = false;
    }
  }
  const loop = async () => { if (stopped) return; await work(); if (!stopped) timer = setTimeout(loop, everyMs); };
  const kick = () => { setImmediate(() => work()); };

  // Behind a proxy, keep idle connections open longer than the proxy does: if the server closes one first, a proxy
  // that reuses it at that moment answers 502 for a request docket never saw. Node's default is 5 seconds; most
  // load balancers keep idle connections for 60 or more.
  server.keepAliveTimeout = keepAliveSeconds * 1000;
  server.headersTimeout = server.keepAliveTimeout + 5000;
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(port, host, ok); });
  const addr = server.address();
  const local = `http://${addr.family === 'IPv6' ? `[${addr.address}]` : addr.address}:${addr.port}`;
  accounts.setLocal(local); // single sign-on comes back here unless DOCKET_PUBLIC_URL says where (set it behind a proxy)
  timer = setTimeout(loop, 0);
  return {
    url: local,
    key,
    engine,
    drain: async () => { while (busy) await new Promise((r) => setTimeout(r, 10)); await work(); await engine.settle(); },
    stop: () => new Promise((ok) => { stopped = true; clearTimeout(timer); clearInterval(renew); server.close(() => engine.settle().then(ok)); server.closeAllConnections?.(); }),
  };
}

/** DOCKET_KEEP_ALIVE_SECONDS: how long an idle connection stays open, 125 by default; a whole number from 1 to 3600. */
export function keepAliveFromEnv(env = process.env) {
  const raw = env.DOCKET_KEEP_ALIVE_SECONDS;
  if (raw == null || raw === '') return 125;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 3600) throw new Error(`DOCKET_KEEP_ALIVE_SECONDS must be a whole number of seconds from 1 to 3600, not "${raw}"`);
  return n;
}

// The review page: three files, no build step, nothing from other origins.
const STATIC = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** Serve one of the page's files; false when the path is not one of them. */
export function staticFile(res, pathname) {
  if (!Object.hasOwn(STATIC, pathname)) return false;
  const [file, type] = STATIC[pathname];
  const body = readStatic(new URL(`../web/${file}`, import.meta.url));
  res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-cache' });
  res.end(body);
  return true;
}

const brief = (a) => ({ id: a.id, intent: a.intent, agent: a.agent, model: a.model, status: a.status, branch: a.branch, leaseExpiresAt: a.leaseExpiresAt, reason: a.reason ?? null });

/** Tell the agent what to do next, in the response itself: no docs lookup needed. */
function withHowTo(a, url, by = null) {
  if (!a || !a.branch) return a;
  const approving = by?.kind === 'human' && a.agent === by.name && by.owner
    ? [`you are an owner: ${NAME} approve ${a.id} approves it yourself (recorded as self-approved)`]
    : by?.kind === 'human' && a.agent !== by.name
      ? [`review the evidence, then ${NAME} approve ${a.id} or ${NAME} reject ${a.id}`]
      : ['nothing: a person has to approve this (the evidence is attached). Wait for the event.'];
  const steps = {
    working: [`${NAME} switch ${a.id}   (or: git fetch origin ${a.branch} && git switch ${a.branch})`, 'commit your work, run the tests', `git push origin ${a.branch}`, `${NAME} submit ${a.id}`],
    conflict: [`git fetch origin ${a.branch}`, `git switch ${a.branch} && git pull --no-rebase origin ${a.branch}`, `git merge origin/<base>   (resolve: the base moved since you started)`, `git push origin ${a.branch} && ${NAME} submit ${a.id}`],
    failed: ['read "reason" and "evidence.checks[].output"', `fix it on ${a.branch}, push, then ${NAME} submit ${a.id}`],
    'awaiting-approval': approving,
    queued: ['nothing: wait for the next event'],
    landing: [`nothing: GitHub's merge queue has it${a.pull ? ` (pull request #${a.pull.number})` : ''}. Wait for the event: merged, or back to you with GitHub's reason`],
    verifying: ['nothing: the checks are running on the merge result'],
  }[a.status];
  return steps ? { ...a, remoteUrl: url, next: steps } : a;
}

export function describe(e) {
  const who = e.agent ? ` (${e.agent})` : e.by ? ` by ${e.by}` : '';
  switch (e.type) {
    case 'filed': return `📥 intent ${e.intent} filed${who}: ${e.title}${e.overlaps?.length ? ` (overlaps ${e.overlaps.join(', ')})` : ''}`;
    case 'started': return `🏁 attempt ${e.attempt} on ${e.intent}${who}${e.model ? ` [${e.model}]` : ''}`;
    case 'submitted': return `📤 attempt ${e.attempt} queued${who}`;
    case 'conflict': return `🔁 attempt ${e.attempt} conflicts with the new base: back to ${e.agent}`;
    case 'failed': return `❌ attempt ${e.attempt}${who}: ${e.reason}${e.check ? ` ("${e.check}")` : ''}`;
    case 'awaiting-approval': return `✋ attempt ${e.attempt} passed its checks and needs a person: ${(e.because ?? []).join(', ')}`;
    case 'approved': return `✅ attempt ${e.attempt} approved${who}${e.self ? ' (self-approved, as owner)' : ''}${e.via ? `, through ${e.via}` : ''}`;
    case 'merged': return `🔀 intent ${e.intent} merged into ${e.base}: attempt ${e.attempt} by ${e.agent}${e.approvedBy ? `, ${e.selfApproved ? 'self-approved by' : 'approved by'} ${e.approvedBy}` : ''}`;
    case 'landing': return `🛬 attempt ${e.attempt} handed to GitHub's merge queue as #${e.pull}${e.state === 'waiting' ? ' (auto-merge on: it queues once GitHub allows)' : ''}`;
    case 'token-issued': return `🔑 ${e.by} issued ${e.kind === 'human' ? 'a command-line' : 'an agent'} token for ${e.name}${e.paths ? ` (paths ${e.paths.join(', ')})` : ''}, until ${new Date(e.expiresAt).toISOString().slice(0, 10)}`;
    case 'token-revoked': return `🚫 ${e.by} revoked ${e.name}'s token ${e.token}`;
    case 'requeued': return `↩️ attempt ${e.attempt} requeued: ${e.reason}`;
    default: return `${e.type} ${e.intent ?? ''} ${e.attempt ?? ''}${who}`.trim();
  }
}

export { ACTIVE };
