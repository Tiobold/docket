import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DocketError } from './engine.js';
import { identify, identifyHash, tokenHash, issueToken, checkGrant, revokeToken, listTokens, pruneTokens } from './auth.js';
import { Oidc, matches } from './oidc.js';
import { findPerson, recordSignIn } from './people.js';
import { send, bodyOf } from './http.js';
import { NAME } from './name.js';
import { ticketHookFromEnv, makeTickets } from './tickets.js';

// Who is calling, and everything about identities that is not about one repository: sessions for the page, single
// sign-on, command-line sign-in, and the tokens people issue. One of these serves a whole server, whether it manages
// one repository or stands in front of several.
//
// dataDir holds tokens.json and people.json. label names what the server manages, for people; repos lists the
// repositories' keys (owner/name). emit(type, data) records a token being issued or revoked.
export function makeAccounts({ dataDir, oidc, publicUrl, now, log, delegateDays, emit, label, repos, ticketHook = ticketHookFromEnv() }) {
  const tickets = makeTickets({ dataDir, hook: ticketHook, publicUrl, now, log });
  /** The repositories a new token is limited to: null for all, else each must be one this server manages. */
  const repoScope = (given) => {
    const list = (Array.isArray(given) ? given : String(given ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);
    if (!list.length) return null;
    for (const r of list) if (!repos.includes(r)) throw new DocketError(400, `this server does not manage ${r.slice(0, 100)}: it manages ${repos.join(', ')}`);
    return [...new Set(list)];
  };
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
    return send(res, 200, { ...by, repo: label, repos });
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

  /** The endpoints that need no identity: signing in and out, and trading a command-line code. True when it answered. */
  async function open(req, res, path) {
    if (req.method === 'POST' && path === '/v1/session') { await signIn(req, res); return true; }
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
      emit('token-issued', { by: g.issuedBy, name: t.name, kind: t.kind, token: t.id, expiresAt: t.expiresAt, paths: t.paths, repos: t.repos ?? null, label: t.label });
      return send(res, 201, { token: t.token, name: t.name, kind: t.kind, owner: t.owner, expiresAt: t.expiresAt, repo: label, repos });
    }
    if (path === '/v1/auth-methods' && req.method === 'GET') return send(res, 200, { token: true, sso: sso ? { label: oidc.label, url: '/auth/login' } : null, repo: label, repos });
    return false;
  }

  /** The endpoints about the caller and their tokens. True when it answered. */
  async function account(req, res, path, { by, cookie }) {
    const GET = req.method === 'GET';
    const POST = req.method === 'POST';
    let m;
    if (GET && path === '/v1/whoami') return send(res, 200, { ...by, repo: label, repos, sso: !!sso, tickets: canIssue(by) ? tickets.view() : null });
    // Work started from a ticket: the configured service is told, and files the intent when it has one.
    if (path === '/v1/tickets' && (GET || POST)) {
      if (!ticketHook) throw new DocketError(404, `this ${NAME} starts nothing from tickets (DOCKET_TICKET_HOOK_URL is not set)`);
      const mayUse = (r) => repos.includes(r) && (!by.repos || by.repos.includes(r));
      if (GET) return send(res, 200, { tickets: tickets.list(mayUse) });
      if (!canIssue(by)) throw new DocketError(403, 'a person starts work from a ticket, on the page');
      const b = await bodyOf(req);
      const repo = b.repo ? String(b.repo) : repos.length === 1 ? repos[0] : null;
      if (!repo) throw new DocketError(400, `which repository? This ${NAME} manages ${repos.join(', ')}`);
      if (!mayUse(repo)) throw new DocketError(403, `${repo.slice(0, 100)} is not a repository you can start work in here`);
      return send(res, 201, await tickets.start({ ticket: b.ticket, repo, by }));
    }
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
        grant = { name: String(b.agent), kind: 'agent', repos: repoScope(b.repos), paths: paths.length ? paths : null, maxLines: b.maxLines ? Number(b.maxLines) : null, days: Number(b.days ?? 30), issuedBy: by.name, issuerIsOwner: by.owner, label: b.session ? 'agent session' : 'local agent' };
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
        t = issueToken(dataDir, { name: b.name, kind: 'agent', repos: repoScope(b.repos), paths: paths.length ? paths : null, maxLines: b.maxLines ? Number(b.maxLines) : null, days: b.days ?? 30, issuedBy: by.name, issuerIsOwner: by.owner, label: b.label ?? '' });
      } catch (e) { throw new DocketError(400, e.message); }
      emit('token-issued', { by: by.name, name: t.name, kind: 'agent', token: t.id, expiresAt: t.expiresAt, paths: t.paths, repos: t.repos ?? null, label: t.label });
      return send(res, 201, t);
    }
    if (POST && (m = path.match(/^\/v1\/tokens\/([0-9a-f]{8})\/revoke$/))) {
      if (!canIssue(by)) throw new DocketError(403, 'agents cannot revoke tokens');
      const t = listTokens(dataDir).find((x) => x.id === m[1]);
      if (!t || !(by.owner || t.issuedBy === by.name || t.name === by.name)) throw new DocketError(404, `no token ${m[1]} of yours`);
      revokeToken(dataDir, t.id);
      emit('token-revoked', { by: by.name, name: t.name, kind: t.kind, token: t.id });
      return send(res, 200, tokenView(t));
    }
    return false;
  }

  /** A person an agent names, as an approval would see them, or null. */
  const person = (who) => {
    const p = findPerson(dataDir, who, { now: now(), maxAgeDays: delegateDays });
    return p ? { ...p, owner: ownerOf(p) } : null;
  };

  return { who, sameOrigin, ownerOf, person, open, account, auth, sso, setLocal: (local) => { if (sso && !sso.redirectUri) sso.redirectUri = `${local}/auth/callback`; } };
}
