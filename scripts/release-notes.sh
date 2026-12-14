#!/usr/bin/env bash
# Release notes for a tag: the commits since the previous release tag, newest first, merges left out.
# Usage: scripts/release-notes.sh v0.8.0
set -euo pipefail
tag="$1"
prev="$(git tag --list 'v*' --sort=-v:refname | grep -v -- - | awk -v t="$tag" 'f{print; exit} $0==t{f=1}')"
range="${prev:+$prev..}$tag"
echo "Published to npm as [\`@consultingcloud/docket@${tag#v}\`](https://www.npmjs.com/package/@consultingcloud/docket/v/${tag#v})."
echo
echo "## Changes${prev:+ since $prev}"
echo
git log --no-merges --format='- %s (%h)' "$range" | grep -v -E '^- Release [0-9]' || true
