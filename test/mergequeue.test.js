import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { setup, POLICY, sh } from './helpers.js';

// A fake GitHub with a merge queue, acting on the test's bare "remote" like GitHub acts on a repository: a queued pull
// request is tested on the second look (a commit containing CI_FAIL fails), then squash-merged into the base with the
// pull request's title and body as the message, or taken out on a conflict. With requireReview, it will not queue a
// pull request until it is approved, but honours auto-merge once it is.
const gh = { pulls: [], requireReview: false, remote: null, release: true };
const G = (args, input) => {
  const r = spawnSync('git', args, { cwd: gh.remote, input, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'GitHub', GIT_AUTHOR_EMAIL: 'noreply@github.com', GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: 'noreply@github.com' } });
  return { ok: r.status === 0, status: r.status, out: (r.stdout ?? '').trim() };
};
function advance(pr) {
  if (pr.autoMerge && !pr.queued && (!gh.requireReview || pr.approved)) { pr.queued = true; pr.seen = 0; }
  if (!pr.queued || !gh.release) return; // the test decides when the queue moves
  if (++pr.seen < 2) return;
  const remove = (reason) => { pr.queued = false; pr.autoMerge = false; pr.removed.push({ createdAt: new Date().toISOString(), reason }); };
  const head = G(['rev-parse', `refs/heads/${pr.head}`]).out;
  if (G(['cat-file', '-e', `${head}:CI_FAIL`]).ok) return remove('FAILED_CHECKS');
  const base = G(['rev-parse', `refs/heads/${pr.base}`]).out;
  const tree = G(['merge-tree', '--write-tree', base, head]);
  if (!tree.ok) return remove('MERGE_CONFLICT');
  const commit = G(['commit-tree', tree.out.split('\n')[0], '-p', base, '-m', `${pr.title} (#${pr.number})\n\n${pr.body}`]).out;
  G(['update-ref', `refs/heads/${pr.base}`, commit]);
  Object.assign(pr, { merged: true, state: 'MERGED', queued: false, mergeCommit: commit });
}

let server;
before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const u = new URL(req.url, 'http://x');
    let m;
    if (req.method === 'POST' && u.pathname === '/repos/o/r/pulls') {
      const b = JSON.parse(body);
      if (gh.pulls.some((p) => p.head === b.head && p.state === 'OPEN')) return json(422, { message: 'Validation Failed: A pull request already exists for o:' + b.head });
      const pr = { number: gh.pulls.length + 1, node_id: `PR_${gh.pulls.length + 1}`, html_url: `https://github.example/o/r/pull/${gh.pulls.length + 1}`, ...b, state: 'OPEN', merged: false, queued: false, autoMerge: false, approved: false, removed: [] };
      gh.pulls.push(pr);
      return json(201, pr);
    }
    if (req.method === 'GET' && u.pathname === '/repos/o/r/pulls') {
      const head = u.searchParams.get('head')?.split(':')[1];
      return json(200, gh.pulls.filter((p) => p.state === 'OPEN' && (!head || p.head === head)));
    }
    if (req.method === 'PATCH' && (m = u.pathname.match(/^\/repos\/o\/r\/pulls\/(\d+)$/))) {
      const pr = gh.pulls[Number(m[1]) - 1];
      const b = JSON.parse(body);
      Object.assign(pr, { title: b.title ?? pr.title, body: b.body ?? pr.body, ...(b.state === 'closed' ? { state: 'CLOSED' } : {}) });
      return json(200, pr);
    }
    if (req.method === 'POST' && u.pathname === '/graphql') {
      const { query, variables: v } = JSON.parse(body);
      const byNode = gh.pulls.find((p) => p.node_id === v.id);
      if (/mutation Enqueue/.test(query)) {
        if (gh.requireReview && !byNode.approved) return json(200, { errors: [{ message: 'Pull request is not mergeable: at least 1 approving review is required' }] });
        if (G(['rev-parse', `refs/heads/${byNode.head}`]).out !== v.head) return json(200, { errors: [{ message: 'head moved' }] });
        Object.assign(byNode, { queued: true, seen: 0 });
        return json(200, { data: { enqueuePullRequest: { mergeQueueEntry: { state: 'QUEUED', position: 1 } } } });
      }
      if (/mutation AutoMerge/.test(query)) { byNode.autoMerge = true; return json(200, { data: { enablePullRequestAutoMerge: { pullRequest: { number: byNode.number } } } }); }
      if (/query Landing/.test(query)) {
        const pr = gh.pulls[v.number - 1];
        // A branch deleted under an open pull request closes it, as on GitHub.
        if (pr.state === 'OPEN' && !G(['rev-parse', '--verify', '-q', `refs/heads/${pr.head}`]).ok) pr.state = 'CLOSED';
        if (pr.state === 'OPEN') advance(pr);
        return json(200, { data: { repository: { pullRequest: {
          state: pr.state, merged: pr.merged, url: pr.html_url, headRefOid: null, mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null,
          mergeQueueEntry: pr.queued ? { state: 'QUEUED', position: 1 } : null,
          autoMergeRequest: pr.autoMerge ? { enabledAt: new Date().toISOString() } : null,
          timelineItems: { nodes: pr.removed },
        } } } });
      }
    }
    return json(404, { message: 'not found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.DOCKET_GITHUB_API = `http://127.0.0.1:${server.address().port}`;
  process.env.DOCKET_GITHUB_REPO = 'o/r';
  process.env.DOCKET_LANDING_POLL_MS = '0';
});
after(() => { server.close(); for (const k of ['DOCKET_GITHUB_API', 'DOCKET_GITHUB_REPO', 'DOCKET_LANDING_POLL_MS']) delete process.env[k]; });

