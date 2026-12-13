import { git, run } from './git.js';
import { REFS } from './name.js';

// The operation log: every state change is a commit on refs/docket/log (empty tree, JSON message), so the history of
// who filed, attempted, approved, merged and reverted what is append-only, pushed to the remote, and readable with
// `git log refs/docket/log`. Events also go to live subscribers (long-polling agents) with a sequence number.
const LOG = `${REFS}log`;

export class OpLog {
  constructor(cwd, remote = null) {
    this.cwd = cwd;
    this.remote = remote;
    this.emptyTree = git(['mktree'], { cwd, input: '' });
    const tip = run(['rev-parse', '--verify', '-q', LOG], { cwd });
    this.seq = tip.ok ? Number(git(['rev-list', '--count', LOG], { cwd })) : 0;
    this.recent = this.read(200).reverse();
    this.waiters = new Set();
  }

  append(event) {
    const entry = { seq: this.seq + 1, ...event };
    const parent = run(['rev-parse', '--verify', '-q', LOG], { cwd: this.cwd });
    const commit = git(['commit-tree', this.emptyTree, ...(parent.ok ? ['-p', parent.out.trim()] : []), '-m', JSON.stringify(entry)], { cwd: this.cwd });
    git(['update-ref', LOG, commit], { cwd: this.cwd });
    if (this.remote) run(['push', '--quiet', '--force', this.remote, `${LOG}:${LOG}`], { cwd: this.cwd });
    this.seq = entry.seq;
    this.recent.push(entry);
    if (this.recent.length > 1000) this.recent.splice(0, this.recent.length - 1000);
    for (const w of this.waiters) w();
    return entry;
  }

  /** Newest first. */
  read(limit = 50) {
    const r = run(['log', `-n${limit}`, '--format=%B%x00', LOG], { cwd: this.cwd });
    if (!r.ok) return [];
    return r.out.split('\0').map((s) => s.trim()).filter(Boolean).map((s) => { try { return JSON.parse(s); } catch { return null; } }).filter(Boolean);
  }

  /** Events after `after` that match, waiting up to waitMs for the first one. */
  async wait({ after = 0, match = () => true, waitMs = 0 }) {
    const pick = () => this.recent.filter((e) => e.seq > after && match(e));
    let found = pick();
    if (found.length || !waitMs) return found;
    await new Promise((resolve) => {
      const done = () => { clearTimeout(t); this.waiters.delete(check); resolve(); };
      const check = () => { if (pick().length) done(); };
      const t = setTimeout(done, waitMs);
      this.waiters.add(check);
    });
    return pick();
  }
}
