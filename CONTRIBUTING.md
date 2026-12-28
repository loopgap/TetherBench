# Contributing

## Local development

Prerequisite: Node.js 24 or newer (which runs the TypeScript sources directly
via type-stripping). The host code has two runtime dependencies — `typescript`
(for `tsc`) and `serialport` (for the P4 bridge); the CLI and the test harness
themselves are dependency-free.

```powershell
npm ci             # install typescript + serialport from the committed lockfile
npm run check      # typecheck + build the console + full test suite
npm run dev        # build the console, then start the Gateway on 127.0.0.1:4173
```

Open `http://127.0.0.1:4173` for the console. In another terminal run
`npm run simulate` to register a mock probe, or `node apps/cli/tetherbench.ts
--help` for the command-line client. Stop the simulator with Ctrl+C; it
unregisters its device. Set `TETHERBENCH_DURATION_MS` to make it stop by itself
after that many milliseconds (used by CI, where `SIGTERM` cannot run the
unregister handler on Windows).

The optional Go and Rust equivalent Gateways (`gateway-go/`, `gateway-rs/`)
need their own toolchains; both implement the same contract and are measured
by `bench/compare.mjs`. The Probe C5 project requires an activated ESP-IDF
installation that supports ESP32-C5 — see `firmware/probe-c5/README.md`.

## Testing layers

All Gateway implementations are validated black-box against
`contracts/gateway-conformance.md`; point `TETHERBENCH_TARGET_URL` at any
implementation to test it instead of the Node reference.

```powershell
npm run check                                   # typecheck + console build + TS suites + conformance/differential/stability (Node reference) + CLI; integration self-skips
node --test test/conformance.test.mjs           # 50 top-level contract tests against any impl
node --test test/differential.test.mjs          # field-by-field equivalence vs the reference
TETHERBENCH_SOAK=high node --test test/stability.test.mjs
node bench/compare.mjs                          # ADR 0001 build/memory/latency/throughput comparison
node apps/cli/tetherbench.ts selftest          # 31-step lifecycle smoke test, any impl via --url
```

The integration suite spans components (gateway + mock probes + CLI +
console) and spawns processes, so it is opt-in and skipped by `npm run check`;
CI runs it explicitly:

```powershell
TETHERBENCH_INTEGRATION=1 node --test test/integration.test.mjs
```

| Layer | File | Runs in `npm run check` | What it proves |
|---|---|---|---|
| Unit | `test/*.test.ts` (gateway, simulator, c5, p4, console, …), `apps/cli/cli.test.ts` | yes | reference-server lifecycle, C5/P4/console behavior, CLI argument/exit-code contract |
| Conformance | `test/conformance.test.mjs` | yes | one implementation satisfies the contract (50 top-level tests) |
| Differential | `test/differential.test.mjs` | yes (reference vs itself) | a port is *equivalent* to the reference, field by field |
| Stability | `test/stability.test.mjs` | yes | concurrent load + hostile input leaves no leaked state |
| Integration | `test/integration.test.mjs` | no (opt-in) | components work together end to end |
| C5 host | `firmware/probe-c5/tools/test_core.py` | no; firmware CI job | core, CMSIS-DAP, COM RPC, device frame-loop fault handling, SWD models and Python transports |
| P4 host | `python -B -m unittest discover -s firmware/bridge-p4/tests -v` | no; firmware CI job | native USB descriptors, RPC, bridge tasks and controller failure handling |
| pyOCD | `firmware/probe-c5/tools/test_pyocd_installed.py` with `TB_REQUIRE_PYOCD=1` | no; firmware CI job | installed pyOCD integration against a local responder |

For DAP changes, run the focused transport or parser test first, then the C5
and P4 host entries above plus `npm run check` once the changes converge. The
existing firmware CI job already discovers the COM frame-loop regression; do
not add a second runner. RAM image builds and physical DAP/SWD tests remain
separate acceptance layers; see the [C5 build and test guide](firmware/probe-c5/README.md).

See [ADR 0010](docs/adr/0010-conformance-and-differential-testing.md) for why
the contract/conformance/differential trio exists and how to interpret a
differential divergence — including when a divergence is a conformant
difference that belongs in the contract rather than a defect in the port.

## Changes

- Work on a focused branch; use separate Git worktrees for concurrent tasks that touch overlapping files.
- Give parallel reviewers explicit file ownership and keep merge, flashing and network changes with one coordinator. Compare both merge parents when resolving shared validation code.
- If using gstack review, review the full base diff and new source, check failure paths and test-gate changes, fix demonstrated defects, then rerun the affected checks. Record helper failures as incomplete automation; an independent review does not turn a failed helper into a passing gate.
- Refresh the remote base before integration, preserve both histories, and delete only branches whose tips are proven ancestors of the accepted result. Preserve dirty worktrees and branches with unique commits; remote deletion needs its own authorization.
- `contracts/` is the authority for cross-project behavior. Change the contract first, then update every implementation, the test vectors, and the tests in the same change.
- A differential divergence is a decision point, not automatically a bug: decide whether it is a defect (fix the implementation) or a conformant difference (refine the contract and, if needed, mark that corpus case `statusOnly`). Record the reasoning in an ADR.
- Do not check in local SDK configuration, secrets, build artifacts (`target/`, `bin/`, `*.exe`, `bench/results/`, `build/`), or unverified hardware claims.
- Run `npm run check` and `git diff --check` before proposing a change. Report any unavailable toolchain or hardware check rather than implying it passed.
- Do not change `VERSION`, publish, push, create a release, or modify repository settings without authorization.

## Code quality

- Gateway, console, simulator, and new host integration code use TypeScript with strict checking; add new host code as `.ts`. Existing Python provisioning and HIL scripts remain supported, keep request parsing and resource limits at the boundary, and let errors reach the caller instead of returning a false success.
- Keep queues, buffers, retries, timeouts, and leases bounded. New stateful or security-sensitive behavior needs a focused regression test covering its failure path.
- C5 component boundaries, C11/C++17 rules, public header placement, and formatting are defined in [Probe C5 编程规范](firmware/probe-c5/docs/coding-standards.md). Run the documented host tests, ESP-IDF build, and clang-format check for firmware changes.
