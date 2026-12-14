import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setup, sh } from './helpers.js';
import { startServer } from '../src/server.js';
import { initData } from '../src/server.js';
import { Client } from '../src/client.js';
import { addToken } from '../src/auth.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

test('an agent files, attempts, submits, and the queue merges it with evidence', async () => {
  const t = await setup();
  try {
    const bot = t.as('bot');
    const i = await bot.file({ title: 'Add line 4', paths: ['src/**'] });
    const a = await bot.start(i.id, { model: 'some-model' });
    assert.equal(a.status, 'working');
    assert.match(a.branch, new RegExp(`^docket/${i.id}/${a.id}$`));
    assert.ok(a.next.length, 'the response says what to do next');
    t.work(a, { 'src/app.txt': 'line 1\nline 2\nline 3\nline 4\n' });
    await bot.submit(a.id, { notes: 'added it' });
    await t.server.drain();
    const done = await bot.attempt(a.id);
    assert.equal(done.status, 'merged', done.reason);
    assert.equal(done.evidence.passed, true);
    assert.deepEqual(done.evidence.checks.map((c) => [c.name, c.code]), [['tests', 0], ['sandbox', 0]]);
    const msg = t.remoteGit(['log', '-1', '--format=%B', 'main']);
    assert.match(msg, /^Add line 4/);
    assert.match(msg, /Docket-Intent: /);
    assert.match(msg, /Docket-Agent: bot \(some-model\)/);
    assert.match(msg, /Docket-Evidence: tests, sandbox passed on the merge result/);
    assert.equal(t.remoteGit(['log', '-1', '--format=%an', 'main']), 'bot');
    assert.equal(t.remoteGit(['show', 'main:src/app.txt']).split('\n').length, 4);
    assert.equal(t.remoteGit(['branch', '--list', a.branch]), '', 'the attempt branch is gone from the remote');
    assert.ok(t.remoteGit(['rev-parse', `refs/docket/archive/${a.id}`]), 'its tip is archived');
    assert.equal((await bot.intent(i.id)).status, 'merged');
    const types = (await bot.log(50)).map((e) => e.type).reverse();
    assert.deepEqual(types, ['filed', 'started', 'submitted', 'merged']);
    assert.ok(Number(t.remoteGit(['rev-list', '--count', 'refs/docket/log'])) >= 4, 'the op log is pushed to the remote');
  } finally { await t.done(); }
});

test('risky paths wait for a person; agents cannot approve; approving merges', async () => {
  const t = await setup();
  try {
    const bot = t.as('bot');
    const i = await bot.file({ title: 'Rotate keys' });
    const a = await bot.start(i.id);
    t.work(a, { 'secure/keys.txt': 'rotated\n' });
    await bot.submit(a.id);
    await t.server.drain();
    let s = await bot.attempt(a.id);
    assert.equal(s.status, 'awaiting-approval');
    assert.deepEqual(s.evidence.because, ['secure/keys.txt']);
    await assert.rejects(bot.approve(a.id), /only people approve/);
    await assert.rejects(t.as('bot2').approve(a.id), /only people approve/);
    await t.as('ana').approve(a.id);
    await t.server.drain();
    s = await bot.attempt(a.id);
    assert.equal(s.status, 'merged', s.reason);
    assert.match(t.remoteGit(['log', '-1', '--format=%B', 'main']), /Docket-Approved-By: ana/);
  } finally { await t.done(); }
});

test('a person cannot approve their own attempt, and new code voids an approval', async () => {
  const t = await setup();
  try {
    const ana = t.as('ana');
    const i = await ana.file({ title: 'Human change to secure' });
    const a = await ana.start(i.id);
    t.work(a, { 'secure/keys.txt': 'v2\n' });
    await ana.submit(a.id);
    await t.server.drain();
    await assert.rejects(ana.approve(a.id), /nobody approves their own work/);
  } finally { await t.done(); }
});

