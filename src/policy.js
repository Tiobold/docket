import { run } from './git.js';
import { POLICY_FILE } from './name.js';
import { matchesAny } from './glob.js';

// docket.json on the base branch. Rules come from the base, so a change can never rewrite the rules it is judged by.
//
// {
//   "checks": [{ "name": "tests", "run": "npm ci && npm test", "timeoutSec": 900 }],
//   "rules": [                                        first rule matching a file decides how it may merge
//     { "paths": [".github/**", "docket.json"], "merge": "never" },   agents may not change these at all
//     { "paths": ["migrations/**", "auth/**"], "merge": "human" },    evidence plus a human approval
//     { "paths": ["**"], "merge": "auto" }                             evidence alone
//   ],
//   "maxLines": 1000, "leaseHours": 4, "maxAttempts": 3, "mergeMethod": "squash",
//   "ownerSelfApproval": true,                        owners may approve their own work; turn off once you are a team
//   "ci": { "github": ["test", "lint"], "trigger": "pull_request", "timeoutSec": 1800, "draft": true, "skipped": "pass" }
//                                                     also wait for these GitHub check runs on the merge result;
//                                                     draft: open the CI pull request as a draft (false: ready for
//                                                     review, for workflows that skip drafts); skipped: whether a
//                                                     named check that reports "skipped" counts as passed
//   "land": "docket"                                  or "github-merge-queue": a pull request through GitHub's queue
// }
//
// With no checks there is no evidence, so nothing merges without a human: "auto" needs at least one check.

const DEFAULTS = { checks: [], rules: [], maxLines: 2000, leaseHours: 4, maxAttempts: 3, mergeMethod: 'squash', ownerSelfApproval: true, land: 'docket' };
const MODES = ['auto', 'human', 'never'];

export class PolicyError extends Error {}

export function parsePolicy(text) {
  let raw;
  try { raw = JSON.parse(text); } catch (e) { throw new PolicyError(`${POLICY_FILE} is not valid JSON: ${e.message}`); }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new PolicyError(`${POLICY_FILE} must be a JSON object`);
  const p = { ...DEFAULTS, ...raw };
  if (!Array.isArray(p.checks) || !p.checks.every((c) => c && typeof c.name === 'string' && typeof c.run === 'string')) {
    throw new PolicyError('checks must be a list of { name, run, timeoutSec? }');
  }
  p.checks = p.checks.map((c) => ({ name: c.name, run: c.run, timeoutSec: Number(c.timeoutSec) > 0 ? Number(c.timeoutSec) : 600 }));
  if (!Array.isArray(p.rules) || !p.rules.every((r) => r && Array.isArray(r.paths) && MODES.includes(r.merge))) {
    throw new PolicyError(`rules must be a list of { paths: [globs], merge: ${MODES.join('|')} }`);
  }
  for (const k of ['maxLines', 'leaseHours', 'maxAttempts']) if (!(Number(p[k]) > 0)) throw new PolicyError(`${k} must be a positive number`);
  if (!['squash', 'merge'].includes(p.mergeMethod)) throw new PolicyError('mergeMethod is squash or merge');
  if (typeof p.ownerSelfApproval !== 'boolean') throw new PolicyError('ownerSelfApproval is true or false');
  if (!['docket', 'github-merge-queue'].includes(p.land)) throw new PolicyError('land is docket (docket pushes the merge) or github-merge-queue');
  if (p.ci !== undefined && p.ci !== null) {
    const c = p.ci;
    const ok = typeof c === 'object' && (c.github === '*' || (Array.isArray(c.github) && c.github.length && c.github.every((n) => typeof n === 'string' && n.trim())));
    if (!ok) throw new PolicyError('ci is { "github": ["job name", ...] or "*", "trigger": "pull_request"|"push", "timeoutSec": 1800, "draft": true|false, "skipped": "pass"|"fail" }');
    if (c.trigger !== undefined && !['pull_request', 'push'].includes(c.trigger)) throw new PolicyError('ci.trigger is pull_request or push');
    if (c.draft !== undefined && typeof c.draft !== 'boolean') throw new PolicyError('ci.draft is true or false');
    if (c.skipped !== undefined && !['pass', 'fail'].includes(c.skipped)) throw new PolicyError('ci.skipped is pass or fail');
    p.ci = {
      github: c.github, trigger: c.trigger ?? 'pull_request', timeoutSec: Number(c.timeoutSec) > 0 ? Number(c.timeoutSec) : 1800,
      draft: c.draft ?? true, skipped: c.skipped ?? 'pass',
    };
  } else p.ci = null;
  return p;
}

export function loadPolicy(baseRef, cwd) {
  const r = run(['show', `${baseRef}:${POLICY_FILE}`], { cwd });
  return r.ok ? parsePolicy(r.out) : { ...DEFAULTS };
}

/** How a file may merge: the first matching rule, else auto. */
export const modeOf = (path, policy) => policy.rules.find((r) => matchesAny(path, r.paths))?.merge ?? 'auto';

/**
 * The merge verdict for a set of changed files: { mode: 'auto'|'human'|'never', because: [...] }.
 * Strictest wins. No checks means no evidence, so at least a human.
 */
export function verdict(paths, policy) {
  const by = { never: [], human: [] };
  for (const p of paths) {
    const m = modeOf(p, policy);
    if (m !== 'auto') by[m].push(p);
  }
  if (by.never.length) return { mode: 'never', because: by.never };
  if (by.human.length) return { mode: 'human', because: by.human };
  const remoteCi = !!policy.ci || policy.land === 'github-merge-queue';
  if (!policy.checks.length && !remoteCi) return { mode: 'human', because: [`no checks in ${POLICY_FILE}: no evidence, so a human decides`] };
  // GitHub runs the workflow files of the commit it is given, so a change to them could make CI pass by definition.
  const workflows = remoteCi ? paths.filter((p) => p.startsWith('.github/')) : [];
  if (workflows.length) return { mode: 'human', because: workflows.map((p) => `${p} (CI runs on GitHub, so changes to its workflows need a person)`) };
  return { mode: 'auto', because: [] };
}
