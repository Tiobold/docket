import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setup } from './helpers.js';
import { startServer } from '../src/server.js';
import { addToken, removeToken } from '../src/auth.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const post = (url, body, headers = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('web: the page is served with a strict CSP', async () => {
  const t = await setup();
  try {
    const r = await fetch(t.server.url + '/');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-security-policy'), /default-src 'none'; script-src 'self'/);
    assert.match(await r.text(), /<script src="\/app.js" defer>/);
    assert.equal((await fetch(t.server.url + '/app.js')).status, 200);
    assert.equal((await fetch(t.server.url + '/../package.json')).status, 404);
  } finally { await t.done(); }
});

test('web: people sign in with a token and get a session cookie; agents cannot; cross-site writes are refused', async () => {
  const t = await setup();
  try {
    const origin = t.server.url;
    const host = new URL(origin).host;
    assert.equal((await post(`${origin}/v1/session`, { token: t.tokens.ana })).status, 403, 'no Origin: refused');
    assert.equal((await post(`${origin}/v1/session`, { token: t.tokens.bot }, { Origin: origin })).status, 403, 'agents use the API');
    assert.equal((await post(`${origin}/v1/session`, { token: 'dk_nope' }, { Origin: origin })).status, 401);
    const r = await post(`${origin}/v1/session`, { token: t.tokens.ana }, { Origin: origin });
    assert.equal(r.status, 200);
    const cookie = r.headers.get('set-cookie');
    assert.match(cookie, /^docket_session=[\w-]{20,}; Path=\/; HttpOnly; SameSite=Strict/);
    assert.doesNotMatch(cookie, /dk_/, 'the cookie is not the token');
    const jar = { Cookie: cookie.split(';')[0] };
    assert.equal((await (await fetch(`${origin}/v1/whoami`, { headers: jar })).json()).name, 'ana');

    // A change with the cookie must come from the page.
    const i = await t.as('bot').file({ title: 'For review' });
    const a = await t.as('bot').start(i.id);
    t.work(a, { 'secure/keys.txt': 'web\n' });
    await t.as('bot').submit(a.id);
    await t.server.drain();
    const q = await (await fetch(`${origin}/v1/queue`, { headers: jar })).json();
    assert.equal(q.waiting[0].title, 'For review', 'the inbox gets titles and the reason');
    assert.deepEqual(q.waiting[0].because, ['secure/keys.txt']);
    assert.equal((await post(`${origin}/v1/attempts/${a.id}/approve`, {}, { ...jar, Origin: 'https://evil.example' })).status, 403);
    assert.equal((await post(`${origin}/v1/attempts/${a.id}/approve`, {}, jar)).status, 403, 'no Origin either');
    assert.equal((await post(`${origin}/v1/attempts/${a.id}/approve`, {}, { ...jar, Origin: origin })).status, 200);
    assert.ok(host);

    // The review data the page shows.
    const diff = await (await fetch(`${origin}/v1/attempts/${a.id}/diff`, { headers: jar })).json();
    assert.match(diff.stat, /secure\/keys\.txt/);
    assert.match(diff.patch, /\+web/);
    const log = await (await fetch(`${origin}/v1/log?limit=5`, { headers: jar })).json();
    assert.ok(log.log.every((e) => typeof e.text === 'string'));

    // Removing the token ends the session; signing out ends it too.
    removeToken(t.dataDir, 'ana');
    assert.equal((await fetch(`${origin}/v1/whoami`, { headers: jar })).status, 401);
    const tok = addToken(t.dataDir, { name: 'ana', kind: 'human' }).token;
    const r2 = await post(`${origin}/v1/session`, { token: tok }, { Origin: origin });
    const jar2 = { Cookie: r2.headers.get('set-cookie').split(';')[0] };
    await post(`${origin}/v1/session/end`, {}, { ...jar2, Origin: origin });
    assert.equal((await fetch(`${origin}/v1/whoami`, { headers: jar2 })).status, 401);
  } finally { await t.done(); }
});