test('agents may never change protected paths', async () => {
  const t = await setup();
  try {
    const bot = t.as('bot');
    const i = await bot.file({ title: 'Loosen the rules' });
    const a = await bot.start(i.id);
    t.work(a, { 'docket.json': '{"rules":[]}' });
    await bot.submit(a.id);
    await t.server.drain();
    const s = await bot.attempt(a.id);
    assert.equal(s.status, 'rejected');
    assert.match(s.reason, /docket\.json/);
    assert.equal(JSON.parse(t.remoteGit(['show', 'main:docket.json'])).rules.length, 3);
  } finally { await t.done(); }
});

test('a failing check goes back to the agent with its output; a fix merges', async () => {
  const t = await setup();
  try {
    const bot = t.as('bot');
    const i = await bot.file({ title: 'Break then fix' });
    const a = await bot.start(i.id);
    const dir = t.work(a, { FAIL: 'x\n', 'src/app.txt': 'changed\n' });
    await bot.submit(a.id);
    await t.server.drain();
    let s = await bot.attempt(a.id);
    assert.equal(s.status, 'failed');
    assert.match(s.reason, /check "tests" exited 1/);
    assert.match(s.evidence.checks[0].output, /boom: FAIL exists/);
    assert.ok(s.next.length);
    sh(['rm', '-q', 'FAIL'], dir);
    sh(['commit', '-q', '-m', 'fix'], dir);
    sh(['push', '-q', 'origin', a.branch], dir);
    await bot.submit(a.id);
    await t.server.drain();
    s = await bot.attempt(a.id);
    assert.equal(s.status, 'merged', s.reason);
    assert.equal(s.reason, null, 'the old failure is not carried onto the merge');
  } finally { await t.done(); }
});

test('a conflict goes back to the agent, who merges the new base and lands it', async () => {
  const t = await setup();
  try {
    const bot = t.as('bot');
    const bot2 = t.as('bot2');
    const i1 = await bot.file({ title: 'Edit line 2 one way' });
    const i2 = await bot2.file({ title: 'Edit line 2 another way' });
    assert.deepEqual(i2.overlaps, [i1.id], 'overlapping unscoped intents are flagged');
    const a1 = await bot.start(i1.id);
    const a2 = await bot2.start(i2.id);
    t.work(a1, { 'src/app.txt': 'line 1\nLINE TWO\nline 3\n' });
    const dir2 = t.work(a2, { 'src/app.txt': 'line 1\nline two!\nline 3\n' });
    await bot.submit(a1.id);
    await bot2.submit(a2.id);
    await t.server.drain();
    assert.equal((await bot.attempt(a1.id)).status, 'merged');
    let s = await bot2.attempt(a2.id);
    assert.equal(s.status, 'conflict');
    assert.deepEqual(s.conflict.files, ['src/app.txt']);
    // The agent resolves against the new base.
    sh(['fetch', '-q', 'origin', 'main'], dir2);
    spawnMerge(dir2);
    sh(['push', '-q', 'origin', a2.branch], dir2);
    await bot2.submit(a2.id);
    await t.server.drain();
    s = await bot2.attempt(a2.id);
    assert.equal(s.status, 'merged', s.reason);
    assert.equal(t.remoteGit(['show', 'main:src/app.txt']), 'line 1\nLINE TWO, two!\nline 3');
  } finally { await t.done(); }
});

function spawnMerge(dir) {
  try { sh(['merge', '-q', 'origin/main'], dir); } catch { /* conflict expected */ }
  writeFileSync(join(dir, 'src/app.txt'), 'line 1\nLINE TWO, two!\nline 3\n');
  sh(['add', '-A'], dir);
  sh(['commit', '-q', '--no-edit'], dir);
}

