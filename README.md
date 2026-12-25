# TetherBench

TetherBench 是面向嵌入式调试探针的本地优先工作台。规划中的系统由电脑端 Gateway、可独立构建的无线探针、成熟调试工具和浏览器控制台组成；项目不重新实现 OpenOCD、pyOCD、probe-rs 或厂商烧录器。

**版本：**`0.0.1-alpha`（唯一来源为 `VERSION`）
**本机软件复验**　2026-12-26 使用 Node 24.24.0、npm 12.2.3 运行 `npm run check`，**680/680** 通过，另行启用的端到端集成测试 **5/5** 通过。Go 和 Rust 各通过契约 **50/50**、差分 **21/21**。CLI 回归 **43/43**，CLI selftest 对 Node、Go、Rust 均为 **31/31**。隔离检出后，P4 主机测试 **48/48**、C5 Python 测试 **90/90** 和已安装的 pyOCD 测试 **7/7** 通过。详见[任务看板](docs/TASK_BOARD.md)。

**硬件验收**　2026-12-25 [P4 与双 C5 实机验收](firmware/bridge-p4/docs/validation.md#2026-12-25-p4-与双-c5-实机验收)通过 SPI PING、Gateway 双路 RPC、无线 DAP_Info 和 STA 重启恢复。复合设备枚举、WinUSB 绑定及原生 USB DAP_Info 仅在临时复合 RAM 镜像上验证。测试结束后已恢复原 Flash 应用，HUSB 仅提供 CDC `303A:4001`。12 月 26 日，[新版 P4 的两种 RAM 应用](firmware/bridge-p4/docs/validation.md#2026-12-26-新版-p4-ram-应用实测)完成 8,000 次稳态无线 DAP_Info 和 2,000 次 PING。新版 C5 仅完成两种角色的组件编译。

已于 12 月 13 日验证 STM32F405 的部分 SWD/DAP、寄存器、硬件断点、DWT 观察点与 SRAM，12 月 16 日验证了 C5 USB Serial/JTAG 单板调试。目标 Flash 写入、bootloader OTA 安装与掉电恢复、经 P4 原生 USB 调试实体目标和 USB/IP 系统驱动仍待硬件验收。详细证据见[实现与验收进度](docs/development/implementation-status.md)。

## 运行原型

需要 Node.js 24.24.0 或更新版本。首次运行前执行 `npm ci` 安装锁定的开发依赖。

```powershell
npm run check
npm run dev
```

打开 `http://127.0.0.1:4173`。另开终端运行 `npm run simulate` 注册模拟探针。控制台可查看能力、申请独占调试会话、交换模拟数据并释放会话。按 Ctrl+C 停止模拟探针。

也可以不用浏览器，改用命令行客户端：

```powershell
npm run cli -- selftest                        # 31 步契约自检，可指向任意实现（--url）
npm run cli -- devices                         # 列出探针
npm run cli -- register --id probe-1 --name "Lab probe" --capability cmsis-dap --capability uart
npm run cli -- acquire --id probe-1            # 申请独占会话，打印会话 ID
npm run cli -- exchange --session <id> --data "hello"
npm run cli -- release --session <id>
npm run cli -- watch                           # 实时打印设备/会话变化
```

`npm run cli -- --help` 列出全部命令与退出码。CLI 拒绝非回环地址，除非显式设置 `TETHERBENCH_ALLOW_REMOTE=1`（此时会警告该 API 无认证）。

前端开发可另开终端运行 `npm run dev:web` 持续编译 TypeScript；开发流程、硬件测试时的进程边界及产物体积预算见[控制台开发](docs/development/console.md)。

多设备调试使用独立 C5 队列和共享 P4 公平调度；会话续租、断线恢复、取消边界和验收方法见[多设备操作](docs/development/multi-device.md)。

原型状态仅保存在内存中，并且只监听本机回环地址。它没有设备认证能力；此 JSON API 不是探针固件协议。

## 架构状态

- **Gateway 与控制台：**本机回环 HTTP API（TypeScript 参考实现）、设备会话、C5 TLS 路由、C5 与目标 MCU OTA 状态/上传恢复、USB/IP 主机模型及 TypeScript 控制台；API 仍是本地 Gateway 接口，不是固件协议。
- **等价实现与验证：**Go 版（`gateway-go/`）与 Rust 版（`gateway-rs/`）Gateway 均零第三方依赖；三个实现共享黑盒一致性和差分套件。当前 `npm run check` 与 CI 对 TypeScript 参考实现运行稳定性套件；该套件可通过 `TETHERBENCH_TARGET_URL` 单独指向其他实现，但 Go/Rust 的当前 CI 作业只运行一致性与差分。ADR 0001 记录了 2026-12-02 三者通过稳定性等多层测试的历史快照。基准工具在 `bench/`，裁决方法见 [ADR 0010](docs/adr/0010-conformance-and-differential-testing.md)。本机 Node 全套覆盖五层：TypeScript 单元、黑盒一致性、差分等价、稳定性、端到端集成。
- **Probe C5：**独立 ESP-IDF 6.1.1 组件工程，包含 TLS RPC、可配置 GPIO 总线、CMSIS-DAP、签名双槽 OTA、目标 MCU UART/SPI OTA 转发和 STA 切频协调；详细范围与验证状态见 [C5 协议](firmware/probe-c5/docs/protocol.md) 和 [验收记录](firmware/probe-c5/docs/validation.md)。
- **硬件限制：**Windows 热点仍未提供固件要求的 HE20，纯 C5 直连与双端切频仍待验收。STM32F405 已完成部分 SWD/DAP、寄存器、硬件断点、DWT 观察点和 SRAM 验收；完整 GDB 工作流、目标 Flash 写入、其他总线、目标 bootloader 的 OTA 安装/续传/掉电回滚、板级电气和有效带宽，以及 USB/IP 的 VHCI 驱动枚举仍待验证。
- **待完成：**连接有可恢复固件和明确接线的授权目标 MCU，完成真实调试与目标 OTA 恢复验收；分别验证原生 USB DAP 的实体目标操作和 USB/IP 系统枚举。正式 Gateway 语言的最终锁定（等价实验数据已产出，方向倾向 Rust，但待调试后端接入路径验证）。不要用主机模拟、DAP INFO 或 C5 OTA 验证/取消替代这些结果。

## 目录

```text
apps/gateway/       仅监听本机回环的 API、C5 设备管理与调试适配（TypeScript 参考实现）
apps/console/       本地浏览器控制台（TypeScript 源，编译到 build/console/）
apps/cli/           命令行客户端（health/devices/register/acquire/exchange/watch/selftest）
apps/simulator/     独立模拟探针客户端
gateway-go/         Go 等价 Gateway（ADR 0001 实验，仅标准库）
gateway-rs/         Rust 等价 Gateway（ADR 0001 实验，仅 std）
bench/              实现无关的负载与等价对比基准
contracts/          Gateway/C5 跨工程契约、一致性规范和测试向量
firmware/           ESP-IDF 固件、工具、测试与协议文档（probe-c5、bridge-p4）
docs/               架构、决策、验收记录、研究证据、任务看板和路线图
test/               Gateway、控制台、模拟器、适配器与黑盒契约测试
```

## 对任意实现跑测试

一致性/差分/稳定性套件都是黑盒的，可指向任意实现：

```bash
npm run check                                    # TypeScript 参考实现全套（含黑盒契约套件）
node apps/gateway/server.ts &                    # 或启动 gateway-go / gateway-rs 的二进制
TETHERBENCH_TARGET_URL=http://127.0.0.1:4175 node --test test/conformance.test.mjs
node bench/compare.mjs                           # ADR 0001 等价对比（构建/内存/延迟/吞吐）
```

指向 Go/Rust 二进制前先构建控制台（`npm run build:web`）：三个实现都从
`build/console/` 提供 `.js`，缺产物会让静态文件断言失败。
Go/Rust 二进制运行时还会从仓库中读取 `VERSION`、`apps/console/` 和
`build/console/`；它们只覆盖共享模拟 API，不提供 C5/P4 设备管理路由。二进制是仓库内的
等价性实验产物，单独复制不能构成完整发行包。

参见[总体架构](docs/architecture/overview.md)、[一致性契约](contracts/gateway-conformance.md)、[任务看板](docs/TASK_BOARD.md)、[端口分配约定](docs/ports.md)、[本机开发环境](docs/development/environment.md)、[上游研究](docs/upstream/research.md)和[路线图](docs/roadmap.md)。
