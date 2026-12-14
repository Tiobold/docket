import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, POLICY } from './helpers.js';
import { addToken, setScope, setOwner } from '../src/auth.js';
import { recordSignIn, findPerson } from '../src/people.js';
import { Client } from '../src/client.js';
import { fakeIdp } from './fake-idp.js';

const WITH_APPROVERS = {
  ...POLICY,
  rules: [
    { paths: ['docket.json', '.github/**'], merge: 'never' },
    { paths: ['secure/**'], merge: 'human', approvers: ['sec', 'ana', 'role:docket.security'] },
    { paths: ['docs/**'], merge: 'human' },
    { paths: ['**'], merge: 'auto' },
  ],
};
const DAY = 86_400_000;

/** An attempt by `agent` that changes `file` and waits for a person. */
async function waiting(t, agent, file = 'secure/keys.txt') {
  const i = await agent.file({ title: 'Needs a person' });
  const a = await agent.start(i.id);
  t.work(a, { [file]: `changed ${Math.random()}\n` });
  await agent.submit(a.id);
  await t.server.drain();
  const s = await agent.attempt(a.id);
  assert.equal(s.status, 'awaiting-approval', s.reason);
  return s;
}

async function withDelegate(policy = WITH_APPROVERS, server = {}) {
  const t = await setup({ policy, server });
  const relay = new Client({ url: t.server.url, token: addToken(t.dataDir, { name: 'relay', kind: 'agent' }).token });
  setScope(t.dataDir, 'relay', 'approve-for');
  return { t, relay };
}

test('delegated: an agent with approve-for carries a known person\'s approval, recorded as theirs and through the agent', async () => {
  const { t, relay } = await withDelegate();
  try {
    const a = await waiting(t, t.as('bot'));
    const r = await relay.approve(a.id, { onBehalfOf: 'ana', headSha: a.headSha });
    assert.equal(r.status, 'queued');
    assert.deepEqual([r.approval.by, r.approval.via, r.approval.self, r.approval.headSha], ['ana', 'relay', false, a.headSha]);
    await t.server.drain();
    assert.equal((await t.as('bot').attempt(a.id)).status, 'merged');
    const body = t.remoteGit(['log', '-1', '--format=%B', 'main']);
    assert.match(body, /^Docket-Approved-By: ana$/m);
    assert.match(body, /^Docket-Approved-Via: relay$/m);
    const log = await t.as('ana').call('GET', '/v1/log?limit=20');
    assert.ok(log.log.some((e) => e.type === 'approved' && e.via === 'relay' && /approved by ana, through relay/.test(e.text)), 'the log says who and through whom');
  } finally { await t.done(); }
});

test('delegated: a person\'s own approval is unchanged and records no agent', async () => {
  const { t } = await withDelegate();
  try {
    const a = await waiting(t, t.as('bot'));
    const r = await t.as('ana').approve(a.id);
    assert.equal(r.approval.by, 'ana');
    assert.equal(r.approval.via, undefined);
    await t.server.drain();
    assert.doesNotMatch(t.remoteGit(['log', '-1', '--format=%B', 'main']), /Approved-Via/);
  } finally { await t.done(); }
});

