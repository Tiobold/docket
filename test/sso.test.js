import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fakeIdp } from './fake-idp.js';
import { setup } from './helpers.js';
import { issueToken, identify, listTokens } from '../src/auth.js';
import { browserLogin, saveConfig, loadConfig } from '../src/client.js';
import { serveMcp } from '../src/mcp.js';
import { PassThrough } from 'node:stream';

const oidcFor = (idp, extra = {}) => ({ issuer: idp.url, clientId: 'docket-app', clientSecret: 's3cret', allow: ['@ef.com'], owners: ['role:docket.owner'], label: 'Microsoft', ...extra });

/** A browser: follows redirects by hand, keeps cookies, stops at the docket page or at 127.0.0.1 callbacks. */
async function browse(start, jar = new Map()) {
  let url = start;
  for (let i = 0; i < 10; i++) {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const r = await fetch(url, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
    for (const c of r.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const [k, v] = kv.split('=');
      if (/Max-Age=0/.test(c)) jar.delete(k); else jar.set(k, v);
    }
    if (r.status !== 302) return { url, status: r.status, jar };
    url = new URL(r.headers.get('location'), url).toString();
    if (new URL(url).pathname === '/' && new URL(url).hash) return { url, status: 302, jar };
  }
  throw new Error('redirect loop');
}

async function withSso(fn, extra) {
  const idp = await fakeIdp();
  const t = await setup({ server: { oidc: oidcFor(idp, extra) } });
  try { await fn(t, idp); } finally { await t.done(); await idp.stop(); }
}

test('sso: a person signs in with the provider and gets a session; the page learns how to sign in', () => withSso(async (t, idp) => {
  const m = await (await fetch(`${t.server.url}/v1/auth-methods`)).json();
  assert.deepEqual(m.sso, { label: 'Microsoft', url: '/auth/login' });
  const b = await browse(`${t.server.url}/auth/login?next=/tokens`);
  assert.equal(b.url, `${t.server.url}/#/tokens`, 'back where they started');
  assert.ok(b.jar.get('docket_session'));
  assert.ok(!b.jar.has('docket_oidc'), 'the state cookie is spent');
  const me = await (await fetch(`${t.server.url}/v1/whoami`, { headers: { Cookie: `docket_session=${b.jar.get('docket_session')}` } })).json();
  assert.equal(me.name, 'ana');
  assert.equal(me.kind, 'human');
  assert.equal(me.owner, false);
  assert.equal(me.email, 'ana@ef.com');

  idp.user = { email: 'claudio@ef.com', name: 'Claudio', roles: ['docket.owner'] };
  const o = await browse(`${t.server.url}/auth/login`);
  const owner = await (await fetch(`${t.server.url}/v1/whoami`, { headers: { Cookie: `docket_session=${o.jar.get('docket_session')}` } })).json();
  assert.equal(owner.owner, true, 'an app role makes an owner');

  // An open redirect is not on offer.
  const evil = await browse(`${t.server.url}/auth/login?next=//evil.example`);
  assert.equal(evil.url, `${t.server.url}/#/`);
}));

test('sso: forged, replayed or foreign ID tokens, strangers and stolen state are refused', () => withSso(async (t, idp) => {
  for (const bad of ['aud', 'nonce', 'exp', 'iss', 'sig']) {
    idp.tamper = bad;
    const b = await browse(`${t.server.url}/auth/login`);
    assert.match(b.url, /#\/signin-failed\//, `${bad} is refused`);
    assert.ok(!b.jar.has('docket_session'), `${bad}: no session`);
  }
  idp.user = { email: 'mallory@gmail.com', name: 'M' };
  const s = await browse(`${t.server.url}/auth/login`);
  assert.match(decodeURIComponent(s.url), /mallory@gmail.com may not use this docket/);
  assert.ok(!s.jar.has('docket_session'));

  // The provider's answer arriving in another browser (no state cookie) does not sign that browser in.
  idp.user = { email: 'ana@ef.com', name: 'Ana' };
  const r = await fetch(`${t.server.url}/auth/login`, { redirect: 'manual' });
  const at = await fetch(r.headers.get('location'), { redirect: 'manual' });
  const other = await browse(at.headers.get('location'));
  assert.match(other.url, /signin-failed/);
}));

test('sso: names come from the email, never collide with agents, and stay put', () => withSso(async (t, idp) => {
  idp.user = { email: 'bot@ef.com', name: 'A person called bot' };
  const b = await browse(`${t.server.url}/auth/login`);
  const me = await (await fetch(`${t.server.url}/v1/whoami`, { headers: { Cookie: `docket_session=${b.jar.get('docket_session')}` } })).json();
  assert.equal(me.name, 'bot-2', 'bot is an agent');
  const again = await browse(`${t.server.url}/auth/login`);
  assert.equal((await (await fetch(`${t.server.url}/v1/whoami`, { headers: { Cookie: `docket_session=${again.jar.get('docket_session')}` } })).json()).name, 'bot-2');
}));

const session = async (t) => {
  const b = await browse(`${t.server.url}/auth/login`);
  const jar = { Cookie: `docket_session=${b.jar.get('docket_session')}`, Origin: t.server.url, 'Content-Type': 'application/json' };
  return (method, path, body) => fetch(t.server.url + path, { method, headers: jar, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
};

test('tokens: a person issues an agent token for a remote agent, it works, it is logged, and they can revoke it', () => withSso(async (t) => {
  const api = await session(t);
  const tk = await api('POST', '/v1/tokens', { name: 'cloudbot', paths: 'docs/**', days: 7 });
  assert.equal(tk.status, 201);
  assert.match(tk.token, /^dk_/);
  assert.equal(tk.issuedBy, 'ana');
  const who = identify(t.dataDir, tk.token);
  assert.deepEqual([who.name, who.kind, who.paths], ['cloudbot', 'agent', ['docs/**']]);
  assert.equal((await api('POST', '/v1/tokens', { name: 'bot' })).status, 400, 'bot belongs to the server admin');
  assert.equal((await api('POST', '/v1/tokens', { name: 'ana' })).status, 400, 'not your own name');
  assert.equal((await api('POST', '/v1/tokens', { name: 'x', days: 1000 })).status, 400);
  const list = await api('GET', '/v1/tokens');
  assert.deepEqual(list.tokens.map((x) => x.name).sort(), ['ana', 'cloudbot'], 'a person sees what they issued, and their own');
  assert.ok(list.tokens.every((x) => !x.hash));
  const log = await api('GET', '/v1/log?limit=5');
  assert.match(log.log.map((e) => e.text).join('\n'), /ana issued an agent token for cloudbot \(paths docs\/\*\*\)/);
  // Agents cannot hand out tokens.
  const asBot = await fetch(`${t.server.url}/v1/tokens`, { method: 'POST', headers: { Authorization: `Bearer ${t.tokens.bot}`, 'Content-Type': 'application/json' }, body: '{"name":"evil"}' });
  assert.equal(asBot.status, 403);
  assert.equal((await api('POST', `/v1/tokens/${tk.id}/revoke`, {})).status, 200);
  assert.equal(identify(t.dataDir, tk.token), null);
  assert.match((await api('GET', '/v1/log?limit=5')).log.map((e) => e.text).join('\n'), /ana revoked cloudbot's token/);
}));

test('tokens: expired tokens stop working', async () => {
  const t = await setup();
  try {
    const tk = issueToken(t.dataDir, { name: 'shortlived', kind: 'agent', days: 1, issuedBy: 'ana', now: Date.now() - 2 * 86_400_000 });
    assert.equal(identify(t.dataDir, tk.token), null);
    const r = await fetch(`${t.server.url}/v1/whoami`, { headers: { Authorization: `Bearer ${tk.token}` } });
    assert.equal(r.status, 401);
  } finally { await t.done(); }
});

/** What the page does at #/cli-auth?..., with a signed-in session: post the request and follow the redirect. */
const pageApproves = (api) => async (link) => {
  const q = Object.fromEntries(new URLSearchParams(link.split('#/cli-auth?')[1]));
  const r = await api('POST', '/v1/cli-auth', q);
  assert.equal(r.status, 200, r.error);
  assert.match(r.redirect, /^http:\/\/127\.0\.0\.1:\d+\/callback\?code=/);
  await fetch(r.redirect);
};

test('cli: docket login signs a person in through the browser and saves a token of their own', () => withSso(async (t) => {
  const api = await session(t);
  const got = await browserLogin({ url: t.server.url, open: pageApproves(api) });
  assert.equal(got.name, 'ana');
  assert.equal(got.kind, 'human');
  assert.ok(got.expiresAt > Date.now() + 80 * 86_400_000, 'about 90 days');
  assert.equal(identify(t.dataDir, got.token).name, 'ana');
}));

test('cli: a code is useless without the verifier, and only once', () => withSso(async (t) => {
  const api = await session(t);
  const challenge = createHash('sha256').update('the-real-verifier-the-real-verifier-0000000').digest('base64url');
  const r = await api('POST', '/v1/cli-auth', { port: 40000, state: 'abcdefghijklmnopqrst', challenge });
  const code = new URL(r.redirect).searchParams.get('code');
  const trade = (verifier) => fetch(`${t.server.url}/v1/cli-auth/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, verifier }) });
  assert.equal((await trade('stolen-guess')).status, 400);
  assert.equal((await trade('the-real-verifier-the-real-verifier-0000000')).status, 400, 'a wrong try spends the code');
  // And the page will not send a code anywhere but this machine, nor without a session from the page.
  assert.equal((await api('POST', '/v1/cli-auth', { port: 80, state: 'abcdefghijklmnopqrst', challenge })).status, 400);
  const bearer = await fetch(`${t.server.url}/v1/cli-auth`, { method: 'POST', headers: { Authorization: `Bearer ${t.tokens.ana}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ port: 40000, state: 'abcdefghijklmnopqrst', challenge }) });
  assert.equal(bearer.status, 403);
}));

test('cli: an agent on this machine gets its own token when its person signs in, and the MCP server asks for one by itself', () => withSso(async (t) => {
  const api = await session(t);
  const got = await browserLogin({ url: t.server.url, agent: 'laptop-claude', paths: ['docs/**'], open: pageApproves(api) });
  assert.deepEqual([got.name, got.kind], ['laptop-claude', 'agent']);
  assert.equal(listTokens(t.dataDir).find((x) => x.name === 'laptop-claude').issuedBy, 'ana');

  // The MCP server: no token for this agent yet, so the first tool call signs in, then carries on.
  const home = (await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'docket-cfg-'));
  const was = { x: process.env.XDG_CONFIG_HOME, t: process.env.DOCKET_TOKEN, u: process.env.DOCKET_URL };
  process.env.XDG_CONFIG_HOME = home;
  delete process.env.DOCKET_TOKEN;
  delete process.env.DOCKET_URL;
  try {
    saveConfig({ url: t.server.url, token: t.tokens.ana });
    let opened = 0;
    const input = new PassThrough();
    const output = new PassThrough();
    const lines = [];
    output.on('data', (d) => lines.push(...String(d).split('\n').filter(Boolean)));
    const done = serveMcp({ version: 'test', input, output, agent: 'mcp-claude', open: (link) => { opened++; pageApproves(api)(link); }, say: () => {} });
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'docket_whoami', arguments: {} } }) + '\n');
    input.end();
    await done;
    const reply = JSON.parse(lines.find((l) => JSON.parse(l).id === 1));
    assert.ok(!reply.result.isError, reply.result.content[0].text);
    assert.equal(JSON.parse(reply.result.content[0].text).name, 'mcp-claude');
    assert.equal(opened, 1);
    assert.equal(loadConfig({ agent: 'mcp-claude' }).token !== null, true, 'saved for next time');
    assert.equal(loadConfig().token, t.tokens.ana, 'the person keeps their own token');

    // No --as: every session is its own agent, signed in through the person's SSO, with a token for the day.
    const names = [];
    for (let n = 0; n < 2; n++) {
      const i2 = new PassThrough();
      const o2 = new PassThrough();
      const l2 = [];
      o2.on('data', (d) => l2.push(...String(d).split('\n').filter(Boolean)));
      const d2 = serveMcp({ version: 'test', input: i2, output: o2, agent: null, paths: ['docs/**'], open: (link) => pageApproves(api)(link), say: () => {} });
      i2.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'docket_whoami', arguments: {} } }) + '\n');
      i2.end();
      await d2;
      const me = JSON.parse(JSON.parse(l2.find((l) => JSON.parse(l).id === 1)).result.content[0].text);
      assert.match(me.name, /^docket-ana-agent-[0-9a-f]{4}$/);
      assert.equal(me.kind, 'agent', 'never the person');
      assert.deepEqual(me.paths, ['docs/**']);
      names.push(me.name);
    }
    assert.notEqual(names[0], names[1], 'one token per session');
    const session = listTokens(t.dataDir).find((x) => x.name === names[0]);
    assert.ok(session.expiresAt - session.createdAt <= 86_400_000);
    assert.equal(session.label, 'agent session');
  } finally {
    for (const [k, v] of [['XDG_CONFIG_HOME', was.x], ['DOCKET_TOKEN', was.t], ['DOCKET_URL', was.u]]) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}));
