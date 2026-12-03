# C5 Debug and USB Backends

Status: CMSIS-DAP parsing, TCP relay, installed OpenOCD/pyOCD integration and USB/IP models are host-tested. On 2026-12-01, both installed backends read the real STM32F405 through Gateway/P4/AP/STA and matched all 23760 bytes of the existing HEX. These memory reads do not establish CPU control, Flash programming, GPIO timing or USB/IP system enumeration. The first timed SWD run disconnected before its 600-second acceptance limit; a same-day rerun completed 610.197 seconds with 21 passes and all 498960 compared bytes identical, while the cause of the first disconnect remains unlocated. See the [current integration record](../../../docs/development/integration-2026-12-01.md). The [2026-11-29 backend acceptance record](../../../docs/development/debug-backend-validation-2026-11-29.md) retains earlier model results. The browser API is specified in [the local C5 Gateway contract](../../../contracts/c5-gateway-api.md).

## OpenOCD over CMSIS-DAP TCP

The Gateway creates one ephemeral loopback listener per configured C5. Select the device in the console, acquire its session, configure SWD pins, and start `OpenOCD / pyOCD TCP`. Only one debug adapter can own that C5 at a time; the adapter closes when stopped, the session expires, or the device disconnects. It must not be rebound to a LAN interface.

Before connecting a target, follow the [manual target acceptance guide](../../../docs/development/target-hardware-acceptance.md). It covers a read-only P4/AP/STA preflight, STA-only SWD wiring, separate 3.3 V power supplies, explicit GPIO configuration and lease cleanup. Target identification and runtime control require a confirmed board and target-specific tool configuration.

The console prints a configuration equivalent to:

```tcl
adapter driver cmsis-dap
cmsis-dap backend tcp
cmsis-dap tcp host 127.0.0.1
cmsis-dap tcp port <ephemeral-port>
cmsis-dap tcp min_timeout 150
transport select swd
adapter speed 1000
```

Add the desired OpenOCD target configuration after this interface configuration. The speed shown is the configured initial 1 MHz clock; it is not a measured GPIO frequency. `DAP_Info` advertises one 1024-byte packet. The firmware accepts one serialized command, validates request and response bounds, and applies a 250 ms SWD operation deadline. WAIT and match retry fields accept their CMSIS-DAP 16-bit range; expiry is enforced during each SWD transaction.

For the pinned OpenOCD `v0.12.0-esp32-20260831`, ordinary CMSIS-DAP response reads retain their 6000 ms timeout with `min_timeout 150`. The previous 5500 setting instead enlarged the startup empty-response flush from its requested 10 ms to 5500 ms per read; this setting is a lower bound, not the ordinary command timeout. The Windows build still reports 64 WSA 10035 empty-socket warnings during that flush. The local startup diagnostic passed in 10.025 seconds with 150 against a loopback stand-in, so that timing is not a hardware measurement; real target MEM-AP reads passed in separate runs. This configuration change does not fix the upstream warning or the separate timed-chain disconnect. See the [dated source evidence and observed results](../../../docs/upstream/2026-12-01-openocd-tcp-timeouts.md).

For read-only target memory checks, use a `mem_ap` target with GDB disabled and no target startup script. Its halt, step, reset and CPU-register handlers only emulate software state. Successful `mem_ap` memory reads therefore do not establish CPU control or GDB debugging. Target-specific startup scripts can write target registers and need a separate review before use.

Run the portable parser and transport checks with a host C compiler and the Python environment already used for ESP-IDF. `<host gcc>`, `<IDF Python>` and `<openocd.exe>` are per-machine locations — point them at your own installs (see [`docs/development/environment.md`](../../../docs/development/environment.md)); the repo records no machine paths:

```powershell
$env:CC='<host gcc>'
& '<IDF Python>/Scripts/python.exe' firmware/probe-c5/tools/test_core.py
$env:OPENOCD='<openocd.exe>'   # pinned v0.12.0-esp32-20260831
node firmware/probe-c5/tools/test_debug_backend.ts
```

