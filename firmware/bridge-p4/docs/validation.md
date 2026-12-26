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
written. This entry documents the cached image at that point on December 22.
The December 23 readback below identifies the later application image.

On December 22, COM7 was the AP C5, COM8 was the STA C5, and COM9 was the
P4 USB Serial/JTAG interface. The P4
application CDC endpoint `303A:4001` is an additional logical interface of
that same P4 board when it enumerates. The pyserial inventory at the time
showed COM7 `1A86:55D3`, COM8 and COM9
`303A:1001`, without that P4 application CDC endpoint. The local P4
Python suite passed **13/13** and Gateway HIL chain software tests passed
**79/79**; these do not replace live P4/C5 preflight. The post-flash enumeration
still lacked `303A:4001`, so no P4 application frame or C5 RPC was sent. A
passive COM9 startup-log capture then opened with DTR/RTS low, sent no data,
and read **0 B** over five seconds.

## 2026-12-22 三 ESP P4 应用链路预检未启动

本轮三条 COM 就是三块已接入的板：COM7/AP C5、COM8/STA C5、COM9/P4 USB Serial/JTAG。`303A:4001` 是同一块 P4 可能额外枚举的应用 CDC 逻辑接口，历史上曾分配为 COM10，不代表第四块板。刷写前 pyserial 枚举到 COM7 `1A86:55D3`、COM8 `303A:1001`、COM9 `303A:1001`，但未枚举该 P4 应用 CDC 接口。COM9 USB 序列号与历史 P4 Serial/JTAG 记录相符，因此没有把 COM9 当作应用 CDC 端口使用。刷写前 COM7/8/9 各被动读取 5 秒均为 0 B，DTR/RTS 保持低；COM7/AP 与 COM8/STA 的 60 秒同步采集也均为 0 B，关联验证因缺少 AP 802.11ax/20 MHz join 记录而停止。刷写后仍未枚举 `303A:4001`；随后 COM9 被动打开 5 秒，DTR/RTS 保持低、未发送数据，读取仍为 0 B。再后一次只读诊断打开 COM9 返回 `PermissionError(13)`；进程/端口信息查询受限，未查明占用者，无法区分隐藏占用与系统/驱动权限限制。该诊断没有发送数据、结束进程或修改驱动。

本轮没有打开 P4 应用 CDC 数据链路、发送 TBLK PING、启动 Gateway/C5 RPC 或获取任何设备租约。前述刷写仅写入 COM9 的 P4 应用区；没有写入 bootloader、分区表或 C5。OTA 上传（会写入 C5 非活动槽）、`--reboot-sta`、目标 GPIO 和目标 SWD 均未执行。该结果只表明当前没有可用的 P4 应用 CDC 入口，不能推断 P4 芯片离线或 C5 无线链路失败。

## 2026-12-22 后续全量源码构建与 HIL 入口复核

此前隔离全量构建在 IDF 激活阶段遇到 WinError 623；之后以同一 IDF `v6.1.1` 和当前工作区源码完成新的隔离全量构建，Ninja 到达 **817/817**。应用镜像为 **274,112 B**，最小应用分区剩余 **83%**；独立 SHA-256 为 `9CC2F6BD0A6FCCB9F34811F2078A5D9A9CF7AD818795444AAAAF63B3952E4980`。离线 `esptool image-info` 退出 0，报告固件版本 `0.0.1-alpha`、构建时间 `2026-12-22 21:19:50` 和芯片修订支持范围 `3.1–3.99`。这证明全量构建完成；早先 Windows DLL relocation/WinError 623 的根因仍未确定，也不把该次错误记成已修复。

当日记录先后提及缓存镜像和重建镜像，缺少后一次刷写的原始日志。次日独立读回确认了应用区内容，见下节。

当时 pyserial 仅枚举到 COM7/AP C5、COM8/STA C5 和 COM9/P4 Serial/JTAG，WLAN 子网的 C5 UDP discovery 也无响应。双 C5 被动采集首次打开 COM7 时遇到 `PermissionError(13)`。随后成功打开 COM7/8 复采 10 秒，`two-c5-20261222T155631.464181Z-ap.log` 和 `two-c5-20261222T155631.464181Z-sta.log` 均为 **0 B**，验证器报告 `missing AP 802.11ax/20 MHz station association`。该次无线链路状态未判定。

## 2026-12-23 P4 源码构建、应用区读回与 HUSB 枚举

**板上应用区已核实，与 12 月 22 日的全量构建产物逐字节一致。** 本次在 COM9 核对 ESP32-P4 v3.2 和 MAC `80:f1:b2:d7:2b:b4`，用 esptool v5.6.0 执行 `read-flash 0x10000 0x42ec0`，读回 **274,112 B** 后通过 RTS 正常硬复位。读回镜像的 SHA-256 为 `9CC2F6BD0A6FCCB9F34811F2078A5D9A9CF7AD818795444AAAAF63B3952E4980`，`image-info` 校验有效。本次未刷写。

同机沙箱内再次出现 WinError 623。沙箱外使用 ESP-IDF v6.1.1 和 `idf.py --no-ccache` 在隔离目录完成 P4 HS 全量构建 **817/817**。新镜像 **274,112 B**，最小应用分区余 **83%**，SHA-256 为 `5BED640E3BCB4568EAD870C5B9F308AB080FA21673E9E0835DC33EBF2340314E`。新镜像与读回镜像相差 **69 字节**，差异位于构建日期、时间、ELF SHA 和校验字段。两份镜像在文件偏移 `0xb258` 处的 USB 设备描述符均声明 `303A:4001`。

**P4 应用 CDC 仍未枚举。** Windows 中历史 `303A:4001`（COM10）记录为 `Present=false`，上次移除时间为 `2026-12-06 20:41:09 +08:00`。其历史路径 `USB(2)#USB(4)` 现接 COM7，COM9 位于 `USB(2)#USB(2)`。[app_main()](../main/main.c) 先启动 HS CDC，再初始化 SPI。现场需核实 P4 完整板型丝印、HUSB 接口与数据线，待应用端口枚举后运行 [Gateway 只读预检](../README.md)。