test('web: sign-in attempts are rate limited', async () => {
  const t = await setup();
  try {
    let last;
    for (let k = 0; k < 11; k++) last = await post(`${t.server.url}/v1/session`, { token: 'dk_wrong' }, { Origin: t.server.url });
    assert.equal(last.status, 429);
  } finally { await t.done(); }
});

test('slack: a person is told when something needs them, with a link to the review page', async () => {
  const got = [];
  const hook = createServer(async (req, res) => { let b = ''; for await (const c of req) b += c; got.push(JSON.parse(b).text); res.end('ok'); });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  const t = await setup();
  // A second server on the same repository, with Slack on (setup's server has none).
  const dataDir = mkdtempSync(join(tmpdir(), 'docket-slack-'));
  const s = await startServer({ dataDir, url: t.remote, port: 0, everyMs: 3600_000, publicUrl: 'https://docket.example.com', slackWebhook: `http://127.0.0.1:${hook.address().port}/hook` });
  try {
    await t.server.stop();
    const bot = addToken(dataDir, { name: 'bot', kind: 'agent' }).token;
    const ana = addToken(dataDir, { name: 'ana', kind: 'human' }).token;
    const { Client } = await import('../src/client.js');
    const c = new Client({ url: s.url, token: bot });
    const i = await c.file({ title: 'Rotate <the> keys & more' });
    const a = await c.start(i.id);
    t.work(a, { 'secure/keys.txt': 'slack\n' });
    await c.submit(a.id);
    await s.drain();
    await new Client({ url: s.url, token: ana }).approve(a.id);
    await s.drain();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(got.length, 2, got.join('\n'));
    assert.match(got[0], /:raised_hand: \*Rotate &lt;the&gt; keys &amp; more\* needs a person/);
    assert.match(got[0], new RegExp(`<https://docket\\.example\\.com/#/attempt/${a.id}\\|Review it>`));
    assert.match(got[1], /:white_check_mark: .* merged into main by bot, approved by ana/);
  } finally { await s.stop(); hook.close(); await t.done().catch(() => {}); }
});

test('an idle connection stays open longer than a proxy keeps it, so a proxy never reuses one docket has closed', async () => {
  const { request, Agent } = await import('node:http');
  const { keepAliveFromEnv } = await import('../src/server.js');
  assert.equal(keepAliveFromEnv({}), 125);
  assert.equal(keepAliveFromEnv({ DOCKET_KEEP_ALIVE_SECONDS: '300' }), 300);
  for (const bad of ['0', '-5', '1.5', 'soon', '3601']) {
    assert.throws(() => keepAliveFromEnv({ DOCKET_KEEP_ALIVE_SECONDS: bad }), /DOCKET_KEEP_ALIVE_SECONDS/);
  }

  // Whether the server has closed the connection it answered on after waitMs idle.
  const closedAfter = async (url, waitMs) => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    let socket;
    await new Promise((ok, fail) => {
      const req = request(`${url}/healthz`, { agent }, (res) => { res.resume(); res.on('end', ok); });
      req.on('socket', (s) => { socket = s; });
      req.on('error', fail);
      req.end();
    });
    let closed = false;
    socket.once('close', () => { closed = true; });
    await new Promise((r) => setTimeout(r, waitMs));
    agent.destroy();
    return closed;
  };

  const t = await setup();
  try {
    assert.equal(await closedAfter(t.server.url, 5500), false, "open past Node's default of 5 seconds");
  } finally { await t.server.stop(); await t.done().catch(() => {}); }

  const short = await setup({ server: { keepAliveSeconds: 1 } });
  try {
    assert.equal(await closedAfter(short.server.url, 2500), true, 'DOCKET_KEEP_ALIVE_SECONDS shortens it');
  } finally { await short.server.stop(); await short.done().catch(() => {}); }
});
