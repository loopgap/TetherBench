# Changelog

All notable changes are recorded here. The project version is maintained in `VERSION`.

## Unreleased

### Added

- Gateway conformance contract (`contracts/gateway-conformance.md`) and shared
  input vectors (`contracts/test-vectors/conformance.json`) as the single
  behavior source for all Gateway implementations.
- Black-box conformance suite (`test/conformance.test.mjs`, 30 checks) that
  validates any implementation over HTTP via `TETHERBENCH_TARGET_URL`, or
  self-starts the reference implementation when unset. The reference import is
  lazy, so pointing the suite at an external binary does not require the
  reference's own dependencies to be installed.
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
  gateway with the CLI while three independent single-probe simulator processes
  register, the console assets are served, session exclusivity holds across
  processes, and graceful shutdown leaves no lingering devices. Opt-in via
  `TETHERBENCH_INTEGRATION=1`; can target any implementation.
- ADR 0010: records the three-layer equivalence strategy (contract +
  conformance + differential) that makes ADR 0001's experiment meaningful.
- XSS escape regression suite (`test/console-xss.test.ts`): renders the wireless
  console in a VM with hostile device-controlled strings and asserts they are
  entity-escaped, plus a teeth-check that fails if the escaping is removed. This
  is the evidence that lets `security-scan.sh` exempt `wireless.ts`'s
  innerHTML-at-leaves pattern instead of forbidding it outright.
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
- Hardened CI (`.github/`): eight parallel jobs (node/firmware/go/rust/
  windows-rust/windows-node/security/docs), least-privilege permissions,
  SHA-pinned actions, reusable conformance runner, CLI selftest gate,
  differential equivalence gates for Go and Rust, secret/DOM-sink/artifact/
  whitespace scan, and docs/link integrity check. The `firmware` job runs the
  host-side C5/P4 Python checks. The two Windows jobs cover the platform where
  two real bugs (accept inheriting non-blocking mode; `child.kill('SIGTERM')`
  being TerminateProcess) were already missed.

### Removed

- Fleet simulator (`apps/simulator/probe.ts` no longer accepts `--probes`,
  `--duration`, `--faults`) and its regression suite
  `apps/simulator/probe.test.mjs`. The simulator is now a single probe; the
  concurrency and fault-injection coverage it provided lives in
  `test/stability.test.mjs`. Bounded self-shutdown for headless CI is now
  `TETHERBENCH_DURATION_MS`.
- `scripts/check-syntax.mjs`. `tsc -p tsconfig.json` is a strictly stronger
  syntax and type gate than the old per-file parse check, and it runs first in
  `npm run check`.

### Changed

- The reference Gateway migrated from `apps/gateway/server.mjs` to
  `apps/gateway/server.ts`. Node 24 runs the TypeScript sources directly via
  type-stripping, so there is no build step for the Gateway itself; the console
  still compiles to `build/console/` with `npm run build:web`, which every
  implementation serves. `npm run check` now globs `*.test.mjs` as well as
  `*.test.ts` — before this the conformance, differential, stability and CLI
  suites were silently outside the gate.
- Reference Gateway hardened. Security: reject a duplicate `Host` header by
  counting `rawHeaders` before the allow-list (taking the first value let
  `Host: 127.0.0.1:<port>` + `Host: evil.invalid` bypass the DNS-rebinding
  defense); answer `clientError` with a 431/400 status line instead of the
  default `destroy()`, so an oversized header no longer leaves the client with
  zero bytes and no way to tell "rejected" from "crashed". Correctness: the
  16 KiB size cap is now checked before routing and before the media type, so
  an oversize body is 413 on every endpoint rather than 415/404/400;
  device-name length is measured after trimming, since the trimmed value is
  what gets stored.
- Browser console rewritten as a Chinese-language probe workbench (see
  `apps/console/`, ADR 0004). The TypeScript sources compile to `build/console/`
  and are split into four modules: `app.ts` drives the prototype simulator view,
  `wireless.ts` the C5/P4 workspace, `chain-dashboard.ts` the link diagram, and
  `control-model.ts` the route/protocol model. Design: a cool low-noise
  instrument-panel look on a light surface (`color-scheme: light`, no dark
  theme), system font stack with no downloaded fonts, semantic linear SVG icons,
  state conveyed by text *and* icon rather than colour alone, `cubic-bezier(.22,
  1,.36,1)` transitions that are skipped under `prefers-reduced-motion`, a skip
  link that focuses `#main-content`, and five persistent nav items. Verified in
  a real browser on 2026-11-26 at ~1106 px desktop and 390×844 mobile with no
  horizontal overflow. Note this replaced the earlier English console, so the
  conformance and integration suites now assert language-neutral structure
  (doctype, product name, `#main-content`, skip link) rather than copy.
