import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { NAME } from './name.js';

// How agents and people talk to a docket server. Where it is and who you are come from DOCKET_URL and DOCKET_TOKEN, or
// from `docket login`, which saves them in ~/.config/docket/config.json (mode 600).

export const configPath = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), NAME, 'config.json');

export function loadConfig() {
  let saved = {};
  try { saved = JSON.parse(readFileSync(configPath(), 'utf8')); } catch { /* none yet */ }
  return { url: process.env.DOCKET_URL || saved.url || null, token: process.env.DOCKET_TOKEN || saved.token || null };
}

export function saveConfig({ url, token }) {
  const p = configPath();
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  writeFileSync(p, JSON.stringify({ url, token }, null, 2) + '\n', { mode: 0o600 });
  return p;
}

export class ClientError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export class Client {
  constructor({ url, token } = loadConfig()) {
    if (!url) throw new ClientError(0, `no server: run ${NAME} login <url> <token>, or set DOCKET_URL and DOCKET_TOKEN`);
    this.url = url.replace(/\/+$/, '');
    this.token = token;
  }

  async call(method, path, body) {
    let res;
    try {
      res = await fetch(this.url + path, {
        method,
        headers: { ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new ClientError(0, `cannot reach ${this.url}: ${e.cause?.message ?? e.message}`);
    }
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 200) }; }
    if (!res.ok) throw new ClientError(res.status, data.error ?? `HTTP ${res.status}`);
    return data;
  }

  whoami() { return this.call('GET', '/v1/whoami'); }
  intents(status) { return this.call('GET', `/v1/intents${status ? `?status=${encodeURIComponent(status)}` : ''}`).then((r) => r.intents); }
  intent(id) { return this.call('GET', `/v1/intents/${id}`); }
  file(body) { return this.call('POST', '/v1/intents', body); }
  start(intentId, { model } = {}) { return this.call('POST', `/v1/intents/${intentId}/attempts`, { model }); }
  attempt(id) { return this.call('GET', `/v1/attempts/${id}`); }
  submit(id, { notes } = {}) { return this.call('POST', `/v1/attempts/${id}/submit`, { notes }); }
  approve(id) { return this.call('POST', `/v1/attempts/${id}/approve`, {}); }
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
