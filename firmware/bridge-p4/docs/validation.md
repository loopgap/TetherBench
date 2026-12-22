# P4 bridge validation record

This record keeps P4 + C5 evidence separate from the pure C5 wireless route.
The two routes are independent acceptance paths for the same host-side Gateway.

## 2026-11-28 TBLK bridge implementation

The P4 High-Speed CDC endpoint accepts legacy 32-byte frames and shared
1024-byte `TBLK` frames. TBLK requests are sent over the SPI master link and
responses are retrieved with a zero-filled poll frame. P4 no longer configures
GPIO21 or the C5 EN pin. P4 full-speed USB is reserved for programming and board
debug; it is not an alternate data path. C5 service dispatch and the Gateway
TBLK client are implemented and host-tested, but no end-to-end hardware
transaction has passed.

ESP-IDF 6.1.1 build succeeded with the local TinyUSB component cache at
`C:\Temp\tb-p4-components`. P4 host-side tests passed 4/4, including the
shared TBLK codec and GPIO21 non-interference. No new image has been flashed
and no P4↔C5 TBLK transaction has yet been captured for this revision.

## 2026-11-28 local observation

The Windows host enumerated these serial interfaces:

| Port | VID:PID | Read-only observation | Interpretation |
|---|---|---|---|
| COM9 | `303A:1001` | `factory_test_dut`; repeated TinyUSB CDC flush warnings | Existing factory-test image; no bridge frame evidence |
| COM10 | `303A:4001` | `WTFT/1 0 INFO board=WT9932P4-TINY pins=39 gpio_window=CLOSED` | Provisional board identity only |

The probe opened each port with DTR and RTS disabled, read for five seconds, sent
no bytes, and closed both handles. This confirms that both interfaces are present
and producing logs. It does not establish USB speed, USB descriptors, CMSIS-DAP
interoperability, P4-to-C5 wiring, or target SWD access. Port numbers are not a
hardware contract.

## Firmware build evidence

`tools/build.ps1 -ExtraComponentDirs C:\Temp\tb-p4-components` completed with
ESP-IDF `D:\esp-idf\v6.1.1\esp-idf` and produced the ESP32-P4 application and
bootloader images. The generated `build/`, `sdkconfig`, and local component lock
were removed after the check. This is a source/linkage check, not a flash or HIL
result.

## 2026-11-28 flash and frame smoke test

`esptool` connected to COM9 and identified an ESP32-P4 revision 3.2 with MAC
`80:f1:b2:d7:2b:b4` and a detected 16 MiB flash. The complete 16 MiB factory
image was saved before writing. The bootloader, partition table, and application
from commit `e786214` were written at `0x2000`, `0x8000`, and `0x10000`; each
segment reported a verified hash.

COM10 then answered the version 1 frame contract:

| Request | Response | Result |
|---|---|---|
| `PING`, sequence `0x4321`, one-byte payload `aa` | `PING`, sequence `0x4321`, length `1`, status `OK` | passed |
| `DAP_REQUEST`, sequence `0x4322` | `ERROR`, sequence `0x4322`, length `1`, status `LINK_OFFLINE` | fail-closed as designed |

Both responses were 32 bytes with valid CRC-16/IBM. COM9 produced no response in
a three-second request window. A historical experiment built and flashed a
full-speed bridge image, but COM9 returned no PING and COM10 disappeared while
that image was installed. This was an exploratory test, not a supported bridge
configuration; the current build script only builds the HS data path. The
high-speed image was then rebuilt, flashed, and rechecked: COM10 returned a
valid PING response again. The board was left on the HS bridge image. COM9 is
the P4 programming/board-debug interface. These serial observations do not
establish USB speed, native CMSIS-DAP v2 compatibility, C5 transport, or SWD.
The factory-test logs and the old image backup remain local and ignored.

## Required gates before selecting pins or flashing

1. Identify the exact WT9932P4-TINY board revision and schematic, then record
   reserved USB, flash, PSRAM, boot, and factory-test GPIOs in a named board
   profile.
2. Select a high-speed C5 transport only from that profile and the C5 board
   revision. Record signal direction, voltage, ground, maximum clock, and a
   recovery state before enabling the pins in firmware.
3. Use FS USB for P4 programming/debug and flash this HS-only bridge image to
   the intended P4. Capture descriptors to identify the HS data interface and
   verify the fixed-frame PING response; do not infer interface identity from
   COM ordinals alone.
