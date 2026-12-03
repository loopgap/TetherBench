# gateway-go — TetherBench Gateway (Go equivalence experiment)

ADR 0001 production-runtime equivalence experiment: a Go port of the Node
reference Gateway (`apps/gateway/server.ts`). Behavior source of truth:
`contracts/gateway-conformance.md`, validated black-box by
`test/conformance.test.mjs`.

- Standard library only — `go.mod` has zero `require` lines.
- Listens on `127.0.0.1` only. Port from `TETHERBENCH_PORT` (default `4175`);
  invalid port → exit code 2, nothing bound.
- Six static console routes and `VERSION` are read in place from the repo root —
  not copied. `/` and `/styles.css` come from `apps/console/`; the four `.js`
  routes (`/app.js`, `/wireless.js`, `/control-model.js`, `/chain-dashboard.js`)
  come from `build/console/`, so run `npm run build:web` first.

## Build

From this directory (`gateway-go/`):

```bash
go build -trimpath -ldflags "-s -w" -o bin/gateway-go.exe .
```

`bin/` is git-ignored; the binary is never committed.

## Run

```bash
./gateway-go/bin/gateway-go.exe            # from repo root, default port 4175
TETHERBENCH_PORT=4175 ./gateway-go/bin/gateway-go.exe
```

## Conformance test

Server running on 4175, from repo root (bash):

```bash
TETHERBENCH_TARGET_URL='http://127.0.0.1:4175' node --test test/conformance.test.mjs
```

## Measured result (2026-12-02, Windows 11, Go 1.27.3, amd64)

- Conformance: **pass 29 / fail 0** as of that run (heartbeat-timing test
  self-skips for external targets, per the test itself; the 15 s sweep was
  verified manually — a silent device and its session are removed together).
  The suite grew from 20 to 29 in the 2026-12-03 framing/boundary round and now
  has **30** checks; this dated figure is kept as measured, not restated.
  The build figures below are from the earlier 2026-12-02 run and use different
  flags, so they are not directly comparable to `bench/compare.mjs` output.
- Build wall-clock: ~10.7 s cold (empty build cache), ~0.65 s warm.
- Binary size: 7,092,736 bytes (`-trimpath -ldflags "-s -w"`).
- Peak working set during the full conformance run: ~19.7 MB.
- Third-party dependencies: **0** (`go list -m all` shows only the module itself).
