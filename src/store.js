import { git, run } from './git.js';

// Records are JSON blobs under refs/docket/*. The server's mirror is the source of truth and pushes every change to the
// remote, so state survives the server, travels with the repository, and anyone can read it with plain git.
export class Store {
  constructor(cwd, remote = null) {
    this.cwd = cwd;
    this.remote = remote;
  }

  get(ref) {
    const r = run(['rev-parse', '--verify', '-q', ref], { cwd: this.cwd });
    if (!r.ok) return null;
    try { return JSON.parse(git(['cat-file', 'blob', r.out.trim()], { cwd: this.cwd })); } catch { return null; }
  }

  put(ref, obj) {
    const blob = git(['hash-object', '-w', '--stdin'], { cwd: this.cwd, input: JSON.stringify(obj) });
    git(['update-ref', ref, blob], { cwd: this.cwd });
    this.publish(ref);
    return obj;
  }

  del(ref) {
    run(['update-ref', '-d', ref], { cwd: this.cwd });
    if (this.remote) run(['push', '--quiet', this.remote, '--delete', ref], { cwd: this.cwd });
  }

  /** Every record under a prefix. */
  list(prefix) {
    const out = run(['for-each-ref', '--format=%(objectname)', prefix], { cwd: this.cwd }).out.split('\n').filter(Boolean);
    return out.map((sha) => { try { return JSON.parse(git(['cat-file', 'blob', sha], { cwd: this.cwd })); } catch { return null; } }).filter(Boolean);
  }

  publish(ref) {
    if (this.remote) run(['push', '--quiet', '--force', this.remote, `${ref}:${ref}`], { cwd: this.cwd });
  }
}