const MQ = { ...POLICY, checks: [], land: 'github-merge-queue', rules: [{ paths: ['docket.json'], merge: 'never' }, { paths: ['secure/**'], merge: 'human' }, { paths: ['**'], merge: 'auto' }] };
async function mq(extra = {}) {
  Object.assign(gh, { pulls: [], requireReview: false, release: true }, extra);
  const t = await setup({ policy: MQ });
  gh.remote = t.remote;
  return t;
}
async function submitted(t, who, files, { intentId, title = 'Change' } = {}) {
  const c = t.as(who);
  const i = intentId ? await c.intent(intentId) : await c.file({ title, description: 'Why it matters.' });
  const a = await c.start(i.id);
  const dir = t.work(a, files);
  await c.submit(a.id);
  await t.server.drain();
  return { c, i, a, dir };
}

test('merge queue: a pull request through GitHub\'s queue, merged by GitHub, reported back', async () => {
  const t = await mq({ release: false });
  try {
    const { c, i, a } = await submitted(t, 'bot', { 'src/app.txt': 'mq\n' }, { title: 'Land through the queue' });
    let s = await c.attempt(a.id);
    assert.equal(s.status, 'landing', s.reason);
    assert.equal(s.pull.number, 1);
    assert.equal(gh.pulls[0].head, a.branch, 'the pull request is from the attempt\'s own branch');
    assert.match(s.next[0], /GitHub's merge queue has it \(pull request #1\)/);
    gh.release = true;
    await t.server.drain();
    await t.server.drain();
    s = await c.attempt(a.id);
    assert.equal(s.status, 'merged', s.reason);
    const main = t.remoteGit(['rev-parse', 'main']);
    assert.equal(s.mergeCommit, main);
    const msg = t.remoteGit(['log', '-1', '--format=%B', 'main']);
    assert.match(msg, /^Land through the queue \(#1\)/);
    assert.match(msg, /Docket-Intent: /);
    assert.match(msg, /Docket-Agent: bot/);
    const intent = await c.intent(i.id);
    assert.equal(intent.status, 'merged');
    assert.equal(intent.via, 'github-merge-queue');
    assert.equal(t.remoteGit(['branch', '--list', a.branch]), '');
    const types = (await c.log(10)).map((e) => e.type);
    assert.ok(types.includes('landing') && types.includes('merged'));
  } finally { await t.done(); }
});

test('merge queue: failing CI comes back to the agent; a fix requeues the same pull request', async () => {
  const t = await mq();
  try {
    const { c, a, dir } = await submitted(t, 'bot', { 'src/app.txt': 'x\n', CI_FAIL: '1\n' });
    await t.server.drain();
    let s = await c.attempt(a.id);
    assert.equal(s.status, 'failed');
    assert.match(s.reason, /took pull request #1 out: FAILED_CHECKS/);
    sh(['rm', '-q', 'CI_FAIL'], dir);
    sh(['commit', '-q', '-m', 'fix'], dir);
    sh(['push', '-q', 'origin', a.branch], dir);
    await c.submit(a.id);
    await t.server.drain();
    await t.server.drain();
    s = await c.attempt(a.id);
    assert.equal(s.status, 'merged', s.reason);
    assert.equal(gh.pulls.length, 1, 'the same pull request, queued again');
  } finally { await t.done(); }
});

test('merge queue: a conflict found by GitHub is a conflict for the agent', async () => {
  const t = await mq({ release: false });
  try {
    const { c, a } = await submitted(t, 'bot', { 'src/app.txt': 'mine\n' });
    assert.equal((await c.attempt(a.id)).status, 'landing');
    // Someone lands a conflicting change on main before GitHub gets to it.
    const other = join(t.root, 'other');
    sh(['clone', '-q', t.remote, other], t.root);
    sh(['commit', '-q', '--allow-empty', '-m', 'noop'], other);
    (await import('node:fs')).writeFileSync(join(other, 'src/app.txt'), 'theirs\n');
    sh(['commit', '-qam', 'theirs'], other);
    sh(['push', '-q', 'origin', 'main'], other);
    gh.release = true;
    await t.server.drain();
    await t.server.drain();
    const s = await c.attempt(a.id);
    assert.equal(s.status, 'conflict', s.reason);
    assert.match(s.reason, /MERGE_CONFLICT/);
    assert.match(s.next.join('\n'), /git merge origin\/<base>/);
  } finally { await t.done(); }
});

test('merge queue: when GitHub requires a review, auto-merge queues it once someone approves on GitHub', async () => {
  const t = await mq({ requireReview: true });
  try {
    const { c, a } = await submitted(t, 'bot', { 'src/app.txt': 'reviewed\n' });
    let s = await c.attempt(a.id);
    assert.equal(s.status, 'landing');
    assert.equal(s.landing.state, 'waiting');
    await t.server.drain();
    await t.server.drain();
    assert.equal((await c.attempt(a.id)).status, 'landing', 'still waiting for the review');
    gh.pulls[0].approved = true;
    await t.server.drain();
    await t.server.drain();
    s = await c.attempt(a.id);
    assert.equal(s.status, 'merged', s.reason);
  } finally { await t.done(); }
});

test('merge queue: one attempt per intent in the queue; the winner supersedes the rest', async () => {
  const t = await mq({ release: false });
  try {
    const { c, i, a } = await submitted(t, 'bot', { 'docs/readme.txt': 'a\n' }, { title: 'Docs' });
    const b = await t.as('bot2').start(i.id);
    t.work(b, { 'docs/readme.txt': 'b\n' });
    await t.as('bot2').submit(b.id);
    await t.server.drain();
    const sb = await c.attempt(b.id);
    assert.equal(sb.status, 'failed');
    assert.match(sb.reason, new RegExp(`attempt ${a.id} of this intent is already in GitHub's merge queue`));
    gh.release = true;
    await t.server.drain();
    await t.server.drain();
    assert.equal((await c.attempt(a.id)).status, 'merged');
    assert.equal((await c.attempt(b.id)).status, 'superseded');
    assert.equal(gh.pulls.filter((p) => p.merged).length, 1);
  } finally { await t.done(); }
});

test('merge queue: approvals happen in docket first; a closed pull request is a rejection; revert points at GitHub', async () => {
  const t = await mq({ release: false });
  try {
    const { c, i, a } = await submitted(t, 'bot', { 'secure/keys.txt': 'q\n' });
    assert.equal((await c.attempt(a.id)).status, 'awaiting-approval');
    assert.equal(gh.pulls.length, 0, 'nothing goes to GitHub before a person approves');
    await t.as('ana').approve(a.id);
    await t.server.drain();
    assert.equal((await c.attempt(a.id)).status, 'landing');
    assert.match(gh.pulls[0].body, /Docket-Approved-By: ana/);
    gh.release = true;
    await t.server.drain();
    await t.server.drain();
    assert.equal((await c.attempt(a.id)).status, 'merged');
    await assert.rejects(t.as('ana').revert(i.id), /GitHub's Revert button on it/);

    gh.release = false;
    const { a: a2 } = await submitted(t, 'bot', { 'src/app.txt': 'closed\n' });
    gh.pulls[1].state = 'CLOSED';
    await t.server.drain();
    const s = await c.attempt(a2.id);
    assert.equal(s.status, 'rejected');
    assert.match(s.reason, /was closed on GitHub/);
  } finally { await t.done(); }
});

test('policy: land is validated, and the merge queue counts as evidence', async () => {
  const { parsePolicy, verdict } = await import('../src/policy.js');
  assert.throws(() => parsePolicy('{"land":"github"}'), /land is/);
  const p = parsePolicy('{"land":"github-merge-queue"}');
  assert.equal(verdict(['src/a.js'], p).mode, 'auto');
  assert.equal(verdict(['.github/workflows/ci.yml'], p).mode, 'human');
});
