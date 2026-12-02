# OpenOCD CMSIS-DAP TCP 超时证据

核对日期：2026-12-01。状态：**已验证**（源码语义经官方标签逐行核对，`min_timeout 150` 的本机启动诊断与真实目标只读读取均已完成；Windows 空读告警仍未消除）。

核对版本为 Espressif 官方仓库标签 `v0.12.0-esp32-20260831`，与本机安装目录 `C:/Espressif/tools/openocd-esp32/v0.12.0-esp32-20260831/openocd-esp32/` 一致。通过该标签的官方源码逐行核对，未修改本机 OpenOCD 安装包。

## 超时参数与启动行为

| 官方源码位置 | 已确认的行为 |
| --- | --- |
| [`src/jtag/drivers/cmsis_dap_tcp.c:67–77`](https://github.com/espressif/openocd-esp32/blob/v0.12.0-esp32-20260831/src/jtag/drivers/cmsis_dap_tcp.c#L67-L77) | TCP 阻塞读取的默认超时下限为 150 ms。 |
| [`src/jtag/drivers/cmsis_dap_tcp.c:312–332`](https://github.com/espressif/openocd-esp32/blob/v0.12.0-esp32-20260831/src/jtag/drivers/cmsis_dap_tcp.c#L312-L332) | 阻塞读取使用调用方超时与 `min_timeout` 的较大值；非阻塞读取仍使用 0。成功响应不需要等待完整超时。 |
| [`src/jtag/drivers/cmsis_dap.c:41`](https://github.com/espressif/openocd-esp32/blob/v0.12.0-esp32-20260831/src/jtag/drivers/cmsis_dap.c#L41)、[`348–369`](https://github.com/espressif/openocd-esp32/blob/v0.12.0-esp32-20260831/src/jtag/drivers/cmsis_dap.c#L348-L369)、[`913–917`](https://github.com/espressif/openocd-esp32/blob/v0.12.0-esp32-20260831/src/jtag/drivers/cmsis_dap.c#L913-L917) | `TIMEOUT_MS` 为 6000。普通命令响应和 SWD 待处理响应使用这一调用方超时，因此 `min_timeout` 从 5500 改为 150 不会缩短这些阻塞响应的 6000 ms 等待上限。 |
| [`src/jtag/drivers/cmsis_dap.c:332–345`](https://github.com/espressif/openocd-esp32/blob/v0.12.0-esp32-20260831/src/jtag/drivers/cmsis_dap.c#L332-L345)、[`1323–1341`](https://github.com/espressif/openocd-esp32/blob/v0.12.0-esp32-20260831/src/jtag/drivers/cmsis_dap.c#L1323-L1341) | 初始化在查询能力、版本和序列号前清空旧响应，最多读取 64 次，每次请求 10 ms；只在返回 `ERROR_TIMEOUT_REACHED` 时提前退出。 |
| [`src/jtag/drivers/cmsis_dap_tcp.c:493–525`](https://github.com/espressif/openocd-esp32/blob/v0.12.0-esp32-20260831/src/jtag/drivers/cmsis_dap_tcp.c#L493-L525) | `min_timeout` 单位为毫秒，注册模式为 `COMMAND_CONFIG`；不能依赖常规命令在 `init` 后切换此参数。 |

Gateway 原输出 `cmsis-dap tcp min_timeout 5500`，而已有本机 OpenOCD 模型测试使用 150。5500 会把启动清空的每次 10 ms 请求放大到 5500 ms。现将 Gateway 输出与上游默认值、已有模型测试统一为 150，并在 `test/c5-adapters.test.ts` 断言实际返回的配置包含 150、不含 5500。普通命令的 6000 ms 响应超时保持不变；其他调用方主动请求短超时的阻塞清理读取也适用同一下限。

## Windows 空读警告仍然存在

[`src/jtag/drivers/cmsis_dap_tcp.c:271–300`](https://github.com/espressif/openocd-esp32/blob/v0.12.0-esp32-20260831/src/jtag/drivers/cmsis_dap_tcp.c#L271-L300) 在 Windows 非阻塞空读或 `select()` 超时时设置 `WSAEWOULDBLOCK` 并返回 -1；[`341–353`](https://github.com/espressif/openocd-esp32/blob/v0.12.0-esp32-20260831/src/jtag/drivers/cmsis_dap_tcp.c#L341-L353) 随后检查 `errno`，而非 Windows socket 错误。若 `errno` 没有对应的 `EAGAIN` 或 `EWOULDBLOCK`，该读取会记录 `CMSIS-DAP: error reading header` 与 `WSAGetLastError==10035`，并返回 `ERROR_FAIL`。

已有本机模型验收观察到 64 组该警告。结合清空循环只在 `ERROR_TIMEOUT_REACHED` 时退出的条件，这可以解释为何错误分类会让循环走完 64 次。若每次均等待完整下限，仅等待时间的计算值分别是 `64 × 5500 ms = 352 s` 与 `64 × 150 ms = 9.6 s`；它们是源码推导值，不是实机耗时测量。将下限改为 150 不会消除 Windows 错误分类，也不能据此宣称 OpenOCD TCP 传输已完全正常。

2026-12-01 第一次使用原 5500 配置的真实 MEM-AP 检查在 50 s 子进程上限后结束，未保留部分 stdout/stderr。该结果只能记为超时、目标操作结果未知；不能确认超时发生在启动清空、SWD 初始化或后续内存转储，也不能将上述源码候选直接记为该次失败根因。

同日使用本机安装版 OpenOCD、阶段标记和纯 loopback 替身复测：5500 配置在 20 s 上限前没有发出一条 DAP 请求；150 配置退出 0，10.025 s 完成初始化，发出 16 条请求，仍有 64 次 WSA 10035 警告。150 配置随后通过真实 P4/AP/STA/F405 的 MEM-AP 验收：总后端阶段 37.259 s，其中 23760 B Flash 转储为 13.248 s，数据 SHA-256 与已验证 HEX 一致，DP/AP、CPUID 和 DBGMCU 读数正确，后端正常退出且资源释放完成。这些结果证明该配置在本机可启动并读取目标，不证明首次无部分日志的超时阶段，也不代表 Windows 警告或持续链路故障已消除。

原始证据留在忽略目录 `build/swd-hil-20261201/`：`openocd-startup-5500.log`、`openocd-startup-150.log`、`openocd-startup-comparison.json`、`openocd-03-chain.json`、`openocd-03-child.stderr.log` 和 `openocd-flash-read.bin`。

## MEM-AP 的验收边界

[`src/target/mem_ap.c:59–64`](https://github.com/espressif/openocd-esp32/blob/v0.12.0-esp32-20260831/src/target/mem_ap.c#L59-L64) 的初始化只维护软件状态；[`134–148`](https://github.com/espressif/openocd-esp32/blob/v0.12.0-esp32-20260831/src/target/mem_ap.c#L134-L148) 的 examine 初始化 MEM-AP；[`235–246`](https://github.com/espressif/openocd-esp32/blob/v0.12.0-esp32-20260831/src/target/mem_ap.c#L235-L246) 的内存读取调用 `mem_ap_read_buf()`。

该驱动的 [`halt/resume/step/reset`](https://github.com/espressif/openocd-esp32/blob/v0.12.0-esp32-20260831/src/target/mem_ap.c#L96-L166) 只模拟目标状态，[`CPU 寄存器接口`](https://github.com/espressif/openocd-esp32/blob/v0.12.0-esp32-20260831/src/target/mem_ap.c#L169-L199) 也是占位实现。因此，只读 MEM-AP 验证即使通过，也不能替代 CPU halt、寄存器访问、单步、复位或 GDB 的真实验收。用户随后确认目标没有外设、按最小开发板处理；上述实测本身仍只包含目标内存读取。