4. Add independent throughput, disconnect/reconnect, C5 transport, CMSIS-DAP v2,
   SWD, target-OTA, and power-loss recovery evidence. A pure C5 Wi-Fi result or
   the factory-test logs cannot satisfy these gates.

## 2026-11-28 current source and hardware check

After the HS-only build change, `tools/build.ps1 -ExtraComponentDirs
C:\Temp\tb-p4-components` completed with ESP-IDF v6.1.1. The source no longer
contains a full-speed bridge build path. The build compiled the application at
`0x42150` bytes within the `0x180000` app partition. No image was flashed during
this check.

Current serial enumeration was COM7 `1A86:55D3`, COM8/COM9 `303A:1001`, and
COM10 `303A:4001`. Read-only esptool chip identification verified COM7 and COM8
as ESP32-C5 and COM9 as ESP32-P4. These probes do not identify which C5 firmware
is AP versus STA. COM10 is an application CDC candidate; its VID/PID does not
prove USB speed. The Gateway's configured C5 profile did not connect during the
read-only status check.

`python tools/hil.py --port COM10` sent a TBLK PING and received a valid
`OFFLINE` status from the P4 bridge. This confirms that the P4 CDC endpoint
responded to the TBLK request, while the AP C5 SPI link did not report ready.
It does not establish the cause, High-Speed enumeration, a successful P4/C5
transaction, or DAP/SWD. No P4 or C5 image was flashed for this check.

Host verification after the route and USB-boundary changes passed:

- `npm run check`: TypeScript check and Web build passed; 61 tests passed.
- `python firmware/probe-c5/tools/test_core.py`: C5 framing, lease, pin, DAP,
  band, target-OTA, TBLK dispatch/recovery, and parser checks passed.
- `python -m unittest discover -s firmware/bridge-p4/tests -v`: 9 tests passed.
- ESP-IDF v6.1.1 P4 build: passed.

The HTTP route tests use a fake CDC transport. They do not replace the failed
COM10 HIL gate above.

## 2026-11-29 wired and wireless chain recovery baseline

The historical `OFFLINE` result above is retained. Its original physical trigger
was not captured and is not attributed to a specific cause. The current source
fixes independently reproduced queue-deadline, DMA ownership, short-transaction,
bad-CRC, cached-result and Gateway adapter/session races.

ESP-IDF 6.1.1 built the P4 application at 273808 bytes (`0x42d90`); COM9
identified P4 revision 3.2, MAC `80:f1:b2:d7:2b:b4`. Flash hashes verified.
Windows USB Hub IOCTL `0x00220448` reported COM10 `303A:4001` at High-Speed,
480 Mbit/s with three pipes. This is bus negotiation, not payload throughput.
The `wt-tiny-p4-c5-spi-v1` wiring runs at 8 MHz; GPIO21/EN is disconnected.

After resetting only P4 through COM9 and waiting for COM10 to enumerate,
`tools/hil.py --port COM10` again returned AP PING and INFO without resetting
the AP C5. The UART/USB handles were closed after each check.

`tools/hil-chain.ts --cycles 1000 --pyocd-python <local-python>` used the actual
Gateway on loopback and forbade creation of a direct computer/C5 Wi-Fi client.
The chain runner reuses `apps/gateway/c5-ota-manifest.ts` to build OTA requests.
The optional `--pyocd-python` step runs `firmware/probe-c5/tools/hil_pyocd.py`
with the supplied interpreter to query pyOCD INFO through the Gateway adapter.
These are host-side HIL dependencies only; neither is part of the independently
buildable P4 firmware. Omitting the option leaves the TCP DAP cross-check.
Both C5 identities and roles, STA HE20, lease acquire/exclusion/renew/release,
reserved-pin rejection, TCP DAP, actual pyOCD 0.46.1 INFO and serial reconnect
passed. The computer retained its original WLAN throughout. Measurements before
TLS connection reuse:

| Application operation | Samples | Median | p95 | p99 | Maximum |
|---|---:|---:|---:|---:|---:|
| P4/AP PING | 1000 | 4.687 ms | 5.114 ms | 16.179 ms | 17.050 ms |
| Wireless DAP INFO | 22 | 1261.341 ms | 1534.673 ms | 1535.085 ms | 1535.085 ms |

The timed sustained stage took 41592 ms. pyOCD reported protocol 2.1.2 and a
1024-byte packet, with no target I/O. This run measures application round trips,
not physical CRC/BER, target SWD, native USB CMSIS-DAP or effective bandwidth.
Raw evidence is ignored under `.local/`: `hil-1000-20261129.log`,
`hil-before-p4-reset-20261129.json`, `hil-after-p4-reset-20261129.json` and
`usb-speed-com10-20261129.json`. Root `npm run check` subsequently passed all
76 tests, strict TypeScript and Web build; the P4 host suite passed 11 tests.

