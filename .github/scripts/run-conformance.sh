#!/bin/sh
# Start a gateway implementation, wait for readiness, run the contract
# conformance suite against it, and always tear the server down.
#
# Usage (from anywhere; the script cds to the repository root):
#   TB_PORT=<port> sh .github/scripts/run-conformance.sh <server-command> [args...]
#
# Environment:
#   TB_PORT             required; port the gateway listens on. Also exported to
#                       the server command as TETHERBENCH_PORT (Node reference
#                       convention). Implementations that take a port flag
#                       should include it in <server-command>.
#   TB_READY_TIMEOUT_S  readiness poll budget in seconds (default 30).
#   TB_LOG              server log file (default gateway-server.log in repo root).
#
# Exit status: the conformance suite's status; non-zero on readiness or shutdown failure.
# POSIX sh + node only; no third-party tools.
set -u

if [ $# -lt 1 ]; then
  echo "usage: TB_PORT=<port> sh .github/scripts/run-conformance.sh <server-command> [args...]" >&2
  exit 2
fi

REPO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd) || exit 2
cd "$REPO_ROOT" || exit 2

PORT="${TB_PORT:?TB_PORT must be set to the port the gateway listens on}"
READY_TIMEOUT_S="${TB_READY_TIMEOUT_S:-30}"
LOG="${TB_LOG:-gateway-server.log}"
URL="http://127.0.0.1:$PORT"
WINDOWS_SHELL=0
case "$(uname -s 2>/dev/null)" in
  MINGW*|MSYS*|CYGWIN*) WINDOWS_SHELL=1 ;;
esac

cleanup() {
  trap - EXIT
  # Unix CI verifies graceful shutdown through SIGTERM. Windows process
  # termination does not dispatch the gateway's console control handler, so
  # that job checks process cleanup while Linux remains the graceful-shutdown gate.
  kill "$SERVER_PID" 2>/dev/null || true
  waited=0
  while [ "$waited" -lt 80 ]; do
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      wait "$SERVER_PID"
      server_status=$?
      if [ "$WINDOWS_SHELL" -eq 0 ] && [ "$server_status" -ne 0 ]; then
        echo "gateway exited with status $server_status after SIGTERM; log follows:" >&2
        cat "$LOG" >&2
        exit 1
      fi
      return
    fi
    sleep 0.1
    waited=$((waited + 1))
  done
  echo 'gateway did not stop gracefully within 8 seconds; sending SIGKILL' >&2
  kill -9 "$SERVER_PID" 2>/dev/null || true
  wait "$SERVER_PID" 2>/dev/null || true
  cat "$LOG" >&2
  exit 1
}

echo "starting gateway: $* (port $PORT, log $LOG)"
TETHERBENCH_PORT="$PORT" "$@" > "$LOG" 2>&1 &
SERVER_PID=$!
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

ready=0
deadline=$(( $(date +%s) + READY_TIMEOUT_S ))
while [ "$(date +%s)" -le "$deadline" ]; do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "gateway exited before becoming ready; log follows:" >&2
    cat "$LOG" >&2
    exit 1
  fi
  if node -e 'fetch(process.argv[1], { signal: AbortSignal.timeout(2000) }).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))' "$URL/api/v1/health" 2>/dev/null; then
    ready=1
    break
  fi
  sleep 0.25
done

if [ "$ready" -ne 1 ]; then
  echo "gateway not ready within ${READY_TIMEOUT_S}s; log follows:" >&2
  cat "$LOG" >&2
  exit 1
fi

echo "gateway ready; running conformance suite against $URL"
TETHERBENCH_TARGET_URL="$URL" node --test test/conformance.test.mjs
status=$?

if [ "$status" -ne 0 ]; then
  echo "conformance suite failed (exit $status); gateway log follows:" >&2
  cat "$LOG" >&2
fi
exit "$status"
