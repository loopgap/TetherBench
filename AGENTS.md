# TetherBench Agent Instructions

TetherBench is a local-first tool for managing embedded debug probes. The product is at `0.0.1-alpha`; `VERSION` is its only project-version source.

## Boundaries

- Keep the computer-side Gateway a modular monolith unless measured requirements justify a separate process.
- Treat `contracts/` as the authority for cross-project interfaces. The current HTTP API is a local simulation API, not a firmware protocol.
- There are three Gateway implementations: `apps/gateway/` (Node, the behavioral reference), `gateway-go/`, and `gateway-rs/`. **A behavior change to one is a contract change and must land in all three** — see the workflow below.
- Keep dependencies to the minimum. `gateway-go/` and `gateway-rs/` are deliberately std-only (zero third-party packages); do not add a crate or module without an ADR.
- Keep Probe C5, Bridge P4, Hosted C5, and STM32 target firmware independently buildable. Do not reference another firmware project's private source.
- Keep hardware transactions on the device that owns the pins and buses. Do not claim hardware support from simulator results.
- Mark decisions as verified, provisional, or open. Record technical decisions in `docs/adr/` and keep dated upstream evidence in `docs/upstream/`.
- Do not invent board pin assignments. `firmware/probe-c5/` uses `PROBE_PIN_UNSET` sentinels and refuses to build until a real board profile exists.

## Changes and verification

- Keep dependencies and toolchains to the minimum needed by the changed project. Do not commit SDKs, toolchain caches, credentials, or generated build output (`target/`, `bin/`, `*.exe`, `bench/results/`).
- Run `npm run check` for Gateway, simulator, contract, CLI, or console changes. Build firmware only in an activated, supported ESP-IDF environment and record the exact result — this repo has none, so firmware is host-syntax-checked at most and must be reported as unbuilt.
- Add a focused regression test for new non-trivial behavior. Keep request sizes, queues, timeouts, and resource ownership bounded.

### Changing Gateway behavior (contract-first)

1. Change `contracts/gateway-conformance.md` first. If the new behavior is ambiguous, pin it down explicitly — ambiguity is what lets implementations diverge silently.
2. Add the input to `contracts/test-vectors/conformance.json` and a case to `test/conformance.test.mjs`, plus a differential-corpus case in `test/differential.test.mjs` if two implementations could reasonably disagree.
3. Implement in all three Gateways. Verify each with `TETHERBENCH_TARGET_URL` / `TETHERBENCH_DIFF_COMMAND` pointed at it.
4. Update the simulator's contract assertions and `apps/cli/` selftest if they encode the old behavior.
5. Report which toolchains were unavailable rather than implying a check passed.

### Interpreting a differential divergence

A divergence is a decision point, not automatically a bug. Decide which it is:

- **A defect** → fix the implementation.
- **A conformant difference** (e.g. Go rejects a malformed percent-escape at the transport layer, Node rejects it in the handler; both return 400 and fail closed) → refine the contract to say both are allowed, and mark that corpus case `statusOnly` rather than weakening the whole comparison.

Record the reasoning in an ADR. See [ADR 0003](docs/adr/0003-conformance-and-differential-testing.md).

- Do not expose the unauthenticated prototype API beyond loopback. Real device authentication and authorization are not implemented; the loopback binding *is* the access control, and the session lock is courtesy between cooperating clients, not a security boundary.
- Do not change `VERSION`, create tags/releases, rewrite history, force-push, or change protected GitHub settings without explicit authorization.