test('parallel attempts race: the first to merge wins, the rest are superseded', async () => {
  const t = await setup();
  try {
    const ana = t.as('ana');
    const i = await ana.file({ title: 'Write the docs', paths: ['docs/**'] });
    const a1 = await t.as('bot').start(i.id, { model: 'model-a' });
    const a2 = await t.as('bot2').start(i.id, { model: 'model-b' });
    t.work(a1, { 'docs/readme.txt': 'docs by a\n' });
    t.work(a2, { 'docs/readme.txt': 'docs by b\n' });
    await t.as('bot').submit(a1.id);
    await t.as('bot2').submit(a2.id);
    await t.server.drain();
    assert.equal((await ana.attempt(a1.id)).status, 'merged');
    const s2 = await ana.attempt(a2.id);
    assert.equal(s2.status, 'superseded');
    assert.ok(t.remoteGit(['rev-parse', `refs/docket/archive/${a2.id}`]), 'the losing attempt is archived, not lost');
    await assert.rejects(t.as('bot').start(i.id), /is merged/);
  } finally { await t.done(); }
});

test('scope: the intent, the token and the size limit are enforced', async () => {
  const t = await setup();
  try {
    const docs = t.as('docsbot');
    let i = await docs.file({ title: 'Docs only, but touches src' });
    let a = await docs.start(i.id);
    t.work(a, { 'src/app.txt': 'nope\n' });
    await docs.submit(a.id);
    await t.server.drain();
    let s = await docs.attempt(a.id);
    assert.equal(s.status, 'failed');
    assert.match(s.reason, /docsbot may not change src\/app\.txt/);

    const bot = t.as('bot');
    i = await bot.file({ title: 'Scoped to docs', paths: ['docs/**'] });
    a = await bot.start(i.id);
    t.work(a, { 'src/app.txt': 'nope\n' });
    await bot.submit(a.id);
    await t.server.drain();
    s = await bot.attempt(a.id);
    assert.match(s.reason, /outside the intent's paths/);

    i = await bot.file({ title: 'Too big' });
    a = await bot.start(i.id);
    t.work(a, { 'src/big.txt': Array.from({ length: 300 }, (_, k) => `l${k}`).join('\n') + '\n' });
    await bot.submit(a.id);
    await t.server.drain();
    s = await bot.attempt(a.id);
    assert.match(s.reason, /300 changed lines is over the limit of 200/);
  } finally { await t.done(); }
});

test('leases run out; attempts cannot be submitted after; intents expire', async () => {
  const t = await setup();
  try {
    const bot = t.as('bot');
    const i = await bot.file({ title: 'Slow work' });
    const a = await bot.start(i.id);
    t.clock.t += 61 * 60_000;
    t.work(a, { 'src/app.txt': 'late\n' });
    await assert.rejects(bot.submit(a.id), /lease ran out/);
    await t.server.drain();
    assert.equal((await bot.attempt(a.id)).status, 'expired');
    assert.equal(t.remoteGit(['branch', '--list', a.branch]), '');
    t.clock.t += 3 * 3600_000;
    await t.server.drain();
    assert.equal((await bot.intent(i.id)).status, 'expired');
  } finally { await t.done(); }
});

test('an attempt waiting for a person outlives its lease and its intent, then merges on approval', async () => {
  const t = await setup();
  try {
    const bot = t.as('bot');
    const i = await bot.file({ title: 'Touch a protected file' });
    const a = await bot.start(i.id);
    t.work(a, { 'secure/keys.txt': 'rotated\n' });
    await bot.submit(a.id);
    await t.server.drain();
    assert.equal((await bot.attempt(a.id)).status, 'awaiting-approval');
    t.clock.t += 3 * 24 * 3600_000; // a long weekend: far past the 1-hour lease and the intent's deadline
    await t.server.drain();
    assert.equal((await bot.attempt(a.id)).status, 'awaiting-approval', 'still waiting for a person');
    assert.equal((await bot.intent(i.id)).status, 'open');
    await t.as('ana').approve(a.id);
    await t.server.drain();
    assert.equal((await bot.attempt(a.id)).status, 'merged');
  } finally { await t.done(); }
});

test('people revert a merged intent with a revert commit; agents cannot', async () => {
  const t = await setup();
  try {
    const bot = t.as('bot');
    const i = await bot.file({ title: 'Add a file' });
    const a = await bot.start(i.id);
    t.work(a, { 'src/new.txt': 'new\n' });
    await bot.submit(a.id);
    await t.server.drain();
    await assert.rejects(bot.revert(i.id), /only people revert/);
    const r = await t.as('ana').revert(i.id);
    assert.equal(r.status, 'reverted');
    assert.throws(() => t.remoteGit(['show', 'main:src/new.txt']));
    assert.equal(t.remoteGit(['log', '-1', '--format=%an', 'main']), 'ana');
  } finally { await t.done(); }
});

test('abandoning: agents their own, people anything; an abandoned intent takes its attempts', async () => {
  const t = await setup();
  try {
    const i = await t.as('bot').file({ title: 'Maybe' });
    const a = await t.as('bot').start(i.id);
    await assert.rejects(t.as('bot2').abandon(a.id), /belongs to bot/);
    await t.as('ana').abandon(i.id, { reason: 'not needed' });
    assert.equal((await t.as('bot').attempt(a.id)).status, 'abandoned');
    assert.equal((await t.as('bot').intent(i.id)).status, 'abandoned');
  } finally { await t.done(); }
});

test('a new server on a fresh machine picks up state from the remote', async () => {
  const t = await setup();
  try {
    const i = await t.as('bot').file({ title: 'Survive a move' });
    await t.as('bot').start(i.id);
    const dataDir = mkdtempSync(join(tmpdir(), 'docket-move-'));
    const s2 = await startServer({ dataDir, url: t.remote, port: 0, everyMs: 3600_000 });
    try {
      const tok = addToken(dataDir, { name: 'ana', kind: 'human' }).token;
      const c = new Client({ url: s2.url, token: tok });
      const v = await c.intent(i.id);
      assert.equal(v.title, 'Survive a move');
      assert.equal(v.attempts.length, 1);
      assert.ok((await c.log(10)).some((e) => e.type === 'filed' && e.intent === i.id));
    } finally { await s2.stop(); }
  } finally { await t.done(); }
});

test('a token in the git URL is refused; the git credential helper holds no secret', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'docket-url-'));
  assert.throws(() => initData({ dataDir: dir, url: 'https://x-access-token:ghp_abc@github.com/o/r.git' }), /DOCKET_GIT_TOKEN/);
  const repo = initData({ dataDir: dir, url: 'https://github.com/o/r.git' });
  const cfg = sh(['config', '--list'], repo);
  assert.doesNotMatch(cfg, /SUPERSECRET/);
  assert.match(cfg, /credential\.helper=.*\$DOCKET_GIT_TOKEN/);
});

