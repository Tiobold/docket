import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, run, revParse } from './git.js';
import { REFS, BRANCH_PREFIX, NAME } from './name.js';
import { Store } from './store.js';
import { OpLog } from './log.js';
import { loadPolicy, verdict, PolicyError, approversFor, missingApprovals, mustRunFor, intentProblems } from './policy.js';
import { runChecks } from './checks.js';
import { githubRepo, waitForGithub, openCiPull, closeCiPull, openLandingPull, updatePullBody, enqueue, landingState } from './github.js';
import { matchesAny } from './glob.js';

// The model, in one paragraph. Work starts as an INTENT ("fix the login timeout", optionally scoped to paths). Agents
// take ATTEMPTS at it: each gets its own branch from the latest base and a lease that cannot be extended. Several
// attempts may race; the first one the queue accepts wins and the rest are superseded. Submitting an attempt puts it in
// the QUEUE, which judges what would actually land: the merge of the attempt onto the newest base, checked against the
// scope it was given and the base branch's docket.json, then run through the checks. That result is the EVIDENCE.
// Evidence alone merges low-risk paths; risky paths also need a human approval; some paths never merge from an agent.
// A conflict is not a human's problem: the attempt goes back to its agent to redo against the new base.

const INTENT = `${REFS}intent/`;
const ATTEMPT = `${REFS}attempt/`;
const ARCHIVE = `${REFS}archive/`;

export const ACTIVE = ['working', 'queued', 'verifying', 'awaiting-approval', 'landing', 'conflict', 'failed'];
const SUBMITTABLE = ['working', 'conflict', 'failed', 'awaiting-approval'];
const IN_FLIGHT = ['queued', 'verifying', 'landing'];
// A CI pull request kept open for people ("keepPullForApproval") lasts while the attempt waits for them, and through the
// queue run an approval starts. Any other status closes it.
const HOLDS_CI_PULL = ['awaiting-approval', 'queued', 'verifying'];

export class DocketError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (m) => new DocketError(400, m);
const forbidden = (m) => new DocketError(403, m);
const missing = (m) => new DocketError(404, m);
const conflict = (m) => new DocketError(409, m);

const newId = () => randomBytes(3).toString('hex');
const HOUR = 3600_000;

