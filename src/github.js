import { run } from './git.js';

// Waiting for GitHub Actions (or anything else that reports check runs or commit statuses to GitHub) on one commit.
// docket pushes the merge result to docket/ci/<attempt> and, by default, opens a pull request from it into the base, so
// the repository's existing pull_request workflows run unchanged. It watches the commit until the required checks
// finish, then closes the pull request (docket merges by pushing, never through it). With "trigger": "push" it only
// pushes the branch, for workflows that run on push.
//
// The token is the server's DOCKET_GIT_TOKEN. A fine-grained token needs, besides Contents read and write:
// Pull requests read and write (for the default trigger), Checks read-only and Commit statuses read-only.

const PASS = new Set(['success', 'neutral', 'skipped']);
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

/** Open a pull request from `branch` into `base` so pull_request workflows run. Draft where the plan allows it. */
export async function openCiPull({ repo, branch, base, title, body }) {
  const ask = (draft) => api(`/repos/${repo}/pulls`, { method: 'POST', body: { title: `[docket ci] ${title}`.slice(0, 250), head: branch, base, body, draft } });
  try { return await ask(true); } catch (e) {
    if (e.status === 422 && /draft/i.test(e.message)) return ask(false); // drafts need a paid plan on private repositories
    throw e;
  }
}

export async function closeCiPull({ repo, number }) {
  try { await api(`/repos/${repo}/pulls/${number}`, { method: 'PATCH', body: { state: 'closed' } }); } catch { /* best effort */ }
}

/** Everything GitHub knows about a commit's checks, newest run per name: [{ name, done, pass, conclusion, url }]. */
async function report(repo, sha) {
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
export async function waitForGithub({ repo, sha, required, timeoutSec = 1800, pollMs = Number(process.env.DOCKET_CI_POLL_MS ?? 10_000), settleSec = 30, stillWanted = () => true }) {
  const started = Date.now();
  const deadline = started + timeoutSec * 1000;
  const all = required === '*';
  let seen = [];
  for (;;) {
    if (!stillWanted()) return { ok: false, timedOut: false, cancelled: true, results: [] };
    seen = await report(repo, sha);
    const relevant = all ? seen : required.map((n) => seen.find((s) => s.name === n) ?? { name: n, done: false, pass: false, conclusion: 'not started', url: null });
    const failed = relevant.filter((s) => s.done && !s.pass);
    const settled = all ? Date.now() - started >= settleSec * 1000 && relevant.length > 0 : true;
    if (failed.length || (settled && relevant.length && relevant.every((s) => s.done))) {
      return { ok: !failed.length, timedOut: false, results: relevant.map((s) => toResult(s, started)) };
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
    output: s.pass ? '' : `${s.name}: ${pending ? (timedOut ? `still ${s.conclusion} when docket stopped waiting` : s.conclusion) : s.conclusion}${s.url ? `\n${s.url}` : ''}`,
  };
}
