import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup } from './helpers.js';
import { appJwt, appConfigFromEnv, appIdentity, githubApp, parsePermissions, DEFAULT_PERMISSIONS } from '../src/ghapp.js';

// A fake GitHub that checks the App's JWT against its public key and hands out installation tokens. The tokens contain
// SUPERSECRET, so the sandbox check in helpers.js fails if one ever reaches a check.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyDir = mkdtempSync(join(tmpdir(), 'docket-app-'));
const keyFile = join(keyDir, 'app.pem');
writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });

const gh = { minted: [], installed: true, identity: true, expiresInMs: 3600_000 };
let server;
const saved = {};
before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET' && req.url === '/users/my-app%5Bbot%5D') return gh.identity ? json(200, { id: 99, login: 'my-app[bot]' }) : json(404, { message: 'Not Found' });
    const [head, payload, sig] = (req.headers.authorization ?? '').replace(/^Bearer /, '').split('.');
    const ok = sig && verify('sha256', Buffer.from(`${head}.${payload}`), publicKey, Buffer.from(sig, 'base64url'));
    const claims = ok ? JSON.parse(Buffer.from(payload, 'base64url')) : null;
    if (!ok || claims.iss !== '12345' || claims.exp - claims.iat > 600) return json(401, { message: 'A JSON web token could not be decoded' });
    if (req.method === 'GET' && req.url === '/app') return json(200, { slug: 'my-app' });
    if (req.method === 'GET' && req.url === '/repos/o/r/installation') return gh.installed ? json(200, { id: 77 }) : json(404, { message: 'Not Found' });
    if (req.method === 'POST' && req.url === '/app/installations/77/access_tokens') {
      const b = JSON.parse(body);
      const token = `ghs_SUPERSECRET_${gh.minted.length + 1}`;
      gh.minted.push({ token, ...b });
      return json(201, { token, expires_at: new Date(Date.now() + gh.expiresInMs).toISOString() });
    }
    return json(404, { message: 'not found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  for (const k of ['DOCKET_GITHUB_API', 'DOCKET_GITHUB_REPO', 'DOCKET_GIT_TOKEN']) saved[k] = process.env[k];
  process.env.DOCKET_GITHUB_API = `http://127.0.0.1:${server.address().port}`;
  process.env.DOCKET_GITHUB_REPO = 'o/r';
});
after(() => {
  server.close();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

test('the JWT is RS256, issued in the past against clock drift, and short-lived', () => {
  const jwt = appJwt({ appId: 12345, key: privateKey, now: 1_700_000_000_000 });
  const [head, payload, sig] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(head, 'base64url')), { alg: 'RS256', typ: 'JWT' });
  assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url')), { iat: 1_699_999_940, exp: 1_700_000_540, iss: '12345' });
  assert.ok(verify('sha256', Buffer.from(`${head}.${payload}`), publicKey, Buffer.from(sig, 'base64url')));
});

test('permissions default to the least the server needs, and can be narrowed', () => {
  assert.deepEqual(parsePermissions(''), DEFAULT_PERMISSIONS);
  assert.deepEqual(parsePermissions('contents:write, checks:read'), { contents: 'write', checks: 'read' });
  assert.throws(() => parsePermissions('contents:admin'), /contents:write/);
});

test('the App is configured from the environment, all or nothing, and never beside a static token', () => {
  assert.equal(appConfigFromEnv({}), null);
  assert.throws(() => appConfigFromEnv({ DOCKET_GITHUB_APP_ID: '1' }), /both/);
  assert.throws(() => appConfigFromEnv({ DOCKET_GITHUB_APP_ID: '1', DOCKET_GITHUB_APP_PRIVATE_KEY_FILE: keyFile, DOCKET_GIT_TOKEN: 'x' }), /not both/);
  assert.throws(() => appConfigFromEnv({ DOCKET_GITHUB_APP_ID: '1', DOCKET_GITHUB_APP_PRIVATE_KEY_FILE: join(keyDir, 'missing.pem') }), /ENOENT/);
  const cfg = appConfigFromEnv({ DOCKET_GITHUB_APP_ID: '12345', DOCKET_GITHUB_APP_PRIVATE_KEY_FILE: keyFile });
  assert.equal(cfg.appId, '12345');
  assert.deepEqual(cfg.permissions, DEFAULT_PERMISSIONS);
});

