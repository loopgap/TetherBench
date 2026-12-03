# 多调试后端与传输准确度验收

执行日期：2026-11-29。分支 `wireless-console`，本轮测试提交 `571ef41`（`test: cross-check debug backend transfer accuracy`），基于 `eb7cf55`。产品版本保持 `0.0.1-alpha`。

本轮已验证 OpenOCD、pyOCD、CMSIS-DAP TCP 和 USB/IP 模型的软件互操作与传输准确度，并在真实 Gateway/P4/AP/STA 链路交叉比较顺序和异步流水 INFO。实体目标的运行控制、GDB、Flash 和 USB 系统枚举仍待验证，不能宣告多后端全部硬件功能验收完成。

## 验收范围与结果

| 对象 | 已执行检查 | 结果与证据边界 |
|---|---|---|
| 当前工作区 | `npm run check`；包含其他协作者未提交内容 | 类型检查、Web 构建、226/226 测试通过，0 跳过；执行前后 157 个源码和配置文件的 SHA-256 一致 |
| 独立提交 `571ef41` | `git archive` 解包，复用 lockfile 相同的已安装依赖；执行 Node、C5 和真实 pyOCD 回归 | Node 104/104、C5 聚合回归及 pyOCD 7/7 通过，不依赖协作者未提交源码；与工作区的 226 项不能混用 |
| CMSIS-DAP TCP | `test/debug-transports.test.ts` | 10/10 通过。相同确定性报文在立即、延后及交替完成下逐字节相同，覆盖拆分帧、合包、并发提交和失败后重新连接 |
| USB/IP DAP、UART、SPI、I2C | 原有 USB/IP 报文回归及 `test/usbip-accuracy.test.ts` | 新增 9/9 通过。覆盖最大负载、读写顺序、延后完成、UART 分块与队列恢复；属于主机协议/设备模型，不是 Windows 枚举或物理总线验收 |
| C5 可移植检查 | `firmware/probe-c5/tools/test_core.py` | 7 组 C 编译/执行、7 项标准库 pyOCD 传输测试、41 项 Python 回归通过；DAP 模糊检查有 2066 个被接受并执行的输入 |
| 已安装 pyOCD | `test_pyocd_installed.py -v`，pyOCD 0.46.1 | 7/7 通过；真实软件栈与严格本机 responder 交互，验证同步/deferred 读写、批量边界、异常映射和不重放；存在下述上游旧回调限制 |
| 已安装 OpenOCD | `test_debug_backend.ts`，`v0.12.0-esp32-20260831` | 26 次命令交互，完成初始化、IDCODE、AP 三字块写读和 FAULT 后新请求；使用固定 Arm 解析器及主机 SWD 模型，仍有 64 次 Windows WSA 10035 轮询告警 |
| 真实 Gateway/P4/AP/STA | `hil-chain.ts`，COM10、已配对 AP/STA、20 轮 PING、pyOCD INFO | 两批各 8 条 DAP INFO 的响应逐字节且按顺序一致；身份、租约、保留引脚拒绝和串口重连通过，结束时两台设备租约均已释放 |

主机环境沿用[本机开发环境](environment.md)：Node.js 24.15.0、MinGW GCC、IDF Python 和本地 pyOCD 0.46.1 环境。CI 已增加固定版本的 pyOCD 安装和真实软件栈回归入口；本轮未执行远端 GitHub Actions。

## 同步与异步交叉检查

TCP 用同一组 1、2、1023、1024 字节报文，分别让命令立即返回已完成 Promise、下一事件循环返回及两者交替返回。检查发送端原始请求、完整响应帧、数量、先后顺序和最大在途数；每个后端命令最多同时执行一个。同步抛错、Promise 拒绝、空/超长响应、错误签名/方向/保留位/长度、在途 TCP reset 和监听器关闭均不能执行缓存中的后续命令，也不能自动重放原命令。

USB 模型交叉检查 DAP、SPI、I2C 的 1024 字节响应及请求边界，分别先读后写、先写后读，并使用立即/延后完成。DAP 的 1024 字节 USB 包只移除协议允许的零填充；SPI/I2C 请求保留完整 12 字节头及 1024 字节数据，I2C 使用合法测试地址 `0x52`。UART 并发提交 1、1024、1025、2500 字节写入，验证分块为 `1, 1024, 1024, 1, 1024, 1024, 452`，拼接后全部字节与输入一致。队列满后拒绝额外写入，排空后仍可使用；短接收缓冲区不会消费或重新执行已有 DAP 响应。

真实 pyOCD 分别关闭和打开 deferred transfer，交叉写入 DP/AP、排队读取、逆序获取回调、同步读取触发排空、显式 `flush()` 及关闭 deferred 时排空。逐项操作和值必须一致。批量测试使用 1、254、255、256、511 项，比较实际编码的全部请求：每包最多 254 个写入字或 255 个读取字，拆包不丢值、不乱序。WAIT、FAULT、协议错误、错误响应命令和计数必须转换为对应异常；断线和接收超时关闭连接，不隐式重连或重发。

