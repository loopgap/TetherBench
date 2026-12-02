# Changelog

All notable changes are recorded here. The project version is maintained in `VERSION`.

## Unreleased

### Added

- Gateway conformance contract (`contracts/gateway-conformance.md`) and shared
  input vectors (`contracts/test-vectors/conformance.json`) as the single
  behavior source for all Gateway implementations.
- Black-box conformance suite (`test/conformance.test.mjs`, 29 checks) that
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
  Both pass every equivalence gate (conformance, differential, stability,
  integration, CLI selftest). Go is gated by `gofmt`/`go vet`/build plus the
  black-box HTTP suites (it has no in-process test files, so `-race` has
  nothing to run and is not claimed); Rust additionally runs `cargo test`
  (13 unit tests incl. a real-socket smoke and graceful-shutdown case),
  `clippy -D warnings`, and `fmt --check`.
- Benchmark harness (`bench/workload.mjs`, `bench/compare.mjs`) producing
  ADR 0001 decision data: build time, artifact size, idle RSS, latency, and
  throughput at 1/5/20 devices.
- Structured ESP-IDF scaffold for Probe C5 (`firmware/probe-c5/`): seam
  modules for board profile, identity, management link, and debug port, all
  stubs that return error codes. No pins invented, no build or hardware
  capability claimed — the board profile refuses to compile or run until a
  real board is identified.
- Hardened CI (`.github/`): seven parallel jobs (node/go/rust/windows-rust/
  windows-node/security/docs), least-privilege permissions, SHA-pinned actions,
  reusable conformance runner, CLI selftest gate, differential equivalence gates
  for Go and Rust, secret/DOM-sink/artifact/whitespace scan, and docs/link
  integrity check. The two Windows jobs cover the platform where two real bugs
  (accept inheriting non-blocking mode; `child.kill('SIGTERM')` being
  TerminateProcess) were already missed.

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
- Contract (`contracts/gateway-conformance.md`) now pins HTTP request-framing
  and boundary rules that a second adversarial review round surfaced across all
  three implementations: HEAD must not send a body, CL+TE and duplicate
  conflicting CL must not be framed as a smuggled second request, oversized
  headers must answer 431 rather than zero bytes, boundary checks (Host/Origin)
  precede the body-size limit, duplicate Host is rejected, and `Expect:
  100-continue` must be answered. JSON edge semantics are pinned too (invalid
  UTF-8 is lossily decoded and accepted; lone surrogates and nesting depth are
  implementation-defined but depth must count nesting, not cumulative
  containers). Each rule records whether a divergence was a defect or a
  conformant difference, per ADR 0003.

### Fixed

- Rust Gateway (`gateway-rs/`): nine request-framing and security defects found
  by adversarial review and confirmed with raw-socket probes against all three
  implementations. HEAD responses no longer emit a body (they desynchronized
  keep-alive framing for a conformant client — no attacker needed); `Content-
  Length` + `Transfer-Encoding` and duplicate conflicting `Content-Length` are
  rejected rather than mis-framed into a smuggled second request; oversized
  request lines/headers now answer 431 instead of losing the response to an RST
  (zero bytes) — the fix half-closes the write side and then drains the socket to
  EOF, because a bounded drain (an earlier 256 KiB cap) still left unread bytes
  in the receive buffer at close, which is exactly what triggers the RST, so a
  2 MiB header intermittently lost its 431; draining to EOF is bounded in memory
  by the fixed 8 KiB sink and in time by the existing 30 s read timeout;
  duplicate `Origin` no longer fails open;
  duplicate/missing `Host` is rejected at the transport layer; boundary checks
  run before the size limit; invalid-UTF-8 bodies are lossily decoded and
  accepted; `Expect: 100-continue` is answered so a compliant client cannot
  deadlock; and the JSON depth counter now counts nesting, not cumulative
  containers (a flat body with 64 empty arrays was wrongly rejected). Idle CPU
  dropped from 1.1–2.5% to 0.000% by replacing the 1 ms accept-poll with a
  blocking accept plus a dedicated waker thread; graceful shutdown now drains
  in-flight connections within a bounded grace period instead of a fixed sleep,
  with a `catch_unwind` guard so a panic never leaves a truncated response.
- Go Gateway (`gateway-go/`): boundary checks (Host/Origin) moved ahead of the
  body-size limit so a cross-origin oversize request is rejected as 403/421
  rather than 413, matching the reference; `normalizePath` now also detects the
  encoded dot-segment form `%2e`, which has no literal `.` and so slipped past
  the fast-path guard, leaving `/api/v1/%2e/health` as a 404 instead of a 200.
