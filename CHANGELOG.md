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
  32/0 against Node, Go, and Rust.
- End-to-end integration suite (`test/integration.test.mjs`): drives one
  gateway with the CLI while an independent simulator fleet registers, the
  console assets are served, session exclusivity holds across processes, and
  graceful shutdown leaves no lingering devices. Opt-in via
  `TETHERBENCH_INTEGRATION=1`; can target any implementation.
- Simulator regression tests (`apps/simulator/probe.test.mjs`, 5 tests):
  backward compatibility, legacy device id, 64-device clamp, fault-injection
  contract checks, and down-gateway retry recovery.
- ADR 0003: records the three-layer equivalence strategy (contract +
  conformance + differential) that makes ADR 0001's experiment meaningful.
- Repo-wide syntax gate (`scripts/check-syntax.mjs`) wired into `npm run
  check`, so new directories cannot escape the gate.
- Go equivalent Gateway (`gateway-go/`, std-only, zero third-party deps).
- Rust equivalent Gateway (`gateway-rs/`, std-only, zero crates.io deps):
  hand-rolled HTTP/1.1 keep-alive server and depth-limited JSON parser.
  Both pass every equivalence gate (conformance, differential, stability, CLI
  selftest) plus their own linters (`-race`, `clippy -D warnings`).
- Benchmark harness (`bench/workload.mjs`, `bench/compare.mjs`) producing
  ADR 0001 decision data: build time, artifact size, idle RSS, latency, and
  throughput at 1/5/20 devices.
- Structured ESP-IDF scaffold for Probe C5 (`firmware/probe-c5/`): seam
  modules for board profile, identity, management link, and debug port, all
  stubs that return error codes. No pins invented, no build or hardware
  capability claimed — the board profile refuses to compile or run until a
  real board is identified.
- Hardened CI (`.github/`): five parallel jobs (node/go/rust/security/docs),
  least-privilege permissions, SHA-pinned actions, reusable conformance runner,
  CLI selftest gate, differential equivalence gates for Go and Rust,
  secret/DOM-sink/artifact/whitespace scan, and docs/link integrity check.

### Changed

- Node reference Gateway hardened across two review rounds. Security: read
  static files before committing headers, validate Content-Type before
  buffering, trim-then-validate device name, decimal-only `TETHERBENCH_PORT`
  with empty-string fallback. Correctness: oversize bodies now return 413 on
  *every* endpoint via an up-front `Content-Length` check instead of the old
  `drainBody`, which destroyed the socket and left clients with a zero-byte
  response; graceful shutdown is bounded (5 s) and reaps idle connections
  instead of hanging forever on a stalled client; `Allow` lists only methods
  the path actually serves.
- Browser console redesigned (see `apps/console/`): live polling with visibility
  pause, offline state, per-action error guidance mapped to contract codes,
  keyboard navigation, accessibility landmarks, and an intentional dark/light
  instrument-panel theme with design tokens. Two review findings fixed and
  verified in a real browser: the offline banner was permanently visible
  (`display:flex` outranking `[hidden]`), and each poll rebuilt every device
  row, dropping keyboard focus — now a keyed reconcile reuses row nodes.
- Probe simulator extended to a multi-probe fleet with contract-asserted fault
  injection, bounded-duration runs, and 52 asserted contract checks.
- Contract (`contracts/gateway-conformance.md`) now pins the rules that three
  implementations were previously free to interpret separately: oversize
  bodies are 413 on every endpoint without dropping the connection, the size
  cap is checked before the media type, device-name length is measured after
  trimming, and `Allow` must list only usable methods.
- docs refreshed to 2026-12-02 environment facts; roadmap unblocked for the
  ADR 0001 language experiment.

### Notes

- Gateway language selection is still provisional. All three implementations
  pass every equivalence gate; measured data favors Rust (5.8 MB idle vs 19.5
  for Go and 76.3 for Node; lowest latency; 260 KB binary vs 6.9 MB), but
  ADR 0001's own gate requires verifying an OpenOCD/pyOCD/probe-rs integration
  path first, which is blocked on absent hardware toolchains. See ADR 0001.
- Device wire-protocol selection (ADR 0002) remains open. No hardware, OTA,
  SWD/JTAG, throughput, or real-probe capability is claimed anywhere.
