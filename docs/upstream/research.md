# 上游项目与版本研究

上游工具链版本于 **2026-12-15** 按官方发布页和 npm registry 核对。版本信息只表示当日的官方版本，不等于项目兼容性实测。固件构建必须保留 ESP-IDF 指定的配套工具版本；不能按数字大小单独替换 SDK 内的 Python、CMake、Ninja 或交叉编译器。

## 工具链快照

| 项目 | 官方稳定版本（2026-12-15） | 项目使用与迁移决定 |
|---|---|---|
| Node.js | v26.15.0 LTS；v24.24.0 是当前 v24 LTS | `package.json` 要求 Node 24.24.0+，CI 主 Node 检查固定验证最低版本 24.24.0。2026-12-15 工具链快照中的 Node 24.24.0 与 26.15.0 使用 npm 12.2.3 各通过 `npm run check` 610/610；后续工作区结果见[前后端续检](../TASK_BOARD.md#前后端续检与修复验收) |
| npm | 12.2.3（latest） | 工作区隔离安装的 npm CLI。干净锁文件安装和项目检查结果记录于 2026-12-15 任务看板 |
| `@types/node` | 24.19.5（Node 24 类型线最新补丁） | `package.json` 保持 Node 24 类型目标，锁文件固定到 24.19.5 |
| Go | 1.27.5 | `gateway-go/go.mod` 要求 Go 1.27；便携 Go 1.27.5 已通过单测、vet、格式检查、构建、契约和差分检查 |
| Rust | 1.100.1 | `gateway-rs/` 使用 Rust stable 和标准库；CI 同时检查 rustfmt 与 clippy。隔离工具链迁移记录在 2026-12-14 任务看板 |
| Python | 3.15.3 | 工作区隔离运行时已安装 CI 固定依赖并通过 C5、P4 主机检查。ESP-IDF Python 属于 SDK 环境，不单独替换 |
| CMake | 4.5.1 | 独立安装已完成版本与归档校验，因没有项目消费者，于 2026-12-14 清理了安装目录并保留校验材料。[ESP-IDF 6.1.1 工具清单](https://github.com/espressif/esp-idf/blob/v6.1.1/tools/tools.json)指定 CMake 4.0.3，固件构建沿用 SDK 配套版本 |
| Ninja | 1.13.2 | [ESP-IDF 6.1.1 工具清单](https://github.com/espressif/esp-idf/blob/v6.1.1/tools/tools.json)指定 Ninja 1.12.1，固件构建沿用 SDK 配套版本 |
| ESP-IDF | 本项目以 v6.1.1 为基线 | 固件构建所需的本机环境见[开发环境记录](../development/environment.md)，仓库不固化机器安装路径 |

固件主机侧 Python 检查所用的 `cryptography`/`pyocd` 版本由 CI 固定（见 `.github/workflows/ci.yml`），不要求开发者本机预装。版本来源链接见下方。

## 增补（2026-11-27，历史记录）

`gh auth status` 已确认活动账号为 `loopgap`，但仓库写权限和分支保护当时未验证。同日完成 Probe C5 构建并烧录（见 [C5 验收记录](../../firmware/probe-c5/docs/validation.md)）。

## 复用候选

| 项目 | 复用价值 | 当前决定 |
|---|---|---|
| [CMSIS-DAP](https://github.com/ARM-software/CMSIS-DAP) | ARM 调试探针命令和固件实现；规范 Apache-2.0，8 组约 30 条命令，最小子集约 9–12 条 | 优先对齐协议；8 字节 TCP 帧已两次核实（见 ADR 0002）；具体代码移植需评估许可证及 C5 时序 |
| [OpenOCD](https://github.com/openocd-org/openocd) | 多架构调试后端；GPL-2.0-or-later；上游最后正式 tag v0.12.0（2023-01），滚动 latest 仅 32 位 Windows 预编译 | 首要互操作候选；TCP 后端源码 `cmsis_dap_tcp.c:5` 注明不支持 UART/SWO（2026-12-03 复核仍成立）；C5 支持只在乐鑫分支 `espressif/openocd-esp32`（上游无 esp32c5.cfg）；子进程接入对 Rust/Go 等价、均 std-only；FFI 因 GPL 传染 + 上游无 libopenocd 安装产物而否决 |
| [pyOCD](https://github.com/pyocd/pyOCD) | Python 调试器；Apache-2.0；核心仅 ARM CoreSight（无 RISC-V/Xtensa）；Remote Probe 走 JSON-over-TCP（端口 5555） | **架构上排除 C5**（target_support 中 esp32/xtensa 零命中）；分发需整个 Python 运行时 + ~18 依赖，成本最高；不作为主路径。固件主机检查所用版本由 CI 固定（`cryptography==48.0.1 pyocd==0.46.1`） |
| [probe-rs](https://github.com/probe-rs/probe-rs) | Rust 调试/烧录库；MIT OR Apache-2.0；v0.32.0（2026-07-22），极活跃（2026-11 合并 181 PR）；纯 Rust USB（nusb 0.2.8，无 libusb/C）；全平台预编译 | 候选后端，同时是 Rust Gateway 生态参考；**网络接入已在源码级核实**：`cmsisdap/tcp.rs` 原生实现与 ADR 0002 同一 8 字节帧格式，另有 `probe-rs serve` RPC 与 XVC over TCP；`esp32c5.yaml` + `sequences/esp32c5.rs` 在树（上游声称支持，**硬件未验证**） |
| [ESP-IDF](https://github.com/espressif/esp-idf) | C5/P4 官方 SDK 与构建系统 | 固件原生构建体系。Probe C5 以 v6.1.1 为基线，已完成过实机构建与烧录；构建所需的本机 ESP-IDF 环境见 [环境记录](../development/environment.md)，仓库不固化安装路径或版本 |
| [ESP-Hosted](https://github.com/espressif/esp-hosted) | P4/C5 协处理器链路 | 只在实际芯片组合和稳定版本构建验证后采用 |
| [TinyUSB](https://github.com/hathach/tinyusb) | USB Device / CDC 等成熟实现 | 评估 P4 实际 USB PHY、控制器及 ESP-IDF 集成后再决定 |
| [MCUmgr](https://github.com/apache/mynewt-mcumgr) | 管理及固件升级协议候选 | 与 CBOR/有限帧和安全模型一起比较；当前未采用 |
| [espflash](https://github.com/esp-rs/espflash) | Rust 写的 ESP 烧录工具/库；Apache-2.0 或 MIT；v4.7.0（活跃至 2026-12-01） | C5 固件烧录（OTA 生命周期）的候选；与 probe-rs 同为 esp-rs 生态；硬件未验证 |
| [esp-usb-bridge](https://github.com/espressif/esp-usb-bridge) | 乐鑫官方：用 ESP 芯片做 USB 桥（CMSIS-DAP/CDC）的固件参考；Apache-2.0；v1.2.1（活跃至 2026-11-09） | P4/C5 探针固件的参考实现（把探针变成 CMSIS-DAP 设备）；与 `firmware/probe-c5/` 的 mgmt_link/debug_port 接缝相关；硬件未验证 |

## 需要的实验证据

**Gateway 语言等价实验（2026-12-02 已完成）**：Rust/Go 等价的设备注册、单设备独占会话、断线释放 HTTP 服务原型均已实现，通过五层等价门禁（一致性/差分/稳定性/集成/CLI 自检），各运行三次比较冷/热构建、发布大小、空闲内存、空闲 CPU 与请求延迟。数据与解读见 [ADR 0001](../adr/0001-gateway-runtime.md)。结论：延迟/吞吐差异落在测量漂移内不可用于选型，倾向 Rust 仅依据内存与产物体积两项确定性差异；最终锁定仍待调试后端接入路径验证。模拟器不是实体吞吐测试。空闲 CPU 已测：三者均为 0%（Go/Node 用阻塞 accept）。Rust 首轮曾测得 1.1–2.5%，根因是 accept 循环用 1ms sleep 轮询而非阻塞——属实现缺陷而非语言固有成本，**已修复**（改为阻塞 accept + 独立唤醒线程），复测 0.000%，见 [ADR 0001](../adr/0001-gateway-runtime.md) 的 † 脚注。

**调试后端生态集成成本研究（2026-12-03 桌面研究，已核实）**：ADR 0001 把"生态集成成本"列为**高于**内存/体积的最高权重判据，但该项此前完全空白。本轮用 GitHub API（账号 loopgap 已认证）+ raw 源码直读做了桌面研究，**未接触任何硬件**；下列每条事实均由协调者用 `gh api` 独立复核（见每条标注）。

Go 侧原生调试库的核查结果（这是 Rust vs Go 集成成本对比的关键）：

| 项目 | 状态（2026-12-03 核实） | 结论 |
|---|---|---|
| [goocd/goocd](https://github.com/goocd/goocd) | 2 stars，最后推送 2023-07-21，README 自述"initial work" | 事实死亡，不可用 |
| [kvth/swd-to-go](https://github.com/kvth/swd-to-go) | 0 stars，创建 2026-09-13，最后推送 2026-10-08，单人项目；USB 层依赖 CGo（cesanta/hid） | 过新过弱，不采用；但证明纯 Go 可实现同一 TCP framing |
| [google/gousb](https://github.com/google/gousb) | Apache-2.0，937 stars，活跃；**但是 libusb 的 CGo 绑定**（仓库含 `transfer.c`/`usb.c`/`libusb.go`） | Go 最健康的 USB 选项，但需 CGo + 系统 libusb |
| [karalabe/hid](https://github.com/karalabe/hid) | **已 archived**（2026-03-15）；CGo 打包 hidapi+libusb；Linux 上 LGPL-2.1 | archived，不用 |
| 纯 Go USB 栈 | 搜索仅见 0-star 项目；Go std 无 USB、无 libusb 等价物 | **不存在生产级纯 Go USB 栈** |

**结论（按 ADR 0001 权重）**：证据**不支持推翻、反而强化**"倾向 Rust"。推理链——OpenOCD 子进程方案对 Rust/Go 等价（都 std-only、都靠分发外部二进制），但 probe-rs 给了 Rust 一条 Go 根本不存在的更低成本原生路径（现成 CMSIS-DAP TCP 客户端 + C5 target 文件 + 纯 Rust USB + 全平台预编译 + 许可证兼容）；Go 的原生替代全部不可用或需付出 CGo+libusb 的结构性代价（破坏交叉编译与静态构建，违背 std-only 更远）。故"生态集成成本"这一最高权重项排序为 **Rust ≤ Go**，不满足 ADR 0001 设定的推翻条件。

**关键中间发现**：CMSIS-DAP TCP 帧协议层**无需硬件即可验证**——用一台机器跑 OpenOCD TCP 客户端或 probe-rs `tcp://cmsis-dap@host:port` 连一个软件模拟的 TCP DAP 服务端，即可验证帧协议。这是 ADR 0001 原门槛表述里没有的、可立即推进的步骤（数据面本身仍待 ADR 0002 定）。

**仍被硬件阻塞、本研究不可假装确认的**：(1) probe-rs 对 ESP32-C5 的全部支持均为上游声称，无硬件验证；(2) CMSIS-DAP TCP 链路真实吞吐/延迟/断线（Wi-Fi 上 150ms 最小超时是否足够）；(3) OpenOCD TCP 后端与 C5 固件实际互操作；(4) USB 探针驱动与权限实况（WinUSB 绑定、udev 规则）。AGENTS.md 禁止据模拟器/桌面研究宣称硬件能力，故以上一律标"未验证"。

**若最终走 probe-rs**：按 AGENTS.md，为 std-only 的 `gateway-rs/` 破例引入依赖需单独 ADR（建议编号 0004：调试后端接入路径），把上述推理与未验证清单写入。

**前端选型实验（截至 2026-12-03 未开始）**：应先用同一个真实设备列表/会话页面比较依赖、增量构建、类型检查和渲染成本，之前不引入完整组件集。当前 `apps/console/` 使用 TypeScript 源码，`npm run build:web` 生成浏览器 JavaScript；尚未与任何前端框架做过对照实验，故前端选型保持未验证。

## 官方版本来源

- [Go 官方发布历史](https://go.dev/doc/devel/release)
- [Rust 官方发布公告](https://blog.rust-lang.org/releases/)
- [Node.js 官方版本支持表](https://nodejs.org/en/about/previous-releases)
- [Node.js 官方下载页](https://nodejs.org/en/download/)
- [Node.js v26.15.0 版本档案与校验文件](https://nodejs.org/dist/v26.15.0/)
- [Node.js v24.24.0 版本档案与校验文件](https://nodejs.org/dist/v24.24.0/)
- [npm 12.2.3 发布包](https://www.npmjs.com/package/npm/v/12.2.3)
- [npm 12 install-scripts 安全文档](https://docs.npmjs.com/cli/v12/commands/npm-install-scripts)
- [@types/node 24.19.5 发布包](https://www.npmjs.com/package/@types/node/v/24.19.5)
- [Python 3.15.3 官方发布页](https://www.python.org/downloads/release/python-3153/)
- [CMake 官方下载页](https://cmake.org/download/)
- [Ninja 官方发布页](https://github.com/ninja-build/ninja/releases)
- [ESP-IDF ESP32-C5 v6.1.1 文档](https://docs.espressif.com/projects/esp-idf/en/v6.1.1/esp32c5/index.html)
- [OpenOCD CMSIS-DAP TCP 后端源码及报文定义](https://openocd.org/doc/doxygen/html/cmsis__dap__tcp_8c_source.html)
- [actions/checkout v7.0.1 发布](https://github.com/actions/checkout/releases/tag/v7.0.1)
- [actions/setup-node v7.1.0 发布](https://github.com/actions/setup-node/releases/tag/v7.1.0)

调试后端生态研究（2026-12-03，均经 `gh api` 复核）：

- [probe-rs v0.32.0 发布](https://github.com/probe-rs/probe-rs/releases/tag/v0.32.0)（MIT OR Apache-2.0，2026-07-22）
- [probe-rs `probe-rs-espressif/targets/esp32c5.yaml`](https://github.com/probe-rs/probe-rs/tree/master/probe-rs-espressif/targets)（C5 target 在树，硬件未验证）
- [probe-rs `cmsisdap/tcp.rs`](https://github.com/probe-rs/probe-rs/blob/master/probe-rs/src/probe/cmsisdap/tcp.rs)（原生 OpenOCD TCP framing 客户端）
- [nusb（纯 Rust USB，probe-rs 的 USB 栈）](https://github.com/kevinmehall/nusb)
- [espressif/openocd-esp32 发布](https://github.com/espressif/openocd-esp32/releases)（C5 支持所在分支，全平台预编译）
- [google/gousb](https://github.com/google/gousb)（Apache-2.0，CGo/libusb 绑定）
- [kvth/swd-to-go](https://github.com/kvth/swd-to-go)、[goocd/goocd](https://github.com/goocd/goocd)、[karalabe/hid](https://github.com/karalabe/hid)（Go 侧替代，均不可用，见上表）
- [ARM CMSIS-DAP 规范](https://github.com/ARM-software/CMSIS-DAP)（Apache-2.0）
- [pyOCD remote probe protocol](https://github.com/pyocd/pyOCD)（Apache-2.0，仅 ARM）

## Node 静态资源缓存依据（2026-12-14）

已核对 Node.js v24.15.0 官方 [`fs`](https://nodejs.org/download/release/v24.15.0/docs/api/fs.html) 与 [`http`](https://nodejs.org/download/release/v24.15.0/docs/api/http.html) 文档。异步 callback 和 Promise 文件系统 API（`FSWatcher` 除外）使用 libuv 线程池；`fs.readFile()` 会把整个文件读入内存。`stat(..., { bigint: true })` 才提供纳秒字段，时间精度仍取决于平台。HTTP 响应可直接写入 Buffer。

这支持缓存固定的小型静态资源以减少重复文件读取和 Buffer 分配，但缓存命中仍执行 `stat`。文档不证明本地吞吐收益，性能结论以 [ADR 0013](../adr/0013-node-static-asset-cache.md) 中本机配对测量为准。
