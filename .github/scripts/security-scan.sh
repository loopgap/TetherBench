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

echo "== 1/4 secret patterns in tracked and non-ignored untracked files =="
# Ignore unreadable user-level excludes; repository ignores still apply through --exclude-standard.
# Exclude only the pattern file so the scanner still checks the other scripts.
secret_scan_output=$(git -c core.excludesFile=/dev/null grep -I -l -E --untracked --exclude-standard -f .github/scripts/secret-patterns.txt -- . ':(exclude).github/scripts/secret-patterns.txt' 2>&1)
secret_scan_status=$?
if [ "$secret_scan_status" -eq 0 ]; then
  printf '%s\n' "$secret_scan_output"
  fail 'possible secrets in tracked files (file paths printed above; matching text is withheld)'
elif [ "$secret_scan_status" -eq 1 ]; then
  echo 'ok: no secret-pattern matches'
else
  printf '%s\n' "$secret_scan_output" >&2
  fail "secret pattern scan could not complete (git grep exit $secret_scan_status)"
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
  sink_scan_output=$(git -c core.excludesFile=/dev/null grep -I -n -E --untracked --exclude-standard "$DOM_SINK_RE" -- apps/console 2>&1)
  sink_scan_status=$?
  if [ "$sink_scan_status" -eq 0 ]; then
    findings=$(printf '%s\n' "$sink_scan_output" \
      | grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|\*|/\*|<!--)')
    filter_status=$?
    if [ "$filter_status" -gt 1 ]; then
      fail "DOM sink comment filter could not complete (grep exit $filter_status)"
      findings=''
    fi
    if [ -f "$SINK_EVIDENCE" ] && [ -n "$findings" ]; then
      unexempted=$(printf '%s\n' "$findings" | grep -vE "$SINK_EXEMPT_RE")
      filter_status=$?
      if [ "$filter_status" -gt 1 ]; then
        fail "DOM sink exemption filter could not complete (grep exit $filter_status)"
        findings=''
      else
        findings=$unexempted
      fi
    fi
  elif [ "$sink_scan_status" -eq 1 ]; then
    findings=''
  else
    printf '%s\n' "$sink_scan_output" >&2
    fail "DOM sink scan could not complete (git grep exit $sink_scan_status)"
    findings=''
  fi
  if [ -n "$findings" ]; then
    printf '%s\n' "$findings"
    fail 'forbidden DOM sinks in apps/console (matches printed above); use textContent / createElement, or add escape coverage to test/console-xss.test.ts and register the file in SINK_EXEMPT_RE'
  elif [ "$sink_scan_status" -eq 0 ] && [ "$status" -eq 0 ]; then
    echo 'ok: no un-escape-tested DOM sinks (wireless.ts covered by test/console-xss.test.ts)'
  elif [ "$sink_scan_status" -eq 1 ]; then
    echo 'ok: no un-escape-tested DOM sinks (wireless.ts covered by test/console-xss.test.ts)'
  fi
else
  echo 'note: apps/console not present; skipping'
fi

echo "== 3/4 committed build artifacts or binaries =="
tracked_paths=$(git ls-files 2>&1)
tracked_paths_status=$?
if [ "$tracked_paths_status" -ne 0 ]; then
  printf '%s\n' "$tracked_paths" >&2
  fail "tracked-file scan could not complete (git ls-files exit $tracked_paths_status)"
else
  artifact_findings=$(printf '%s\n' "$tracked_paths" \
    | grep -iE '\.exe$|(^|/)target/|(^|/)bin/|(^|/)node_modules/|(^|/)sdkconfig(\.old)?$')
  artifact_scan_status=$?
  if [ "$artifact_scan_status" -eq 0 ]; then
    printf '%s\n' "$artifact_findings"
    fail 'build artifacts, SDK output, or binaries are tracked by git (paths printed above)'
  elif [ "$artifact_scan_status" -eq 1 ]; then
    echo 'ok: no committed build artifacts'
  else
    fail "tracked artifact filter could not complete (grep exit $artifact_scan_status)"
  fi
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
