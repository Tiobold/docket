import { run } from './git.js';

// Waiting for GitHub Actions (or anything else that reports check runs or commit statuses to GitHub) on one commit.
// docket pushes the merge result to docket/ci/<attempt> and, by default, opens a pull request from it into the base, so
// the repository's existing pull_request workflows run unchanged. It watches the commit until the required checks
// finish, then closes the pull request (docket merges by pushing, never through it). With "keepPullForApproval" a pull
// request whose attempt then waits for a person stays open until the attempt leaves the wait. With "trigger": "push" it
// only pushes the branch, for workflows that run on push.
//
// The token is the server's DOCKET_GIT_TOKEN. A fine-grained token needs, besides Contents read and write:
// Pull requests read and write (for the default trigger), Checks read-only and Commit statuses read-only.

const PASSING = new Set(['success', 'neutral', 'skipped']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** owner/name of the GitHub repository behind a remote, or null. DOCKET_GITHUB_REPO overrides it. */
export function githubRepo(cwd, remote) {
  if (process.env.DOCKET_GITHUB_REPO) return process.env.DOCKET_GITHUB_REPO;
  const url = run(['remote', 'get-url', remote], { cwd }).out.trim();
  const m = url.match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

async function api(path, { method = 'GET', body } = {}) {
  const base = (process.env.DOCKET_GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
  const token = process.env.DOCKET_GIT_TOKEN;
  const res = await fetch(base + path, {
    method,
    body: body ? JSON.stringify(body) : undefined,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'docket', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  if (res.status === 403 || res.status === 401 || res.status === 404) {
    const need = path.includes('/pulls') ? 'Pull requests read and write' : 'Checks and Commit statuses read';
    throw new Error(`GitHub answered ${res.status} on ${method} ${path}: the server's token needs ${need} access to this repository`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const e = new Error(`GitHub answered ${res.status} on ${method} ${path}: ${text.slice(0, 300)}`);
    e.status = res.status;
    throw e;
  }
  return res.status === 204 ? null : res.json();
}

/**
 * Open a pull request from `branch` into `base` so pull_request workflows run. Draft where the plan allows it, unless
 * `draft` is false: some workflows skip draft pull requests, and a skipped required check is no evidence.
 */
export async function openCiPull({ repo, branch, base, title, body, draft = true }) {
  const ask = (asDraft) => api(`/repos/${repo}/pulls`, { method: 'POST', body: { title: `[docket ci] ${title}`.slice(0, 250), head: branch, base, body, draft: asDraft } });
  if (!draft) return ask(false);
  try { return await ask(true); } catch (e) {
    if (e.status === 422 && /draft/i.test(e.message)) return ask(false); // drafts need a paid plan on private repositories
    throw e;
  }
}

/** Close a CI pull request, first saying why when there is a `comment`. Best effort: it never throws. */
export async function closeCiPull({ repo, number, comment = null }) {
  if (comment) try { await api(`/repos/${repo}/issues/${number}/comments`, { method: 'POST', body: { body: comment } }); } catch { /* best effort */ }
  try { await api(`/repos/${repo}/pulls/${number}`, { method: 'PATCH', body: { state: 'closed' } }); } catch { /* best effort */ }
}

/** Everything GitHub knows about a commit's checks, newest run per name: [{ name, done, pass, conclusion, url }]. */
async function report(repo, sha) {
  const PASS = PASSING;
  const [runs, status] = await Promise.all([
    api(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`),
    api(`/repos/${repo}/commits/${sha}/status?per_page=100`),
  ]);
  const byName = new Map();
  for (const r of (runs.check_runs ?? []).sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)))) {
    byName.set(r.name, { name: r.name, done: r.status === 'completed', pass: r.status === 'completed' && PASS.has(r.conclusion), conclusion: r.conclusion ?? r.status, url: r.html_url ?? r.details_url ?? null });
  }
  for (const s of status.statuses ?? []) {
    if (byName.has(s.context)) continue;
    byName.set(s.context, { name: s.context, done: s.state !== 'pending', pass: s.state === 'success', conclusion: s.state, url: s.target_url ?? null });
  }
  return [...byName.values()];
}

/**
 * Wait for the required checks on `sha`. `required` is a list of check names, or '*' for "whatever runs, all of it"
 * (then at least one must appear, and docket waits settleSec for late starters). Resolves to
 * { ok, timedOut, results: [{ name, code, ms, output }] } in the same shape as local checks.
 */
export async function waitForGithub({ repo, sha, required, timeoutSec = 1800, pollMs = Number(process.env.DOCKET_CI_POLL_MS ?? 10_000), settleSec = 30, stillWanted = () => true, skipped = 'pass', draftPull = false, mustRun = [] }) {
  const started = Date.now();
  const deadline = started + timeoutSec * 1000;
  const all = required === '*';
  let seen = [];
  for (;;) {
    if (!stillWanted()) return { ok: false, timedOut: false, cancelled: true, results: [] };
    seen = await report(repo, sha);
    const wanted = all ? [...seen.map((s) => s.name), ...mustRun.filter((n) => !seen.some((s) => s.name === n))] : required;
    // A skipped check is no evidence where it has to run: "skipped": "fail" for named checks, or ci.mustRun for this change.
    const strict = (name) => mustRun.includes(name) ? 'mustRun' : !all && skipped === 'fail' ? 'skipped' : null;
    const relevant = wanted.map((n) => {
      const s = seen.find((x) => x.name === n) ?? { name: n, done: false, pass: false, conclusion: 'not started', url: null };
      return s.pass && s.conclusion === 'skipped' && strict(n) ? { ...s, pass: false, why: strict(n) } : s;
    });
    const failed = relevant.filter((s) => s.done && !s.pass);
    const settled = all ? Date.now() - started >= settleSec * 1000 && relevant.length > 0 : true;
    if (failed.length || (settled && relevant.length && relevant.every((s) => s.done))) {
      // A named check that passed by being skipped is allowed ("skipped": "pass"), but it is no evidence: say so where
      // people read the evidence, and on a draft pull request name the likely cause.
      const note = (s) => (!all && s.pass && s.conclusion === 'skipped' ? `${s.name}: skipped, so it did not run, and counted as passed ("ci": { "skipped": "pass" }).${draftPull ? ' The CI pull request was a draft: if this workflow skips drafts, set "ci": { "draft": false } so it runs, and "skipped": "fail" so a check that did not run is never evidence.' : ' Set "ci": { "skipped": "fail" } if this check must always run.'}${s.url ? `\n${s.url}` : ''}` : null);
      return { ok: !failed.length, timedOut: false, results: relevant.map((s) => ({ ...toResult(s, started), ...(note(s) ? { output: note(s), skipped: true } : {}) })) };
    }
    if (Date.now() >= deadline) {
      const results = (relevant.length ? relevant : [{ name: 'github', done: false, conclusion: 'nothing reported' }]).map((s) => toResult(s, started, true));
      return { ok: false, timedOut: true, results };
    }
    await sleep(pollMs);
  }
}

function toResult(s, started, timedOut = false) {
  const pending = !s.done;
  return {
    name: `github:${s.name}`,
    code: s.pass ? 0 : pending ? null : 1,
    timedOut: timedOut && pending,
    ms: Date.now() - started,
    output: s.pass ? '' : `${s.name}: ${pending ? (timedOut ? `still ${s.conclusion} when docket stopped waiting` : s.conclusion) : s.conclusion === 'skipped' ? (s.why === 'mustRun' ? 'skipped, so it did not run, and this change touches paths that docket.json says it must run for ("ci": { "mustRun" }): a check that did not run is no evidence' : 'skipped, so it did not run (docket.json has "ci": { "skipped": "fail" }: a check that did not run is no evidence)') : s.conclusion}${s.url ? `\n${s.url}` : ''}`,
  };
}

// ---- landing through GitHub's merge queue
//
// docket opens a pull request from the attempt's own branch and adds it to the queue. GitHub tests it on top of what is
// ahead of it and merges it or takes it out; docket watches the pull request and reports back. Branch protection stays
// on: the server's token needs no bypass, because every merge is a pull request merged by GitHub.

async function graphql(query, variables) {
  const base = (process.env.DOCKET_GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
  const url = process.env.DOCKET_GITHUB_GRAPHQL || (base === 'https://api.github.com' ? 'https://api.github.com/graphql' : `${base}/graphql`);
  const token = process.env.DOCKET_GIT_TOKEN;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'docket', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`GitHub GraphQL answered ${res.status}${res.status === 401 || res.status === 403 ? ': check the server token\'s Pull requests and Contents permissions' : ''}`);
  const data = await res.json();
  if (data.errors?.length) {
    const e = new Error(data.errors.map((x) => x.message).join('; '));
    e.graphql = true;
    throw e;
  }
  return data.data;
}

/** Open (or find again) the pull request for an attempt's branch. */
export async function openLandingPull({ repo, branch, base, title, body }) {
  try {
    return await api(`/repos/${repo}/pulls`, { method: 'POST', body: { title: title.slice(0, 250), head: branch, base, body } });
  } catch (e) {
    if (e.status !== 422 || !/already exists/i.test(e.message)) throw e;
    const [owner] = repo.split('/');
    const open = await api(`/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`);
    if (!open?.[0]) throw e;
    return open[0];
  }
}

export async function updatePullBody({ repo, number, title, body }) {
  await api(`/repos/${repo}/pulls/${number}`, { method: 'PATCH', body: { title: title.slice(0, 250), body } });
}

/**
 * Put a pull request in the merge queue. If GitHub will not take it yet (a required review, a required check that runs
 * on pull requests), turn on auto-merge instead: GitHub then queues it as soon as it can. Returns 'queued' or 'waiting'.
 */
export async function enqueue({ nodeId, head }) {
  try {
    await graphql('mutation Enqueue($id: ID!, $head: GitObjectID) { enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) { mergeQueueEntry { state position } } }', { id: nodeId, head });
    return 'queued';
  } catch (first) {
    if (!first.graphql) throw first;
    try {
      await graphql('mutation AutoMerge($id: ID!, $head: GitObjectID) { enablePullRequestAutoMerge(input: { pullRequestId: $id, expectedHeadOid: $head }) { pullRequest { number } } }', { id: nodeId, head });
      return 'waiting';
    } catch (second) {
      throw new Error(`GitHub would not queue the pull request: ${first.message}; nor turn on auto-merge: ${second.message}. Is the merge queue enabled for the base branch, and "Allow auto-merge" on in the repository settings?`);
    }
  }
}

/**
 * Where a landing pull request stands: { state: 'merged'|'closed'|'queued'|'waiting'|'removed', mergeCommit, reason,
 * position, url }. `since` (ms) ignores removals from before docket queued it this time.
 */
export async function landingState({ repo, number, since = 0 }) {
  const [owner, name] = repo.split('/');
  const d = await graphql(`query Landing($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) { pullRequest(number: $number) {
      state merged url headRefOid mergeCommit { oid }
      mergeQueueEntry { state position }
      autoMergeRequest { enabledAt }
      timelineItems(last: 10, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) { nodes { ... on RemovedFromMergeQueueEvent { createdAt reason } } }
    } } }`, { owner, name, number });
  const pr = d?.repository?.pullRequest;
  if (!pr) throw new Error(`pull request #${number} is gone`);
  const url = pr.url;
  if (pr.merged) return { state: 'merged', mergeCommit: pr.mergeCommit?.oid ?? null, url };
  if (pr.state === 'CLOSED') return { state: 'closed', url };
  if (pr.mergeQueueEntry) return { state: 'queued', position: pr.mergeQueueEntry.position, url };
  const removed = (pr.timelineItems?.nodes ?? []).filter((n) => n?.createdAt && Date.parse(n.createdAt) >= since).pop();
  if (removed) return { state: 'removed', reason: removed.reason || 'removed from the merge queue', url };
  if (pr.autoMergeRequest) return { state: 'waiting', url };
  return { state: 'removed', reason: 'left the merge queue (a new push to the branch, or someone took it out)', url };
}
