import { spawnSync } from 'node:child_process';

export class GitError extends Error {}

/** Run git, returning { ok, status, out, err } without throwing on a non-zero exit. */
export function run(args, { cwd = process.cwd(), input, env } = {}) {
  const r = spawnSync('git', args, { cwd, input, encoding: 'utf8', maxBuffer: 1 << 30, env: env ? { ...process.env, ...env } : process.env });
  if (r.error) throw r.error;
  return { ok: r.status === 0, status: r.status, out: r.stdout, err: (r.stderr ?? '').trim() };
}

/** Run git and return stdout (right-trimmed); throw GitError on failure. */
export function git(args, opts) {
  const r = run(args, opts);
  if (!r.ok) throw new GitError(`git ${args.join(' ')}: ${r.err}`);
  return r.out.trimEnd();
}

export const revParse = (ref, cwd) => {
  const r = run(['rev-parse', '--verify', '-q', `${ref}^{commit}`], { cwd });
  return r.ok ? r.out.trim() : null;
};