## 2026-11-29 authenticated TLS reuse and inactive-slot OTA

The final AP image is 1220192 bytes (`0x129e60`), built with the installed
ESP-IDF 6.1.1. COM7's base MAC matched `d0:cf:13:e7:8a:98` before flashing;
the final application write hash verified and reset completed. STA profile
source also built at 1198064 bytes (`0x1247f0`); STA remains on the previously
verified recovery image because TLS peer reuse is AP-only. Normal firmware
does not enable `TB_PEER_TRACE`.

The peer regression harness executes the actual firmware C region, not a
copied HTTP implementation: 31 default scenarios and one trace scenario pass
with GCC `-Wall -Wextra -Werror`. They cover cold/warm reuse, credentials only
after certificate verification, partial I/O, no replay after failed writes or
reads, shared deadline, peer close, malformed HTTP/TBC5, and idle/Wi-Fi/candidate
cleanup. The complete C5 portable suite and scoped C5 clang-format checks pass.

The final hardware command was the documented 1000-cycle HIL command plus
`--ota-image firmware/probe-c5/.local/profiles/sta/application.bin` and
`--ota-key firmware/probe-c5/.local/profiles/sta/update.key`. It passed through
the actual Gateway/P4/AP/STA route, with the direct computer Wi-Fi client
factory disabled. The computer WLAN matched its original profile afterward.

| Application operation | Samples | Median | p95 | p99 | Maximum |
|---|---:|---:|---:|---:|---:|
| P4/AP PING | 1000 | 4.704 ms | 5.120 ms | 5.874 ms | 16.586 ms |
| Wireless DAP INFO | 22 | 491.889 ms | 519.372 ms | 531.133 ms | 531.133 ms |

The sustained stage took 18.222 seconds, excluding initial setup and OTA.
The inactive-slot upload separately transferred 1198064 image bytes in
74.984 seconds (15977.7 image bytes/s, including protocol and Flash work in
the elapsed time). The STA accepted the P-256 manifest, read back the complete
image, reached `VERIFIED` with full received/checkpoint lengths, then accepted
abort. A fresh status returned an empty journal, no pending boot, and unchanged
running identity/version. No activate or reboot command was sent. This is not
raw USB/SPI/Wi-Fi bandwidth or installation/rollback evidence.

An earlier run completed the same OTA checks but failed its later AP session
renewal: the test had left the unrelated AP session idle beyond 60 seconds.
The HIL tool now releases that AP session during STA OTA and reacquires it
afterward; it does not lengthen production leases or weaken expiry. The full
rerun passed. Both logs are retained under ignored `.local/`:
`hil-keepalive-ota-1000-20261129.log` and
`hil-keepalive-ota-1000-final-20261129.log`.

At the final read, AP free/minimum heap was 86288/70716 bytes; STA was
121928/114592 bytes. These are snapshots, not proof of leak-free indefinite
operation. Root `npm run check` passed strict TypeScript, Web build and 83/83
tests. New regressions cover cancellation before the shared P4 queue sends,
completion without replay after sending starts, consistent 60000 ms device
leases, and HE20 consumers using `wifi.he20` rather than SDK PHY numbers.

Native USB CMSIS-DAP bulk enumeration, target SWD/UART/SPI, external MCU OTA,
power-cut/startup rollback, coordinated AP/STA band changes and browser-wide
hardware operation remain unverified. P4 remains the sole HS business path;
FS USB was used only for its programming/debug boundary.

## 2026-11-29 P4 console layout inspection

A temporary loopback Gateway used an empty C5 registry, disabled discovery and
a direct Wi-Fi client factory that always throws. No P4 port was opened.
Installed Edge in an isolated headless profile rendered `#/devices` at
1440 CSS pixels and 390 CSS pixels. DOM measurements showed no horizontal
overflow; P4 buttons measured 44 CSS pixels high and the port selector measured
46. Keyboard Tab skipped the disabled connect button and focused refresh with
a visible 3-pixel outline. The mobile image was visually inspected; the desktop
image was captured during its entry transition, so final desktop contrast and
transition completion were not verified. Port enumeration later showed COM8
and COM9 disabled as programming/debug interfaces and COM10 selectable as an
application CDC candidate; no connection or speed inference followed.

