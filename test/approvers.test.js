import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, POLICY } from './helpers.js';
import { addToken } from '../src/auth.js';
import { Client } from '../src/client.js';
import { parsePolicy, approversFor, isApprover, mustRunFor } from '../src/policy.js';
import { fakeIdp } from './fake-idp.js';

const WITH_APPROVERS = {
  ...POLICY,
  rules: [
    { paths: ['docket.json', '.github/**'], merge: 'never' },
    { paths: ['secure/**'], merge: 'human', approvers: ['sec', 'role:docket.security'] },
    { paths: ['docs/**'], merge: 'human' },
    { paths: ['**'], merge: 'auto' },
  ],
};

test('policy: approvers go on human rules only, never name a GitHub team, and match roles, groups, emails, domains and names', () => {
  assert.throws(() => parsePolicy('{"rules":[{"paths":["a/**"],"merge":"auto","approvers":["x"]}]}'), /only go on rules with "merge": "human"/);
  assert.throws(() => parsePolicy('{"rules":[{"paths":["a/**"],"merge":"human","approvers":["@eftours/manifest-owners"]}]}'), /cannot name a GitHub team/);
  assert.throws(() => parsePolicy('{"rules":[{"paths":["a/**"],"merge":"human","approvers":[]}]}'), /non-empty list/);
  const p = parsePolicy(JSON.stringify(WITH_APPROVERS));
  assert.deepEqual(approversFor(['src/app.txt', 'docs/x.md'], p), [], 'rules without approvers ask for nobody in particular');
  assert.deepEqual(approversFor(['secure/a', 'secure/b', 'src/x'], p), [{ approvers: ['sec', 'role:docket.security'], files: ['secure/a', 'secure/b'], fileCount: 2 }]);
  assert.ok(isApprover({ name: 'sec' }, ['sec']));
  assert.ok(isApprover({ name: 'x', roles: ['Docket.Security'] }, ['role:docket.security']), 'roles compare without case');
  assert.ok(isApprover({ name: 'x', groups: ['9f1c'] }, ['group:9f1c']));
  assert.ok(isApprover({ name: 'x', email: 'Ana@EF.com' }, ['ana@ef.com']));
  assert.ok(isApprover({ name: 'x', email: 'ana@ef.com' }, ['@ef.com']));
  assert.ok(!isApprover({ name: 'x', email: 'ana@notef.com' }, ['@ef.com']), 'a domain is matched with its @');
  assert.ok(!isApprover({ name: 'ana' }, ['role:docket.security', 'sec']));
});

test('policy: ci.mustRun names checks that may not skip when the change touches their paths', () => {
  assert.throws(() => parsePolicy('{"ci":{"github":["test"],"mustRun":{"lint":["src/**"]}}}'), /ci.github does not wait for/);
  assert.throws(() => parsePolicy('{"ci":{"github":["test"],"mustRun":{"test":[]}}}'), /ci.mustRun is/);
  const p = parsePolicy('{"ci":{"github":["test","lint"],"mustRun":{"test":["src/**"]}}}');
  assert.deepEqual(mustRunFor(['src/a.js'], p), ['test']);
  assert.deepEqual(mustRunFor(['docs/a.md'], p), []);
  assert.deepEqual(parsePolicy('{"ci":{"github":"*","mustRun":{"anything":["src/**"]}}}').ci.mustRun, { anything: ['src/**'] }, 'with "*" any name may be required');
});

test('approvers: only the people a rule names approve its files; the page and the API say who', async () => {
  const t = await setup({ policy: WITH_APPROVERS });
  try {
    const sec = new Client({ url: t.server.url, token: addToken(t.dataDir, { name: 'sec', kind: 'human' }).token });
    const bot = t.as('bot');
    const i = await bot.file({ title: 'Rotate keys' });
    const a = await bot.start(i.id);
    t.work(a, { 'secure/keys.txt': 'rotated\n', 'src/app.txt': 'also code\n' });
    await bot.submit(a.id);
    await t.server.drain();
    let s = await t.as('ana').attempt(a.id);
    assert.equal(s.status, 'awaiting-approval');
    assert.deepEqual(s.evidence.approvers, [{ approvers: ['sec', 'role:docket.security'], files: ['secure/keys.txt'], fileCount: 1 }]);
    assert.equal(s.mayApprove, false, 'the API tells ana she is not an approver');
    assert.equal((await sec.attempt(a.id)).mayApprove, true);
    await assert.rejects(t.as('ana').approve(a.id), /ana may not approve this: secure\/keys.txt needs one of sec, role:docket.security/);
    await sec.approve(a.id);
    await t.server.drain();
    s = await bot.attempt(a.id);
    assert.equal(s.status, 'merged', s.reason);
    assert.match(t.remoteGit(['log', '-1', '--format=%B', 'main']), /Docket-Approved-By: sec/);

    // Files under a rule without approvers: any person, as before.
    const i2 = await bot.file({ title: 'Docs' });
    const a2 = await bot.start(i2.id);
    t.work(a2, { 'docs/readme.txt': 'more docs\n' });
    await bot.submit(a2.id);
    await t.server.drain();
    await t.as('ana').approve(a2.id);
    await t.server.drain();
    assert.equal((await bot.attempt(a2.id)).status, 'merged');
  } finally { await t.done(); }
});

test('approvers: a single sign-on role makes an approver', async () => {
  const idp = await fakeIdp();
  const t = await setup({ policy: WITH_APPROVERS, server: { oidc: { issuer: idp.url, clientId: 'docket-app', clientSecret: 's', allow: ['@ef.com'], owners: [], label: 'Microsoft' } } });
  try {
    const signIn = async (user) => {
      idp.user = user;
      let url = `${t.server.url}/auth/login`;
      const jar = new Map();
      for (let n = 0; n < 6; n++) {
        const r = await fetch(url, { redirect: 'manual', headers: { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
        for (const c of r.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); if (/Max-Age=0/.test(c)) jar.delete(k); else jar.set(k, v); }
        if (r.status !== 302) break;
        url = new URL(r.headers.get('location'), url).toString();
        if (new URL(url).hash) break;
      }
      const headers = { Cookie: `docket_session=${jar.get('docket_session')}`, Origin: t.server.url, 'Content-Type': 'application/json' };
      return (method, path, body) => fetch(t.server.url + path, { method, headers, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ http: r.status, body: await r.json() }));
    };
    const bot = t.as('bot');
    const i = await bot.file({ title: 'Rotate keys' });
    const a = await bot.start(i.id);
    t.work(a, { 'secure/keys.txt': 'sso\n' });
    await bot.submit(a.id);
    await t.server.drain();

    const plain = await signIn({ email: 'pat@ef.com', name: 'Pat' });
    assert.equal((await plain('GET', `/v1/attempts/${a.id}`)).body.mayApprove, false);
    assert.equal((await plain('POST', `/v1/attempts/${a.id}/approve`, {})).http, 403);
    const security = await signIn({ email: 'sam@ef.com', name: 'Sam', roles: ['docket.security'] });
    assert.equal((await security('GET', `/v1/whoami`)).body.roles[0], 'docket.security');
    assert.equal((await security('POST', `/v1/attempts/${a.id}/approve`, {})).http, 200);
    await t.server.drain();
    const s = await bot.attempt(a.id);
    assert.equal(s.status, 'merged', s.reason);
    assert.equal(s.approval.by, 'sam');
  } finally { await t.done(); await idp.stop(); }
});
