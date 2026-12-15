import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { setup, POLICY } from './helpers.js';

// A fake GitHub: pull requests and check runs. Like GitHub with pull_request workflows, it reports checks for a commit
// only once a pull request has that commit as its head. A commit containing CI_FAIL fails the "test" job.
const gh = { pulls: [], deny: false, noDraft: false, skipTest: false, remote: null, polls: 0 };
let server;
before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (gh.deny) return json(403, { message: 'Resource not accessible by personal access token' });
    const u = new URL(req.url, 'http://x');
    let m;
    if (req.method === 'POST' && u.pathname === '/repos/o/r/pulls') {
      const b = JSON.parse(body);
      if (b.draft && gh.noDraft) return json(422, { message: 'Draft pull requests are not supported in this repository.' });
      const sha = spawnSync('git', ['rev-parse', `refs/heads/${b.head}`], { cwd: gh.remote, encoding: 'utf8' }).stdout.trim();
      const pr = { number: gh.pulls.length + 1, ...b, sha, state: 'open', seen: 0, comments: [] };
      gh.pulls.push(pr);
      return json(201, { number: pr.number, draft: !!pr.draft, html_url: `https://github.example/o/r/pull/${pr.number}` });
    }
    if (req.method === 'PATCH' && (m = u.pathname.match(/^\/repos\/o\/r\/pulls\/(\d+)$/))) {
      const { state, title, body: text } = JSON.parse(body);
      Object.assign(gh.pulls[Number(m[1]) - 1], state ? { state } : {}, title ? { title } : {}, text ? { body: text } : {});
      return json(200, {});
    }
    if (req.method === 'POST' && (m = u.pathname.match(/^\/repos\/o\/r\/issues\/(\d+)\/comments$/))) {
      gh.pulls[Number(m[1]) - 1].comments.push(JSON.parse(body).body);
      return json(201, {});
    }
    if ((m = u.pathname.match(/^\/repos\/o\/r\/commits\/([0-9a-f]+)\/check-runs$/))) {
      gh.polls++;
      const pr = gh.pulls.find((p) => p.sha === m[1]);
      if (!pr) return json(200, { check_runs: [] });
      pr.seen++;
      const fails = spawnSync('git', ['cat-file', '-e', `${m[1]}:CI_FAIL`], { cwd: gh.remote }).status === 0;
      const done = pr.seen > 1; // the first look finds it still running
      // Like a workflow whose job is skipped for draft pull requests (if: draft == false).
      const skips = gh.skipTest || (gh.skipDraft && pr.draft);
      return json(200, { check_runs: [
        { name: 'test', status: done ? 'completed' : 'in_progress', conclusion: done ? (skips ? 'skipped' : fails ? 'failure' : 'success') : null, started_at: '2026-01-01T00:00:00Z', html_url: `https://github.example/run/${pr.number}` },
        { name: 'lint', status: 'completed', conclusion: 'success', started_at: '2026-01-01T00:00:00Z', html_url: 'https://github.example/lint' },
      ] });
    }
    if ((m = u.pathname.match(/^\/repos\/o\/r\/commits\/([0-9a-f]+)\/status$/))) return json(200, { state: 'pending', statuses: [] });
    return json(404, { message: 'not found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.DOCKET_GITHUB_API = `http://127.0.0.1:${server.address().port}`;
  process.env.DOCKET_GITHUB_REPO = 'o/r';
  process.env.DOCKET_CI_POLL_MS = '20';
});
after(() => { server.close(); delete process.env.DOCKET_GITHUB_API; delete process.env.DOCKET_GITHUB_REPO; });

// .github/** is not "never" here, so the rule that workflow changes need a person is what decides.
const CI = {
  ...POLICY, checks: [], ci: { github: ['test', 'lint'], timeoutSec: 30 },
  rules: [{ paths: ['docket.json'], merge: 'never' }, { paths: ['secure/**'], merge: 'human' }, { paths: ['**'], merge: 'auto' }],
};
async function ciSetup(extra = {}) {
  Object.assign(gh, { pulls: [], deny: false, noDraft: false, skipTest: false, skipDraft: false, polls: 0 }, extra);
  const t = await setup({ policy: { ...CI, ci: { ...CI.ci, ...(extra.ci ?? {}) } } });
  gh.remote = t.remote;
  return t;
}
async function land(t, who, files, title = 'Change') {
  const c = t.as(who);
  const i = await c.file({ title });
  const a = await c.start(i.id);
  t.work(a, files);
  await c.submit(a.id);
  await t.server.drain();
  return { c, i, a, s: await c.attempt(a.id) };
}