- Node reference Gateway (`apps/gateway/`): a duplicated `Host` header is now
  rejected with 400 (RFC 9112 §3.2) — `request.headers.host` keeps only the
  first, so `Host: 127.0.0.1:<port>` followed by `Host: evil.invalid` slipped
  past the allow-list and defeated the DNS-rebinding defense; a `clientError`
  handler answers oversized headers with 431 and drains the socket so the
  response is not lost to an RST (previously the second `clientError` on the
  same connection destroyed the socket and the client saw zero bytes); and the
  bound port is captured on `listening` rather than read via
  `server.address()?.port` per request, which silently yielded `undefined` and
  a log-less site-wide 421 after `close()`.
- Differential suite (`test/differential.test.mjs`): fixed a false negative
  where the duplicate-`Origin` case rewrote the reference's raw request to the
  target with `String.replace`, which replaces only the first match (the `Host`
  line) and left the `Origin` carrying the reference's port — so both sides
  failed closed with 403 and the fail-open path was never exercised. Requests
  are now built per-target from each target's own origin. Added raw-socket
  regression cases for every defect fixed this round (HEAD framing, CL+TE
  smuggling, oversized headers, duplicate Host/Origin, boundary-before-size,
  `Expect: 100-continue`, encoded dot segments, and the flat-wide-JSON depth
  case), plus conformant-difference cases marked to compare status only
  (obs-fold, chunked bodies, lone surrogates).
- Conformance suite (`test/conformance.test.mjs`) grew from 20 to 29 checks:
  the framing and boundary invariants this round pinned in the contract (HEAD
  body suppression, CL+TE and duplicate-CL rejection, oversized headers must
  answer 431 not zero bytes, duplicate/missing Host rejection,
  `Expect: 100-continue`, `%2e` dot-segment normalization, boundary-before-size)
  now have a place in the suite that gates Node itself in CI — the differential
  self-check runs Node-vs-Node and structurally cannot catch a Node-only
  regression.
- Browser console (`apps/console/`) second review round: device-name / id /
  capability text now wraps on overflow (`overflow-wrap: anywhere`), so a 64-char
  unbroken name (the server-side maximum) no longer overflows the row and
  overlaps the status badge — verified at both 1024px and 375px viewports; the
  connect button disables while offline like every other action button; the
  exchange result reports code-point count (`[...s].length`) rather than UTF-16
  units, so emoji show the true character count; and `ERROR_GUIDANCE` covers the
  two Rust-only codes added this round (`bad_request`, `not_implemented`). The
  first review round's fixes were re-verified in a real browser and show no
  regression (offline banner visibility, focus surviving keyed reconcile); the
  review found no XSS or CSP surface — every render path is `textContent`-only,
  no inline script/style/handler, session token never touches storage or URL.
- CLI client (`apps/cli/`) second review round: response shapes are now
  validated, so a gateway that answers 200 with well-formed-but-wrong JSON exits
  5 (EXIT_BAD_RESPONSE) instead of printing `undefined` and exiting 0; a
  malformed device entry no longer crashes with a raw TypeError (exit 1, which
  collides with the selftest-FAIL code) but exits 5; `--json` emits exactly one
  JSON document on every early-exit path (unknown command, missing flag value,
  no args) instead of prose or empty stdout; stdin reads honor `--timeout` and
  SIGINT abort instead of hanging forever on an open pipe; an empty-but-set
  `TETHERBENCH_URL` falls back to the default like the Gateway's
  `TETHERBENCH_PORT` does; and a forced-exit race on Windows (unconditional
  `process.exit` colliding with libuv's `uv_async` handle teardown, causing
  `selftest` to exit 127 despite printing PASS) is gone — natural drain with a
  bounded 1 s unref'd fallback timer. New regression suite
  `apps/cli/cli.test.mjs` (10 cases, zero dependencies).

### Notes

- Gateway language selection is still provisional. All three implementations
  pass every equivalence gate (3 benchmark runs each, zero request failures).
  The lean toward Rust rests on exactly two metrics, both order-of-magnitude and
  both with ±1% within-run drift: idle memory (Rust 6.09 MB, Go 19.83 MB, Node
  70.74 MB) and artifact size (Rust 272 KB, Go 6 929 KB, versus Node's 17 KB of
  source plus an 87 MB runtime — a different unit, not a comparable binary).
  Latency and throughput are **not** evidence and are deliberately excluded:
  across three runs of the same code in the same invocation, the ranking flipped
  for 5 of 6 latency/throughput metrics, and all three implementations'
  [min, max] intervals overlap. Idle CPU is 0.000% for all three (9 samples), so
  it favors nobody; Rust's earlier 1.1–2.5% was a 1 ms accept-poll defect, now
  fixed. Reproduce with `node bench/analyze.mjs`. ADR 0001's own gate still
  requires verifying an OpenOCD/pyOCD/probe-rs integration path before locking
  the choice, and that path carries *higher* declared weight than memory and
  artifact size — it remains unverified on hardware. See ADR 0001.
- Device wire-protocol selection (ADR 0002) remains open. No hardware, OTA,
  SWD/JTAG, throughput, or real-probe capability is claimed anywhere.