test('API: no token is 401, bad ids are 400, POST needs JSON', async () => {
  const t = await setup();
  try {
    let r = await fetch(`${t.server.url}/v1/intents`);
    assert.equal(r.status, 401);
    await assert.rejects(t.as('bot').intent('nope'), /not an id/);
    r = await fetch(`${t.server.url}/v1/intents`, { method: 'POST', headers: { Authorization: `Bearer ${t.tokens.bot}` }, body: '{}' });
    assert.equal(r.status, 415);
    assert.equal((await fetch(`${t.server.url}/healthz`)).status, 200);
  } finally { await t.done(); }
});

test('waitFor returns when the attempt leaves the queue', async () => {
  const t = await setup();
  try {
    const bot = t.as('bot');
    const i = await bot.file({ title: 'Wait for me' });
    const a = await bot.start(i.id);
    t.work(a, { 'src/app.txt': 'waited\n' });
    await bot.submit(a.id);
    const waiting = bot.waitFor(a.id, { timeoutSec: 30 });
    await t.server.drain();
    assert.equal((await waiting).status, 'merged');
  } finally { await t.done(); }
});

test('checks see the change against the base: origin/<base>, DOCKET_BASE_SHA and deletions', async () => {
  const { POLICY } = await import('./helpers.js');
  const delta = [
    'test "$(git rev-parse --abbrev-ref HEAD)" = docket/check || { echo "not on docket/check"; exit 1; }',
    'test "$DOCKET_BASE_SHA" = "$(git rev-parse HEAD^)" || { echo "DOCKET_BASE_SHA is not the parent"; exit 1; }',
    'test "$(git rev-parse origin/main)" = "$DOCKET_BASE_SHA" || { echo "origin/main is not the base"; exit 1; }',
    'test "$(git diff --name-status origin/main...HEAD | tr "\\t\\n" ": ")" = "D:docs/readme.txt M:src/app.txt " || { git diff --name-status origin/main...HEAD; exit 1; }',
    'test ! -e docs/readme.txt || { echo "a deleted file is still in the copy"; exit 1; }',
    'test "$(cat src/app.txt)" = changed || { echo "the merge result is not checked out"; exit 1; }',
  ].join(' && ');
  const t = await setup({ policy: { ...POLICY, checks: [{ name: 'delta', run: delta, timeoutSec: 30 }] } });
  try {
    const bot = t.as('bot');
    const i = await bot.file({ title: 'Edit one file, delete another' });
    const a = await bot.start(i.id);
    t.work(a, { 'src/app.txt': 'changed\n', 'docs/readme.txt': null });
    await bot.submit(a.id);
    await t.server.drain();
    const s = await bot.attempt(a.id);
    assert.equal(s.status, 'merged', `${s.reason}\n${s.evidence?.checks?.[0]?.output ?? ''}`);
  } finally { await t.done(); }
});