Images and measurements remain ignored under `.local/console-qa-20261129/`.
A supplemental stable-render capture was rejected by execution policy with
only `blocked by policy`; it did not run. This inspection does not establish
browser hardware-operation acceptance.

## 2026-12-14 ESP-IDF 6.1.1 firmware build

An isolated ESP-IDF 6.1.1 build completed for the ESP32-P4 target using the
existing local TinyUSB component cache. The bootloader and application image
were generated under the ignored `build/idf-p4-validation-20261214/` directory.
The application image is `0x42ec0` bytes. The smallest configured application
partition is `0x180000` bytes, leaving `0x13d140` bytes free (83%). SHA-256
checks before and after the build confirmed that the project's `sdkconfig` and
`dependencies.lock` were unchanged.

No image was flashed, and this build does not verify P4 USB enumeration, P4 to
C5 transactions, target SWD, or any other physical hardware behavior.

## 2026-12-17 Gateway/TLS application-path follow-up

Read-only serial enumeration showed COM8 `303A:1001` (Espressif C5 USB
Serial/JTAG) and COM7 `1A86:55D3` (the known C5 AP serial adapter). No P4 CDC
application endpoint, previously observed with VID/PID `303A:4001` and often
assigned COM10, appeared in this serial-port inventory. This records the current
COM-port state; it does not establish that P4 hardware is generally unavailable
or inventory non-COM USB interfaces.

The computer remained on WLAN `192.168.31.155/24`; the C5 AP/STA network is
`192.168.4.0/24`. Repository collaboration rules prohibit joining or changing
Wi-Fi and require host C5 requests to pass through P4 High-Speed USB, so no P4
route command was sent. P4 PING/INFO and Gateway/TLS INFO/RPC were not verified
in this follow-up. Earlier P4, Gateway, and TLS results in this record remain
historical evidence and were not repeated here. No source code changed.

## 2026-12-17 P4 no-HIL software verification

The P4 host suite passed **11/11** with `python -m unittest discover -s
firmware/bridge-p4/tests -v`. This includes both CDC queue-allocation failure
paths and verifies cleanup occurs before TinyUSB initialization. The host-side
P4 bridge, TBLK, and chain integration tests passed **41/41** with
`node --test test/p4-bridge.test.ts test/p4-tblk.test.ts
test/p4-chain-integration.test.ts`; these use software test transports and do
not establish physical USB or P4-to-C5 behavior.

`cppcheck --enable=warning,performance,portability --error-exitcode=1
--std=c11 --suppress=missingIncludeSystem --suppress=missingInclude
-DCONFIG_TINYUSB_CDC_RX_BUFSIZE=1024 -Ifirmware/bridge-p4/main
-Icontracts/include firmware/bridge-p4/main/main.c
firmware/bridge-p4/main/bridge_frame.c firmware/bridge-p4/main/bridge_link.c`
completed without findings. Python AST parsing passed for the five P4 test/tool
files, and PowerShell parsing passed for `tools/build.ps1` and
`tools/diagnose-node.ps1`; the scripts were parsed but not executed.

An isolated ESP-IDF 6.1.1 build passed for target `esp32p4` with the High-Speed
USB profile. The application image is **274,112 bytes**, produced under the
ignored `build/nohil-20261217-direct/` directory. The build used the supported
`idf.py --no-ccache` option because the default ccache directory was not
writable in this environment. SHA-256 checks confirmed `sdkconfig` and
`dependencies.lock` were unchanged.

The documentation checker and `git diff --check` passed. No image was flashed,
and no serial ports, Wi-Fi, or physical hardware were accessed during this
software-validation run. The build and software tests do not establish USB
enumeration or a working P4-to-C5 physical link.

## 2026-12-22 Current-source IDF build and P4 port check

The local ESP-IDF worktree is tag `v6.1.1`; its configured Python environment
reports Python 3.14.11. `IDF_TOOLS_PATH` is the root containing `tools/`
(`C:\Espressif` on this host). An earlier attempt with the corrected root
failed during GCC version detection with Windows **WinError 623**. Later, both
installed GCC executables returned version 15.2.0 directly and IDF environment
activation completed; the earlier error was temporarily not reproducible, and
its cause remained unknown. No compiler or component was installed or replaced.

The formal `tools/build.ps1` invocation with explicit `-IdfPath`, `-ToolsPath`,
`-PythonEnv`, and the existing `-ExtraComponentDirs` cache exited **0**. Ninja
reported the P4 project build complete; the application image is **274,112 B**
and the smallest app partition has **83%** free. This was an incremental build: the
existing image was already up to date, so this invocation did not recompile P4
source files. This build invocation did not flash an image.

