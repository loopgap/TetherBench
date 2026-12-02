#!/bin/sh
# Repository hygiene scan: secret patterns, forbidden DOM sinks, committed
# build artifacts, whitespace errors.
#
# Usage: sh .github/scripts/security-scan.sh [git-diff-range]
#   git-diff-range  e.g. "origin/main...HEAD" (pull requests). When omitted or
#                   unresolvable, falls back to the last commit, then to the
#                   working tree.
#
# POSIX sh; git + grep only. Exits 0 when clean, 1 on any finding.
set -u

REPO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd) || exit 2
cd "$REPO_ROOT" || exit 2

status=0
fail() {
  echo "FAIL: $*" >&2
  status=1
}

echo "== 1/4 secret patterns in tracked files =="
# .github/scripts/ is excluded: secret-patterns.txt would match itself.
if git ls-files -z -- ':(exclude).github/scripts/' | xargs -0 -r grep -InE -f .github/scripts/secret-patterns.txt; then
  fail 'possible secrets in tracked files (matches printed above)'
else
  echo 'ok: no secret-pattern matches'
fi

echo "== 2/4 forbidden DOM sinks in apps/console =="
# Match real usage (assignment/call/attribute), not prose: require `=`, `(` or
# `+=` after the sink, and drop whole-line comments to keep false positives low.
DOM_SINK_RE='(innerHTML|outerHTML)[[:space:]]*[+]?=|insertAdjacentHTML[[:space:]]*\(|document\.write[[:space:]]*\(|onclick[[:space:]]*='
if [ -d apps/console ]; then
  if git ls-files -z -- apps/console | xargs -0 -r grep -nHE "$DOM_SINK_RE" | grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|\*|/\*|<!--)'; then
    fail 'forbidden DOM sinks in apps/console (matches printed above); use textContent / createElement'
  else
    echo 'ok: no forbidden DOM sinks'
  fi
else
  echo 'note: apps/console not present; skipping'
fi

echo "== 3/4 committed build artifacts or binaries =="
if git ls-files | grep -iE '\.exe$|(^|/)target/|(^|/)bin/|(^|/)node_modules/|(^|/)sdkconfig(\.old)?$'; then
  fail 'build artifacts, SDK output, or binaries are tracked by git (paths printed above)'
else
  echo 'ok: no committed build artifacts'
fi

echo "== 4/4 whitespace errors =="
range="${1:-}"
if [ -z "$range" ] && git rev-parse -q --verify 'HEAD^' >/dev/null 2>&1; then
  range='HEAD^ HEAD'
fi
if [ -n "$range" ]; then
  # shellcheck disable=SC2086 # range is intentionally one or two words
  output=$(git diff --check $range 2>&1)
  rc=$?
  if [ "$rc" -eq 128 ]; then
    echo "note: range '$range' not resolvable; checking the working tree instead"
    output=$(git diff --check 2>&1)
    rc=$?
    range='working tree'
  fi
else
  output=$(git diff --check 2>&1)
  rc=$?
  range='working tree'
fi
if [ "$rc" -ne 0 ]; then
  printf '%s\n' "$output"
  fail "whitespace errors in ${range}"
else
  echo "ok: no whitespace errors in ${range}"
fi

if [ "$status" -eq 0 ]; then
  echo "security-scan: all checks passed"
else
  echo "security-scan: FAILED" >&2
fi
exit "$status"