test('GitHub CI: a pull request triggers the workflows on the merge result; passing merges and cleans up', async () => {
  const t = await ciSetup();
  try {
    const { s, a } = await land(t, 'bot', { 'src/app.txt': 'ci\n' }, 'Change with CI');
    assert.equal(s.status, 'merged', s.reason);
    assert.deepEqual(s.evidence.checks.map((c) => [c.name, c.code]), [['github:test', 0], ['github:lint', 0]]);
    assert.equal(gh.pulls.length, 1);
    const pr = gh.pulls[0];
    assert.equal(pr.head, `docket/ci/${a.id}`);
    assert.equal(pr.base, 'main');
    assert.equal(pr.draft, true);
    assert.equal(pr.state, 'closed', 'the CI pull request is closed afterwards');
    assert.match(pr.title, /^\[docket ci\] Change with CI/);
    assert.equal(t.remoteGit(['branch', '--list', 'docket/ci/*']), '', 'the CI branch is deleted');
    assert.match(t.remoteGit(['log', '-1', '--format=%B', 'main']), /Docket-Evidence: github:test, github:lint passed on the merge result/);
    assert.ok(gh.polls >= 2, 'it waited for the running job');
  } finally { await t.done(); }
});

test('GitHub CI: a failing job hands the attempt back with the link to the run', async () => {
  const t = await ciSetup();
  try {
    const { s } = await land(t, 'bot', { 'src/app.txt': 'x\n', CI_FAIL: '1\n' });
    assert.equal(s.status, 'failed');
    assert.match(s.reason, /check "github:test" exited 1/);
    assert.match(s.evidence.checks.find((c) => c.name === 'github:test').output, /failure\nhttps:\/\/github\.example\/run\/1/);
    assert.equal(gh.pulls[0].state, 'closed');
  } finally { await t.done(); }
});

test('GitHub CI: changes to workflows need a person, and an approval does not run CI twice', async () => {
  const t = await ciSetup();
  try {
    const { s, a } = await land(t, 'bot', { '.github/workflows/ci.yml': 'on: pull_request\n' });
    assert.equal(s.status, 'awaiting-approval', s.reason);
    assert.match(s.evidence.because[0], /CI runs on GitHub/);
    await t.as('ana').approve(a.id);
    await t.server.drain();
    const done = await t.as('ana').attempt(a.id);
    assert.equal(done.status, 'merged', done.reason);
    assert.equal(gh.pulls.length, 1, 'the evidence from before the approval was reused');
    assert.ok(done.evidence.reusedFrom);
  } finally { await t.done(); }
});

test('GitHub CI: plans without draft pull requests get a normal one', async () => {
  const t = await ciSetup({ noDraft: true });
  try {
    const { s } = await land(t, 'bot', { 'src/app.txt': 'nd\n' });
    assert.equal(s.status, 'merged', s.reason);
    assert.equal(gh.pulls[0].draft, false);
  } finally { await t.done(); }
});

test('GitHub CI: "draft": false opens a pull request that is ready for review', async () => {
  const t = await ciSetup({ skipDraft: true, ci: { draft: false } });
  try {
    const { s } = await land(t, 'bot', { 'src/app.txt': 'ready\n' });
    assert.equal(s.status, 'merged', s.reason);
    assert.equal(gh.pulls[0].draft, false);
    assert.equal(s.evidence.checks.find((c) => c.name === 'github:test').code, 0);
  } finally { await t.done(); }
});

test('GitHub CI: a required check skipped on a draft counts as passed by default, like branch protection', async () => {
  const t = await ciSetup({ skipDraft: true });
  try {
    const { s } = await land(t, 'bot', { 'src/app.txt': 'skipped\n' });
    assert.equal(s.status, 'merged', s.reason);
    assert.equal(gh.pulls[0].draft, true);
    // Allowed, but not silent: the evidence says it did not run and points at the draft.
    const test = s.evidence.checks.find((c) => c.name === 'github:test');
    assert.equal(test.code, 0);
    assert.match(test.output, /skipped, so it did not run, and counted as passed/);
    assert.match(test.output, /"draft": false/);
    assert.ok(!s.evidence.checks.find((c) => c.name === 'github:lint').output, 'checks that ran say nothing');
  } finally { await t.done(); }
});

test('GitHub CI: with "skipped": "fail" a required check that did not run is no evidence', async () => {
  const t = await ciSetup({ skipDraft: true, ci: { skipped: 'fail' } });
  try {
    const { s } = await land(t, 'bot', { 'src/app.txt': 'skipped\n' });
    assert.equal(s.status, 'failed');
    assert.match(s.reason, /check "github:test" exited 1/);
    assert.match(s.evidence.checks.find((c) => c.name === 'github:test').output, /skipped, so it did not run/);
  } finally { await t.done(); }
});

