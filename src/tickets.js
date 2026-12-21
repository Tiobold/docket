import { createHmac } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DocketError } from './engine.js';

// Starting work from a ticket. Docket knows nothing about ticket systems or about what writes a spec: when a person
// names a ticket on the page, it tells one configured service (the hook), signed, and shows what that service answered.
// The service does the rest, and files the intent here when it has one. Requests are kept so the page can show what
// was asked for and is not an intent yet.
//
//   DOCKET_TICKET_HOOK_URL     where to POST { ticket, repo, requestedBy: { name, email }, docket }
//   DOCKET_TICKET_HOOK_SECRET  signs each request: x-docket-signature: sha256=HMAC(secret, "<timestamp>.<body>")
//   DOCKET_TICKET_PATTERN      what a ticket key looks like (default: a Jira key, ABC-123)
//   DOCKET_TICKET_URL          a link for a ticket, {key} replaced (https://example.atlassian.net/browse/{key})

const KEEP = 200;
const TIMEOUT_MS = 15_000;

export function ticketHookFromEnv(env = process.env) {
  const url = env.DOCKET_TICKET_HOOK_URL;
  if (!url) {
    if (env.DOCKET_TICKET_HOOK_SECRET) throw new Error('DOCKET_TICKET_HOOK_SECRET is set but DOCKET_TICKET_HOOK_URL is not');
    return null;
  }
  let u;
  try { u = new URL(url); } catch { throw new Error('DOCKET_TICKET_HOOK_URL is not a URL'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error('DOCKET_TICKET_HOOK_URL must be https');
  const secret = env.DOCKET_TICKET_HOOK_SECRET ?? '';
  if (secret.length < 32) throw new Error('DOCKET_TICKET_HOOK_SECRET must be at least 32 characters: the hook trusts whoever holds it');
  let pattern;
  try { pattern = new RegExp(env.DOCKET_TICKET_PATTERN ?? '^[A-Z][A-Z0-9]+-\\d+$'); } catch { throw new Error('DOCKET_TICKET_PATTERN is not a regular expression'); }
  const link = env.DOCKET_TICKET_URL ?? null;
  if (link && !/^https:\/\/[^\s]*\{key\}/.test(link)) throw new Error('DOCKET_TICKET_URL must be an https URL with {key} in it');
  return { url, secret, pattern, link };
}

export const sign = (secret, timestamp, body) => `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;

export function makeTickets({ dataDir, hook, publicUrl, now = () => Date.now(), log = () => {}, fetch: call = fetch }) {
  const file = join(dataDir, 'tickets.json');
  const read = () => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return []; } };
  const write = (list) => { writeFileSync(`${file}.tmp`, JSON.stringify(list.slice(-KEEP), null, 2) + '\n', { mode: 0o600 }); renameSync(`${file}.tmp`, file); };
  const linkOf = (key) => (hook.link ? hook.link.replace('{key}', encodeURIComponent(key)) : null);

  /** What the page needs to offer the form. */
  const view = () => (hook ? { pattern: hook.pattern.source, link: hook.link } : null);

  /** Requests, newest first, for the repositories the caller may see. */
  const list = (mayUse) => read().filter((t) => mayUse(t.repo)).reverse();

  /** Tell the hook a person wants work started on a ticket in a repository. */
  async function start({ ticket, repo, by }) {
    const key = String(ticket ?? '').trim().toUpperCase();
    if (!hook.pattern.test(key)) throw new DocketError(400, `"${key.slice(0, 40)}" does not look like a ticket (${hook.pattern.source})`);
    const open = read().find((t) => t.ticket === key && t.repo === repo && now() - Date.parse(t.at) < 60_000);
    if (open) throw new DocketError(409, `${key} was just started in ${repo} by ${open.by}`);
    const body = JSON.stringify({ ticket: key, repo, requestedBy: { name: by.name, email: by.email ?? null }, docket: publicUrl });
    const timestamp = String(Math.floor(now() / 1000));
    let answer, data = {};
    try {
      answer = await call(hook.url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'content-type': 'application/json', 'x-docket-timestamp': timestamp, 'x-docket-signature': sign(hook.secret, timestamp, body) },
        body,
      });
      data = await answer.json().catch(() => ({}));
    } catch (e) {
      log(`ticket hook: ${key} in ${repo}: ${e.message}`);
      throw new DocketError(502, `the ticket service did not answer (${e.name === 'TimeoutError' ? 'timed out' : e.message}): nothing was started`);
    }
    const said = (x) => (typeof x === 'string' ? x.slice(0, 500) : null);
    if (!answer.ok) {
      log(`ticket hook: ${key} in ${repo}: answered ${answer.status}`);
      throw new DocketError(answer.status >= 400 && answer.status < 500 ? 422 : 502, said(data.error) ?? `the ticket service answered ${answer.status}: nothing was started`);
    }
    const url = said(data.url);
    const entry = { ticket: key, repo, by: by.name, at: new Date(now()).toISOString(), message: said(data.message), url: url && /^https:\/\//.test(url) ? url : null, link: linkOf(key) };
    write([...read(), entry]);
    log(`${by.name} started ${key} in ${repo}`);
    return entry;
  }

  return { view, list, start };
}
