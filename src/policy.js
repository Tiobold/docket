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
//     { "paths": ["manifest/**"], "merge": "human", "approvers": ["role:manifest.owner"] }
//                                                     ...from one of these people: role:<app role>, group:<group id>,
//                                                     an email, an @domain or a docket name
//     { "paths": ["**"], "merge": "auto" }                             evidence alone
//   ],
//   "maxLines": 1000, "leaseHours": 4, "maxAttempts": 3, "mergeMethod": "squash",
//   "ownerSelfApproval": true,                        owners may approve their own work; turn off once you are a team
//   "ci": { "github": ["test", "lint"], "trigger": "pull_request", "timeoutSec": 1800, "draft": true, "skipped": "pass" }
//                                                     also wait for these GitHub check runs on the merge result;
//                                                     draft: open the CI pull request as a draft (false: ready for
//                                                     review, for workflows that skip drafts); skipped: whether a
//                                                     named check that reports "skipped" counts as passed;
//   "ci": { ..., "mustRun": { "main-validation": ["force-app/**"] } }
//                                                     a check that may skip, except when the change touches these
//   "ci": { ..., "keepPullForApproval": true }        an attempt that passes and waits for a person keeps its CI
//                                                     pull request open (for people to find), until it leaves the wait
//   "land": "docket",                                 or "github-merge-queue": a pull request through GitHub's queue
//   "intents": { "titlePattern": "^[A-Z]+-\\d+ ", "minDescription": 200, "descriptionMatches": ["^#* *Why"],
//                "hint": "start the title with the ticket key; the description is the spec" }
//                                                     what an intent must say before any work starts: spec first.
//                                                     Patterns are regular expressions; descriptionMatches all have
//                                                     to match (case-insensitive, ^ and $ per line)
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
  for (const r of p.rules) {
    if (r.approvers === undefined) continue;
    if (r.merge !== 'human') throw new PolicyError(`approvers only go on rules with "merge": "human" (paths ${r.paths.join(', ')})`);
    if (!Array.isArray(r.approvers) || !r.approvers.length || !r.approvers.every((x) => typeof x === 'string' && x.trim())) throw new PolicyError('approvers is a non-empty list: role:<app role>, group:<group id>, an email, an @domain or a docket name');
    const team = r.approvers.find((x) => /^@[^@]*\//.test(x));
    if (team) throw new PolicyError(`approvers cannot name a GitHub team (${team}): use the matching single sign-on role or group, role:<app role> or group:<group id>`);
    r.approvers = r.approvers.map((x) => x.trim().toLowerCase());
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
    if (c.keepPullForApproval !== undefined && typeof c.keepPullForApproval !== 'boolean') throw new PolicyError('ci.keepPullForApproval is true or false');
    if (c.keepPullForApproval && c.trigger === 'push') throw new PolicyError('ci.keepPullForApproval keeps the CI pull request open, so it needs "trigger": "pull_request"');
    if (c.mustRun !== undefined) {
      const m = c.mustRun;
      const ok2 = m && typeof m === 'object' && !Array.isArray(m) && Object.entries(m).every(([n, g]) => n.trim() && Array.isArray(g) && g.length && g.every((x) => typeof x === 'string' && x.trim()));
      if (!ok2) throw new PolicyError('ci.mustRun is { "check name": ["paths/**", ...] }: that check may not be skipped when the change touches those paths');
      const unknown = c.github === '*' ? [] : Object.keys(m).filter((n) => !c.github.includes(n));
      if (unknown.length) throw new PolicyError(`ci.mustRun names ${unknown.join(', ')}, which ci.github does not wait for`);
    }
    p.ci = {
      github: c.github, trigger: c.trigger ?? 'pull_request', timeoutSec: Number(c.timeoutSec) > 0 ? Number(c.timeoutSec) : 1800,
      draft: c.draft ?? true, skipped: c.skipped ?? 'pass', mustRun: c.mustRun ?? {}, keepPullForApproval: c.keepPullForApproval ?? false,
    };
  } else p.ci = null;
  p.intents = parseIntents(p.intents);
  return p;
}

