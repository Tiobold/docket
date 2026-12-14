#!/usr/bin/env bash
# Tags every version of the package on npm as v<version>, at the commit npm recorded when it was published (gitHead).
# Pre-release versions are skipped. Idempotent: existing tags are left alone. Refuses a version whose commit is not on main or has another version in
# package.json. Run by .github/workflows/release.yml, where each tag is created with its GitHub Release
# (lightweight); locally it makes annotated tags with git (then: git push origin --tags).
set -euo pipefail
PKG="$(node -p 'require("./package.json").name')"
git fetch --quiet --tags origin main
MAIN="$(git rev-parse FETCH_HEAD)"
for v in $(npm view "$PKG" versions --json | node -pe 'JSON.parse(require("fs").readFileSync(0)).join(" ")'); do
  case "$v" in *-*) continue ;; esac   # pre-releases (0.0.0-stage) are not releases
  tag="v$v"
  if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then continue; fi
  sha="$(npm view "$PKG@$v" gitHead)"
  for _ in 1 2 3 4 5 6; do [ -n "$sha" ] && break; sleep 10; sha="$(npm view "$PKG@$v" gitHead)"; done   # a fresh publish can lag
  if [ -z "$sha" ]; then echo "::warning::$v has no gitHead on npm (published from a dirty tree?); tag it by hand"; continue; fi
  if ! git merge-base --is-ancestor "$sha" "$MAIN"; then echo "::warning::$v was published from $sha, which is not on main; not tagged"; continue; fi
  if [ "$(git show "$sha:package.json" | node -pe 'JSON.parse(require("fs").readFileSync(0)).version')" != "$v" ]; then
    echo "::warning::$sha does not have version $v in package.json; not tagged"; continue
  fi
  msg="$PKG $v, as published to npm"
  if [ -n "${GITHUB_REPOSITORY:-}" ]; then
    # In Actions the workflow's token may not create a tag on a commit that holds workflow files, by git or by the
    # refs API. Creating the Release with --target makes GitHub create the tag itself.
    git tag "$tag" "$sha"   # local only, for the notes
    scripts/release-notes.sh "$tag" > "${RUNNER_TEMP:-/tmp}/notes.md"
    latest="$(git tag --list 'v*' --sort=-v:refname | grep -v -- - | head -1)"
    gh release create "$tag" --target "$sha" --title "$tag" --notes-file "${RUNNER_TEMP:-/tmp}/notes.md" --latest="$([ "$tag" = "$latest" ] && echo true || echo false)"
    git fetch --quiet --force origin "refs/tags/$tag:refs/tags/$tag"
  else
    GIT_COMMITTER_DATE="$(git show -s --format=%cI "$sha")" git tag -a "$tag" "$sha" -m "$msg"
  fi
  echo "tagged $tag at $sha"
done