/** Do two glob scopes possibly overlap? Compared by their literal prefixes: conservative, cheap, good enough to warn. */
export function scopesOverlap(a, b) {
  if (!a?.length || !b?.length) return true; // unscoped means the whole repository
  const lit = (g) => g.replace(/^\//, '').split(/[*?[]/)[0];
  return a.some((x) => b.some((y) => { const p = lit(x); const q = lit(y); return p.startsWith(q) || q.startsWith(p); }));
}

export class Engine {
  constructor({ cwd, remote = 'origin', now = () => Date.now(), onEvent = () => {} }) {
    this.cwd = cwd;
    this.remote = remote;
    this.now = now;
    this.store = new Store(cwd, remote);
    this.log = new OpLog(cwd, remote);
    this.onEvent = onEvent;
  }

  #closing = new Map(); // attempt id -> the promise closing its kept CI pull request

  /** Wait until every kept CI pull request being closed is closed (tests, shutdown). */
  async settle() {
    while (this.#closing.size) await Promise.all([...this.#closing.values()]);
  }

  emit(type, data) {
    const e = this.log.append({ type, at: this.now(), ...data });
    this.onEvent(e);
    return e;
  }

  // ---- the mirror

  /** Bring every branch up to date with the remote (branches deleted there go here too). */
  sync() {
    const head = run(['ls-remote', '--symref', this.remote, 'HEAD'], { cwd: this.cwd });
    if (!head.ok) throw new DocketError(502, `cannot reach the remote: ${head.err.split('\n')[0]}`);
    const f = run(['fetch', '--quiet', '--prune', this.remote, '+refs/heads/*:refs/heads/*'], { cwd: this.cwd });
    if (!f.ok) throw new DocketError(502, `fetch failed: ${f.err.split('\n')[0]}`);
    const m = head.out.match(/^ref: refs\/heads\/(\S+)\tHEAD/m);
    if (m) run(['symbolic-ref', 'HEAD', `refs/heads/${m[1]}`], { cwd: this.cwd });
  }

  /** Load state written to the remote by an earlier server (a new machine, a restored backup). */
  restore() {
    run(['fetch', '--quiet', this.remote, `+${REFS}*:${REFS}*`], { cwd: this.cwd });
    this.log = new OpLog(this.cwd, this.remote);
  }

  defaultBranch() {
    const r = run(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: this.cwd });
    return r.ok ? r.out.trim() : 'main';
  }

  // ---- reads

  intent(id) { return this.store.get(INTENT + id); }
  attempt(id) { return this.store.get(ATTEMPT + id); }
  intents({ status } = {}) {
    return this.store.list(INTENT).filter((i) => !status || i.status === status).sort((a, b) => b.createdAt - a.createdAt);
  }
  attempts({ intentId, status } = {}) {
    return this.store.list(ATTEMPT).filter((a) => (!intentId || a.intent === intentId) && (!status || [].concat(status).includes(a.status))).sort((a, b) => a.createdAt - b.createdAt);
  }

  /** What an attempt changes, as the merge would see it: a stat and a patch (capped). */
  diff(attemptId, { maxBytes = 400_000 } = {}) {
    const a = this.attempt(attemptId);
    if (!a) throw missing(`no attempt ${attemptId}`);
    const head = a.evidence?.head ?? a.headSha ?? revParse(`refs/heads/${a.branch}`, this.cwd) ?? revParse(ARCHIVE + a.id, this.cwd);
    const base = a.evidence?.baseSha ?? a.baseSha;
    if (!head || head === base) return { stat: '', patch: '', truncated: false, empty: true };
    const range = `${base}...${head}`;
    const stat = run(['diff', '--stat=120', '--no-renames', range], { cwd: this.cwd });
    const patch = run(['diff', '--no-renames', '--no-color', range], { cwd: this.cwd });
    if (!patch.ok) throw conflict(`cannot show this diff: ${patch.err.split('\n')[0]}`);
    const truncated = patch.out.length > maxBytes;
    return { base, head, stat: stat.out.trimEnd(), patch: truncated ? patch.out.slice(0, maxBytes) : patch.out, truncated };
  }

  /** An intent with its attempts, for people and agents alike. */
  view(intentId) {
    const i = this.intent(intentId);
    if (!i) throw missing(`no intent ${intentId}`);
    return { ...i, attempts: this.attempts({ intentId }) };
  }

  // ---- writes

  file({ title, description = '', paths = null, base = null, by, leaseHours = null, maxAttempts = null }) {
    if (!title || typeof title !== 'string' || !title.trim()) throw bad('an intent needs a title: what should be true when it is done');
    if (paths !== null && (!Array.isArray(paths) || !paths.every((p) => typeof p === 'string' && p.trim()))) throw bad('paths is a list of globs');
    base ||= this.defaultBranch();
    if (!revParse(`refs/heads/${base}`, this.cwd)) throw bad(`no branch ${base} on the remote`);
    const policy = this.policy(base);
    // Spec first: docket.json can say what an intent must state before any work on it starts.
    const problems = intentProblems({ title: title.trim(), description }, policy);
    if (problems.length) throw bad(`docket.json on ${base} does not accept this intent: ${problems.join('; ')}.${policy.intents.hint ? ` ${policy.intents.hint}` : ''}`);
    const id = newId();
    const overlaps = this.intents({ status: 'open' }).filter((o) => o.base === base && scopesOverlap(o.paths, paths)).map((o) => o.id);
    const intent = {
      id, title: title.trim().slice(0, 200), description: String(description).slice(0, 10_000), base,
      paths: paths?.length ? paths.map((p) => p.trim()) : null, by: by.name, status: 'open', createdAt: this.now(),
      leaseMs: Math.round((Number(leaseHours) > 0 ? Number(leaseHours) : policy.leaseHours) * HOUR),
      maxAttempts: Math.round(Number(maxAttempts) > 0 ? Number(maxAttempts) : policy.maxAttempts),
      expiresAt: this.now() + Math.round((Number(leaseHours) > 0 ? Number(leaseHours) : policy.leaseHours) * HOUR) * 3,
      overlaps,
    };
    this.store.put(INTENT + id, intent);
    this.emit('filed', { intent: id, title: intent.title, by: by.name, overlaps });
    return intent;
  }

  /** Start an attempt: a branch on the remote at the newest base, and a lease. */
  start({ intentId, by, model = null }) {
    const intent = this.intent(intentId);
    if (!intent) throw missing(`no intent ${intentId}`);
    if (intent.status !== 'open') throw conflict(`intent ${intentId} is ${intent.status}`);
    const active = this.attempts({ intentId, status: ACTIVE });
    if (active.length >= intent.maxAttempts) throw conflict(`intent ${intentId} already has ${active.length} active attempts (max ${intent.maxAttempts}); wait or abandon one`);
    this.sync();
    const baseSha = revParse(`refs/heads/${intent.base}`, this.cwd);
    if (!baseSha) throw conflict(`base branch ${intent.base} is gone`);
    const id = newId();
    const branch = `${BRANCH_PREFIX}${intentId}/${id}`;
    const pushed = run(['push', '--quiet', this.remote, `${baseSha}:refs/heads/${branch}`], { cwd: this.cwd });
    if (!pushed.ok) throw new DocketError(502, `could not create ${branch} on the remote: ${pushed.err.split('\n').pop()}`);
    git(['update-ref', `refs/heads/${branch}`, baseSha], { cwd: this.cwd });
    const attempt = {
      id, intent: intentId, agent: by.name, kind: by.kind, model: model ? String(model).slice(0, 100) : null, branch, baseSha,
      status: 'working', createdAt: this.now(), leaseExpiresAt: Math.min(this.now() + intent.leaseMs, intent.expiresAt),
      scope: { paths: by.paths ?? null, maxLines: by.maxLines ?? null }, headSha: null, evidence: null, approval: null, history: [],
    };
    this.store.put(ATTEMPT + id, attempt);
    this.emit('started', { intent: intentId, attempt: id, agent: by.name, model: attempt.model, branch });
    return attempt;
  }

  #set(attempt, status, extra = {}, ciNote = null) {
    let next = { ...attempt, ...extra, status, history: [...attempt.history, { status, at: this.now() }].slice(-50) };
    if (next.ciPull && !HOLDS_CI_PULL.includes(status)) {
      this.#dropCiPull(next, ciNote ?? leftTheWait(next));
      next = { ...next, ciPull: null };
    }
    this.store.put(ATTEMPT + attempt.id, next);
    return next;
  }

  /**
   * Close a kept CI pull request with a comment saying why, then delete its branch. In the background and best effort:
   * GitHub being down never holds up a state change. The next CI run of the same attempt waits for it (same branch).
   */
  #dropCiPull(a, comment) {
    const { number, branch } = a.ciPull;
    const repo = githubRepo(this.cwd, this.remote);
    const p = (this.#closing.get(a.id) ?? Promise.resolve())
      .then(async () => {
        if (repo) await closeCiPull({ repo, number, comment });
        run(['push', '--quiet', this.remote, '--delete', branch], { cwd: this.cwd });
      })
      .catch(() => {})
      .finally(() => { if (this.#closing.get(a.id) === p) this.#closing.delete(a.id); });
    this.#closing.set(a.id, p);
    return p;
  }

  #own(attemptId, by) {
    const a = this.attempt(attemptId);
    if (!a) throw missing(`no attempt ${attemptId}`);
    if (a.agent !== by.name) throw forbidden(`attempt ${attemptId} belongs to ${a.agent}`);
    return a;
  }

  /** Hand the branch's current tip to the queue. */
  submit({ attemptId, by, notes = '' }) {
    const a = this.#own(attemptId, by);
    if (!SUBMITTABLE.includes(a.status)) throw conflict(`attempt ${attemptId} is ${a.status}: ${IN_FLIGHT.includes(a.status) ? 'already in the queue' : 'it cannot be submitted again'}`);
    if (this.now() > a.leaseExpiresAt) throw conflict(`attempt ${attemptId}'s lease ran out`);
    this.sync();
    const head = revParse(`refs/heads/${a.branch}`, this.cwd);
    if (!head) throw conflict(`${a.branch} is not on the remote: push it first`);
    if (head === a.baseSha) throw conflict(`${a.branch} has no commits yet: push your work first`);
    const keepApproval = a.approval?.headSha === head ? a.approval : null; // new code voids an approval
    // New code voids the kept CI pull request too: it shows a merge result that will not land.
    const stale = a.ciPull && head !== a.headSha;
    if (stale) this.#dropCiPull(a, 'A newer push replaced this; a new check runs.');
    const next = this.#set(a, 'queued', { headSha: head, notes: String(notes).slice(0, 5000), submittedAt: this.now(), approval: keepApproval, conflict: null, reason: null, ...(stale ? { ciPull: null } : {}) });
    this.emit('submitted', { intent: a.intent, attempt: a.id, agent: a.agent, head });
    return next;
  }

  /**
   * A person approves an attempt waiting for one. With `via`, an agent allowed to approve for people carries the
   * person's approval (the server has checked the scope and who the person is); it must name the head it showed them,
   * and may not carry one for its own attempt. `headSha`, when given, must still be the attempt's head.
   */
  approve({ attemptId, by, via = null, headSha = null }) {
    if (by.kind !== 'human') throw forbidden('only people approve');
    const a = this.attempt(attemptId);
    if (!a) throw missing(`no attempt ${attemptId}`);
    if (a.status !== 'awaiting-approval') throw conflict(`attempt ${attemptId} is ${a.status}, not awaiting approval`);
    if (via && !headSha) throw bad('an approval for a person names the head it showed them (headSha)');
    if (headSha && headSha !== a.headSha) throw conflict(`attempt ${attemptId} is at ${String(a.headSha).slice(0, 7)}, not ${String(headSha).slice(0, 7)}: new code came in, look again`);
    if (via && via === a.agent) throw forbidden(`${via} may not carry an approval for its own attempt`);
    // A rule can say who approves its files (docket.json "approvers"): the approver has to match every such rule.
    const missing = missingApprovals(by, a.evidence?.approvers);
    if (missing.length) throw forbidden(`${by.name} may not approve this: ${missing.map((n) => `${n.files.slice(0, 3).join(', ')}${n.fileCount > 3 ? ` and ${n.fileCount - 3} more` : ''} need${n.fileCount === 1 ? 's' : ''} one of ${n.approvers.join(', ')}`).join('; ')}`);
    const self = a.agent === by.name;
    if (self) {
      if (!by.owner) throw forbidden('nobody approves their own work (owners can: docket token owner <name> on the server)');
      const intent = this.intent(a.intent);
      let allowed = true;
      try { allowed = this.policy(intent?.base ?? this.defaultBranch()).ownerSelfApproval; } catch { allowed = false; }
      if (!allowed) throw forbidden('docket.json sets ownerSelfApproval to false: another person has to approve');
    }
    const who = { name: by.name, email: by.email ?? null, roles: by.roles ?? [], groups: by.groups ?? [] };
    const next = this.#set(a, 'queued', { approval: { by: by.name, self, at: this.now(), headSha: a.headSha, who, ...(via ? { via } : {}) } });
    this.emit('approved', { intent: a.intent, attempt: a.id, by: by.name, self, head: a.headSha, ...(via ? { via } : {}) });
    return next;
  }

  reject({ attemptId, by, reason = '' }) {
    if (by.kind !== 'human') throw forbidden('only people reject: agents abandon their own attempts');
    const a = this.attempt(attemptId);
    if (!a) throw missing(`no attempt ${attemptId}`);
    if (!ACTIVE.includes(a.status)) throw conflict(`attempt ${attemptId} is ${a.status}`);
    const next = this.#finish(a, 'rejected', { reason: `rejected by ${by.name}${reason ? `: ${reason}` : ''}` });
    this.emit('rejected', { intent: a.intent, attempt: a.id, by: by.name, reason });
    return next;
  }

  abandon({ id, by, reason = '' }) {
    const a = this.attempt(id);
    if (a) {
      if (a.agent !== by.name && by.kind !== 'human') throw forbidden(`attempt ${id} belongs to ${a.agent}`);
      if (!ACTIVE.includes(a.status)) throw conflict(`attempt ${id} is ${a.status}`);
      const next = this.#finish(a, 'abandoned', { reason }, `Abandoned by ${by.name}${reason ? `: ${reason}` : ''}.`);
      this.emit('abandoned', { intent: a.intent, attempt: id, by: by.name, reason });
      return next;
    }
    const i = this.intent(id);
    if (!i) throw missing(`nothing called ${id}`);
    if (i.by !== by.name && by.kind !== 'human') throw forbidden(`intent ${id} was filed by ${i.by}`);
    if (i.status !== 'open') throw conflict(`intent ${id} is ${i.status}`);
    for (const x of this.attempts({ intentId: id, status: ACTIVE })) this.#finish(x, 'abandoned', { reason: 'its intent was abandoned' }, `Abandoned: ${by.name} abandoned its intent${reason ? ` (${reason})` : ''}.`);
    const next = { ...i, status: 'abandoned', closedAt: this.now(), reason };
    this.store.put(INTENT + id, next);
    this.emit('abandoned', { intent: id, by: by.name, reason });
    return next;
  }

  /** End an attempt: keep its tip under refs/docket/archive (recoverable), delete its branch. */
  #finish(a, status, extra = {}, ciNote = null) {
    const tip = revParse(`refs/heads/${a.branch}`, this.cwd);
    if (tip && tip !== a.baseSha) {
      git(['update-ref', ARCHIVE + a.id, tip], { cwd: this.cwd });
      this.store.publish(ARCHIVE + a.id);
    }
    run(['push', '--quiet', this.remote, '--delete', a.branch], { cwd: this.cwd });
    run(['update-ref', '-d', `refs/heads/${a.branch}`], { cwd: this.cwd });
    return this.#set(a, status, { ...extra, endedAt: this.now() }, ciNote);
  }

  /**
   * Leases and deadlines. Nothing in the queue is expired mid-flight, and nothing waiting for a person: the lease bounds
   * the agent's work, and an attempt with passing evidence that only needs an approval is no longer the agent's to finish.
   */
  expire() {
    const t = this.now();
    const events = [];
    const spared = [...IN_FLIGHT, 'awaiting-approval'];
    for (const a of this.attempts({ status: ACTIVE })) {
      if (spared.includes(a.status) || t <= a.leaseExpiresAt) continue;
      this.#finish(a, 'expired', { reason: 'its lease ran out' });
      events.push(this.emit('expired', { intent: a.intent, attempt: a.id, agent: a.agent }));
    }
    for (const i of this.intents({ status: 'open' })) {
      if (t <= i.expiresAt || this.attempts({ intentId: i.id, status: spared }).length) continue;
      for (const a of this.attempts({ intentId: i.id, status: ACTIVE })) this.#finish(a, 'expired', { reason: 'its intent expired' });
      this.store.put(INTENT + i.id, { ...i, status: 'expired', closedAt: t });
      events.push(this.emit('expired', { intent: i.id }));
    }
    return events;
  }

  policy(base) {
    return loadPolicy(`refs/heads/${base}`, this.cwd);
  }

  /** Files and changed lines between base and head (as the merge would see them). */
  #changes(baseSha, head) {
    const out = git(['diff', '--numstat', '-z', '--no-renames', `${baseSha}...${head}`], { cwd: this.cwd });
    const files = [];
    let lines = 0;
    for (const rec of out.split('\0').filter(Boolean)) {
      const [add, del, path] = rec.split('\t');
      files.push(path);
      lines += (Number(add) || 0) + (Number(del) || 0);
    }
    return { files, lines };
  }

  /**
   * Process the oldest queued attempt, start to finish. Returns the event it produced, or null when the queue is empty.
   * The only await is the checks; afterwards the attempt is re-read, so an abandon or resubmit meanwhile wins.
   */
  async step() {
    const next = this.attempts({ status: 'queued' }).sort((x, y) => (x.submittedAt ?? 0) - (y.submittedAt ?? 0))[0];
    if (!next) return null;
    try {
      return await this.#judge(next);
    } catch (e) {
      // Infrastructure trouble (the remote is down, the disk is full): put it back and let the worker retry later.
      const a = this.attempt(next.id);
      if (a?.status === 'verifying') this.#set(a, 'queued', { lastError: e.message });
      throw e;
    }
  }

  /** After a restart nothing is really verifying: put those back in the queue. */
  recover() {
    for (const a of this.attempts({ status: 'verifying' })) this.#set(a, 'queued');
  }

  async #judge(next) {
    let a = this.#set(next, 'verifying');
    const intent = this.intent(a.intent);
    if (!intent || intent.status !== 'open') {
      this.#finish(a, 'superseded', { reason: `its intent is ${intent?.status ?? 'gone'}` });
      return this.emit('superseded', { intent: a.intent, attempt: a.id });
    }
    this.sync();
    const head = revParse(`refs/heads/${a.branch}`, this.cwd);
    if (!head) {
      this.#set(a, 'rejected', { reason: `${a.branch} is gone from the remote`, endedAt: this.now() });
      return this.emit('rejected', { intent: a.intent, attempt: a.id, reason: 'branch gone' });
    }
    if (head !== a.headSha) a = this.#set(a, 'verifying', { headSha: head, approval: a.approval?.headSha === head ? a.approval : null });

    const baseSha = revParse(`refs/heads/${intent.base}`, this.cwd);
    if (!baseSha) {
      this.#set(a, 'failed', { reason: `base branch ${intent.base} is gone` });
      return this.emit('failed', { intent: a.intent, attempt: a.id, reason: 'base gone' });
    }
    let policy;
    try { policy = this.policy(intent.base); } catch (e) {
      if (!(e instanceof PolicyError)) throw e;
      this.#set(a, 'failed', { reason: `${e.message} (fix it on ${intent.base}, then resubmit)` });
      return this.emit('failed', { intent: a.intent, attempt: a.id, reason: e.message });
    }

    // Scope: what the intent allows, what this agent may touch, how big a change may be.
    const { files, lines } = this.#changes(baseSha, head);
    const refuse = (reason) => {
      this.#set(a, 'failed', { reason, evidence: { files, lines, at: this.now() } });
      return this.emit('failed', { intent: a.intent, attempt: a.id, agent: a.agent, reason });
    };
    if (!files.length) return refuse('no changes relative to the base: nothing to merge');
    const outside = (globs) => (globs ? files.filter((f) => !matchesAny(f, globs)) : []);
    if (outside(intent.paths).length) return refuse(`changes files outside the intent's paths (${intent.paths.join(', ')}): ${outside(intent.paths).slice(0, 5).join(', ')}`);
    if (outside(a.scope.paths).length) return refuse(`${a.agent} may not change ${outside(a.scope.paths).slice(0, 5).join(', ')} (its token is scoped to ${a.scope.paths.join(', ')})`);
    const maxLines = Math.min(policy.maxLines, a.scope.maxLines ?? Infinity);
    if (lines > maxLines) return refuse(`${lines} changed lines is over the limit of ${maxLines}: split it into smaller intents`);
    const v = verdict(files, policy);
    if (v.mode === 'never' && a.kind === 'agent') {
      this.#finish(a, 'rejected', { reason: `agents may not change ${v.because.slice(0, 5).join(', ')} (docket.json says never)` });
      return this.emit('rejected', { intent: a.intent, attempt: a.id, agent: a.agent, reason: 'protected path' });
    }
    const needsHuman = v.mode === 'human' || v.mode === 'never';
    const approvers = approversFor(files, policy);

    // The merge result is what gets judged, never the branch alone.
    const tree = run(['merge-tree', '--write-tree', '--name-only', '--no-messages', baseSha, head], { cwd: this.cwd });
    if (!tree.ok && tree.status !== 1) throw new Error(`git merge-tree failed: ${tree.err}`);
    if (!tree.ok) {
      const conflicted = tree.out.split('\n').slice(1).filter(Boolean);
      this.#set(a, 'conflict', { conflict: { baseSha, files: conflicted.slice(0, 50), at: this.now() } });
      return this.emit('conflict', { intent: a.intent, attempt: a.id, agent: a.agent, baseSha, files: conflicted.slice(0, 20) });
    }
    const treeSha = tree.out.split('\n')[0];
    const author = { GIT_AUTHOR_NAME: a.agent, GIT_AUTHOR_EMAIL: `${a.agent}@${NAME}.invalid` };
    const trailers = [`${title(NAME)}-Intent: ${intent.id}`, `${title(NAME)}-Attempt: ${a.id}`, `${title(NAME)}-Agent: ${a.agent}${a.model ? ` (${a.model})` : ''}`];
    const draft = git(['commit-tree', treeSha, '-p', baseSha, ...(policy.mergeMethod === 'merge' ? ['-p', head] : []), '-m', `${intent.title}\n\n${trailers.join('\n')}`], { cwd: this.cwd, env: author });

    // Evidence for exactly this merge (same base, same head, same tree) is not gathered twice: an approval after a
    // passing run merges without running CI again.
    const prior = a.evidence;
    const reuse = prior?.passed && prior.baseSha === baseSha && prior.head === head && prior.mergeTree === treeSha;
    let checked;
    let held = null; // a passing CI pull request that may stay open for people: decided once the verdict is known
    if (reuse) {
      checked = { ok: true, results: prior.checks.map((c) => ({ ...c, output: '' })), reused: true };
    } else {
      checked = await runChecks(draft, policy.checks, { cwd: this.cwd, base: baseSha, baseName: intent.base, env: { DOCKET_INTENT: intent.id, DOCKET_ATTEMPT: a.id, DOCKET_BASE: intent.base, DOCKET_INTENT_TITLE: intent.title, DOCKET_INTENT_DESCRIPTION: intent.description ?? '' } });
      if (checked.ok && policy.ci) {
        const ci = await this.#githubCi({ a, intent, draft, policy, head, files });
        held = ci.held ?? null;
        checked = { ok: ci.ok, results: [...checked.results, ...ci.results] };
      }
    }
    try {
      return await this.#conclude({ a, intent, policy, head, baseSha, treeSha, files, lines, v, needsHuman, approvers, checked, prior, held, author, trailers });
    } finally {
      // Kept only for an attempt now waiting for a person; in every other case closed and deleted, as without the option.
      if (held && !held.kept) {
        await closeCiPull({ repo: held.repo, number: held.number });
        run(['push', '--quiet', this.remote, '--delete', held.branch], { cwd: this.cwd });
      }
    }
  }

  /** The rest of a judgement, once the checks are in: record the evidence, then fail, wait for a person, or merge. */
  async #conclude({ a, intent, policy, head, baseSha, treeSha, files, lines, v, needsHuman, approvers, checked, prior, held, author, trailers }) {
    const now = this.attempt(a.id);
    if (!now || now.status !== 'verifying' || now.headSha !== head) return this.emit('discarded', { intent: a.intent, attempt: a.id, reason: 'the attempt changed while its checks ran' });
    a = now;
    const evidence = {
      at: this.now(), baseSha, head, mergeTree: treeSha, files: files.slice(0, 200), fileCount: files.length, lines,
      checks: checked.results.map(({ name, code, timedOut, ms, output, skipped }) => ({ name, code, timedOut, ms, ...(skipped ? { skipped: true } : {}), ...(code === 0 && !skipped ? {} : { output }) })),
      passed: checked.ok, verdict: v.mode, because: v.because.slice(0, 20), ...(approvers.length ? { approvers } : {}), ...(checked.reused ? { reusedFrom: prior.at } : {}),
    };
    if (!checked.ok) {
      const failed = checked.results.find((r) => r.timedOut || r.code !== 0) ?? checked.results.at(-1);
      this.#set(a, 'failed', { evidence, reason: `check "${failed.name}" ${failed.timedOut ? 'timed out' : `exited ${failed.code}`}` });
      return this.emit('failed', { intent: a.intent, attempt: a.id, agent: a.agent, check: failed.name, reason: 'checks failed' });
    }
    // An approval counts for the head it was given on, and only while its approver still satisfies the base's rules.
    const approved = a.approval && a.approval.headSha === head && !missingApprovals(a.approval.who ?? { name: a.approval.by }, approvers).length;
    if (needsHuman && !approved) {
      if (!held) {
        this.#set(a, 'awaiting-approval', { evidence });
        return this.emit('awaiting-approval', { intent: a.intent, attempt: a.id, agent: a.agent, because: v.because.slice(0, 5) });
      }
      // "keepPullForApproval": the CI pull request stays open so people find the change where they already work.
      held.kept = true;
      const ciPull = { number: held.number, url: held.url, branch: held.branch, head: held.head };
      this.#set(a, 'awaiting-approval', { evidence, ciPull });
      await updatePullBody({ repo: held.repo, number: held.number, title: `[docket: waiting for approval] ${intent.title}`, body: waitingBody({ a, intent, evidence }) }).catch(() => {});
      return this.emit('awaiting-approval', { intent: a.intent, attempt: a.id, agent: a.agent, because: v.because.slice(0, 5), pull: ciPull.number, url: ciPull.url });
    }

    if (policy.land === 'github-merge-queue') return this.#land({ a, intent, evidence, trailers });

    const final = git(['commit-tree', treeSha, '-p', baseSha, ...(policy.mergeMethod === 'merge' ? ['-p', head] : []), '-m',
      `${intent.title}\n\n${[...trailers, `${title(NAME)}-Evidence: ${evidence.checks.length ? `${evidence.checks.map((c) => c.name).join(', ')} passed on the merge result` : 'no checks configured'}`, ...(a.approval ? [`${title(NAME)}-Approved-By: ${a.approval.by}${a.approval.self ? ' (self, owner)' : ''}`, ...(a.approval.via ? [`${title(NAME)}-Approved-Via: ${a.approval.via}`] : [])] : [])].join('\n')}`,
    ], { cwd: this.cwd, env: author });
    // A plain push is a fast-forward or nothing: if the base moved while we checked, requeue and judge again.
    const pushed = run(['push', '--quiet', this.remote, `${final}:refs/heads/${intent.base}`], { cwd: this.cwd });
    if (!pushed.ok) {
      this.sync();
      if (revParse(`refs/heads/${intent.base}`, this.cwd) !== baseSha) {
        this.#set(a, 'queued', { evidence });
        return this.emit('requeued', { intent: a.intent, attempt: a.id, reason: `${intent.base} moved while the checks ran` });
      }
      // The base did not move, so the remote refused us (branch protection, permissions). Retrying would loop forever.
      const reason = `the remote refused the push to ${intent.base}: ${pushed.err.split('\n').filter(Boolean).pop() ?? 'no reason given'}. Give the server's account permission to push there (or a branch-protection bypass), then resubmit`;
      this.#set(a, 'failed', { evidence, reason });
      return this.emit('failed', { intent: a.intent, attempt: a.id, agent: a.agent, reason });
    }
    git(['update-ref', `refs/heads/${intent.base}`, final], { cwd: this.cwd });
    this.#finish(a, 'merged', { evidence, mergeCommit: final }, a.ciPull ? `${approvedBy(a) ?? 'Merged'}; landed on ${intent.base} as ${final}. docket pushed its own commit, so this pull request is closed, not merged.` : null);
    for (const other of this.attempts({ intentId: intent.id, status: ACTIVE })) this.#finish(other, 'superseded', { reason: `attempt ${a.id} merged first` });
    this.store.put(INTENT + intent.id, { ...intent, status: 'merged', closedAt: this.now(), mergedAttempt: a.id, mergeCommit: final, preBase: baseSha });
    return this.emit('merged', { intent: intent.id, attempt: a.id, agent: a.agent, base: intent.base, commit: final, approvedBy: a.approval?.by ?? null, selfApproved: !!a.approval?.self, approvedVia: a.approval?.via ?? null });
  }

  /**
   * Run the repository's GitHub workflows on the merge result: push it to docket/ci/<attempt>, open a pull request from
   * it (unless the trigger is push), wait for the required check runs, then clean up.
   */
  async #githubCi({ a, intent, draft, policy, head, files }) {
    const repo = githubRepo(this.cwd, this.remote);
    if (!repo) return { ok: false, results: [{ name: 'github', code: 1, timedOut: false, ms: 0, output: 'docket.json asks for GitHub CI, but the remote is not on github.com (set DOCKET_GITHUB_REPO=owner/name)' }] };
    const branch = `${BRANCH_PREFIX}ci/${a.id}`;
    // A pull request kept from an earlier run (the base moved after an approval) shows a merge result that is gone.
    const before = this.attempt(a.id);
    if (before?.ciPull) {
      this.#dropCiPull(before, 'The change or its base moved since this check: docket runs a new one on the new merge result.');
      this.store.put(ATTEMPT + a.id, { ...before, ciPull: null });
    }
    await this.#closing.get(a.id); // the branch name is the same: let a close in flight delete it first
    const pushed = run(['push', '--quiet', '--force', this.remote, `${draft}:refs/heads/${branch}`], { cwd: this.cwd });
    if (!pushed.ok) throw new Error(`could not push ${branch} for CI: ${pushed.err.split('\n').pop()}`);
    let pull = null;
    let held = null;
    try {
      if (policy.ci.trigger === 'pull_request') {
        pull = await openCiPull({
          repo, branch, base: intent.base, title: intent.title, draft: policy.ci.draft,
          // The intent's description follows, so workflows that read the pull request body see what a person's pull
          // request would carry (the spec, the requirements it satisfies).
          body: `docket is checking attempt ${a.id} of intent ${intent.id} (by ${a.agent}): this is the merge result onto ${intent.base}.\n\nThis pull request only runs CI. docket closes it when the checks finish; do not merge it.${intent.description ? `\n\n---\n\n${intent.description}` : ''}`,
        });
      }
      const stillWanted = () => { const now = this.attempt(a.id); return now?.status === 'verifying' && now.headSha === head; };
      const result = await waitForGithub({ repo, sha: draft, required: policy.ci.github, timeoutSec: policy.ci.timeoutSec, stillWanted, skipped: policy.ci.skipped, draftPull: !!pull?.draft, mustRun: mustRunFor(files, policy) });
      // Passed, and the pull request may stay open for people: the caller decides once it knows the verdict.
      if (result.ok && pull && policy.ci.keepPullForApproval) held = { repo, number: pull.number, url: pull.html_url ?? null, branch, head: draft };
      return { ...result, held };
    } catch (e) {
      // A missing permission or a GitHub error is the attempt's answer, not a reason to retry forever.
      return { ok: false, results: [{ name: 'github', code: 1, timedOut: false, ms: 0, output: e.message }] };
    } finally {
      if (!held) {
        if (pull) await closeCiPull({ repo, number: pull.number });
        run(['push', '--quiet', this.remote, '--delete', branch], { cwd: this.cwd });
      }
    }
  }

  /** Hand an attempt to GitHub's merge queue: a pull request from its branch, queued. Status becomes landing. */
  async #land({ a, intent, evidence, trailers }) {
    const repo = githubRepo(this.cwd, this.remote);
    const fail = (reason) => { this.#set(a, 'failed', { evidence, reason }); return this.emit('failed', { intent: a.intent, attempt: a.id, agent: a.agent, reason }); };
    if (!repo) return fail('docket.json lands through GitHub\'s merge queue, but the remote is not on github.com');
    // One attempt per intent in GitHub's queue: GitHub would happily merge two, and an intent is done once.
    const rival = this.attempts({ intentId: a.intent, status: 'landing' }).find((x) => x.id !== a.id);
    if (rival) return fail(`attempt ${rival.id} of this intent is already in GitHub's merge queue (#${rival.pull?.number}); if it is taken out, resubmit this one`);
    const title = intent.title;
    const body = [
      intent.description || '',
      `Landed by docket. Evidence: ${evidence.checks.length ? evidence.checks.map((c) => c.name).join(', ') : 'none from docket'}; GitHub's merge queue runs the required checks on the merge group.`,
      '',
      ...trailers,
      ...(a.approval ? [`${title_(NAME)}-Approved-By: ${a.approval.by}${a.approval.self ? ' (self, owner)' : ''}`, ...(a.approval.via ? [`${title_(NAME)}-Approved-Via: ${a.approval.via}`] : [])] : []),
    ].join('\n').trim();
    let pull;
    try {
      pull = a.pull && (await landingState({ repo, number: a.pull.number }).catch(() => null))?.state !== 'closed'
        ? a.pull
        : await openLandingPull({ repo, branch: a.branch, base: intent.base, title, body }).then((p) => ({ number: p.number, nodeId: p.node_id, url: p.html_url ?? null }));
      if (pull === a.pull) await updatePullBody({ repo, number: pull.number, title, body }).catch(() => {});
      const now = this.attempt(a.id);
      if (!now || now.status !== 'verifying' || now.headSha !== a.headSha) return this.emit('discarded', { intent: a.intent, attempt: a.id, reason: 'the attempt changed while docket opened its pull request' });
      const queued = await enqueue({ nodeId: pull.nodeId, head: a.headSha });
      this.#set(a, 'landing', { evidence, pull, landing: { since: this.now(), state: queued, checkedAt: 0 } });
      return this.emit('landing', { intent: a.intent, attempt: a.id, agent: a.agent, pull: pull.number, url: pull.url, state: queued });
    } catch (e) {
      if (pull) this.#set(a, 'verifying', { pull });
      return fail(`could not hand it to GitHub's merge queue: ${e.message}`);
    }
  }

  /**
   * Check on attempts in GitHub's merge queue (at most every pollMs each). Merged: done, the others superseded.
   * Taken out: back to the agent with GitHub's reason. Closed on GitHub: rejected.
   */
  async pollLanding({ pollMs = Number(process.env.DOCKET_LANDING_POLL_MS ?? 30_000) } = {}) {
    const events = [];
    for (const listed of this.attempts({ status: 'landing' })) {
      const a = this.attempt(listed.id); // an earlier one in this loop may have superseded it
      if (a?.status !== 'landing' || this.now() - (a.landing?.checkedAt ?? 0) < pollMs) continue;
      const repo = githubRepo(this.cwd, this.remote);
      let st;
      try { st = await landingState({ repo, number: a.pull.number, since: a.landing.since - 60_000 }); } catch (e) {
        this.#set(a, 'landing', { landing: { ...a.landing, checkedAt: this.now(), error: e.message } });
        continue;
      }
      const now = this.attempt(a.id);
      if (!now || now.status !== 'landing') continue;
      const intent = this.intent(a.intent);
      if (st.state === 'queued' || st.state === 'waiting') {
        this.#set(now, 'landing', { landing: { ...now.landing, checkedAt: this.now(), state: st.state, position: st.position ?? null, error: null } });
        continue;
      }
      if (st.state === 'merged') {
        try { this.sync(); } catch { /* the merge happened on GitHub either way */ }
        this.#finish(now, 'merged', { mergeCommit: st.mergeCommit });
        for (const other of this.attempts({ intentId: intent.id, status: ACTIVE })) this.#finish(other, 'superseded', { reason: `attempt ${now.id} merged first` });
        this.store.put(INTENT + intent.id, { ...intent, status: 'merged', closedAt: this.now(), mergedAttempt: now.id, mergeCommit: st.mergeCommit, via: 'github-merge-queue', pull: now.pull.number });
        events.push(this.emit('merged', { intent: intent.id, attempt: now.id, agent: now.agent, base: intent.base, commit: st.mergeCommit, via: 'github-merge-queue', pull: now.pull.number, approvedBy: now.approval?.by ?? null, selfApproved: !!now.approval?.self, approvedVia: now.approval?.via ?? null }));
        continue;
      }
      if (st.state === 'closed') {
        this.#finish(now, 'rejected', { reason: `pull request #${now.pull.number} was closed on GitHub` });
        events.push(this.emit('rejected', { intent: now.intent, attempt: now.id, reason: 'pull request closed on GitHub' }));
        continue;
      }
      // Taken out of the queue: the agent's turn again. The pull request stays open; resubmitting queues it again.
      const isConflict = /conflict/i.test(st.reason);
      const reason = `GitHub's merge queue took pull request #${now.pull.number} out: ${st.reason}`;
      this.#set(now, isConflict ? 'conflict' : 'failed', { reason, ...(isConflict ? { conflict: { baseSha: null, files: [], at: this.now() } } : {}), landing: { ...now.landing, checkedAt: this.now(), state: 'removed' } });
      events.push(this.emit(isConflict ? 'conflict' : 'failed', { intent: now.intent, attempt: now.id, agent: now.agent, reason }));
    }
    return events;
  }

  /** Revert a merged intent: a revert commit on its base, pushed. Humans only. */
  revert({ intentId, by }) {
    if (by.kind !== 'human') throw forbidden('only people revert');
    const i = this.intent(intentId);
    if (!i) throw missing(`no intent ${intentId}`);
    if (i.status !== 'merged') throw conflict(`intent ${intentId} is ${i.status}, not merged`);
    if (i.via === 'github-merge-queue') throw conflict(`${i.base} is protected and landed this through pull request #${i.pull}: use GitHub's Revert button on it, or file an intent to undo it`);
    this.sync();
    const tip = revParse(`refs/heads/${i.base}`, this.cwd);
    if (run(['merge-base', '--is-ancestor', i.mergeCommit, tip], { cwd: this.cwd }).status !== 0) throw conflict(`the merge is no longer on ${i.base}`);
    const dir = mkdtempSync(join(tmpdir(), 'docket-revert-'));
    git(['worktree', 'add', '--quiet', '--detach', dir, tip], { cwd: this.cwd });
    let revert;
    try {
      const parents = git(['rev-list', '--parents', '-n1', i.mergeCommit], { cwd: this.cwd }).split(' ').length - 1;
      const r = run(['revert', '--no-edit', ...(parents > 1 ? ['-m', '1'] : []), i.mergeCommit], { cwd: dir, env: { GIT_AUTHOR_NAME: by.name, GIT_AUTHOR_EMAIL: `${by.name}@${NAME}.invalid` } });
      if (!r.ok) { run(['revert', '--abort'], { cwd: dir }); throw conflict(`reverting conflicts with later changes on ${i.base}: file a new intent to undo it`); }
      revert = git(['rev-parse', 'HEAD'], { cwd: dir });
    } finally {
      run(['worktree', 'remove', '--force', dir], { cwd: this.cwd });
    }
    if (!run(['push', '--quiet', this.remote, `${revert}:refs/heads/${i.base}`], { cwd: this.cwd }).ok) throw conflict(`${i.base} moved; try again`);
    git(['update-ref', `refs/heads/${i.base}`, revert], { cwd: this.cwd });
    const next = { ...i, status: 'reverted', revertCommit: revert, revertedBy: by.name, revertedAt: this.now() };
    this.store.put(INTENT + i.id, next);
    this.emit('reverted', { intent: i.id, by: by.name, commit: revert });
    return next;
  }
}

