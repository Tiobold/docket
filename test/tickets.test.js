import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setup } from './helpers.js';
import { ticketHookFromEnv, sign } from '../src/tickets.js';

const SECRET = 'x'.repeat(40);

/** A stand-in for the service that writes specs: records what it was sent and answers as told. */
async function hookServer(answer = () => ({ status: 200, body: { message: 'Picked up.', url: 'https://example.com/thread/1' } })) {
  const got = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    got.push({ headers: req.headers, body });
    const a = answer(JSON.parse(body));
    res.writeHead(a.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(a.body));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${server.address().port}/hook`, got, stop: () => new Promise((ok) => server.close(ok)) };
}
const hookOf = (url) => ticketHookFromEnv({ DOCKET_TICKET_HOOK_URL: url, DOCKET_TICKET_HOOK_SECRET: SECRET, DOCKET_TICKET_URL: 'https://jira.example.com/browse/{key}' });
const req = (t, who, method, body) => fetch(`${t.server.url}/v1/tickets`, { method, headers: { Authorization: `Bearer ${t.tokens[who]}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

test('tickets: the settings are checked at start', () => {
  assert.equal(ticketHookFromEnv({}), null);
  assert.throws(() => ticketHookFromEnv({ DOCKET_TICKET_HOOK_SECRET: SECRET }), /HOOK_URL is not/);
  assert.throws(() => ticketHookFromEnv({ DOCKET_TICKET_HOOK_URL: 'http://example.com/x', DOCKET_TICKET_HOOK_SECRET: SECRET }), /must be https/);
  assert.throws(() => ticketHookFromEnv({ DOCKET_TICKET_HOOK_URL: 'https://example.com/x', DOCKET_TICKET_HOOK_SECRET: 'short' }), /at least 32/);
  assert.throws(() => ticketHookFromEnv({ DOCKET_TICKET_HOOK_URL: 'https://example.com/x', DOCKET_TICKET_HOOK_SECRET: SECRET, DOCKET_TICKET_URL: 'https://x/browse' }), /\{key\}/);
});

test('tickets: with no hook the page is told so and the endpoint is not there', async () => {
  const t = await setup({ server: { ticketHook: null } });
  try {
    const me = await (await fetch(`${t.server.url}/v1/whoami`, { headers: { Authorization: `Bearer ${t.tokens.ana}` } })).json();
    assert.equal(me.tickets, null);
    assert.equal((await req(t, 'ana', 'POST', { ticket: 'ABC-1' })).status, 404);
  } finally { await t.done(); }
});

test('tickets: a person starts a ticket; the hook gets a signed request; the request is listed', async () => {
  const hook = await hookServer();
  const t = await setup({ server: { ticketHook: hookOf(hook.url) } });
  try {
    const me = await (await fetch(`${t.server.url}/v1/whoami`, { headers: { Authorization: `Bearer ${t.tokens.ana}` } })).json();
    assert.equal(me.tickets.pattern, '^[A-Z][A-Z0-9]+-\\d+$');
    assert.equal((await req(t, 'bot', 'POST', { ticket: 'ABC-12' })).status, 403, 'agents cannot');
    assert.equal((await req(t, 'ana', 'POST', { ticket: 'not a ticket' })).status, 400);
    assert.equal((await req(t, 'ana', 'POST', { ticket: 'ABC-12', repo: 'someone/else' })).status, 403);
    assert.equal(hook.got.length, 0, 'nothing reached the hook yet');

    const r = await req(t, 'ana', 'POST', { ticket: 'abc-12' });
    assert.equal(r.status, 201);
    const made = await r.json();
    assert.equal(made.ticket, 'ABC-12');
    assert.equal(made.message, 'Picked up.');
    assert.equal(made.link, 'https://jira.example.com/browse/ABC-12');
    const sent = hook.got[0];
    const body = JSON.parse(sent.body);
    assert.equal(body.ticket, 'ABC-12');
    assert.equal(body.repo, made.repo);
    assert.equal(body.requestedBy.name, 'ana');
    assert.equal(sent.headers['x-docket-signature'], sign(SECRET, sent.headers['x-docket-timestamp'], sent.body));

    assert.equal((await req(t, 'ana', 'POST', { ticket: 'ABC-12' })).status, 409, 'a double click starts it once');
    assert.equal(hook.got.length, 1);
    const { tickets } = await (await req(t, 'ana', 'GET')).json();
    assert.deepEqual(tickets.map((x) => [x.ticket, x.by]), [['ABC-12', 'ana']]);
  } finally { await t.done(); await hook.stop(); }
});

test('tickets: what the hook refuses is said and nothing is recorded; a javascript: link is dropped', async () => {
  let n = 0;
  const hook = await hookServer(() => (n++ === 0 ? { status: 409, body: { error: 'ABC-7 already has a spec in progress.' } } : { status: 200, body: { url: 'javascript:alert(1)' } }));
  const t = await setup({ server: { ticketHook: hookOf(hook.url) } });
  try {
    const r = await req(t, 'ana', 'POST', { ticket: 'ABC-7' });
    assert.equal(r.status, 422);
    assert.equal((await r.json()).error, 'ABC-7 already has a spec in progress.');
    assert.deepEqual((await (await req(t, 'ana', 'GET')).json()).tickets, []);
    assert.equal((await (await req(t, 'ana', 'POST', { ticket: 'ABC-7' })).json()).url, null);
  } finally { await t.done(); await hook.stop(); }

  const down = await setup({ server: { ticketHook: hookOf('http://127.0.0.1:9/hook') } });
  try { assert.equal((await req(down, 'ana', 'POST', { ticket: 'ABC-8' })).status, 502); } finally { await down.done(); }
});