AP C5 单次复位后，[双 C5 配对采集](../../probe-c5/docs/validation.md)通过 HE20 验证。P4 Python 主机测试 **16/16**，Node 的 `test/hil-chain*.test.ts` 和 `test/p4-*.test.ts` 共 **95/95**。因缺少 P4 应用端口，实机 TBLK PING、经 P4 的 C5 RPC 和 Gateway HIL 仍待执行。

本机原始证据保存在仓库根目录下的 `build/idf-hil-20261223/`，包括 `p4-build.log`、`p4/tetherbench_bridge_p4.bin`、`p4-readback.log`、`p4-app-readback.bin` 和 `usb-ports.json`。

## 2026-12-24 至 25 日　原生 USB DAP 构建与主机验证

12 月 24 日，ESP-IDF v6.1.1 分别构建 CDC 镜像 **274,032 B** 和复合镜像 **286,384 B**。离线检查在复合镜像中读到 `303A:4021`、3 个接口及 HS Bulk 端点 `0x03/0x83`，最大包长 512 B。

pyOCD 0.46.1 通过模拟的 USB 和 SPI 链路访问 P4 工作任务与 C5 DAP 主机模型。7 次 Info 和 18 次命令测试共发出 25 个请求，覆盖 16 种命令，最终收到 CLOSE 确认。主机侧报告协议 2.1.2、能力位 `0x31`、包数量 1、包长 512 B。本机记录见 `build/idf-hil-20261223/native-images.json` 和 `native-full-interop.json`。

