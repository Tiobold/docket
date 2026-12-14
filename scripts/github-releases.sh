#!/usr/bin/env bash
# Creates a GitHub Release for every v<version> tag that has none, with notes from scripts/release-notes.sh.
# The newest is marked latest. Needs gh with GH_TOKEN (contents: write).
set -euo pipefail
have="$(gh release list --limit 1000 --json tagName --jq '.[].tagName')"
latest="$(git tag --list 'v*' --sort=-v:refname | grep -v -- - | head -1)"
for tag in $(git tag --list 'v*' --sort=v:refname | grep -v -- -); do
  if grep -qx "$tag" <<<"$have"; then continue; fi
  scripts/release-notes.sh "$tag" > "$RUNNER_TEMP/notes.md"
  gh release create "$tag" --title "$tag" --notes-file "$RUNNER_TEMP/notes.md" --verify-tag --latest="$([ "$tag" = "$latest" ] && echo true || echo false)"
  echo "released $tag"
done