The OpenOCD check compiles the pinned Arm parser with the shared host SWD target model and verifies 26 command/response exchanges: initialization, model IDCODE, AP block write/read and a new request after FAULT. OpenOCD reaches “Interface ready” and exits successfully. On the tested Windows build, its TCP driver still emits 64 `WSAGetLastError==10035` errors while polling an empty socket. These results establish software/model interoperability; they do not establish a clean OpenOCD transport, live wireless OpenOCD behavior, GPIO timing, sticky target-fault recovery or real target debugging.

## pyOCD adapter

`tools/pyocd_probe.py` registers each active loopback relay with the pyOCD CMSIS-DAP backend and restricts endpoints to 16 named local instances. It targets pyOCD 0.46.1. When that version is installed into the chosen Python environment, use the command printed by the console, with the profile ID and ephemeral port it returned:

```powershell
python firmware/probe-c5/tools/pyocd_probe.py --endpoint <profile-id>=<ephemeral-port> -- list
```

对已由 Gateway 建立且持有会话的实际适配器，可使用同一 Python 环境运行：

```powershell
& firmware/probe-c5/.local/debug-venv/Scripts/python.exe firmware/probe-c5/tools/hil_pyocd.py --identity <profile-id> --port <ephemeral-port>
```

该检查使用真正的 pyOCD 0.46.1 打开 TCP 适配器，读取 CMSIS-DAP INFO 并验证 1024 字节包和单包在途限制。不发出 CONNECT、SWD 或复位命令，因此不证明目标 MCU 调试通过。P4 全链路工具支持 `--pyocd-python <python.exe>`，在自身会话生命周期内执行这一检查。

The seven standard-library tests cover TCP framing, plugin registration, endpoint filtering, size boundaries and failures without replay. The local C5 debug environment installs pyOCD 0.46.1; the seven installed-package tests verify the real plugin, synchronous/deferred register operations, flush, 254-word write/255-word read packet boundaries, error mapping and disconnect/timeout behavior against a strict local responder. This does not prove GPIO timing, an attached target, or GDB-server operation. Use the same Python environment for the tool and the pyOCD package. The client uses one in-flight packet, exact-length reads, a six-second socket bound and no automatic reconnect or command replay.

Known pyOCD 0.46.1 limitation: in the tested FAULT case, an explicit `flush()` raises `TransferFaultError`, and invoking its old deferred callback then raises an upstream `AssertionError`. Discard callbacks from that failed batch; a new independent request succeeds without replay on the same connection in this FAULT regression. Disconnects and timeouts close the connection and require an explicit new connection. The installed package is unchanged; see the [dated source evidence](../../../docs/upstream/2026-11-29-pyocd-deferred-errors.md).

Run the installed-package check with:

    & firmware/probe-c5/.local/debug-venv/Scripts/python.exe firmware/probe-c5/tools/test_pyocd_installed.py

## USB/IP models

USB/IP control, import, enumeration descriptors, bulk DAP, UART CDC ACM, and bounded SPI/I2C vendor transactions have host protocol tests. The listener binds to loopback. Actual Windows device enumeration needs a compatible USB/IP client/VHCI driver and separate target validation. The current descriptor VID/PID is for laboratory development only. UART CDC uses the C5 UART configuration; SPI and I2C are vendor protocols, not standard USB serial interfaces.

`test/debug-transports.test.ts` compares exact TCP bytes and order across immediate/deferred completion, segmentation and concurrent submissions. `test/usbip-accuracy.test.ts` adds nine model checks for both bulk-read orders, maximum payloads, UART chunking, queue recovery and short receive buffers. Neither test bypasses the single-command limit or proves a physical bus transfer.

Do not describe a TCP CMSIS-DAP relay or a passing USB/IP packet test as a virtual USB device attached to Windows. Do not claim SWD or bus electrical behavior from the parser and model tests.