test('delegated: refused without the scope, for a person caller, after the scope is withdrawn, and for the agent\'s own attempt', async () => {
  const { t, relay } = await withDelegate();
  try {
    const a = await waiting(t, t.as('bot'));
    await assert.rejects(t.as('bot2').approve(a.id, { onBehalfOf: 'ana', headSha: a.headSha }), /bot2 may not approve for people \(docket token scope bot2 approve-for/);
    await assert.rejects(t.as('ana').approve(a.id, { onBehalfOf: 'sec', headSha: a.headSha }), /people approve as themselves/);
    const own = await waiting(t, relay);
    await assert.rejects(relay.approve(own.id, { onBehalfOf: 'ana', headSha: own.headSha }), /relay may not carry an approval for its own attempt/);
    setScope(t.dataDir, 'relay', 'approve-for', false);
    await assert.rejects(relay.approve(a.id, { onBehalfOf: 'ana', headSha: a.headSha }), /relay may not approve for people/);
    assert.equal((await t.as('bot').attempt(a.id)).status, 'awaiting-approval', 'nothing was approved');
  } finally { await t.done(); }
});

test('delegated: the head shown must still be the head, and it must be named', async () => {
  const { t, relay } = await withDelegate();
  try {
    const a = await waiting(t, t.as('bot'));
    await assert.rejects(relay.approve(a.id, { onBehalfOf: 'ana' }), /names the head it showed them/);
    await assert.rejects(relay.approve(a.id, { onBehalfOf: 'ana', headSha: '0'.repeat(40) }), /is at [0-9a-f]{7}, not 0000000: new code came in/);
    // A person may pin the head too.
    await assert.rejects(t.as('ana').approve(a.id, { headSha: 'f'.repeat(40) }), /new code came in/);
    await relay.approve(a.id, { onBehalfOf: 'ana', headSha: a.headSha });
    await assert.rejects(relay.approve(a.id, { onBehalfOf: 'ana', headSha: a.headSha }), /is (queued|verifying|merged), not awaiting approval/, 'an attempt that moved on is not approved twice');
  } finally { await t.done(); }
});

test('delegated: the person must be known, recently, and on the rule\'s approvers', async () => {
  const { t, relay } = await withDelegate();
  try {
    const a = await waiting(t, t.as('bot'));
    await assert.rejects(relay.approve(a.id, { onBehalfOf: 'nobody', headSha: a.headSha }), /nobody is not a person this docket knows/);
    await assert.rejects(relay.approve(a.id, { onBehalfOf: 'bot', headSha: a.headSha }), /bot is not a person this docket knows/, 'an agent is not a person');
    recordSignIn(t.dataDir, { name: 'pat', email: 'pat@example.com' }, t.clock.t);
    await assert.rejects(relay.approve(a.id, { onBehalfOf: 'pat@example.com', headSha: a.headSha }), /pat may not approve this: secure\/keys.txt needs one of sec, ana, role:docket.security/);
    recordSignIn(t.dataDir, { name: 'sam', email: 'sam@example.com', roles: ['docket.security'] }, t.clock.t - 31 * DAY);
    await assert.rejects(relay.approve(a.id, { onBehalfOf: 'sam@example.com', headSha: a.headSha }), /not a person this docket knows: they sign in on the page once \(within 30 days\)/, 'a stale sign-in counts for nothing');
    recordSignIn(t.dataDir, { name: 'sam', email: 'sam@example.com', roles: ['docket.security'] }, t.clock.t - DAY);
    const r = await relay.approve(a.id, { onBehalfOf: 'SAM@example.com', headSha: a.headSha });
    assert.deepEqual([r.approval.by, r.approval.who.roles], ['sam', ['docket.security']], 'the role comes from the sign-in, and the email matches without case');
  } finally { await t.done(); }
});

test('delegated: own work is refused unless the person is an owner and the policy allows it', async () => {
  const { t, relay } = await withDelegate({ ...WITH_APPROVERS, rules: [{ paths: ['docs/**'], merge: 'human' }, { paths: ['**'], merge: 'auto' }] });
  try {
    const pat = new Client({ url: t.server.url, token: addToken(t.dataDir, { name: 'pat', kind: 'human' }).token });
    const mine = await waiting(t, pat, 'docs/readme.txt');
    await assert.rejects(relay.approve(mine.id, { onBehalfOf: 'pat', headSha: mine.headSha }), /nobody approves their own work/);
    setOwner(t.dataDir, 'pat', true);
    const r = await relay.approve(mine.id, { onBehalfOf: 'pat', headSha: mine.headSha });
    assert.deepEqual([r.approval.by, r.approval.self, r.approval.via], ['pat', true, 'relay']);
  } finally { await t.done(); }

  const off = await withDelegate({ ...WITH_APPROVERS, rules: [{ paths: ['docs/**'], merge: 'human' }, { paths: ['**'], merge: 'auto' }], ownerSelfApproval: false });
  try {
    const olga = new Client({ url: off.t.server.url, token: addToken(off.t.dataDir, { name: 'olga', kind: 'human', owner: true }).token });
    const mine = await waiting(off.t, olga, 'docs/readme.txt');
    await assert.rejects(off.relay.approve(mine.id, { onBehalfOf: 'olga', headSha: mine.headSha }), /ownerSelfApproval to false/);
  } finally { await off.t.done(); }
});

test('delegated: scopes are for agents only, and name a known scope', async () => {
  const t = await setup();
  try {
    assert.throws(() => setScope(t.dataDir, 'ana', 'approve-for'), /ana is a person/);
    assert.throws(() => setScope(t.dataDir, 'bot', 'merge-anything'), /no scope called merge-anything/);
    assert.throws(() => setScope(t.dataDir, 'ghost', 'approve-for'), /no token called ghost/);
    assert.deepEqual(setScope(t.dataDir, 'bot', 'approve-for').scopes, ['approve-for']);
    assert.deepEqual((await t.as('bot').whoami()).scopes, ['approve-for']);
  } finally { await t.done(); }
});

test('people: a single sign-on is remembered, and an agent can then approve for that person by email', async () => {
  const idp = await fakeIdp();
  const { t, relay } = await withDelegate(WITH_APPROVERS, { oidc: { issuer: idp.url, clientId: 'docket-app', clientSecret: 's', allow: ['@example.com'], owners: [], label: 'IdP' } });
  try {
    idp.user = { email: 'sam@example.com', name: 'Sam', roles: ['docket.security'] };
    let url = `${t.server.url}/auth/login`;
    const jar = new Map();
    for (let n = 0; n < 6; n++) {
      const r = await fetch(url, { redirect: 'manual', headers: { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
      for (const c of r.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); if (/Max-Age=0/.test(c)) jar.delete(k); else jar.set(k, v); }
      if (r.status !== 302) break;
      url = new URL(r.headers.get('location'), url).toString();
      if (new URL(url).hash) break;
    }
    const sam = findPerson(t.dataDir, 'sam@example.com');
    assert.deepEqual([sam.name, sam.roles], ['sam', ['docket.security']]);
    const a = await waiting(t, t.as('bot'));
    const r = await relay.approve(a.id, { onBehalfOf: 'sam@example.com', headSha: a.headSha });
    assert.equal(r.approval.by, 'sam');
  } finally { await t.done(); await idp.stop(); }
});