OpenOCD 复用原有 `dap_test.c` 的 SWD 主机目标模型，提取后两条测试入口共用 `tests/dap_swd_model.c`，未改变固件生产源文件。检查 IDCODE `0x2BA01477`，写入 `0x11223344`、`0x55667788`、`0xDDEEFF00` 后按原序读回；非法 AP 访问返回 FAULT，后续 IDCODE 请求正常。模型没有模拟实体目标的 sticky FAULT/ABORT 行为，不能据此验收真实目标故障恢复。

## 真实链路样本

本轮从 COM10 进入 P4，经 AP C5 到 STA C5；客户端工厂禁止电脑直连 C5 Wi-Fi。先核对固定身份、角色、STA HE20、空闲租约、未配置的目标总线和无待启动 OTA，然后执行请求。电脑网络未改变，没有烧录、OTA 上传或目标 CONNECT/SWD/复位。

| 交叉模式 | 请求数 | 总耗时 | 比对结果 |
|---|---:|---:|---|
| 每条 INFO 等待响应后再发下一条 | 8 | 3981.314 ms | 作为同轮对照 |
| 将相同请求按原序合包并拆分写入，异步接收全部响应 | 8 | 4001.377 ms | 响应字节、数量及顺序完全相同 |

INFO 选择器为 `F0, FE, FF, 01, 02, 04, F0, FF`；检查必要的 SWD 能力位、禁止的 JTAG 位、单包在途限制和 1024 字节包。其他合法能力位不被误判为错误。本轮没有观察到流水提速，不据此改变单命令执行约束，也不把这两个样本作为吞吐量或性能改进结论。

同轮 20 个 P4 PING 的中位数为 4.997 ms，P95 为 5.474 ms；HTTP 无线 DAP INFO 的 3 个样本中位数为 487.620 ms。pyOCD 经真实中转链路读取协议 2.1.2、1024 字节包和能力值 49，`targetIo=false`。这些结果只覆盖本轮控制请求。

## 已知限制与剩余验收

- **pyOCD 0.46.1 旧 deferred 回调：未通过。** `read_dp(4, now=False)` 发出 `06 00 01 00 06`、收到 FAULT `06 00 00 04` 时，显式 `flush()` 正确抛出 `TransferFaultError`；随后再调用原 callback 却抛出 `AssertionError`。根因在上游 `pyocd/probe/pydapaccess/dap_access_cmsis_dap.py` 的 `_Transfer.get_result()`：在读取已存储错误前等待结果，错误清理已清空命令队列。已验证的用法是在该 FAULT 场景中丢弃旧回调，再发独立请求；新请求成功且不重放，连接仍为一个。断线和超时会关闭连接，不能复用。未修改已安装包或新增兼容层，详见[安装包源码与复现证据](../upstream/2026-11-29-pyocd-deferred-errors.md)。
- **OpenOCD 空 socket 告警：待验证。** 本轮仍有 64 次 WSA 10035 与配对的 header-read 错误。初始化和模型事务成功不代表无告警传输，实体目标稳定性仍待测量。
- **真实目标调试：待验证。** 目前目标引脚未配置，缺少已核对的目标板、供电、接线与恢复条件。尚未验收 MEM-AP 内存、halt/resume、断点、单步、Flash 算法或 GDB server；本机模型 IDCODE 不能作为 STM32 证据。
- **USB 及其他工具：待验证。** P4 原生 CMSIS-DAP v2 Bulk、Windows USB/IP VHCI 与真实 USB 枚举仍未完成；probe-rs 等规划工具没有本轮已实现接入路径或安装证据，不列为通过。JTAG、SWO、CMSIS UART 也不在当前 C5 DAP 能力范围内。

## 复跑入口

```powershell
npm run check
& 'C:/Espressif/tools/python/v6.1.1/venv/Scripts/python.exe' firmware/probe-c5/tools/test_core.py
& firmware/probe-c5/.local/debug-venv/Scripts/python.exe firmware/probe-c5/tools/test_pyocd_installed.py -v
$env:CC='D:/mingw64/bin/gcc.exe'
$env:OPENOCD='C:/Espressif/tools/openocd-esp32/v0.12.0-esp32-20260831/openocd-esp32/bin/openocd.exe'
node firmware/probe-c5/tools/test_debug_backend.ts
```

实际硬件须由主代理独占串口，重新核对身份与安全状态后再执行：

```powershell
node firmware/bridge-p4/tools/hil-chain.ts --port COM10 --config firmware/probe-c5/.local/gateway-chain.json --ap c5-ap --sta c5-sta --cycles 20 --pyocd-python firmware/probe-c5/.local/debug-venv/Scripts/python.exe
```

本轮只修改测试、共用主机模型、HIL 和 CI 入口及验收文档；其他协作者的 Gateway、控制台、契约和测试改动保留。原始输出及源码清单保留在本机忽略目录 `build/debug-backends-20261129/`，未提交日志、凭据或构建产物，没有推送远端或创建版本标签。生产固件未改变，复用上一轮三种配置的构建证据，不重复烧录或构建。