test('GitHub CI: ci.mustRun refuses a skip only for changes under its paths', async () => {
  const t = await ciSetup({ skipDraft: true, ci: { mustRun: { test: ['src/**'] } } });
  try {
    const { s } = await land(t, 'bot', { 'src/app.txt': 'must run\n' });
    assert.equal(s.status, 'failed');
    assert.match(s.evidence.checks.find((c) => c.name === 'github:test').output, /must run for \("ci": \{ "mustRun" \}\)/);
    const { s: docs } = await land(t, 'bot', { 'notes/x.txt': 'not under src\n' }, 'Notes');
    assert.equal(docs.status, 'merged', docs.reason);
    assert.match(docs.evidence.checks.find((c) => c.name === 'github:test').output, /counted as passed/);
  } finally { await t.done(); }
});

test('GitHub CI: a token without the permissions fails the attempt with what to add', async () => {
  const t = await ciSetup({ deny: true });
  try {
    const { s } = await land(t, 'bot', { 'src/app.txt': 'no\n' });
    assert.equal(s.status, 'failed');
    assert.match(s.evidence.checks[0].output, /needs Pull requests read and write/);
    assert.equal(t.remoteGit(['branch', '--list', 'docket/ci/*']), '');
  } finally { await t.done(); }
});

test('GitHub CI: the CI pull request carries the intent description, for workflows that read the body', async () => {
  const t = await ciSetup();
  try {
    const c = t.as('bot');
    const i = await c.file({ title: 'PROJ-9 Body', description: '## Why\nIt matters.\n\nSATISFIES: R-4' });
    const a = await c.start(i.id);
    t.work(a, { 'src/app.txt': 'body\n' });
    await c.submit(a.id);
    await t.server.drain();
    assert.equal((await c.attempt(a.id)).status, 'merged');
    assert.match(gh.pulls[0].body, /^docket is checking attempt/);
    assert.match(gh.pulls[0].body, /\n---\n\n## Why\nIt matters\.\n\nSATISFIES: R-4$/);
  } finally { await t.done(); }
});

// ---- "keepPullForApproval": the CI pull request stays open while the attempt waits for a person

const KEEP = { ci: { keepPullForApproval: true } };
const ciBranches = (t) => t.remoteGit(['branch', '--list', 'docket/ci/*']);

/** An attempt changing secure/** (a "human" rule) that passed CI and now waits, with its pull request kept. */
async function waiting(t, title = 'Secure change') {
  const r = await land(t, 'bot', { 'secure/keys.txt': 'rotated\n' }, title);
  assert.equal(r.s.status, 'awaiting-approval', r.s.reason);
  return r;
}

test('keepPullForApproval: an attempt waiting for a person keeps its CI pull request open, on the attempt and in the queue', async () => {
  const t = await ciSetup(KEEP);
  try {
    const c = t.as('bot');
    const i = await c.file({ title: 'Secure change', description: '## Why\nKeys rotate.' });
    const a = await c.start(i.id);
    t.work(a, { 'secure/keys.txt': 'rotated\n' });
    await c.submit(a.id);
    await t.server.drain();
    const s = await c.attempt(a.id);
    assert.equal(s.status, 'awaiting-approval', s.reason);
    const pr = gh.pulls[0];
    assert.equal(pr.state, 'open', 'still open for people to find');
    assert.equal(ciBranches(t), `docket/ci/${a.id}`, 'and its branch stays');
    const ciPull = { number: 1, url: 'https://github.example/o/r/pull/1', branch: `docket/ci/${a.id}`, head: pr.sha };
    assert.deepEqual(s.ciPull, ciPull);
    assert.equal(t.remoteGit(['rev-parse', `docket/ci/${a.id}`]), pr.sha);
    const q = await t.as('ana').queue();
    assert.deepEqual(q.waiting.find((w) => w.id === a.id).ciPull, ciPull);
    // The pull request says what it is now: waiting, why, how it lands, and not to merge it. The spec stays below.
    assert.match(pr.title, /^\[docket: waiting for approval\] Secure change/);
    assert.match(pr.body, /waiting for a person's approval/);
    assert.match(pr.body, /because of: secure\/keys\.txt/);
    assert.match(pr.body, /An approval recorded in docket lands it/);
    assert.match(pr.body, /Do not merge this pull request on GitHub/);
    assert.match(pr.body, /docket closes this pull request when the attempt stops waiting/);
    assert.match(pr.body, /\n---\n\n## Why\nKeys rotate\.$/);
    assert.deepEqual(pr.comments, []);
  } finally { await t.done(); }
});

test('keepPullForApproval: an approval lands on the same evidence, then closes the pull request naming the commit', async () => {
  const t = await ciSetup(KEEP);
  try {
    const { a } = await waiting(t);
    await t.as('ana').approve(a.id);
    await t.server.drain();
    const done = await t.as('ana').attempt(a.id);
    assert.equal(done.status, 'merged', done.reason);
    assert.ok(done.evidence.reusedFrom, 'no second CI run');
    assert.equal(gh.pulls.length, 1);
    assert.equal(done.ciPull, null);
    const pr = gh.pulls[0];
    assert.equal(pr.state, 'closed');
    assert.equal(done.mergeCommit, t.remoteGit(['rev-parse', 'main']), 'the base was updated first');
    assert.deepEqual(pr.comments, [`Approved by ana; landed on main as ${done.mergeCommit}. docket pushed its own commit, so this pull request is closed, not merged.`]);
    assert.equal(ciBranches(t), '');
  } finally { await t.done(); }
});

test('keepPullForApproval: no person needed, or failing checks: closed and deleted as without it', async () => {
  const t = await ciSetup(KEEP);
  try {
    const { s } = await land(t, 'bot', { 'src/app.txt': 'auto\n' }, 'Auto');
    assert.equal(s.status, 'merged', s.reason);
    assert.equal(gh.pulls[0].state, 'closed');
    assert.deepEqual(gh.pulls[0].comments, []);
    assert.ok(!s.ciPull);
    assert.equal(ciBranches(t), '');
    const { s: f } = await land(t, 'bot', { 'secure/keys.txt': 'x\n', CI_FAIL: '1\n' }, 'Fails');
    assert.equal(f.status, 'failed');
    assert.equal(gh.pulls[1].state, 'closed');
    assert.ok(!f.ciPull);
    assert.equal(ciBranches(t), '');
  } finally { await t.done(); }
});

test('keepPullForApproval off (the default): a waiting attempt\'s CI pull request is closed as before', async () => {
  const t = await ciSetup();
  try {
    const { s } = await land(t, 'bot', { 'secure/keys.txt': 'off\n' });
    assert.equal(s.status, 'awaiting-approval');
    assert.equal(gh.pulls[0].state, 'closed');
    assert.match(gh.pulls[0].title, /^\[docket ci\]/);
    assert.ok(!s.ciPull);
    assert.equal(ciBranches(t), '');
    assert.equal((await t.as('ana').queue()).waiting[0].ciPull, null);
  } finally { await t.done(); }
});

test('keepPullForApproval: rejecting or abandoning closes the pull request and says why', async () => {
  const t = await ciSetup(KEEP);
  try {
    const { a } = await waiting(t, 'One');
    await t.as('ana').reject(a.id, { reason: 'too risky' });
    await t.server.drain();
    assert.equal(gh.pulls[0].state, 'closed');
    assert.deepEqual(gh.pulls[0].comments, ['Rejected by ana: too risky.']);
    assert.equal((await t.as('ana').attempt(a.id)).ciPull, null);
    const { a: b } = await waiting(t, 'Two');
    await t.as('bot').abandon(b.id, { reason: 'wrong approach' });
    await t.server.drain();
    assert.equal(gh.pulls[1].state, 'closed');
    assert.deepEqual(gh.pulls[1].comments, ['Abandoned by bot: wrong approach.']);
    assert.equal(ciBranches(t), '');
  } finally { await t.done(); }
});

test('keepPullForApproval: another attempt merging supersedes it, and the pull request says which', async () => {
  const t = await ciSetup(KEEP);
  try {
    const { c, i, a } = await waiting(t);
    const b = await c.start(i.id);
    t.work(b, { 'src/app.txt': 'other way\n' });
    await c.submit(b.id);
    await t.server.drain();
    assert.equal((await c.attempt(b.id)).status, 'merged');
    assert.equal((await c.attempt(a.id)).status, 'superseded');
    assert.equal(gh.pulls[0].state, 'closed');
    assert.deepEqual(gh.pulls[0].comments, [`Superseded: attempt ${b.id} merged first.`]);
    assert.equal(ciBranches(t), '');
  } finally { await t.done(); }
});

test('keepPullForApproval: a newer push closes the old pull request, and the new check keeps its own', async () => {
  const t = await ciSetup(KEEP);
  try {
    const { c, a } = await waiting(t);
    t.work(a, { 'secure/keys.txt': 'rotated again\n' });
    await c.submit(a.id);
    await t.server.drain();
    const s = await c.attempt(a.id);
    assert.equal(s.status, 'awaiting-approval', s.reason);
    assert.equal(gh.pulls.length, 2);
    assert.equal(gh.pulls[0].state, 'closed');
    assert.deepEqual(gh.pulls[0].comments, ['A newer push replaced this; a new check runs.']);
    assert.equal(gh.pulls[1].state, 'open');
    assert.equal(s.ciPull.number, 2);
    assert.equal(s.ciPull.head, gh.pulls[1].sha);
    assert.equal(ciBranches(t), `docket/ci/${a.id}`);
  } finally { await t.done(); }
});

test('keepPullForApproval: when the base moved before an approved attempt lands, CI runs again and the old pull request says so', async () => {
  const t = await ciSetup(KEEP);
  try {
    const { a } = await waiting(t);
    const { s: other } = await land(t, 'bot2', { 'docs/readme.txt': 'moved\n' }, 'Move main');
    assert.equal(other.status, 'merged');
    await t.as('ana').approve(a.id);
    await t.server.drain();
    const done = await t.as('ana').attempt(a.id);
    assert.equal(done.status, 'merged', done.reason);
    assert.ok(!done.evidence.reusedFrom, 'a new merge result needs new evidence');
    assert.deepEqual(gh.pulls[0].comments, ['The change or its base moved since this check: docket runs a new one on the new merge result.']);
    assert.ok(gh.pulls.every((p) => p.state === 'closed'));
    assert.equal(ciBranches(t), '');
  } finally { await t.done(); }
});

test('policy: intents is validated', async () => {
  const { parsePolicy, intentProblems } = await import('../src/policy.js');
  assert.equal(parsePolicy('{}').intents, null);
  assert.equal(parsePolicy('{"intents":{}}').intents, null, 'no rule, no restriction');
  assert.throws(() => parsePolicy('{"intents":{"titlePattern":"("}}'), /intents.titlePattern is not a valid regular expression/);
  assert.throws(() => parsePolicy('{"intents":{"minDescription":-1}}'), /minDescription/);
  assert.throws(() => parsePolicy('{"intents":{"descriptionMatches":"Why"}}'), /descriptionMatches is a list/);
  assert.throws(() => parsePolicy('{"intents":{"descriptionMatches":["["]}}'), /descriptionMatches\[0\]/);
  const p = parsePolicy('{"intents":{"titlePattern":"^[A-Z]+-\\\\d+ ","descriptionMatches":["^why"]}}');
  assert.deepEqual(intentProblems({ title: 'ABC-1 x', description: 'Some text\nWHY it matters' }, p), [], 'description patterns ignore case and match per line');
  assert.equal(intentProblems({ title: 'x', description: '' }, p).length, 2);
});

test('policy: ci is validated', async () => {
  const { parsePolicy, verdict } = await import('../src/policy.js');
  assert.throws(() => parsePolicy('{"ci":{"github":[]}}'), /ci is/);
  assert.throws(() => parsePolicy('{"ci":{"github":["t"],"trigger":"tag"}}'), /trigger/);
  const p = parsePolicy('{"ci":{"github":"*"}}');
  assert.deepEqual(p.ci, { github: '*', trigger: 'pull_request', timeoutSec: 1800, draft: true, skipped: 'pass', mustRun: {}, keepPullForApproval: false });
  assert.throws(() => parsePolicy('{"ci":{"github":["t"],"draft":"no"}}'), /ci.draft/);
  assert.throws(() => parsePolicy('{"ci":{"github":["t"],"skipped":"ignore"}}'), /ci.skipped/);
  assert.deepEqual(parsePolicy('{"ci":{"github":["t"],"draft":false,"skipped":"fail"}}').ci, { github: ['t'], trigger: 'pull_request', timeoutSec: 1800, draft: false, skipped: 'fail', mustRun: {}, keepPullForApproval: false });
  assert.equal(parsePolicy('{"ci":{"github":["t"],"keepPullForApproval":true}}').ci.keepPullForApproval, true);
  assert.throws(() => parsePolicy('{"ci":{"github":["t"],"keepPullForApproval":"yes"}}'), /ci.keepPullForApproval is true or false/);
  assert.throws(() => parsePolicy('{"ci":{"github":["t"],"trigger":"push","keepPullForApproval":true}}'), /needs "trigger": "pull_request"/);
  assert.equal(verdict(['src/a.js'], p).mode, 'auto', 'GitHub CI alone counts as evidence');
});