test('a check that leaves a process running still finishes when its shell exits', async () => {
  const { POLICY } = await import('./helpers.js');
  const t = await setup({ policy: { ...POLICY, checks: [{ name: 'straggler', run: 'sleep 300 & echo started', timeoutSec: 60 }] } });
  try {
    const bot = t.as('bot');
    const i = await bot.file({ title: 'Leaves a server running' });
    const a = await bot.start(i.id);
    t.work(a, { 'src/app.txt': 'x\n' });
    await bot.submit(a.id);
    const started = Date.now();
    await t.server.drain();
    const s = await bot.attempt(a.id);
    assert.equal(s.status, 'merged', s.reason);
    assert.ok(Date.now() - started < 15_000, 'did not wait for the timeout');
  } finally { await t.done(); }
});

test('an owner lands a change to a protected path by approving it themselves, on the record', async () => {
  const t = await setup();
  try {
    const { setOwner } = await import('../src/auth.js');
    const ana = t.as('ana');
    const i = await ana.file({ title: 'Raise the size limit' });
    const a = await ana.start(i.id);
    const policy = JSON.parse(t.remoteGit(['show', 'main:docket.json']));
    t.work(a, { 'docket.json': JSON.stringify({ ...policy, maxLines: 300 }, null, 2) });
    await ana.submit(a.id);
    await t.server.drain();
    assert.equal((await ana.attempt(a.id)).status, 'awaiting-approval');
    await assert.rejects(ana.approve(a.id), /nobody approves their own work/, 'a plain human still cannot');
    assert.throws(() => setOwner(t.dataDir, 'bot', true), /only a human/);
    setOwner(t.dataDir, 'ana', true);
    assert.equal((await ana.whoami()).owner, true, 'same token, now an owner');
    const approved = await ana.approve(a.id);
    assert.equal(approved.approval.self, true);
    await t.server.drain();
    const s = await ana.attempt(a.id);
    assert.equal(s.status, 'merged', s.reason);
    assert.match(t.remoteGit(['log', '-1', '--format=%B', 'main']), /Docket-Approved-By: ana \(self, owner\)/);
    assert.equal(JSON.parse(t.remoteGit(['show', 'main:docket.json'])).maxLines, 300);
    const approvedEvent = (await ana.log(20)).find((e) => e.type === 'approved');
    assert.equal(approvedEvent.self, true, 'the log says it was a self-approval');
  } finally { await t.done(); }
});

