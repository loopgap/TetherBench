# ESP32-P4 USB bridge

The P4 bridge connects USB CDC to the SPI master link for the AP C5. It accepts the legacy 32-byte CDC frame for a local PING and fixed 1024-byte `TBLK` frames for the C5 RPC transport. The shared frame, fragmentation, polling, timeout, and no-replay rules are in [the P4–C5 contract](../../contracts/p4-c5-spi-transport.md).

The `WT9932P4-TINY` profile uses P4 GPIO16–20 for SPI and IRQ. GPIO21 is left untouched; the C5 EN wire is disconnected, so link recovery does not reset the AP C5. The C5 service must explicitly enable its matching `wt-tiny-p4-c5-spi-v1` profile. The default P4 SPI clock is 8 MHz.

Build with ESP-IDF 6.1.1 using `tools/build.ps1 -ExtraComponentDirs <local-component-cache>`. The bridge firmware always selects the P4 High-Speed USB peripheral for DAP and protocol data. There is no full-speed business firmware profile. The separate FS USB connection is reserved for P4 flashing and board-level debugging. The build setting selects the HS peripheral; only host USB descriptor and link evidence can confirm High-Speed enumeration. Keep build output local and ignored.

The default HS CDC build carries CMSIS-DAP and other C5 operations as TBLK/TBC5 frames over the wired P4–AP C5 link, then the selected AP-local or STA-peer route. Legacy `DAP_REQUEST` remains offline. The optional [native USB build](#native-usb-dap) adds a Bulk interface for the STA. See [the validation record](docs/validation.md) for hardware coverage.

## Gateway over CDC

Connect the P4 HUSB data port and run `python -m serial.tools.list_ports -v` with pyserial. Confirm the P4 application CDC path in the current inventory (`303A:4001` on the tested board). If only the programming interface (`303A:1001`) appears for the P4, stop and check the HUSB cable and connector. Port numbers can change after reconnection.

With the matching SPI profile enabled on the AP C5 and both hardware identities pinned in the local Gateway config, start with the read-only preflight from the repository root.

```powershell
$p4Port = Read-Host 'Verified P4 application CDC path'
node firmware/bridge-p4/tools/hil-chain.ts --port $p4Port --config firmware/probe-c5/.local/gateway-chain.json --ap c5-ap --sta c5-sta --preflight-only
```

Preflight sends a TBLK PING and reads INFO, CONFIG and OTA status on both P4 routes. Both C5 devices must have assigned IPv4 addresses and report the same nonzero channel as PING. The tool checks identities, AP/STA roles, STA HE20, idle leases, band and OTA state, and four empty target pin maps. For an AP-only check, `python firmware/bridge-p4/tools/hil.py --port $p4Port` verifies PING diagnostics and reads AP INFO.

After preflight passes, run the active session, reserved-pin, DAP INFO and reconnect checks. The example includes optional pyOCD verification.

```powershell
node firmware/bridge-p4/tools/hil-chain.ts --port $p4Port --config firmware/probe-c5/.local/gateway-chain.json --ap c5-ap --sta c5-sta --cycles 1000 --dap-samples 1000 --pyocd-python firmware/probe-c5/.local/debug-venv/Scripts/python.exe
```

The active test sends 31 DAP requests via `p4-peer`, checking CONFIG before and after. With target pins unmapped, `DAP_Info` (eight selectors), `HostStatus` and `Disconnect` execute. The other 13 supported opcodes must return HTTP 409 with `probe_8`. Four malformed or unsupported requests must return 422 with `probe_1`. These rejections test pin protection and input validation. Positive SWD transactions require a verified target. TCP sequential and pipelined replies must each match the expected bytes in order.

`--cycles` counts P4-to-AP PINGs. Optional `--dap-samples` runs 100–6,000 consecutive STA `DAP_Info(0xff)` checks independently of the periodic INFO calls and cannot be combined with `--preflight-only`. `steadyDap.samplesMs` preserves request order. P50, P95 and P99 use nearest rank. Single-request latency excludes lease renewal and diagnostics. Throughput divides the sample count by the full sampling period, including both. The top-level elapsed time starts before CDC connect and ends after the last check.

With `--pyocd-python` the tool checks the interpreter, pyOCD 0.46.1 and TCP adapter imports before reading the profiles or opening CDC. A failed check leaves the devices untouched.

After every 100 samples the tool records PING latency, channel and both RSSI readings in `steadyDap.windows` and checks the STA lease, HE20, IP, pin maps and OTA state. A remainder below 100 joins the preceding window. Each verified window also prints its progress, latency percentiles and link readings to stderr. Redirect stdout to save the final JSON report. AP RSSI is the weakest associated station. These are snapshots. PING stops the run on a channel change, and the tool never initiates a switch. See the [measurement and recovery policy](docs/validation.md#无线信道与恢复策略).

After serial reconnect the tool repeats the checks on each route, expecting an active lease before renewal and an idle device after release. All C5 traffic goes through the P4. Keep credentials and raw evidence under ignored `.local/` directories. See [collaboration rules](../../docs/development/collaboration.md) for serial, build and file ownership.

If a request's outcome is unknown, stop. The chain tool closes local resources and suppresses further RPCs, including renewal and cleanup. Wait for lease expiry and inspect device state before another run.

To explicitly add one STA C5 reboot and recovery check, run:

```powershell
node firmware/bridge-p4/tools/hil-chain.ts --port $p4Port --config firmware/probe-c5/.local/gateway-chain.json --ap c5-ap --sta c5-sta --cycles 20 --reboot-sta
```

The tool releases any AP lease it owns and checks both devices' idle state before
acquiring the STA reboot session. It sends REBOOT once. The 90-second recovery
budget starts when that request begins and includes its acknowledgement and
response body, serial AP/STA observations, a new STA session, DAP INFO, release,
and the final idle refresh. Preparation before REBOOT is outside this budget.
Each recovery HTTP request uses at most 32 seconds or the remaining budget,
whichever is smaller; response bodies count toward the deadline. Only complete,
explicit transient HTTP errors permit bounded sequential read-only observation
retries. A device timeout, network failure, unparseable response, reported
unknown outcome or budget expiry stops further requests.
`--reboot-sta` is off by default and cannot be combined with `--preflight-only`;
preflight-only also excludes OTA and debugger checks. Software tests do not prove
that real STA recovery completes within 90 seconds.

For a separately authorized C5 OTA test, verify the STA application image against its build manifest and supply both
`--ota-image <verified-sta-image.bin>` and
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

## Native USB DAP

Add `-NativeDap` to the PowerShell build command to generate the composite image in `build/native-dap/`. With that image running, verify the HUSB CDC port (`303A:4021`) and WinUSB binding on interface 2. Close other CDC clients. Run the following from the repository root with pyserial and a pyOCD 0.46.1 environment. Use the provisioned hardware IDs in `c5-xxxxxxxxxxxx` format.

```powershell
$p4Port = Read-Host 'P4 composite CDC port'
$apId = Read-Host 'AP hardware ID'
$staId = Read-Host 'STA hardware ID'
python firmware/bridge-p4/tools/native_dap.py --port $p4Port --ap-id $apId --sta-id $staId --pyocd-python firmware/probe-c5/.local/debug-venv/Scripts/python.exe
```

With `--pyocd-python`, the controller checks the interpreter, pyOCD version and PyUSBv2 import before opening CDC. It then checks both devices, leases the STA and matches the Bulk interface by CDC serial number. The command above checks DAP_Info with all target pins unconfigured. To test all 16 C5 commands, append `--swd-f405` after verifying the F405, 3.3 V I/O, common ground, STA GPIO9 to SWCLK, GPIO8 to SWDIO and disconnected NRST. The test configures SWD at 1 MHz, checks target identity and vectors, and verifies that ResetTarget reports no reset.

The automated F405 check sends one 136-clock SWJ sequence before the first DP read. The controller checks both successful and failed reports against the recorded requests and replies in memory, including the target identity, command order and Disconnect. If the trace cannot confirm the reported outcome, the controller stops without CLOSE or another device query. The controller allows at most 20 DP power polls within 15 seconds. On timeout it records the elapsed wait in `powerTimeoutMs`, including scheduling gaps. Offline verification uses that value and the recorded transfer durations without sending more requests. While Bulk owns the lease, CDC TBLK is busy. The controller compares channel and device state before binding and after CLOSE.

After the P4 observes a STA scan returning BUSY, a new native session can report `SCAN_BUSY` even after CDC reconnects. The controller releases its new STA lease and checks both devices. Only after that refusal and a confirmed release, if the STA reports a different radio channel during scanning, the controller repeats the read-only checks once against the original channel. It never retries OPEN or RELEASE. A mismatch during initial setup still stops the session. Read the pending result through the P4 or wait 30 seconds after the last BUSY before starting another session.

To measure native Bulk latency, run the following command with pyserial and pyOCD 0.46.1 available in the same interpreter. It requires empty pin maps and runs independently of the interactive, debugger and F405 modes.

```powershell
python firmware/bridge-p4/tools/native_dap.py --port $p4Port --ap-id $apId --sta-id $staId --dap-samples 6000
```

The test accepts 100–6,000 requests. It alternates two-byte and zero-padded 512-byte INFO requests across five selectors and checks each reply. It verifies CDC BUSY once, renews the lease between completed requests and reports progress to stderr every 100 requests. Save stdout as JSON. A successful report requires CLOSE and the final idle checks on the original channel. The 600 s sampling limit is checked between operations. For 6,000 requests, `within210s` separately records whether the run met the historical time budget.

`writeMs` and `readMs` measure time in the host calls. The read includes waiting for the bridge and both C5s. `samplesMs` excludes KEEP, while `seconds` includes KEEP and loop overhead. `keepAfterSamples` and `keepMs` locate renewals. The bridge removes padding before forwarding, so these measurements only apply to short INFO payloads.

For an interactive debugger, replace `--pyocd-python <path>` with `--seconds 60`. The controller sends KEEP every 12 s to stay below the AP's 15 s idle timeout. Continuous INFO sampling keeps the connection busy and retains its 15 s renewal interval.

Exit the debugger before the window closes. Normal completion releases the lease and checks both devices again. On an unknown outcome, stop the debugger, wait 60 s for lease expiry and verify INFO and CONFIG before rewiring. A short or missing Bulk IN transfer requires HUSB re-enumeration. See the [session contract](../../contracts/bridge-p4.md#optional-native-usb-dap-session).