- Contract (`contracts/gateway-conformance.md`) now pins the rules that three
  implementations were previously free to interpret separately: oversize
  bodies are 413 on every endpoint without dropping the connection, the size
  cap is checked before the media type, device-name length is measured after
  trimming, and `Allow` must list only usable methods. Body-less endpoints
  (heartbeat, DELETE, session creation) now require an empty body and answer
  `400 unexpected_body` otherwise, with the size limit still taking precedence
  over that check. The contract also records both conformant dispositions for
  `Expect: 100-continue` (send 100 then complete, or reject with 417 and never
  send 100) and for a pipelined request after a 405 (drain-and-reuse, or close
  cleanly), so a differential run does not force one port to imitate the other.
  The validation-precedence list is now a full 12-step total order that spells
  out where `unexpected_body` sits relative to routing and resource lookup.
- Firmware build scripts (`firmware/probe-c5/tools/build.ps1`,
  `firmware/bridge-p4/tools/build.ps1`) no longer hardcode an ESP-IDF install
  path. The defaults were a specific machine's `D:\esp-idf\v6.1.1\esp-idf` and
  `C:\Espressif\tools\python\v6.1.1\venv`, which silently broke on any clone with
  a different version or drive; they now default to ESP-IDF's own
  `IDF_PATH`/`IDF_TOOLS_PATH`/`IDF_PYTHON_ENV_PATH` and fail with a clear message
  when none is usable, rather than guessing a path. Comments are ASCII-only —
  Windows PowerShell 5.1 reads `.ps1` as ANSI, so non-ASCII text corrupts parsing.
- `docs/development/environment.md` rewritten to state what running the project
  *requires* rather than snapshotting one machine's installed versions, missing
  packages, and absolute paths — that rots per clone and is not a project fact.
  Per-machine state is discovered by running the checks; the dated hardware
  acceptance records are kept.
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
  conformant difference, per ADR 0010.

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
- Conformance suite (`test/conformance.test.mjs`) grew from 20 to 30 checks:
  the framing and boundary invariants this round pinned in the contract (HEAD
  body suppression, CL+TE and duplicate-CL rejection, oversized headers must
  answer 431 not zero bytes, duplicate/missing Host rejection,
  `Expect: 100-continue`, `%2e` dot-segment normalization, boundary-before-size)
  now have a place in the suite that gates the reference itself in CI — the
  differential self-check runs reference-vs-reference and structurally cannot
  catch a reference-only regression. Two checks were also wrong rather than
  merely missing, and both were found only after the reference changed: the
  console check asserted the literal English string "Probe inventory" (now
  language-neutral structure), and the concurrency check fired 200 simultaneous
  exchanges against a server whose documented ceiling is 64 in-flight requests
  and 128 connections — the resulting saturation then starved every raw-socket
  check that ran after it, so four framing checks reported a false failure. The
  check is now 48 concurrent exchanges, within the contract's stated capacity.
- Go and Rust Gateways (`gateway-go/`, `gateway-rs/`) were left behind by the
  TypeScript migration and both failed 2 of 30 checks. Static console assets are
  now served from `build/console/` for the four `.js` files (they became build
  products when the console moved to TypeScript; `apps/console/app.js` no longer
  exists, so `/app.js` answered 500), with the three additional routes
  (`wireless.js`, `control-model.js`, `chain-dashboard.js`) added so both ports
  match the reference's six-entry mount table; and body-less endpoints now
  reject a request body with `400 unexpected_body`, positioned *after* the size
  check so an oversize body to a body-less endpoint is 413, not 400. Both ports
  now pass conformance 30/0 and differential 13/0.
- Browser console XSS coverage (`test/console-xss.test.ts`, new). `wireless.ts`
  builds HTML with `innerHTML` and escapes at the leaves, which the repo's
  `security-scan.sh` previously forbade outright — so the scan was failing on
  eight sites of already-shipped, hardware-verified code with no test covering
  any of it. Rather than weaken the gate or rewrite shipped UI, this suite
  renders the real built bundle in a VM with hostile device-controlled strings
  (device id/name/host, INFO id, discovery error, activity log) across the list
  and detail views and asserts the output is entity-escaped, carries no
  bare-quote `on*=` breakout and no raw executable tag. It includes a teeth-check
  that fails if the discriminator is loosened, and it was verified to go red when
  `escape` was degraded to the identity function. The scan now exempts
  `wireless.ts` only while that file exists — deleting the test re-fails the
  scan. `app.ts` is separately pinned to have no HTML sinks at all.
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