12 月 25 日，`python -m unittest discover -s firmware/bridge-p4/tests -v` 通过 **37/37** 项，覆盖 F405 模式的 STA 租约、引脚读回、命令验证、断连和结果未知时停止转发。实体目标仍须单独按[原生 USB 验收步骤](../README.md#native-usb-dap)验证。

## 2026-12-25 P4 与双 C5 实机验收

**Windows 主机经 P4 HUSB 和 SPI 访问 AP C5，再经无线链路访问 STA C5。** 两块 C5 均报告 ESP-IDF v6.1.1，STA 在信道 6 以 HE20 取得 `192.168.4.2`。COM9 为 P4 USB Serial/JTAG。原 Flash 应用的 CDC 为 COM10（`303A:4001`）。用 ESP-IDF v6.1.1 分别构建 CDC 和原生 USB 复合镜像，通过 `esptool --no-stub load-ram` 临时运行。Windows 上游 Hub 确认原应用和复合设备均以 High-Speed 480 Mbit/s 连接。该速率仅指 USB 线路速率。

- **Gateway** 在原应用、复合 RAM 版、CDC RAM 版和恢复后的原应用上各运行 1,000 轮，另运行 20 轮并重启 STA 一次。共通过 4,020 次 PING 和 91 次单独计时的无线 DAP_Info。双路身份校验、租约互斥与续期、保留引脚拒绝、串口重连、TCP 顺序与流水线响应比对均通过。两路 INFO 缓存分段读回和末尾空片校验也通过。STA 重启后用 15.052 秒完成身份复核、新会话、DAP_Info、释放及空闲确认，预算 90 秒。
- **原生 USB** 仅在复合 RAM 版（`303A:4021`，CDC 为 COM4）验证。接口 2 绑定 WinUSB。pyOCD 0.46.1 经 Bulk OUT `0x03` 和 IN `0x83` 读到 CMSIS-DAP 2.1.2、包数 1、包长 512 B。首次长测达到脚本 210 秒总时限，未完成，原因未确定。等待租约到期并复核空闲后，第二轮用 130.668 秒通过 **6,000/6,000** 次 INFO，短包与补齐至 512 B 各半，成功续租 8 次。绑定期间 CDC TBLK 返回 BUSY，CLOSE 后恢复。

测试结束后已恢复原 Flash 应用，仅提供 CDC。测试前后 `verify-flash` 均确认 `0x10000` 起 274,112 B 与 12 月 23 日读回内容一致。两块 C5 均无活动租约、待启动镜像、切频或 OTA 任务，四组目标引脚均未配置。本轮未写 Flash，未验收复合固件冷启动、实体 F405 调试、外部总线或 USB/IP。保留本机记录时，可从仓库根目录运行 `python build/p4-deep-20261225/evidence.py` 离线复核，详见同目录 `report.md`。

随后两次原生 USB 长测共通过 **12,000 次** INFO。两轮分别用时 121.407 秒、140.918 秒，续租 8 次和 9 次。两轮之间在绑定后 46.001 秒发送 KEEP，收到状态 6。关闭 CDC 并等待 61.015 秒后确认空闲，重新绑定 pyOCD 和关闭会话均通过。首轮历史 210 秒超时原因仍未定位。当时 P4 主机回归通过 38 项。

## 2026-12-25 经 P4 的无线 DAP 延迟与命令覆盖

**优化版在两轮对照中均降低了无线 DAP_Info 的中位延迟。** 仅 P4 的 TBLK 帧改用 `esp_rom_crc32_le`。保留 C5 的原实现和相同的帧格式。用 ESP-IDF v6.1.1 构建复合 RAM 镜像 276,800 B 和 CDC RAM 镜像 264,592 B。复合镜像与原版 276,912 B 的 `sdkconfig` 一致，排除构建路径和 CRC 开关后，732 条编译命令一致。

复合 RAM 版按原版、优化版、优化版、原版依次测试。每轮经 Gateway 测 1,000 次 PING 和 1,000 次 `p4-peer` DAP_Info，原生 USB 另测 2,000 次。后两轮先测原生 USB。下表两列中的数值各按该版本两次运行的顺序排列。

| 指标 | 原版 | 优化版 |
|---|---:|---:|
| P4 至 AP 的 PING 中位数，ms | 4.539 / 4.480 | 3.921 / 3.961 |
| Gateway 无线 INFO 中位数，ms | 22.267 / 22.054 | 20.526 / 20.515 |
| 原生 USB 无线 INFO 中位数，ms | 19.278 / 18.566 | 17.782 / 17.797 |
| Gateway 合并吞吐，次/秒 | 42.31 | 46.26 |
| 原生 USB 合并吞吐，次/秒 | 47.54 | 52.29 |
| 原生 USB 合并 P50 / P95 / P99，ms | 18.888 / 31.420 / 49.444 | 17.793 / 25.009 / 31.767 |

吞吐按总请求数除以两轮稳态总耗时计算。早期工具的顶层 `elapsedMs` 漏计前段 DAP，表中只使用独立的 `steadyDap.elapsedMs` 和 Bulk 实测耗时。Gateway 旧记录只保留各轮分位数。原生 USB 每版有 4,000 条逐次记录，半数请求补齐至 512 B，P4 会去掉填充。该结果只代表 INFO，不能推算大包有效带宽或 SWD 时钟精度。原版首轮有集中延迟尖峰，优化版第二轮 Gateway 仍出现 65.484 ms 的单次延迟。

### 逐段复核

新工具从连接 CDC 开始计总时长。每 100 次无线 INFO 后经 P4 依次检查 PING 和 STA 状态。三组各 1,000 次，另各运行 1,000 次 PING。共 30 个采样点，信道均为 6，STA 均通过 HE20 检查。单次延迟排除续租和巡检，综合吞吐包含两者，与上表无分段巡检的结果分开比较。

| 镜像 | P50 / P95 / P99，ms | 次/秒 | AP 报告的最弱 RSSI，dBm | STA RSSI，dBm |
|---|---:|---:|---:|---:|
| 优化版 CDC RAM | 20.407 / 28.923 / 40.537 | 44.37 | −38 | −40 至 −37 |
| 恢复后的原 Flash | 21.682 / 30.558 / 37.524 | 41.86 | −38 | −38 至 −36 |
| 原 Flash，保留逐次记录 | 21.565 / 29.374 / 38.625 | 42.52 | −37 | −38 至 −35 |

CDC RAM 版的 P99 高于上述两次 Flash 测量。两者驻留方式不同，尾延迟变化不能单独归因于 CRC。最后一组用 `steadyDap.samplesMs` 完整复算了每段和全组的分位数。结束后复查两块 C5 均空闲，目标引脚全部未配置。P4 仍运行原 Flash 应用，两次 `verify-flash` 均通过。

### DAP 覆盖范围

- **实机**经 Gateway 核对 31 个请求。`00`、`01`、`03` 成功执行，另 13 种命令因未配置 SWD 返回 `409 probe_8`，4 个非法输入返回 `422 probe_1`。原生 Bulk 收到拒绝时只返回 `ff`，无法单凭该字节确定原因。TCP 顺序和流水线各核对 8 条 INFO，pyOCD 0.46.1 核对身份、协议 2.1.2、能力 `0x31` 及包长。TCP 为 1,024 B，原生 USB 为 512 B。
- **主机模型**中，25 次请求覆盖 16 种命令及 512 B 输入输出边界。另用真实 pyOCD、P4 工作任务、Arm DAP 核心与模拟的 USB、SPI、租约和 SWD 引脚，按 F405 工具实际顺序通过 42 次请求。首次 DP 读取前用一条 136 周期 SWJ 序列完成切换，比原先少三次往返。模型验证了身份、向量、Disconnect 和 CLOSE。控制器会从记录的逐条响应重建并核对成功报告。实体 F405 的 SWD 波形、读写速度与复位行为仍待验证。
- **回归**中，P4 主机测试 43 项、`npm run check` 676 项、单独启用的本地集成 5 项通过。重启确认和恢复 DAP 的错误回包已通过模拟测试验证停发。本次未再次重启 STA。运行 `python -B build/p4-wireless-20261225/evidence.py` 可在保留本机证据时离线复核。原始数据和 gstack 收据只保存在本地构建目录。

### 无线信道与恢复策略

**当前保持信道 6。** 这是本次实测条件，工具以首次 PING 的实际信道为准。每段只在请求完成后采样。遇到信道漂移、STA 失去 HE20 或 IPv4、租约和引脚状态异常时，本轮停止采样。原生 USB 绑定期间 CDC TBLK 互斥，只能在绑定前和关闭后比对。窗口之间的短时干扰无法由这些快照排除。

比较同一固件、相同请求和巡检周期的连续窗口。若 PING 和无线 INFO 的尾延迟同时上升，优先复核主机负载、CDC 和 SPI。若 PING 稳定而 INFO 持续变慢，再核对 STA 信号和关联状态。AP 报告所有已关联 STA 中的最弱信号。单个峰值或单侧 RSSI 不足以决定切频。

**AP/STA 自动协商仍待实现和实测。** 当前 Gateway 自动协商只支持双 STA，SoftAP 无法扫描候选信道。待两端能提供真实测量后，按[现有协议](../../probe-c5/docs/protocol.md#wi-fi-和协商切频)在调试、引脚与 OTA 均空闲时评估。每端至少 5 个样本，样本年龄最多 30 秒，最差端评分至少提高 10 分，成功后驻留至少 30 秒。双方使用同一事务，5 秒内提交，延迟 500–3,000 ms 切换。15 秒内未确认则由设备启动回退。恢复要复核 PING、两端实际信道、STA HE20 和 IPv4、`bandStage=0`、CONFIG 和 OTA。结果未知时停止 RPC，等待租约到期再只读预检，禁止重放。

## 2026-12-25 P4 分段计时与最终恢复

**5 批实机长测共完成 25,000 次无线 DAP INFO。** 电脑经 P4 HUSB、SPI、AP C5、Wi-Fi 访问 STA C5。三批 Gateway 另各测 1,000 次 PING，保存的是汇总值。每批另计的 22 次无线 INFO 和长测窗口结束时的巡检 PING 均独立统计。两块 C5 运行原有固件，均在信道 6，STA 为 HE20。下表的百分位数从逐次往返时延复算，速率使用整段采样时间，含期间的巡检或续租。各批次依次执行，负载和巡检方式有差异。

| P4 镜像及入口 | INFO 次数 | P50 / P95 / P99（ms） | 整段耗时（s） | 次/秒 |
| --- | ---: | ---: | ---: | ---: |
| 原 Flash，Gateway | 6,000 | 21.673 / 28.462 / 37.174 | 141.775 | 42.32 |
| 复合 RAM，Gateway | 6,000 | 20.695 / 28.377 / 36.269 | 135.943 | 44.14 |
| 复合 RAM，原生 USB，带计时 | 6,000 | 17.956 / 25.119 / 32.265 | 115.471 | 51.96 |
| 复合 RAM，原生 USB | 6,000 | 18.116 / 27.057 / 33.024 | 117.589 | 51.03 |
| 纯 CDC RAM，Gateway | 1,000 | 21.201 / 30.260 / 39.534 | 23.215 | 43.08 |

**在带计时的原生 USB 轮次中，等待 AP 准备响应的时间波动最大。** 临时计时镜像每 100 条汇总一次。P4 在 PEER_WRITE、READ、CANCEL 三阶段平均分别用时 12.967、3.069、2.847 ms。PEER_WRITE 已包含等待 AP READY 的 10.780 ms。扣除这部分后，三阶段合计的窗口均值为 8.090–8.118 ms。主机与 P4 的 60 个窗口内，最慢请求序号全部一致。主机窗口均值与 READY 等待均值的相关系数为 0.99986。该轮第 5,570 条最慢，耗时 57.805 ms，其中 49.387 ms 用于等待 READY。该等待包含 AP 处理、无线往返、STA 处理和调度，无法单独判断空口干扰。主机 readMs 同样包含等待回复的时间。

五轮长测的最高时延出现在 Gateway 使用复合 RAM 镜像时，第 920 条耗时 70.841 ms。该轮没有 P4 分段记录，无法确定这次峰值发生在哪一段。

- Gateway 的 130 个检查窗口均为信道 6。AP 报告 −38 至 −37 dBm，STA 报告 −39 至 −34 dBm。原生 USB 绑定期间 CDC TBLK 返回 BUSY，信道只在绑定前和关闭后核对。两批各续租 7 次，均低于历史 210 秒预算。历史失败日志仅能确认累计耗时触及断言，当时缺少逐次记录，原因仍未确定。
- 三批 Gateway 均核对了 DAP 命令、TCP 顺序与流水线回包、pyOCD 0.46.1、租约和串口重连。原生 Bulk 另核对 49 次请求，执行 3 种命令。未映射引脚的 13 种命令和 5 个非法输入均返回单字节 `ff`，这 18 次拒绝后紧接的 INFO 均正常。完整 16 种命令仅在 25 次边界模型和 42 次顺序模型上核对。ResetTarget 报告未执行。实体 F405、SWD 波形和速度仍未验证。
- P4 从请求入队起计算 6,000 ms 预算。SPI 发送新请求时丢弃同一拍读到的旧响应，仅接受随后轮询读到的匹配响应。主机模型验证了旧序号复用、计时回绕、5,999 ms 成功、6,000 ms 超时及迟到响应停发。P4 主机测试 46 项通过。

ESP-IDF v6.1.1 编译并临时加载了复合、计时和纯 CDC 三个 P4 RAM 镜像。测试前后均校验 0x10000 起的 274,112 字节，摘要与原应用一致。硬复位后 P4 恢复 COM10，复合接口消失。经 P4 复查两端均无租约、待切频或 OTA 操作，四组目标引脚均未配置。旧版复合与纯 CDC 镜像在 12 月 26 日复核后由新版替换。保留本机记录时，可运行 `python -B build/p4-timing-20261225/timing_check.py` 复算五轮时延。C5 编译和主机测试范围见 [C5 验收记录](../../probe-c5/docs/validation.md)。

## 2026-12-25 原 Flash 应用复测与新版构建

电脑通过 COM10（HUSB CDC `303A:4001`）、P4 SPI 和 AP C5 访问无线 STA。只读预检通过后运行 `hil-chain.ts`，使用 `--cycles 100 --dap-samples 1000` 并指定 pyOCD 解释器。两次独立会话各完成 100 次 PING 和 1,000 次无线 DAP_Info。每轮 10 个窗口的进度与最终报告一致，信道均为 6，STA 保持 HE20。下表仅统计稳态 INFO，整段耗时包含窗口巡检。

| 轮次 | P50 / P95 / P99（ms） | 最大值（ms） | 整段耗时（s） | 次/秒 |
|---|---:|---:|---:|---:|
| 第一轮 | 22.543 / 31.637 / 40.609 | 60.248 | 24.602 | 40.647 |
| 第二轮 | 24.805 / 37.327 / 50.049 | 89.234 | 27.603 | 36.228 |

两轮之间另一次运行在 700 次进度后中断，缺少最终报告，未计入通过数。等待租约到期并重新只读预检后才启动第二轮。每轮均核对了 3 种无需引脚的命令、13 种需要引脚的命令被拒绝、4 个非法请求被拒绝，TCP 顺序和流水线各 8 次逐字节匹配。pyOCD 报告协议 2.1.2、包长 1,024 B。重连后两端无租约、待切频或 OTA，目标引脚配置为空。两轮的尾延迟有波动，不能用这组数据推断新版提速。

P4 在 CDC 断开或 6,000 ms 预算到期时可能已预留 READY，但尚未发起 SPI 传输。此时 C5 保持 IRQ 高电平，重连后不会再出现上升沿。主机模型复现了等待超时。修复后，仅当预留仍有效且 IRQ 保持高电平时归还信号。已经传输或 IRQ 已拉低时不得重复消费。

ESP-IDF v6.1.1 增量编译及链接通过。以下两个应用均未烧录，实机仍运行 274,112 B 的原应用。

| 应用 | 字节 | SHA-256 |
|---|---:|---|
| HS CDC | 273,872 | `81a452cec6914194c57dbec9bab4d16199ea9ec0958e168aa3e0ab8d91b068db` |
| HS CDC 与原生 DAP | 286,256 | `05996d1155ab2b23ff77639ce98ca6a529705486d7adb98b677b3a222e3f3f69` |

12 月 26 日，主机模型复现了最后一次 DP 电源轮询收到迟到 ACK 后误报次数耗尽的问题。修复后，第 20 次轮询在 15 秒内收到 ACK 才允许继续。到期时记录 `powerTimeoutMs`，离线复核同时检查传输耗时和实际等待时间。已确认失败且 Disconnect 成功时可释放租约，报告与记录矛盾时停止发送。P4 隔离主机回归 **48/48** 通过，其中原生 DAP **30/30**。证据保存在 `build/p4-timing-20261225/functional-qa/`。未在实体目标上验证这项时序或新版 READY 恢复。

## 2026-12-26 新版 P4 RAM 应用实测

ESP-IDF v6.1.1 从 `d4bba4c` 的 P4 源码重新构建了两种 RAM 应用，均包含 READY 归还修复。复合版为 276,752 B，SHA-256 为 `21d467ecac93f4272374b0213c1c3db0b08c3e8b4333f0c35c83e656c88f7f24`。纯 CDC 版为 264,544 B，SHA-256 为 `9b77feab65540fefa9731a54a69309a70add147fa8834b96d41f8f524def2f9e`。电脑通过 P4 HUSB、SPI、AP C5 和 Wi-Fi 访问 STA C5，两台 C5 沿用板上应用。

| 入口 | 稳态 DAP_Info 次数 | P50 / P95 / P99（ms） | 最大值（ms） | 次/秒 |
|---|---:|---:|---:|---:|
| 复合版原生 USB Bulk | 6,000 | 19.424 / 32.997 / 50.492 | 119.128 | 46.21 |
| 复合版经 Gateway | 1,000 | 21.642 / 35.757 / 52.284 | 77.746 | 41.05 |
| 纯 CDC 版经 Gateway | 1,000 | 21.112 / 32.054 / 42.926 | 105.266 | 42.32 |

原生 USB 交替发送短包和补齐至 512 B 的包，8 次续租成功，6,000 次共耗时 129.849 s。最慢的 60 条中，等待读取回复占总耗时的 99.65%。第 2,561 条写入 0.194 ms，读取 118.934 ms。读取耗时包含设备与无线等待，尚无法区分各段耗时。三组数据不能证明提速或推算实体 SWD 速度。

原生 USB 另核对 49 次请求。INFO、HostStatus 和 Disconnect 可执行，13 种需要引脚的命令及 5 个非法输入被拒绝，每次拒绝后的 INFO 均正常。两轮 Gateway 各完成 1,000 次 PING、4 个非法输入拒绝、串口重连、TCP 顺序与流水线各 8 次逐字节比对。20 个窗口均在信道 6，STA 保持 HE20。pyOCD 0.46.1 识别协议 2.1.2，原生 USB 和 Gateway TCP 的包长分别为 512 B 和 1,024 B。

两次 `verify-flash` 均确认 `0x10000` 起 274,112 B 与原应用匹配。复位后 HUSB 恢复 CDC `303A:4001`，双端租约、切频和 OTA 均空闲，四组目标引脚均未配置。未写 Flash，未实测 READY 预留后恰好断开的临界时序、实体 F405、切频或 OTA。实测数据保存在本机 `build/p4-timing-20261225/functional-qa/ram-d4bba4c/`。

## 2026-12-26 P4 复合固件烧录与无线时延

**P4 已保留复合 Flash 应用。** ESP-IDF v6.1.1 重新构建 286,256 B 应用，SHA-256 为 `3d46905b969577d4b55c319172da59258dd9e7042bf30c35455a30fe24f58623`。核对 P4 rev 3.2、16 MiB Flash、分区表和旧应用后，只写入 `0x10000` 起的 factory 应用，写入耗时 1.4 s。写入自检和独立 `verify-flash` 通过，`0x8000` 处的 3,072 B 分区表保持一致。复位后 HUSB 为 `303A:4021`，CDC 枚举为 COM4，CMSIS-DAP 使用 WinUSB 接口 2。下次连接仍按设备序列号和 VID/PID 确认端口。

电脑经 P4 HUSB、SPI、AP C5 和 Wi-Fi 访问 STA C5。两台 C5 沿用 v6，信道 6，STA 协商 HE20。下表统计四次独立的稳态 DAP_Info。按最近秩复算分位数，吞吐按整段时间计算，包含期间的巡检或续租。原生 USB 轮换五个 INFO 选择器，Gateway 稳态请求固定为 `00 ff`，不能直接把入口差值归为固件提速。

| 入口 | 请求数 | P50 / P95 / P99（ms） | 最大（ms） | 次/秒 |
|---|---:|---|---:|---:|
| 原生 USB | 1,000 | 19.910 / 33.084 / 53.078 | 68.603 | 45.56 |
| 原生 USB | 6,000 | 20.809 / 36.984 / 58.437 | 143.975 | 42.83 |
| Gateway | 1,000 | 24.151 / 39.745 / 57.086 | 73.022 | 36.62 |
| Gateway，主机分段计时 | 2,000 | 23.922 / 38.763 / 56.323 | 97.719 | 37.08 |

原生 USB 长测共 140.074 s。短包与补齐至 512 B 的包各 3,000 次，P50 分别为 20.706 和 20.903 ms。每 100 次为一组，60 组的 P99 范围为 33.642–114.523 ms。9 次续租合计 188.412 ms，续租前后紧邻的请求最大 42.169 ms。最慢 60 次的耗时中，主机等待读取回复占 99.70%。最慢的第 3,090 条写入 0.158 ms，读取 143.817 ms。

**Gateway 的波动集中在 PEER_WRITE。** 主机按相同 TBLK 序号匹配提交、读取和释放响应缓存的三个阶段。每次巡检 PING 前取最后 100 条完整的 `00 ff`，首组剔除 3 条功能检查。2,000 条记录中，PEER_WRITE、READ、CANCEL 和其他主机处理平均分别为 18.016、3.660、3.496、0.908 ms。最慢一条的 PEER_WRITE 为 88.861 ms。该阶段与端到端时延的相关系数为 0.9964。它包含等待 AP 应答、无线往返和 STA 处理，无法据此单独量出空口干扰。

另核验原生 USB 49 次命令，执行 3 种无引脚命令，拒绝 13 种需要引脚的命令和 5 个非法输入。pyOCD 0.46.1 识别协议 2.1.2，原生 USB 和 Gateway TCP 包长分别为 512 和 1,024 B。两轮 Gateway 共完成 1,200 次持续 PING、两次串口重连和 30 个信道检查窗口。原生 USB 绑定期间 CDC TBLK 互斥，仅在绑定前后复核信道。

### STA 扫描与调试互斥

在同一链路交替执行 4 段无扫描和 3 段主动扫描，无适配器和目标引脚。每 10 条无线 DAP_Info 插入一次 P4 到 AP 的 PING。扫描期间约每 250 ms 查询一次结果，只在明确返回 BUSY 后轮询。请求时延不含巡检和扫描查询，整段吞吐包含两者。每组五轮扫描均只看到已配置网络的信道 6，5/5 次命中，RSSI 为 −36 dBm。

| 条件 | INFO 次数 | P50 / P95 / P99（ms） | 超过 150 ms | 次/秒 | PING 中位数（ms） |
|---|---:|---|---:|---:|---:|
| 无扫描 | 800 | 23.848 / 39.741 / 60.548 | 0 | 37.75 | 3.953 |
| STA 扫描中 | 438 | 46.263 / 156.969 / 229.777 | 29 | 12.97 | 3.943 |

**调试期间应避开主动扫描。** 扫描期间最大时延达 354.229 ms。本机 Gateway 收到扫描 BUSY 后拒绝启动调试适配器，读出结果后允许启动。适配器运行时，10 次扫描请求全部返回 `409 adapter_active`，P4 收到的扫描 RPC 计数保持 33。期间 TCP 顺序和流水线各 80 次 INFO 逐字节一致。退出后两端租约、切频和 OTA 均空闲，四组目标引脚均未配置。

此对照验证了扫描自身对链路的影响，未注入外部干扰。AP 无候选信道测量，STA 只扫配置的 SSID，本轮未切频，无法证明 AP+STA 可自动避开相邻网络。实体 SWD、目标 Flash 和 OTA 没有纳入本轮。保留本机数据时，在仓库根目录运行 `python -B build/p4-flash-20261226/verify.py` 可核对原始记录和 17 个已有镜像摘要。

## 2026-12-26 P4 跨会话扫描保护实测

**新版 P4 已写入 Flash，扫描期间换用原生 USB 调试也会受到保护。** 本轮从同一台 P4 的 COM4 访问两台 C5，未连接目标引脚。先在旧版启动 STA 扫描，释放租约并重新打开 CDC。1.43 秒后原生 OPEN 和 CLOSE 已成功，随后 STA 仍报告 BUSY。说明只在 Gateway 进程内阻止扫描与调试重叠，无法覆盖另一个控制程序。

ESP-IDF v6.1.1 重建复合应用 **287,008 B**，SHA-256 为 `2910b9baca5818bddf0309e67c0e18d6381924adaf512357a43c8bc28bfbab83`。核对 COM9 的序列号、P4 身份、分区表及原应用后，只更新 `0x10000` 处的应用，写入用时 1.4 秒。写入自检和独立校验通过，分区表摘要不变。重新枚举后 HUSB 仍为 `303A:4021`、COM4。标准 CDC 应用也已重建，未部署。

- 新版在另一进程打开原生 DAP 时返回 `SCAN_BUSY`。控制程序释放刚取得的租约并确认两端空闲。读出扫描结果后再次 OPEN、CLOSE 成功。分别用单片请求和两片各 12 B、内部编号 0 的请求实测，约 11.17 秒和 11.61 秒读到结果。两次均只发现配置网络，信道 6，−36 dBm，五轮均命中。
- 单独一次试验因 STA 与 P4 的信道读数不一致，在申请租约前停止。随后独立采集 14 秒，122 次 P4 PING 均报告信道 6，STA INFO 有 11 次报告其他信道，最后恢复为 6。STA 的 `tb_wifi_channel()` 读取射频当前信道，扫描期间可能短暂离开关联信道。保留严格预检，工具现在同时给出两端读数。不能据此认定发生了切频事务或发现了其他可用网络。
- 未取扫描结果时，从末次 BUSY 回复起约 29.14 秒仍拒绝 OPEN，30.43 秒已允许。Gateway 复验中，适配器运行时 10 次扫描全被拒绝，实际扫描 RPC 计数保持 36。TCP 顺序和流水线各 80 次 INFO 回包一致。

| 新版入口 | DAP_Info 次数 | P50 / P95 / P99（ms） | 最大（ms） | 次/秒 |
|---|---:|---|---:|---:|
| 原生 USB | 1,000 | 20.721 / 39.334 / 55.738 | 108.015 | 42.01 |
| 原生 USB | 6,000 | 20.359 / 36.383 / 55.133 | 134.159 | 43.78 |
| Gateway | 1,000 | 23.013 / 39.675 / 58.699 | 100.669 | 38.09 |

原生长测 137.049 秒，9 次续租成功。前版同规模为 42.83 次/秒，P99 为 58.437 ms。单次对照不足以认定稳定提速。49 条原生命令的请求及响应与前版逐字节一致。Gateway 的 1,000 次 PING 中位数为 3.731 ms，10 个巡检窗口均为信道 6，STA 通过 HE20 检查。串口重连、两种入口的 pyOCD 0.46.1 和最后的空闲复查均通过。

两台 C5 保持 v6。保护只覆盖 P4 已观察到的扫描回复，复位后失效。未测试外部干扰注入、AP+STA 自动换频、实体 SWD 或 OTA。本机 `build/p4-flash-20261226/` 下的 `open-*.json` 和 `scan-*.json` 保存对照和原始数据，运行 `python -B build/p4-flash-20261226/verify.py` 可复核。

## 2026-12-26 P4 重烧与双向扫描互斥复验

ESP-IDF v6.1.1 增量构建得到与上轮相同的 287,008 B 复合应用。仅重写 P4 的 `0x10000` 应用区，用时 1.4 秒。写入前后分别独立校验应用及分区表，均与构建产物一致。两台 C5 沿用 v6，通过 P4 HUSB 验收。以下速率为整段 `DAP_Info` 请求数除以经过时间，包含续租或巡检。

| 入口 | 请求数 | P50 / P95 / P99（ms） | 最大（ms） | 次/秒 |
|---|---:|---|---:|---:|
| 原生 USB | 6,000 | 21.019 / 38.926 / 58.867 | 182.504 | 42.24 |
| Gateway | 2,000 | 23.998 / 39.947 / 54.541 | 127.758 | 36.91 |

原生 USB 用时 142.041 秒，续租 9 次。仅第 2,461 次超过 150 ms，写入占 0.181 ms，等待回复占 182.323 ms。Gateway 的 PEER_WRITE、READ、CANCEL 和其余主机处理平均为 18.065、3.706、3.531 和 0.904 ms。PEER_WRITE 与总时延的相关系数为 0.9958，包含 AP 处理、无线往返和 STA 调度。1,000 次 PING 的 P99 为 4.976 ms。20 个巡检窗口均为信道 6。两种入口均通过 pyOCD 检查。

- 原生调试已绑定时，仅向 CDC 发送扫描请求前 12 字节，20 次均收到同序号 BUSY，中位耗时 2.449 ms。每次拦截前后的原生 INFO 共 40 次全部正确。Gateway 适配器工作期间也拒绝了 10 次扫描，发往 P4 的扫描 RPC 计数保持 36。
- 反向顺序下，P4 拒绝了扫描期间的 OPEN。首次分片试验在 RELEASE 已确认后，因 STA 报告信道 100、P4 报告 6 而停止。独立检查确认两端空闲。修正主机工具后，原分片脚本在 11.344 秒读到结果并恢复调试。另用测试脚本在释放后延长只读观测，第 24 次检查读到 STA 信道 64。工具只复查一次，确认两端均为 6。没有重发 OPEN 或 RELEASE。三次成功试验均只观察到配置网络，五轮均命中。

结束时无租约、切频或 OTA，所有目标引脚均未配置。未验证外部干扰下的 AP+STA 自动切频、恢复或目标 SWD。保留本机记录时可运行 `python -B build/p4-flash-20261226/reaccept/verify.py` 复核。

## 2026-12-26 空闲续租与共享队列

**原生调试空闲后，续租会影响随后到达的调试请求。** 同一台 P4 通过 HUSB、SPI、AP C5 和 Wi-Fi 访问 STA C5。仅调整主机交互模式，三台设备沿用上一轮镜像。AP 的 `peer_connection_reap()` 会在对端连接空闲满 15 秒后回收 TLS 连接。P4 的 KEEP 和 Bulk 共用工作任务。以下时间由主机测得，未单独计时 TLS 握手。

| 空闲时长 | 单独 KEEP，3 次（ms） | 在 KEEP 发出后约 2–4 ms 提交的 Bulk INFO，另 2 次（ms） |
|---|---|---|
| 15 s | 1,001.574、961.475、1,074.945 | 1,091.109、939.150 |
| 12 s | 25.943、28.742、17.941 | 44.656、32.924 |

更新后的 `--seconds 50` 在约 12、24、36、48 秒各续租一次，耗时依次为 21.647、22.498、34.379、17.783 ms。CLOSE 和空闲复查通过。交互模式从每分钟约 4 次续租增至 5 次。连续采样仍按 15 秒续租，实测两次分别在 15.048 和 30.078 秒完成。

| 入口与负载 | INFO 次数 | P50 / P95 / P99（ms） | INFO 次/秒 |
|---|---:|---:|---:|
| 原生 USB，短包和 512 B 填充各半 | 2,000 | 20.140 / 35.490 / 51.962 | 44.36 |
| Gateway，只有 INFO | 500 | 22.843 / 38.665 / 54.221 | 38.86 |
| Gateway，每条 INFO 同时提交一次 PING | 500 | 26.489 / 42.882 / 53.374 | 34.38 |
| Gateway，控制 INFO 与 PING 的实际入队顺序 | 500 | 25.279 / 41.060 / 55.866 | 34.21 |

Gateway 首轮按单独、并发、并发、单独四段各 250 条执行。每组等待全部回复再提交下一组，段间续租和巡检单列。并发组中 PING 有 499 次先进入共享队列。另测 500 组，在第一个操作开始后提交另一个，两种顺序各 250 组。PING 排第二时，排队时间 P99 为 49.541 ms，端到端 P99 为 53.473 ms。INFO 排第二时，排队时间 P99 为 5.068 ms。排队从调用 `P4TblkClient.schedule` 计至实际开始工作。诊断时应分开记录排队与设备响应，避免把等待前一条 RPC 的时间归因于信道质量。

另交替读取 400 对 AP 和 STA 的 CONFIG。每个请求拆成两片各 12 B，两端逐条返回相同的 48 B 空配置。首片只组包，末片触发处理。逐对计算两端末片减首片的差值，STA 相对 AP 的附加等待 P50 为 10.482 ms，P99 为 39.483 ms，包含转发、无线往返和 STA 调度。

STA 单片和分片扫描期间，原生 OPEN 均被拒绝，分别在 11.059 和 10.852 秒取得结果后恢复。调试期间 40 次扫描首片全部被拒绝，前后 80 次 INFO 均正确。现场只观测到配置网络的信道 6，五轮均命中。最终 STA 保持 HE20，双端租约、切频和 OTA 空闲，目标引脚未配置。

双 STA 离线模型的 42 组场景各交换两端输入复测一次，覆盖 15 个允许信道、候选改善 9/10/11 分、同分、重复候选、测量过期和重新选择。C5 主机测试还覆盖 30 秒驻留与确认超时回退。未实测混杂无线环境下的 AP+STA 自动切频、回退或实体 SWD。保留本机记录时，运行 `python -B build/p4-flash-20261226/continuation/verify.py` 可复核数据。

## 2026-12-26 串口开销与单 STA 并发验收

**交互调试建议一次只发一条命令。** 本轮使用同一台 P4 的 HUSB，经 SPI 和 AP C5 访问一台 STA C5。两台 C5 保持信道 6，STA 使用 HE20。只改了主机工具和测试，沿用已校验的固件。以下吞吐按计时段内的成功数除以总耗时计算，预热、段间续租和首尾预检另计。

### Python 串口读取

在 Windows 上按新、旧、旧、新各测 50 对 AP 和 STA 的 CONFIG，逐对交换请求顺序。每种读法各完成 100 对，每条 CONFIG 都校验 48 B 空映射。计时包含 600 次 CONFIG 帧交换、4 次 PING 和 4 次 STA INFO，共 616 次 TBLK 交换。

| 读法 | 耗时（s） | 读调用 | 空读 | CONFIG 对/秒 |
|---|---:|---:|---:|---:|
| 非阻塞，空读后睡眠 2 ms | 5.161 | 2,713 | 2,097 | 19.38 |
| 单次限时读取 20 ms | 4.305 | 658 | 42 | 23.23 |

正式版本复验耗时下降 16.6%，空读减少 98.0%。完整回包到达即可返回。无数据时，发现超时可能多等一个读取周期。总截止仍从写入前计算，迟到的回包被拒绝，未知结果不重发。另测 100 条原生 USB INFO，短包与 512 B 填充各半，CDC 绑定互斥和释放复查均通过。此改动只影响 Python CDC 读法，以下 Node Gateway 测量独立进行。

### 单连接和同会话并发

通过回环 Gateway 的一条 OpenOCD TCP 连接，轮换 8 种 DAP_Info 选择器，逐条核对数据和顺序。每收到一条立即补齐在途数。依次测 1、3、4、2、2、4、3、1，每段 192 条。全部 1,536 条正确。

| 最多在途数 | 总吞吐（条/秒） | 端到端 P50 / P95 / P99（ms） | 提交至进入 P4 队列 P50（ms） | 超过 150 ms |
|---:|---:|---:|---:|---:|
| 1 | 42.24 | 21.35 / 37.36 / 59.20 | 0.06 | 0/384 |
| 2 | 38.19 | 49.45 / 79.51 / 90.93 | 22.59 | 0/384 |
| 3 | 41.57 | 68.23 / 99.54 / 122.67 | 44.68 | 0/384 |
| 4 | 41.30 | 91.68 / 132.29 / 150.25 | 67.97 | 4/384 |

TCP 适配器逐条等待上一个命令完成。进入 P4 队列后到开始执行的等待 P99 在四组中均小于 0.06 ms。深度 4 时单次 P4 操作的中位时间为 21.41 ms，主要新增等待发生在进入 P4 队列前。150 ms 仅为观察线。不同段无线耗时有波动，不能据此断定深度 2 必然更慢。

另用同一 STA 会话同时提交 HTTP DAP 请求，每组等全部返回再发下一组。宽度 1、3、4 各 120 组，分别成功 120/120、120/360、120/480 条，有效吞吐 42.82、39.13、38.87 条/秒。其余 600 条返回 `409 device_busy`，均未进入 P4 队列。另有 3 次申请第二份会话，均返回 `409 session_busy`。

### 调试和巡检共用链路

每组发一条 TCP INFO，同时按下表发起巡检，等本组所有请求完成才继续。每种负载各 128 组。读一次完整设备状态需要 INFO、OTA_STATUS 和 CONFIG 三条 RPC。

| 同组巡检 | P4 操作总数 | 组/秒 | 整组 P95（ms） | INFO 本身 P95（ms） |
|---|---:|---:|---:|---:|
| 无 | 128 | 40.01 | 43.53 | 43.49 |
| 每组 PING 和 AP 状态 | 640 | 16.28 | 80.03 | 44.66 |
| 每组 PING 和两端状态 | 1,024 | 7.43 | 157.52 | 35.66 |
| 每 32 组 PING 和两端状态 | 156 | 36.22 | 47.14 | 36.69 |

低频组只有 4 次完整巡检，最长一组仍需 132.53 ms。批量测试可将普通状态读取放到采样窗口边界。32 是本轮对照间隔，现有 HIL 的 100 条采样窗口、必要预检、续租和故障检查保持不变。

### 一台 P4 连接三至四台 STA 的边界

主机回归 `test/c5-multi-device.test.ts` 用 2、3、4 个独立模拟 C5 和真实回环 TCP 连接验证隔离。一台停滞时，其余各按序完成 8 条请求。该台断线后，其余各再完成一条，故障设备恢复后未重放失败命令。

当前 AP 配置最多关联 4 台，转发只预配一个对端，TBLK 的 PEER_WRITE 没有站号，P4 原生 DAP 也只绑定一个租约。支持多个目标需要先定义逐请求寻址、每站身份校验和租约隔离，再按完整 RPC 轮转，验证慢站、掉线、重连和租约过期。第四台会用尽当前 AP 的关联名额。单站并发数据无法证明多站无线吞吐。

各段结束均确认两端空闲、目标引脚未配置。未测多台真实 STA、目标 SWD、外部干扰或 AP+STA 自动切频。本机保留原始记录时，运行 `python -B build/p4-flash-20261226/continuation/verify.py` 可复算。
