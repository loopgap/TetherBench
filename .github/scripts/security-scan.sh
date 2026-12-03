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
# 豁免：apps/console/wireless.ts 用 innerHTML 组合 HTML，但在每个叶子处 escape，并由
# test/console-xss.test.ts 提供转义回归证据——该测试含"移除 escape 必须变红"的牙齿
# 检查（已实测：把 escape 降级为恒等函数后用例立即失败），并断言设备可控字段渲染后
# 无未转义载荷。故门禁豁免它，但豁免与该证据文件的存在性绑定：删掉测试，wireless.ts
# 的 innerHTML 立即重新被判违规。新增用 innerHTML 的 console 文件默认不豁免——要么改用
# textContent/createElement，要么在 console-xss.test.ts 补转义覆盖并在此登记。
SINK_EVIDENCE='test/console-xss.test.ts'
SINK_EXEMPT_RE='^apps/console/wireless\.ts:'
if [ -d apps/console ]; then
  findings=$(git ls-files -z -- apps/console | xargs -0 -r grep -nHE "$DOM_SINK_RE" \
    | grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|\*|/\*|<!--)')
  if [ -f "$SINK_EVIDENCE" ]; then
    findings=$(printf '%s\n' "$findings" | grep -vE "$SINK_EXEMPT_RE")
  fi
  if [ -n "$findings" ]; then
    printf '%s\n' "$findings"
    fail 'forbidden DOM sinks in apps/console (matches printed above); use textContent / createElement, or add escape coverage to test/console-xss.test.ts and register the file in SINK_EXEMPT_RE'
  else
    echo 'ok: no un-escape-tested DOM sinks (wireless.ts covered by test/console-xss.test.ts)'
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
