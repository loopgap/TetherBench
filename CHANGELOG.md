# Changelog

All notable changes are recorded here. The project version is maintained in `VERSION`.

## Unreleased

### Added

- Gateway conformance contract (`contracts/gateway-conformance.md`) and shared
  input vectors (`contracts/test-vectors/conformance.json`) as the single
  behavior source for all Gateway implementations.
- Black-box conformance suite (`test/conformance.test.mjs`, 20 checks) that
  validates any implementation over HTTP via `TETHERBENCH_TARGET_URL`, or
  self-starts the Node reference when unset.
- Differential equivalence suite (`test/differential.test.mjs`): feeds a
  composite-defect corpus to the reference and a port and compares status,
  error code, normalized body, and headers field by field — catches
  validation-order divergence the fixed vectors cannot. Self-checks
  reference-vs-reference when no target is set.
- Stability/stress suite (`test/stability.test.mjs`): concurrent mixed
  lifecycles with fault injection, state-leak detection, hostile-input burst,
  and a p99 latency envelope under load.
- Command-line client (`apps/cli/`): health, devices, register, heartbeat,
  unregister, acquire, release, exchange, watch, and a 32-step `selftest`
  usable as a CI smoke test against any implementation via `--url`. Verified
  32/0 against Node and Go.
- ADR 0003: records the three-layer equivalence strategy (contract +
  conformance + differential) that makes ADR 0001's experiment meaningful.
- Repo-wide syntax gate (`scripts/check-syntax.mjs`) wired into `npm run
  check`, so new directories cannot escape the gate.
- Go equivalent Gateway (`gateway-go/`, std-only, zero third-party deps)
  passing conformance 20/0 — the first ADR 0001 equivalence candidate measured.
- Benchmark harness (`bench/workload.mjs`, `bench/compare.mjs`) producing
  ADR 0001 decision data: build time, artifact size, idle RSS, latency, and
  throughput at 1/5/20 devices.
- Hardened CI (`.github/`): five parallel jobs (node/go/rust/security/docs),
  least-privilege permissions, SHA-pinned actions, reusable conformance runner,
  secret/DOM-sink/artifact/whitespace scan, and docs/link integrity check.

### Changed

- Node reference Gateway hardened per security audit: read static files before
  committing headers, drain request bodies on every path (keep-alive safety),
  validate Content-Type before buffering, trim-then-validate device name,
  decimal-only `TETHERBENCH_PORT`, 405 + `Allow` for known paths, and graceful
  SIGINT/SIGTERM shutdown.
- Browser console redesigned (see apps/console): live polling with visibility
  pause, offline state, per-action error guidance mapped to contract codes,
  keyboard navigation, accessibility landmarks, and an intentional dark/light
  instrument-panel theme with design tokens.
- Probe simulator extended to a multi-probe fleet with contract-asserted fault
  injection and bounded-duration runs (see apps/simulator).
- docs refreshed to 2026-12-02 environment facts; roadmap unblocked for the
  ADR 0001 language experiment.

### Notes

- Keep Gateway language selection provisional: Go leads the measured equivalence
  data (lower RSS, latency, higher throughput), but final ADR 0001 lock-in still
  requires the OpenOCD/probe-rs backend integration path, which is blocked on
  absent hardware toolchains. Device wire-protocol selection remains open.
- Initialize the architecture, local simulation API, console, and test baseline.
