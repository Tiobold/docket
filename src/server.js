import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync as readStatic } from 'node:fs';
import { makeNotifier } from './notify.js';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, run } from './git.js';
import { Engine, DocketError, ACTIVE } from './engine.js';
import { identify, identifyHash, tokenHash } from './auth.js';
import { NAME } from './name.js';

// docket serve: one process per repository, on any machine that can push to it. It keeps a bare mirror, owns all docket
// state (and pushes it to the remote under refs/docket/*), answers the API agents and people use, and runs the queue.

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

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(body));
}

async function bodyOf(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 256 * 1024) throw new DocketError(413, 'request too large');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new DocketError(400, 'body must be JSON'); }
}

const ID = /^[0-9a-f]{6}$/;

/** Start serving. Resolves to { url, engine, stop, drain } (drain: run the queue until it is empty, for tests). */
export async function startServer({
  dataDir, url, port = 8788, host = '127.0.0.1', everyMs = 5000, now = () => Date.now(), log = () => {},
  publicUrl = process.env.DOCKET_PUBLIC_URL ?? null, slackWebhook = process.env.DOCKET_SLACK_WEBHOOK ?? null,
  notifyEvents = process.env.DOCKET_NOTIFY_EVENTS ?? null,
}) {
  const cwd = initData({ dataDir, url });
  let notify = () => {};
  const engine = new Engine({ cwd, remote: REMOTE, now, onEvent: (e) => { log(describe(e)); notify(e); } });
  notify = makeNotifier({ webhook: slackWebhook, publicUrl, events: notifyEvents, engine, log });
  engine.sync();
  engine.restore();
  engine.recover();
  const label = readConfig(dataDir).url.replace(/^[a-z+]+:\/\/([^@/]*@)?/i, '').replace(/\.git$/, '');

  // People sign in to the web page with their token once; the browser then holds only a session cookie. Sessions live in
  // memory (a restart signs everyone out) and end when their token is removed.
  const sessions = new Map();
  const SESSION_MS = 12 * 3600_000;
  const cookieOf = (req) => String(req.headers.cookie ?? '').split(/;\s*/).map((c) => c.split('=')).find(([k]) => k === 'docket_session')?.[1];
  const sessionOf = (req) => {
    const sid = cookieOf(req);
    const s = sid && sessions.get(sid);
    if (!s || s.expires < Date.now()) { if (sid) sessions.delete(sid); return null; }
    const id = identifyHash(dataDir, s.hash);
    if (!id) { sessions.delete(sid); return null; }
    return id;
  };
  const who = (req) => {
    const bearer = String(req.headers.authorization ?? '').match(/^Bearer\s+(\S+)$/i)?.[1];
    if (bearer) return { by: identify(dataDir, bearer), cookie: false };
    return { by: sessionOf(req), cookie: true };
  };
  const secure = (req) => String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https';
  const sameOrigin = (req) => {
    try { return new URL(String(req.headers.origin ?? '')).host === req.headers.host; } catch { return false; }
  };
  const attemptsLeft = new Map(); // sign-in attempts per address, per minute
  async function signIn(req, res) {
    if (!sameOrigin(req)) throw new DocketError(403, 'sign in from the docket page');
    const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '').split(',')[0].trim();
    const slot = attemptsLeft.get(ip);
    const t = Date.now();
    if (slot && slot.until > t && slot.n >= 10) throw new DocketError(429, 'too many sign-in attempts: wait a minute');
    attemptsLeft.set(ip, slot && slot.until > t ? { ...slot, n: slot.n + 1 } : { until: t + 60_000, n: 1 });
    const b = await bodyOf(req);
    const by = identify(dataDir, b.token);
    if (!by) throw new DocketError(401, 'that token is not valid here');
    if (by.kind !== 'human') throw new DocketError(403, 'agent tokens use the API, not the web page');
    const sid = randomBytes(32).toString('base64url');
    sessions.set(sid, { hash: tokenHash(b.token), expires: Date.now() + SESSION_MS });
    res.setHeader('Set-Cookie', `docket_session=${sid}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${secure(req) ? '; Secure' : ''}`);
    return send(res, 200, { ...by, repo: label });
  }

  async function api(req, res, path, q) {
    if (req.method === 'POST' && !/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) throw new DocketError(415, 'send JSON');
    if (req.method === 'POST' && path === '/v1/session') return signIn(req, res);
    if (req.method === 'POST' && path === '/v1/session/end') {
      const sid = cookieOf(req);
      if (sid) sessions.delete(sid);
      res.setHeader('Set-Cookie', 'docket_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
      return send(res, 200, { ok: true });
    }
    const { by, cookie } = who(req);
    if (!by) throw new DocketError(401, `send Authorization: Bearer <token> (${NAME} token add <name> on the server)`);
    // A cookie travels with any request the browser makes, so changes made with one must come from this page.
    if (cookie && req.method !== 'GET' && !sameOrigin(req)) throw new DocketError(403, 'cross-site request refused');
    const id = (s) => { if (!ID.test(s)) throw new DocketError(400, `"${s}" is not an id (6 hex characters)`); return s; };
    let m;
    const GET = req.method === 'GET';
    const POST = req.method === 'POST';

    if (GET && path === '/v1/whoami') return send(res, 200, { ...by, repo: label });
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
      return send(res, 200, withHowTo(a, readConfig(dataDir).url, by));
    }
    if (POST && (m = path.match(/^\/v1\/attempts\/([^/]+)\/(submit|approve|reject|abandon)$/))) {
      const b = await bodyOf(req);
      const attemptId = id(m[1]);
      const r = m[2] === 'submit' ? engine.submit({ attemptId, by, notes: b.notes ?? '' })
        : m[2] === 'approve' ? engine.approve({ attemptId, by })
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
      const titled = (a) => ({ ...brief(a), title: engine.intent(a.intent)?.title ?? null, lines: a.evidence?.lines ?? null, files: a.evidence?.fileCount ?? null, because: a.evidence?.because ?? [], approvalSelf: by.owner && a.agent === by.name });
      return send(res, 200, { queue: engine.attempts({ status: ['queued', 'verifying', 'landing'] }).map(titled), waiting: engine.attempts({ status: 'awaiting-approval' }).map(titled), busy });
    }
    throw new DocketError(404, 'no such endpoint');
  }

  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    try {
      if (u.pathname === '/healthz') return send(res, 200, { ok: true, repo: label, seq: engine.log.seq });
      if (u.pathname.startsWith('/v1/')) return await api(req, res, u.pathname, u.searchParams);
      if (req.method === 'GET' && STATIC[u.pathname]) return serveStatic(res, STATIC[u.pathname]);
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

  await new Promise((ok, fail) => { server.once('error', fail); server.listen(port, host, ok); });
  const addr = server.address();
  const local = `http://${addr.family === 'IPv6' ? `[${addr.address}]` : addr.address}:${addr.port}`;
  timer = setTimeout(loop, 0);
  return {
    url: local,
    engine,
    drain: async () => { while (busy) await new Promise((r) => setTimeout(r, 10)); await work(); },
    stop: () => new Promise((ok) => { stopped = true; clearTimeout(timer); server.close(() => ok()); server.closeAllConnections?.(); }),
  };
}

// The review page: three files, no build step, nothing from other origins.
const STATIC = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
function serveStatic(res, [file, type]) {
  const body = readStatic(new URL(`../web/${file}`, import.meta.url));
  res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-cache' });
  res.end(body);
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
    case 'approved': return `✅ attempt ${e.attempt} approved${who}${e.self ? ' (self-approved, as owner)' : ''}`;
    case 'merged': return `🔀 intent ${e.intent} merged into ${e.base}: attempt ${e.attempt} by ${e.agent}${e.approvedBy ? `, ${e.selfApproved ? 'self-approved by' : 'approved by'} ${e.approvedBy}` : ''}`;
    case 'landing': return `🛬 attempt ${e.attempt} handed to GitHub's merge queue as #${e.pull}${e.state === 'waiting' ? ' (auto-merge on: it queues once GitHub allows)' : ''}`;
    case 'requeued': return `↩️ attempt ${e.attempt} requeued: ${e.reason}`;
    default: return `${e.type} ${e.intent ?? ''} ${e.attempt ?? ''}${who}`.trim();
  }
}

export { ACTIVE };