test('installation tokens cover the one repository, are reused, and renewed before they expire', async () => {
  gh.minted.length = 0;
  const clock = { t: Date.now() };
  const app = githubApp({ appId: '12345', key: privateKey, repo: 'o/r', now: () => clock.t });
  const [a, b] = await Promise.all([app.token(), app.token()]);
  assert.equal(a, b, 'concurrent callers share one request');
  assert.equal(gh.minted.length, 1);
  assert.deepEqual(gh.minted[0].repositories, ['r']);
  assert.deepEqual(gh.minted[0].permissions, DEFAULT_PERMISSIONS);
  clock.t += 40 * 60_000;
  assert.equal(await app.token(), a, '20 minutes left: still good');
  clock.t += 6 * 60_000;
  const c = await app.token();
  assert.notEqual(c, a, '14 minutes left: renewed');
  assert.equal(gh.minted.length, 2);
});

test('an App that is not installed on the repository says so', async () => {
  gh.installed = false;
  try {
    const app = githubApp({ appId: '12345', key: privateKey, repo: 'o/r' });
    await assert.rejects(app.token(), /not installed on o\/r/);
  } finally { gh.installed = true; }
  assert.throws(() => githubApp({ appId: '1', key: privateKey, repo: null }), /owner\/name/);
});

test('a server running as the App gets its token before the first fetch, merges, and checks never see it', async () => {
  gh.minted.length = 0;
  delete process.env.DOCKET_GIT_TOKEN;
  const app = appConfigFromEnv({ DOCKET_GITHUB_APP_ID: '12345', DOCKET_GITHUB_APP_PRIVATE_KEY_FILE: keyFile });
  const t = await setup({ server: { app } });
  try {
    assert.equal(gh.minted.length, 1);
    assert.equal(process.env.DOCKET_GIT_TOKEN, gh.minted[0].token);
    const bot = t.as('bot');
    const i = await bot.file({ title: 'Add line 4', paths: ['src/**'] });
    const a = await bot.start(i.id);
    t.work(a, { 'src/app.txt': 'line 1\nline 2\nline 3\nline 4\n' });
    await bot.submit(a.id);
    await t.server.drain();
    const done = await bot.attempt(a.id);
    assert.equal(done.status, 'merged', done.reason);
    assert.deepEqual(done.evidence.checks.map((c) => [c.name, c.code]), [['tests', 0], ['sandbox', 0]]);
    assert.equal(t.remoteGit(['log', '-1', '--format=%cn <%ce>', 'main']).trim(), 'my-app[bot] <99+my-app[bot]@users.noreply.github.com>');
  } finally {
    await t.done();
    process.env.DOCKET_GIT_TOKEN = saved.DOCKET_GIT_TOKEN;
  }
});

test('the App\'s identity is its bot user and noreply address', async () => {
  assert.deepEqual(await appIdentity({ appId: '12345', key: privateKey }), { name: 'my-app[bot]', email: '99+my-app[bot]@users.noreply.github.com' });
});

test('a failed identity lookup keeps the configured committer and is logged, and an override wins', async () => {
  gh.identity = false;
  delete process.env.DOCKET_GIT_TOKEN;
  const logs = [];
  const app = appConfigFromEnv({ DOCKET_GITHUB_APP_ID: '12345', DOCKET_GITHUB_APP_PRIVATE_KEY_FILE: keyFile });
  const t = await setup({ server: { app, log: (m) => logs.push(m) } });
  try {
    assert.ok(logs.some((m) => /could not read its identity/.test(m)));
    assert.equal(git(t, 'user.name'), 'docket server');
  } finally {
    gh.identity = true;
    await t.done();
    process.env.DOCKET_GIT_TOKEN = saved.DOCKET_GIT_TOKEN;
  }
  process.env.DOCKET_GIT_COMMITTER_NAME = 'Release Bot';
  process.env.DOCKET_GIT_COMMITTER_EMAIL = 'release@example.invalid';
  const u = await setup({ server: { app } });
  try {
    assert.equal(git(u, 'user.name'), 'Release Bot');
    assert.equal(git(u, 'user.email'), 'release@example.invalid');
  } finally {
    delete process.env.DOCKET_GIT_COMMITTER_NAME;
    delete process.env.DOCKET_GIT_COMMITTER_EMAIL;
    await u.done();
    process.env.DOCKET_GIT_TOKEN = saved.DOCKET_GIT_TOKEN;
  }
});

function git(t, key) {
  return execFileSync('git', ['config', key], { cwd: join(t.dataDir, 'repo.git'), encoding: 'utf8' }).trim();
}