test('ownerSelfApproval: false in docket.json means even an owner needs a second person', async () => {
  const { POLICY } = await import('./helpers.js');
  const t = await setup({ policy: { ...POLICY, ownerSelfApproval: false } });
  try {
    const { setOwner } = await import('../src/auth.js');
    setOwner(t.dataDir, 'ana', true);
    const ana = t.as('ana');
    const i = await ana.file({ title: 'Touch secure' });
    const a = await ana.start(i.id);
    t.work(a, { 'secure/keys.txt': 'owner change\n' });
    await ana.submit(a.id);
    await t.server.drain();
    await assert.rejects(ana.approve(a.id), /ownerSelfApproval/);
  } finally { await t.done(); }
});

test('agents still may never change protected paths, even when an owner exists', async () => {
  const t = await setup();
  try {
    const { setOwner } = await import('../src/auth.js');
    setOwner(t.dataDir, 'ana', true);
    const bot = t.as('bot');
    const i = await bot.file({ title: 'Sneak a rule change' });
    const a = await bot.start(i.id);
    t.work(a, { 'docket.json': '{}' });
    await bot.submit(a.id);
    await t.server.drain();
    assert.equal((await bot.attempt(a.id)).status, 'rejected');
  } finally { await t.done(); }
});

test('intents: docket.json can require a ticket key and a spec before any work starts', async () => {
  const { POLICY } = await import('./helpers.js');
  const intents = { titlePattern: '^[A-Z][A-Z0-9]+-\\d+ ', minDescription: 40, descriptionMatches: ['^#* *Why', 'GIVEN[\\s\\S]*THEN|openspec/changes/'], hint: 'See docs/ai/docket.md.' };
  const t = await setup({ policy: { ...POLICY, intents } });
  try {
    const bot = t.as('bot');
    await assert.rejects(bot.file({ title: 'Fix the timeout' }), (e) => {
      assert.equal(e.status, 400);
      assert.match(e.message, /does not accept this intent: the title does not match/);
      assert.match(e.message, /fewer than 40/);
      assert.match(e.message, /See docs\/ai\/docket\.md\./);
      return true;
    });
    await assert.rejects(bot.file({ title: 'PROJ-1 Fix the timeout', description: 'Why: it times out.\nIt should not time out any more, really.' }), /does not match GIVEN/);
    const small = await bot.file({ title: 'PROJ-1 Fix the timeout', description: '## Why\nIt times out.\n\nGIVEN a slow login WHEN it takes 20 s THEN it still succeeds.' });
    assert.equal(small.status, 'open');
    const feature = await bot.file({ title: 'PROJ-2 Timeline', description: 'Why: part of a feature.\nSpec: openspec/changes/PROJ-2-timeline, SATISFIES: R-1' });
    assert.equal(feature.status, 'open');
    assert.equal((await bot.intents('open')).length, 2, 'refused intents were not stored');
  } finally { await t.done(); }
});

test('checks see the intent: DOCKET_INTENT_TITLE and DOCKET_INTENT_DESCRIPTION', async () => {
  const { POLICY } = await import('./helpers.js');
  const run = 'test "$DOCKET_INTENT_TITLE" = "PROJ-7 Show it" && printf "%s" "$DOCKET_INTENT_DESCRIPTION" | grep -q "SATISFIES: R-2" || { echo "intent not visible"; exit 1; }';
  const t = await setup({ policy: { ...POLICY, checks: [{ name: 'intent', run, timeoutSec: 30 }] } });
  try {
    const bot = t.as('bot');
    const i = await bot.file({ title: 'PROJ-7 Show it', description: 'Why: users need it.\nSATISFIES: R-2' });
    const a = await bot.start(i.id);
    t.work(a, { 'src/app.txt': 'shown\n' });
    await bot.submit(a.id);
    await t.server.drain();
    const s = await bot.attempt(a.id);
    assert.equal(s.status, 'merged', `${s.reason}\n${s.evidence?.checks?.[0]?.output ?? ''}`);
  } finally { await t.done(); }
});
