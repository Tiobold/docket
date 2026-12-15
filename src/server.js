import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync as readStatic } from 'node:fs';
import { makeNotifier } from './notify.js';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, run } from './git.js';
import { Engine, DocketError, ACTIVE } from './engine.js';
import { identify, identifyHash, tokenHash, issueToken, checkGrant, revokeToken, listTokens, pruneTokens } from './auth.js';
import { Oidc, oidcConfigFromEnv, matches } from './oidc.js';
import { missingApprovals } from './policy.js';
import { findPerson, recordSignIn } from './people.js';
import { NAME } from './name.js';
import { appConfigFromEnv, appIdentity, githubApp } from './ghapp.js';
import { githubRepo } from './github.js';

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
  delegateDays = Number(process.env.DOCKET_DELEGATE_MAX_AGE_DAYS ?? 30),
  keepAliveSeconds = keepAliveFromEnv(),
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
    if (s.sso) return s.sso;
    const id = identifyHash(dataDir, s.hash);
    if (!id) { sessions.delete(sid); return null; }
    return id;
  };
  const newSession = (req, res, data) => {
    for (const [k, v] of sessions) if (v.expires < Date.now()) sessions.delete(k);
    const sid = randomBytes(32).toString('base64url');
    sessions.set(sid, { ...data, expires: Date.now() + SESSION_MS });
    res.setHeader('Set-Cookie', `docket_session=${sid}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${secure(req) ? '; Secure' : ''}`);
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
  // An owner by the identity provider's claims (DOCKET_OIDC_OWNERS) or by a live owner token of the same name.
  const ownerOf = (person) => matches(person, oidc?.owners ?? []) || listTokens(dataDir).some((t) => t.name === person.name && t.kind === 'human' && t.owner && (!t.expiresAt || t.expiresAt > Date.now()));
  const attemptsLeft = new Map(); // sign-in attempts per address, per minute
  const limit = (req, n = 10) => {
    const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '').split(',')[0].trim();
    const slot = attemptsLeft.get(ip);
    const t = Date.now();
    if (slot && slot.until > t && slot.n >= n) throw new DocketError(429, 'too many sign-in attempts: wait a minute');
    attemptsLeft.set(ip, slot && slot.until > t ? { ...slot, n: slot.n + 1 } : { until: t + 60_000, n: 1 });
  };
  async function signIn(req, res) {
    if (!sameOrigin(req)) throw new DocketError(403, 'sign in from the docket page');
    limit(req);
    const b = await bodyOf(req);
    const by = identify(dataDir, b.token);
    if (!by) throw new DocketError(401, 'that token is not valid here');
    if (by.kind !== 'human') throw new DocketError(403, 'agent tokens use the API, not the web page');
    newSession(req, res, { hash: tokenHash(b.token) });
    return send(res, 200, { ...by, repo: label });
  }

  // Single sign-on (OpenID Connect: Microsoft Entra ID, Okta, Google...). A person who signs in gets a session; tokens
  // for their agents and their own command line are issued from the page and expire.
  const sso = oidc ? new Oidc(oidc, { redirectUri: publicUrl ? `${publicUrl.replace(/\/+$/, '')}/auth/callback` : null, now }) : null;
  const peopleFile = join(dataDir, 'people.json');
  /** The docket name for an email: stable once given, never an agent's name, never another person's. */
  const nameFor = (person) => {
    let people = {};
    try { people = JSON.parse(readFileSync(peopleFile, 'utf8')); } catch { /* first one */ }
    if (people[person.email]) return people[person.email];
    const taken = new Set([...Object.values(people), ...listTokens(dataDir).filter((t) => t.kind === 'agent' || (t.email && t.email !== person.email)).map((t) => t.name)]);
    let name = person.name;
    for (let i = 2; taken.has(name); i++) name = `${person.name.slice(0, 60)}-${i}`;
    people[person.email] = name;
    writeFileSync(peopleFile, JSON.stringify(people, null, 2) + '\n', { mode: 0o600 });
    return name;
  };
  const readCookie = (req, k) => String(req.headers.cookie ?? '').split(/;\s*/).map((c) => c.split('=')).find(([n]) => n === k)?.[1];
  const redirect = (res, to, cookies = []) => { res.writeHead(302, { Location: to, 'Set-Cookie': cookies, 'Cache-Control': 'no-store' }); res.end(); };

  async function auth(req, res, path, q) {
    if (!sso) throw new DocketError(404, 'single sign-on is not set up on this server (DOCKET_OIDC_ISSUER)');
    const sec = secure(req) ? '; Secure' : '';
    if (path === '/auth/login') {
      limit(req, 30);
      const { url, state } = await sso.start(q.get('next') || '/');
      // Lax, not Strict: the provider sends the browser back here from its own site.
      return redirect(res, url, [`docket_oidc=${state}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=600${sec}`]);
    }
    if (path === '/auth/callback') {
      const clear = `docket_oidc=; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=0${sec}`;
      const fail = (msg) => redirect(res, `/#/signin-failed/${encodeURIComponent(msg)}`, [clear]);
      if (q.get('error')) return fail(q.get('error_description') || q.get('error'));
      let r;
      try { r = await sso.finish({ code: q.get('code'), state: q.get('state'), cookieState: readCookie(req, 'docket_oidc') }); } catch (e) { log(`sign-in refused: ${e.message}`); return fail(e.message); }
      const { person, next } = r;
      if (oidc.allow.length && !matches(person, oidc.allow)) { log(`sign-in refused: ${person.email} is not allowed`); return fail(`${person.email} may not use this docket: ask whoever runs it`); }
      const name = nameFor(person);
      const owner = ownerOf({ name, email: person.email, roles: person.roles, groups: person.groups });
      const by = { name, kind: 'human', owner, paths: null, maxLines: null, email: person.email, roles: person.roles, groups: person.groups, via: 'sso' };
      try { recordSignIn(dataDir, { name, email: person.email, roles: person.roles ?? [], groups: person.groups ?? [] }); } catch (e) { log(`could not remember ${name}'s sign-in: ${e.message}`); }
      newSession(req, res, { sso: by });
      const cookie = res.getHeader('Set-Cookie');
      log(`${name} (${person.email}) signed in${owner ? ' as an owner' : ''}`);
      return redirect(res, next.startsWith('/#') ? next : `/#${next}`, [cookie, clear]);
    }
    throw new DocketError(404, 'no such endpoint');
  }

  // Command-line sign-in: `docket login <url>` (or `--agent <name>`) listens on 127.0.0.1, opens the browser on the page,
  // and the page, where the person is signed in, sends a one-time code back to that port. The CLI trades the code and
  // its PKCE verifier for a token. A link someone else sent you can only deliver a code to your own machine, and the code
  // is useless without the verifier the CLI kept, so tokens are issued without a click: an agent's MCP server signs itself
  // in through the person's single sign-on, and if the browser is already signed in, nobody has to do anything.
  const cliCodes = new Map(); // code -> { challenge, grant, expires }
  const tokenView = ({ hash: _h, ...t }) => t;
  const canIssue = (by) => by.kind === 'human';

  // An approval: the caller's own, or, with onBehalfOf, a person's carried by an agent the server granted approve-for.
  // The person is checked as if they had clicked Approve themselves: known to this server, on the rule's approvers, and
  // not approving their own work unless an owner the policy lets do so. The agent must name the head it showed them.
  function approveFor(by, attemptId, b) {
    const headSha = b.headSha === undefined || b.headSha === null ? null : String(b.headSha);
    if (b.onBehalfOf === undefined || b.onBehalfOf === null) return engine.approve({ attemptId, by, headSha });
    if (by.kind !== 'agent') throw new DocketError(400, 'people approve as themselves: leave out onBehalfOf');
    if (!(by.scopes ?? []).includes('approve-for')) throw new DocketError(403, `${by.name} may not approve for people (${NAME} token scope ${by.name} approve-for, on the server)`);
    const person = findPerson(dataDir, b.onBehalfOf, { now: now(), maxAgeDays: delegateDays });
    if (!person) throw new DocketError(403, `${String(b.onBehalfOf).slice(0, 100)} is not a person this docket knows: they sign in on the page once (within ${delegateDays} days)`);
    return engine.approve({ attemptId, by: { ...person, owner: ownerOf(person) }, via: by.name, headSha });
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
    if (req.method === 'POST' && path === '/v1/cli-auth/token') {
      limit(req, 30);
      const b = await bodyOf(req);
      const c = cliCodes.get(String(b.code ?? ''));
      cliCodes.delete(String(b.code ?? ''));
      if (!c || c.expires < Date.now()) throw new DocketError(400, 'that sign-in code expired or was used: run docket login again');
      if (createHash('sha256').update(String(b.verifier ?? '')).digest('base64url') !== c.challenge) throw new DocketError(400, 'that sign-in code was not issued to this program');
      const g = c.grant;
      let t;
      try { t = issueToken(dataDir, g); } catch (e) { throw new DocketError(400, e.message); }
      engine.emit('token-issued', { by: g.issuedBy, name: t.name, kind: t.kind, token: t.id, expiresAt: t.expiresAt, paths: t.paths, label: t.label });
      return send(res, 201, { token: t.token, name: t.name, kind: t.kind, owner: t.owner, expiresAt: t.expiresAt, repo: label });
    }
    if (path === '/v1/auth-methods' && req.method === 'GET') return send(res, 200, { token: true, sso: sso ? { label: oidc.label, url: '/auth/login' } : null, repo: label });
    const { by, cookie } = who(req);
    if (!by) throw new DocketError(401, `send Authorization: Bearer <token> (${NAME} token add <name> on the server)`);
    // A cookie travels with any request the browser makes, so changes made with one must come from this page.
    if (cookie && req.method !== 'GET' && !sameOrigin(req)) throw new DocketError(403, 'cross-site request refused');
    const id = (s) => { if (!ID.test(s)) throw new DocketError(400, `"${s}" is not an id (6 hex characters)`); return s; };
    let m;
    const GET = req.method === 'GET';
    const POST = req.method === 'POST';

    if (GET && path === '/v1/whoami') return send(res, 200, { ...by, repo: label, sso: !!sso });

    // Tokens issued by people: their agents' tokens, and their own command line's.
    if (POST && path === '/v1/cli-auth') {
      if (!canIssue(by) || !cookie) throw new DocketError(403, 'sign in on the page to sign in a command line');
      const b = await bodyOf(req);
      const port = Number(b.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new DocketError(400, 'bad port');
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(String(b.state ?? '')) || !/^[A-Za-z0-9_-]{43}$/.test(String(b.challenge ?? ''))) throw new DocketError(400, 'bad sign-in request: run docket login again');
      let grant;
      if (b.agent === '*') b.agent = `${NAME}-${by.name.slice(0, 48)}-agent-${randomBytes(2).toString('hex')}`; // one agent, one session
      if (b.agent) {
        const paths = String(b.paths ?? '').split(',').map((x) => x.trim()).filter(Boolean);
        if (b.agent === by.name) throw new DocketError(400, 'that is your own name: give the agent its own');
        grant = { name: String(b.agent), kind: 'agent', paths: paths.length ? paths : null, maxLines: b.maxLines ? Number(b.maxLines) : null, days: Number(b.days ?? 30), issuedBy: by.name, issuerIsOwner: by.owner, label: b.session ? 'agent session' : 'local agent' };
      } else {
        grant = { name: by.name, kind: 'human', owner: by.owner, days: 90, issuedBy: by.name, issuerIsOwner: true, label: 'command line', email: by.email ?? null, roles: by.roles ?? [], groups: by.groups ?? [] };
      }
      // Check now (name taken, bad paths...) so the page can say so; the token itself is made when the CLI trades the code.
      try { checkGrant(dataDir, grant); } catch (e) { throw new DocketError(400, e.message); }
      for (const [k, v] of cliCodes) if (v.expires < Date.now()) cliCodes.delete(k);
      const code = randomBytes(24).toString('base64url');
      cliCodes.set(code, { challenge: b.challenge, grant, expires: Date.now() + 120_000 });
      return send(res, 200, { redirect: `http://127.0.0.1:${port}/callback?code=${code}&state=${encodeURIComponent(b.state)}`, name: grant.name, kind: grant.kind });
    }
    if (GET && path === '/v1/tokens') {
      if (!canIssue(by)) throw new DocketError(403, 'agents cannot see tokens');
      pruneTokens(dataDir);
      const all = listTokens(dataDir).map(tokenView);
      return send(res, 200, { tokens: by.owner ? all : all.filter((t) => t.issuedBy === by.name || t.name === by.name) });
    }
    if (POST && path === '/v1/tokens') {
      if (!canIssue(by)) throw new DocketError(403, 'agents cannot issue tokens');
      const b = await bodyOf(req);
      const paths = Array.isArray(b.paths) ? b.paths.map(String).map((x) => x.trim()).filter(Boolean) : String(b.paths ?? '').split(',').map((x) => x.trim()).filter(Boolean);
      if (b.name === by.name) throw new DocketError(400, 'that is your own name: give the agent its own');
      let t;
      try {
        t = issueToken(dataDir, { name: b.name, kind: 'agent', paths: paths.length ? paths : null, maxLines: b.maxLines ? Number(b.maxLines) : null, days: b.days ?? 30, issuedBy: by.name, issuerIsOwner: by.owner, label: b.label ?? '' });
      } catch (e) { throw new DocketError(400, e.message); }
      engine.emit('token-issued', { by: by.name, name: t.name, kind: 'agent', token: t.id, expiresAt: t.expiresAt, paths: t.paths, label: t.label });
      return send(res, 201, t);
    }
    if (POST && (m = path.match(/^\/v1\/tokens\/([0-9a-f]{8})\/revoke$/))) {
      if (!canIssue(by)) throw new DocketError(403, 'agents cannot revoke tokens');
      const t = listTokens(dataDir).find((x) => x.id === m[1]);
      if (!t || !(by.owner || t.issuedBy === by.name || t.name === by.name)) throw new DocketError(404, `no token ${m[1]} of yours`);
      revokeToken(dataDir, t.id);
      engine.emit('token-revoked', { by: by.name, name: t.name, kind: t.kind, token: t.id });
      return send(res, 200, tokenView(t));
    }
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
      const titled = (a) => ({ ...brief(a), title: engine.intent(a.intent)?.title ?? null, lines: a.evidence?.lines ?? null, files: a.evidence?.fileCount ?? null, because: a.evidence?.because ?? [], approvalSelf: by.owner && a.agent === by.name, ciPull: a.ciPull ?? null });
      return send(res, 200, { queue: engine.attempts({ status: ['queued', 'verifying', 'landing'] }).map(titled), waiting: engine.attempts({ status: 'awaiting-approval' }).map(titled), busy });
    }
    throw new DocketError(404, 'no such endpoint');
  }

  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    try {
      if (u.pathname === '/healthz') return send(res, 200, { ok: true, repo: label, seq: engine.log.seq });
      if (u.pathname.startsWith('/v1/')) return await api(req, res, u.pathname, u.searchParams);
      if (u.pathname.startsWith('/auth/') && req.method === 'GET') return await auth(req, res, u.pathname, u.searchParams);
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

  // Behind a proxy, keep idle connections open longer than the proxy does: if the server closes one first, a proxy
  // that reuses it at that moment answers 502 for a request docket never saw. Node's default is 5 seconds; most
  // load balancers keep idle connections for 60 or more.
  server.keepAliveTimeout = keepAliveSeconds * 1000;
  server.headersTimeout = server.keepAliveTimeout + 5000;
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(port, host, ok); });
  const addr = server.address();
  const local = `http://${addr.family === 'IPv6' ? `[${addr.address}]` : addr.address}:${addr.port}`;
  if (sso && !sso.redirectUri) sso.redirectUri = `${local}/auth/callback`; // set DOCKET_PUBLIC_URL behind a proxy
  timer = setTimeout(loop, 0);
  return {
    url: local,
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