A later attempt used an isolated temporary build directory and a copy of the
existing local sdkconfig to force a full P4 source rebuild. IDF activation
failed before CMake with WinError 623, so no P4 sources were recompiled and no
new image was emitted. The 2026-12-22 activation output reported Windows
`Illegal System DLL Relocation` while ESP-IDF version-checked
`riscv32-esp-elf-gcc.exe`; ESP-IDF wrapped that `OSError` as a tool-not-found
diagnostic. A retained 2026-12-17 isolated-build log records the same Windows
message. Neither log identifies a repository source defect or the Windows
policy/DLL cause, so no toolchain or firmware workaround was applied.

After that failed full-build attempt, the existing `build/tetherbench_bridge_p4.bin`
(cached artifact timestamp 2026-12-19 06:49:06) was written to the previously
identified ESP32-P4 v3.2 USB Serial/JTAG device on COM9 (MAC
`80:f1:b2:d7:2b:b4`) as a separate, application-only reflash. The write started
at `0x10000`, covered **274,112 B**, and esptool's post-write hash verification
passed; the normal hard reset occurred after the write. A separate esptool
readback after the write identified ESP32-P4 v3.2 with MAC
`80:f1:b2:d7:2b:b4`, read the full **274,112 B** application range, and matched
the same SHA-256, `F0720F75A3657AA08737BE7E574A271953D51C788330AE0EDCA40AF410B73699`.
The readback used a temporary ignored build artifact, which was deleted after
hash comparison. The bootloader, partition table, and both C5 devices were not
written. Because the
full source rebuild did not complete, this flash is evidence of the cached
image write only, not of a current-source rebuild.

The three enumerated COM ports are the three connected boards: COM7 is the AP
C5, COM8 is the STA C5, and COM9 is the P4 USB Serial/JTAG interface. The P4
application CDC endpoint `303A:4001` is an additional logical interface of
that same P4 board when it enumerates; it is not a fourth board. Current
pyserial enumeration still showed COM7 `1A86:55D3`, COM8 and COM9
`303A:1001`, without that P4 application CDC endpoint. The local P4
Python suite passed **13/13** and Gateway HIL chain software tests passed
**79/79**; these do not replace live P4/C5 preflight. The post-flash enumeration
still lacked `303A:4001`, so no P4 application frame or C5 RPC was sent. A
passive COM9 startup-log capture then opened with DTR/RTS low, sent no data,
and read **0 B** over five seconds.

## 2026-12-22 三 ESP P4 应用链路预检未启动

本轮三条 COM 就是三块已接入的板：COM7/AP C5、COM8/STA C5、COM9/P4 USB Serial/JTAG。`303A:4001` 是同一块 P4 可能额外枚举的应用 CDC 逻辑接口，历史上曾分配为 COM10，不代表第四块板。刷写前 pyserial 枚举到 COM7 `1A86:55D3`、COM8 `303A:1001`、COM9 `303A:1001`，但未枚举该 P4 应用 CDC 接口。COM9 USB 序列号与历史 P4 Serial/JTAG 记录相符，因此没有把 COM9 当作应用 CDC 端口使用。刷写前 COM7/8/9 各被动读取 5 秒均为 0 B，DTR/RTS 保持低；COM7/AP 与 COM8/STA 的 60 秒同步采集也均为 0 B，关联验证因缺少 AP 802.11ax/20 MHz join 记录而停止。刷写后仍未枚举 `303A:4001`；随后 COM9 被动打开 5 秒，DTR/RTS 保持低、未发送数据，读取仍为 0 B。再后一次只读诊断打开 COM9 返回 `PermissionError(13)`；进程/端口信息查询受限，未查明占用者，无法区分隐藏占用与系统/驱动权限限制。该诊断没有发送数据、结束进程或修改驱动。

本轮没有打开 P4 应用 CDC 数据链路、发送 TBLK PING、启动 Gateway/C5 RPC 或获取任何设备租约。前述刷写仅写入 COM9 的 P4 应用区；没有写入 bootloader、分区表或 C5。OTA 上传（会写入 C5 非活动槽）、`--reboot-sta`、目标 GPIO 和目标 SWD 均未执行。该结果只表明当前没有可用的 P4 应用 CDC 入口，不能推断 P4 芯片离线或 C5 无线链路失败。
