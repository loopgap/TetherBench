# Contributing

## Local development

Prerequisite: Node.js 24 or newer. The Node Gateway, CLI, simulator, and all
tests have zero npm dependencies.

```powershell
npm run check      # repo-wide syntax gate + full test suite
npm run dev        # start the Gateway on 127.0.0.1:4173
```

Open `http://127.0.0.1:4173` for the console. In another terminal run
`npm run simulate` to register a mock probe, or `node apps/cli/tetherbench.mjs
--help` for the command-line client. Stop the simulator with Ctrl+C; it
unregisters its device.

The optional Go and Rust equivalent Gateways (`gateway-go/`, `gateway-rs/`)
need their own toolchains; both implement the same contract and are measured
by `bench/compare.mjs`. The Probe C5 project requires an activated ESP-IDF
installation that supports ESP32-C5 — see `firmware/probe-c5/README.md`.

## Testing layers

All Gateway implementations are validated black-box against
`contracts/gateway-conformance.md`; point `TETHERBENCH_TARGET_URL` at any
implementation to test it instead of the Node reference.

```powershell
npm run check                                   # unit + conformance + stability + differential (Node reference); integration self-skips
node --test test/conformance.test.mjs           # 20 contract checks against any impl
node --test test/differential.test.mjs          # field-by-field equivalence vs the reference
TETHERBENCH_SOAK=high node --test test/stability.test.mjs
node bench/compare.mjs                          # ADR 0001 build/memory/latency/throughput comparison
node apps/cli/tetherbench.mjs selftest          # 32-step lifecycle smoke test, any impl via --url
```

The integration suite spans components (gateway + simulator fleet + CLI +
console) and spawns processes, so it is opt-in and skipped by `npm run check`;
CI runs it explicitly:

```powershell
TETHERBENCH_INTEGRATION=1 node --test test/integration.test.mjs
```

| Layer | File | Runs in `npm run check` | What it proves |
|---|---|---|---|
| Unit | `test/gateway.test.mjs`, `apps/simulator/probe.test.mjs`, `apps/cli/cli.test.mjs` | yes | reference-server lifecycle, simulator modes, CLI argument/exit-code contract |
| Conformance | `test/conformance.test.mjs` | yes | one implementation satisfies the contract (29 checks) |
| Differential | `test/differential.test.mjs` | yes (reference vs itself) | a port is *equivalent* to the reference, field by field |
| Stability | `test/stability.test.mjs` | yes | concurrent load + hostile input leaves no leaked state |
| Integration | `test/integration.test.mjs` | no (opt-in) | components work together end to end |

See [ADR 0003](docs/adr/0003-conformance-and-differential-testing.md) for why
the contract/conformance/differential trio exists and how to interpret a
differential divergence — including when a divergence is a conformant
difference that belongs in the contract rather than a defect in the port.

## Changes

- Work on a focused branch; use separate Git worktrees for concurrent tasks that touch overlapping files.
- `contracts/` is the authority for cross-project behavior. Change the contract first, then update every implementation, the test vectors, and the tests in the same change.
- A differential divergence is a decision point, not automatically a bug: decide whether it is a defect (fix the implementation) or a conformant difference (refine the contract and, if needed, mark that corpus case `statusOnly`). Record the reasoning in an ADR.
- Do not check in local SDK configuration, secrets, build artifacts (`target/`, `bin/`, `*.exe`, `bench/results/`), or unverified hardware claims.
- Run `npm run check` and `git diff --check` before proposing a change. Report any unavailable toolchain or hardware check rather than implying it passed.
- Do not change `VERSION`, publish, push, create a release, or modify repository settings without authorization.
