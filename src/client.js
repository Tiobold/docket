import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { NAME } from './name.js';
import { originKey } from './repokey.js';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';

// How agents and people talk to a docket server. Where it is and who you are come from DOCKET_URL and DOCKET_TOKEN, or
// from `docket login`, which saves them in ~/.config/docket/config.json (mode 600).

export const configPath = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), NAME, 'config.json');

// The file holds the person's own token and, under "agents", tokens of agents on this machine (docket login --agent <name>).
// An agent picks its own with DOCKET_AGENT=<name> (docket mcp --as <name> sets it).
function readSaved() {
  try { return JSON.parse(readFileSync(configPath(), 'utf8')); } catch { return {}; }
}

export function loadConfig({ agent = process.env.DOCKET_AGENT || null } = {}) {
  const saved = readSaved();
  const url = process.env.DOCKET_URL || saved.url || null;
  if (process.env.DOCKET_TOKEN) return { url, token: process.env.DOCKET_TOKEN, agent };
  return { url, token: agent ? saved.agents?.[agent]?.token ?? null : saved.token ?? null, agent };
}

export function saveConfig({ url, token, agent = null, expiresAt = null }) {
  const p = configPath();
  const saved = readSaved();
  // Another server's tokens are of no use here.
  const next = saved.url && saved.url.replace(/\/+$/, '') !== url.replace(/\/+$/, '') ? { url } : { ...saved, url };
  if (agent) next.agents = { ...(next.agents ?? {}), [agent]: { token, expiresAt } };
  else Object.assign(next, { token, expiresAt });
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  writeFileSync(p, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return p;
}

/**
 * Sign in through the browser: listen on 127.0.0.1, open the docket page, and trade the code it sends back (with the
 * PKCE verifier only this process knows) for a token. agent: issue a token for that agent instead of the person.
 * open(url) opens the browser; say(text) talks to the person.
 */
export async function browserLogin({ url, agent = null, session = false, paths = null, maxLines = null, days = null, repos = null, open, say = () => {}, timeoutMs = 5 * 60_000 }) {
  const base = url.replace(/\/+$/, '');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('base64url');
  let done;
  const got = new Promise((ok, fail) => { done = { ok, fail }; });
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
    if (u.searchParams.get('state') !== state) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('This sign-in was not started here.'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><meta charset="utf-8"><title>${NAME}</title><body style="font:16px system-ui;margin:3em">Signed in. You can close this tab and go back to the terminal.</body>`);
    done.ok(u.searchParams.get('code'));
  });
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
  const q = new URLSearchParams({ port: String(server.address().port), state, challenge });
  if (agent) q.set('agent', agent);
  if (session) q.set('session', '1');
  if (paths) q.set('paths', paths.join(','));
  if (maxLines) q.set('maxLines', String(maxLines));
  if (days) q.set('days', String(days));
  if (repos?.length) q.set('repos', repos.join(','));
  const link = `${base}/#/cli-auth?${q}`;
  say(`Opening ${base} in your browser to sign in${agent === '*' ? ' and issue a token for this agent session' : agent ? ` and issue a token for ${agent}` : ''}. If nothing opens, go to:\n${link}`);
  try { open(link); } catch { /* the link is printed */ }
  const timer = setTimeout(() => done.fail(new ClientError(0, 'sign-in timed out: run it again')), timeoutMs);
  try {
    const code = await got;
    return await new Client({ url: base, token: null }).call('POST', '/v1/cli-auth/token', { code, verifier });
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections?.();
  }
}

/** Open a link in the person's browser. */
export function openBrowser(link) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [link]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', link]] : ['xdg-open', [link]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

export class ClientError extends Error {
  constructor(status, message, data = null) { super(message); this.status = status; this.data = data; }
}

// What is asked of one repository, as opposed to the server (who am I, my tokens).
const ABOUT_A_REPO = /^\/v1\/(intents|attempts|events|log|queue)(\/|\?|$)/;

export class Client {
  /**
   * repo: the repository to work in, as owner/name, when the server manages several. Left out, it is DOCKET_REPOSITORY,
   * or else worked out the first time the server asks which: from the origin of the clone we are in.
   */
  constructor({ url, token, repo = null, cwd = process.cwd() } = loadConfig()) {
    if (!url) throw new ClientError(0, `no server: run ${NAME} login <url>, or set DOCKET_URL and DOCKET_TOKEN`);
    this.url = url.replace(/\/+$/, '');
    this.token = token;
    this.repo = repo || process.env.DOCKET_REPOSITORY || null;
    this.cwd = cwd;
  }

  /** The server manages several repositories and wants to know which: the one this clone is of. */
  #pick(repos) {
    let here = null;
    try { here = originKey(this.cwd); } catch { /* no git here */ }
    const mine = here && repos.find((r) => r.toLowerCase() === here.toLowerCase());
    if (mine) return mine;
    throw new ClientError(400, `this ${NAME} manages several repositories (${repos.join(', ')})${here ? `, and ${here}, the one you are in, is not one of them` : ''}: run this inside a clone of one, or say which with --repo <owner>/<name> or DOCKET_REPOSITORY`);
  }

  async call(method, path, body) {
    let res;
    const about = ABOUT_A_REPO.test(path);
    try {
      res = await fetch(this.url + (about && this.repo ? `/r/${this.repo}${path}` : path), {
        method,
        // This client works out the repository itself (from the clone it is in), so the server must ask, not assume its default.
        headers: { ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), 'X-Docket-Asks-Repo': '1' },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new ClientError(0, `cannot reach ${this.url}: ${e.cause?.message ?? e.message}`);
    }
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 200) }; }
    if (res.status === 400 && about && !this.repo && Array.isArray(data.repos)) {
      this.repo = this.#pick(data.repos);
      return this.call(method, path, body);
    }
    if (!res.ok) throw new ClientError(res.status, data.error ?? `HTTP ${res.status}`, data);
    return data;
  }

  whoami() { return this.call('GET', '/v1/whoami'); }
  intents(status) { return this.call('GET', `/v1/intents${status ? `?status=${encodeURIComponent(status)}` : ''}`).then((r) => r.intents); }
  intent(id) { return this.call('GET', `/v1/intents/${id}`); }
  file(body) { return this.call('POST', '/v1/intents', body); }
  start(intentId, { model } = {}) { return this.call('POST', `/v1/intents/${intentId}/attempts`, { model }); }
  attempt(id) { return this.call('GET', `/v1/attempts/${id}`); }
  submit(id, { notes } = {}) { return this.call('POST', `/v1/attempts/${id}/submit`, { notes }); }
  /** Approve as yourself; an agent granted approve-for passes { onBehalfOf, headSha } to carry a person's approval. */
  approve(id, { onBehalfOf, headSha } = {}) { return this.call('POST', `/v1/attempts/${id}/approve`, { ...(onBehalfOf ? { onBehalfOf } : {}), ...(headSha ? { headSha } : {}) }); }
  reject(id, { reason } = {}) { return this.call('POST', `/v1/attempts/${id}/reject`, { reason }); }
  /** An attempt or an intent: the server works out which. */
  async abandon(id, { reason } = {}) {
    try { return await this.call('POST', `/v1/attempts/${id}/abandon`, { reason }); } catch (e) {
      if (e.status !== 404) throw e;
      return this.call('POST', `/v1/intents/${id}/abandon`, { reason });
    }
  }
  revert(intentId) { return this.call('POST', `/v1/intents/${intentId}/revert`, {}); }
  events({ after, wait = 0, intent, attempt } = {}) {
    const q = new URLSearchParams();
    if (after !== undefined) q.set('after', String(after));
    if (wait) q.set('wait', String(wait));
    if (intent) q.set('intent', intent);
    if (attempt) q.set('attempt', attempt);
    return this.call('GET', `/v1/events?${q}`);
  }
  log(limit = 50) { return this.call('GET', `/v1/log?limit=${limit}`).then((r) => r.log); }
  queue() { return this.call('GET', '/v1/queue'); }

  /**
   * Wait until an attempt reaches a state where someone has to act (or it is over), up to timeoutSec. Returns the attempt.
   * Settled means: not queued or verifying.
   */
  async waitFor(attemptId, { timeoutSec = 600 } = {}) {
    const deadline = Date.now() + timeoutSec * 1000;
    let { seq } = await this.events({ after: Number.MAX_SAFE_INTEGER });
    for (;;) {
      const a = await this.attempt(attemptId);
      if (!['queued', 'verifying', 'landing'].includes(a.status)) return a;
      const left = Math.ceil((deadline - Date.now()) / 1000);
      if (left <= 0) return a;
      const r = await this.events({ after: seq, wait: Math.min(left, 55), attempt: attemptId });
      seq = Math.max(seq, ...r.events.map((e) => e.seq));
    }
  }
}
