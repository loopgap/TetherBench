# ESP32-P4 USB bridge

The P4 bridge connects USB CDC to the SPI master link for the AP C5. It accepts the legacy 32-byte CDC frame for a local PING and fixed 1024-byte `TBLK` frames for the C5 RPC transport. The shared frame, fragmentation, polling, timeout, and no-replay rules are in [the P4–C5 contract](../../contracts/p4-c5-spi-transport.md).

The `WT9932P4-TINY` profile uses P4 GPIO16–20 for SPI and IRQ. GPIO21 is left untouched; the C5 EN wire is disconnected, so link recovery does not reset the AP C5. The C5 service must explicitly enable its matching `wt-tiny-p4-c5-spi-v1` profile. The default P4 SPI clock is 8 MHz.

Build with ESP-IDF 6.1.1 using `tools/build.ps1 -ExtraComponentDirs <local-component-cache>`. The bridge firmware always selects the P4 High-Speed USB peripheral for DAP and protocol data. There is no full-speed business firmware profile. The separate FS USB connection is reserved for P4 flashing and board-level debugging. The build setting selects the HS peripheral; only host USB descriptor and link evidence can confirm High-Speed enumeration. Keep build output local and ignored.

The HS CDC endpoint is a vendor-independent framed stream, not a native CMSIS-DAP v2 USB bulk interface. Legacy `DAP_REQUEST` remains offline. CMSIS-DAP requests and other supported C5 operations use the TBLK/TBC5 RPC path over HS USB and the wired P4–AP C5 link, then the selected AP-local or STA-peer route. Unit tests and firmware builds do not establish High-Speed enumeration, a working P4↔C5 signal path, or end-to-end SWD; see [the validation record](docs/validation.md).

After flashing the P4 and enabling the AP C5 SPI profile, run `python tools/hil.py --port COM10` from this directory using a Python environment with pyserial. It uses only P4 USB CDC, verifies the AP PING diagnostics, and makes a local AP `INFO` RPC; it does not join Wi-Fi or replay a timed-out write.

For the real Gateway-to-STA path, run from the repository root:

```powershell
node firmware/bridge-p4/tools/hil-chain.ts --port COM10 --config firmware/probe-c5/.local/gateway-chain.json --ap c5-ap --sta c5-sta --cycles 1000 --pyocd-python firmware/probe-c5/.local/debug-venv/Scripts/python.exe
```

The local config must pin both hardware identities. The tool explicitly rejects direct computer-to-C5 Wi-Fi clients. It requires idle devices with no configured target pins, verifies sessions and reserved-pin rejection, opens the actual pyOCD backend when requested, and checks serial reconnect. It emits PING and wireless DAP INFO timings; these do not measure target SWD speed or effective payload bandwidth. Credentials and raw evidence stay under ignored `.local/` directories. See [collaboration rules](../../docs/development/collaboration.md) for serial, build and file ownership.

To explicitly add one STA C5 reboot and recovery check, run:

```powershell
node firmware/bridge-p4/tools/hil-chain.ts --port COM10 --config firmware/probe-c5/.local/gateway-chain.json --ap c5-ap --sta c5-sta --cycles 20 --reboot-sta
```

The tool releases any AP lease it owns and checks both devices' idle state before
acquiring the STA reboot session. It sends REBOOT once. The 90-second recovery
budget starts when that request begins and includes its acknowledgement and
response body, serial AP/STA observations, a new STA session, DAP INFO, release,
and the final idle refresh. Preparation before REBOOT is outside this budget.
Each recovery HTTP request uses at most 32 seconds or the remaining budget,
whichever is smaller; response bodies count toward the deadline. Only complete,
explicit transient HTTP errors permit bounded sequential read-only observation
retries. A timeout, network failure, unparseable response or reported unknown
outcome stops the run without further RPCs, including renewal or cleanup. The
tool only closes local resources; wait for lease expiry and inspect the device
manually before another run. Budget expiry also stops further requests.
`--reboot-sta` is off by default and cannot be combined with `--preflight-only`;
preflight-only also excludes OTA and debugger checks. Software tests do not prove
that real STA recovery completes within 90 seconds.

To verify C5 OTA on the same hardware path, add both
`--ota-image firmware/probe-c5/.local/profiles/sta/application.bin` and
`--ota-key firmware/probe-c5/.local/profiles/sta/update.key`. This explicitly
writes the STA's inactive slot. It requires an empty OTA journal and a matching
project, board and running version, signs the existing 176-byte manifest with
the local P-256 key, uploads once, checks `VERIFIED`, then aborts and reads back
the empty journal. It never activates or reboots the candidate. After a complete,
definitive upload failure, it may query the journal and only attempts cleanup of
its own receiving or verified job. If the result is unknown, it sends no journal
query or cleanup RPC: it only closes local resources, leaves the lease to expire,
and requires manual inspection before another run. It never replays the upload.
This does not establish installation, startup rollback or power-cut recovery.

For a Node exit that loses its JavaScript stack, run the same command once through
the PowerShell 7 diagnostic parent, from the intended working directory:

```powershell
./firmware/bridge-p4/tools/diagnose-node.ps1 -NodeArguments @('--test', '--test-reporter=tap', 'test/p4-chain-integration.test.ts')
```

Use `-NodePath <verified-node.exe>` for an isolated runtime comparison. Each run
creates a unique directory under ignored `build/diagnostics-YYYYMMDD/`, writes
`started.json` before launch, streams separate stdout/stderr logs, and records
the actual signed, unsigned and hexadecimal child exit code in `exit.json`.
It preserves the current directory and environment, closes stdin, and does not
retry or operate hardware on its own. `exited` means the process ended, not that
validation passed; check the exit code and the command's assertions.

Default Node reports exclude environment variables and network interfaces, but
arguments, reports and output can still contain application data. Do not pass
credentials in arguments or commit raw diagnostics. Explicit Node arguments can
override report options. A diagnostic report is not a crash dump and may be
absent after a native fail-fast. See the [Windows Node exit investigation](../../docs/upstream/2026-11-29-node-windows-exit.md)
for the reproduced runtime scenario and its limits.