function parseIntents(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new PolicyError('intents is { "titlePattern": "regex", "minDescription": 200, "descriptionMatches": ["regex", ...], "hint": "..." }');
  const regex = (src, what, flags) => {
    if (typeof src !== 'string' || !src) throw new PolicyError(`${what} is a regular expression, as a string`);
    try { return new RegExp(src, flags); } catch (e) { throw new PolicyError(`${what} is not a valid regular expression: ${e.message}`); }
  };
  if (raw.minDescription !== undefined && !(Number.isInteger(raw.minDescription) && raw.minDescription >= 0)) throw new PolicyError('intents.minDescription is a whole number of characters');
  if (raw.descriptionMatches !== undefined && !Array.isArray(raw.descriptionMatches)) throw new PolicyError('intents.descriptionMatches is a list of regular expressions');
  if (raw.hint !== undefined && typeof raw.hint !== 'string') throw new PolicyError('intents.hint is a string');
  const intents = {
    titlePattern: raw.titlePattern === undefined ? null : regex(raw.titlePattern, 'intents.titlePattern', ''),
    minDescription: raw.minDescription ?? 0,
    descriptionMatches: (raw.descriptionMatches ?? []).map((src, i) => regex(src, `intents.descriptionMatches[${i}]`, 'im')),
    hint: raw.hint ?? '',
  };
  return intents.titlePattern || intents.minDescription || intents.descriptionMatches.length ? intents : null;
}

/** What an intent is missing under the policy's "intents" rules: [] when it may be filed. */
export function intentProblems({ title, description = '' }, policy) {
  const rules = policy.intents;
  if (!rules) return [];
  const problems = [];
  if (rules.titlePattern && !rules.titlePattern.test(title)) problems.push(`the title does not match ${rules.titlePattern.source}`);
  const text = String(description ?? '').trim();
  if (text.length < rules.minDescription) problems.push(`the description has ${text.length} characters, fewer than ${rules.minDescription}`);
  for (const rx of rules.descriptionMatches) if (!rx.test(text)) problems.push(`the description does not match ${rx.source}`);
  return problems;
}

export function loadPolicy(baseRef, cwd) {
  const r = run(['show', `${baseRef}:${POLICY_FILE}`], { cwd });
  return r.ok ? parsePolicy(r.out) : { ...DEFAULTS };
}

/** How a file may merge: the first matching rule, else auto. */
export const modeOf = (path, policy) => policy.rules.find((r) => matchesAny(path, r.paths))?.merge ?? 'auto';

/**
 * Who may approve a change: one entry per rule with approvers that a changed file falls under,
 * [{ approvers: [...], files: [...] }]. An approver has to satisfy every entry. Empty: any person may approve.
 */
export function approversFor(paths, policy) {
  const out = new Map();
  for (const p of paths) {
    const r = policy.rules.find((x) => matchesAny(p, x.paths));
    if (!r?.approvers) continue;
    if (!out.has(r)) out.set(r, { approvers: r.approvers, files: [] });
    out.get(r).files.push(p);
  }
  return [...out.values()].map((x) => ({ approvers: x.approvers, files: x.files.slice(0, 20), fileCount: x.files.length }));
}

/** Does a person match one of these approvers? person: { name, email?, roles?, groups? }. */
export function isApprover(person, approvers) {
  const email = String(person?.email ?? '').toLowerCase();
  const roles = (person?.roles ?? []).map((x) => String(x).toLowerCase());
  const groups = (person?.groups ?? []).map((x) => String(x).toLowerCase());
  const name = String(person?.name ?? '').toLowerCase();
  return approvers.some((a) => {
    if (a.startsWith('role:')) return roles.includes(a.slice(5));
    if (a.startsWith('group:')) return groups.includes(a.slice(6));
    if (a.startsWith('@')) return !!email && email.endsWith(a);
    if (a.includes('@')) return email === a;
    return name === a;
  });
}

/** Which approver lists a person does not satisfy (empty: they may approve). */
export const missingApprovals = (person, needs = []) => needs.filter((n) => !isApprover(person, n.approvers));

/** The checks that may not be skipped for this change: names in ci.mustRun whose paths it touches. */
export const mustRunFor = (paths, policy) => Object.entries(policy.ci?.mustRun ?? {}).filter(([, globs]) => paths.some((p) => matchesAny(p, globs))).map(([n]) => n);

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