const title = (s) => s[0].toUpperCase() + s.slice(1);
const title_ = title;

const approvedBy = (a) => (a.approval ? `Approved by ${a.approval.by}${a.approval.via ? ` through ${a.approval.via}` : ''}` : null);

/** Why a kept CI pull request is closed, for the comment docket leaves on it. */
function leftTheWait(a) {
  switch (a.status) {
    case 'merged': return `${approvedBy(a) ?? 'Merged'}; landed as ${a.mergeCommit}. docket pushed its own commit, so this pull request is closed, not merged.`;
    case 'landing': return `${approvedBy(a) ?? 'Ready'}; handed to GitHub's merge queue as #${a.pull?.number}.`;
    case 'rejected': return /^rejected/i.test(a.reason ?? '') ? `${title(a.reason)}.` : `Rejected: ${a.reason ?? 'no reason given'}.`;
    case 'superseded': return `Superseded: ${a.reason}.`;
    case 'abandoned': return `Abandoned${a.reason ? `: ${a.reason}` : ''}.`;
    case 'expired': return `Expired: ${a.reason}.`;
    case 'conflict': return 'The base moved and this change now conflicts with it: the agent redoes it, and a new check runs.';
    default: return `No longer waiting for approval: ${a.reason ?? a.status}.`;
  }
}

/** The body of a CI pull request kept open while its attempt waits for a person. */
function waitingBody({ a, intent, evidence }) {
  const list = (xs, n = 5) => `${xs.slice(0, n).join(', ')}${xs.length > n ? ` and ${xs.length - n} more` : ''}`;
  const who = (evidence.approvers ?? []).map((x) => `${list(x.files, 3)} need${x.fileCount === 1 ? 's' : ''} one of ${x.approvers.join(', ')}`);
  return [
    `docket checked attempt ${a.id} of intent ${intent.id} (by ${a.agent}): this is the merge result onto ${intent.base}, and its checks passed.`,
    '',
    `**It is waiting for a person's approval.** docket.json asks for one because of: ${list(evidence.because)}.${who.length ? ` Who may approve: ${who.join('; ')}.` : ''}`,
    '',
    'An approval recorded in docket lands it: on docket\'s page, with `docket approve`, or through an agent allowed to approve for people.',
    `Do not merge this pull request on GitHub: docket pushes its own commit to ${intent.base}. docket closes this pull request when the attempt stops waiting.`,
    ...(intent.description ? ['', '---', '', intent.description] : []),
  ].join('\n');
}
