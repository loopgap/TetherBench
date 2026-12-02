# TetherBench

TetherBench 是面向嵌入式调试探针的本地优先工作台。规划中的系统由电脑端 Gateway、可独立构建的无线探针、成熟调试工具和浏览器控制台组成；项目不重新实现 OpenOCD、pyOCD、probe-rs 或厂商烧录器。

**版本：**`0.0.1-alpha`（唯一来源为 `VERSION`）
**当前状态：**本机软件原型，尚未支持任何真实探针或目标板。

## 运行原型

需要 Node.js 24 或更新版本，无需安装 npm 依赖。

```powershell
npm run check
npm run dev
```

打开 `http://127.0.0.1:4173`。另开终端运行 `npm run simulate` 注册模拟探针。控制台可查看能力、申请独占调试会话、交换模拟数据并释放会话。按 Ctrl+C 停止模拟探针。

也可以不用浏览器，改用命令行客户端：

```powershell
npm run cli -- selftest                        # 32 步契约自检，可指向任意实现（--url）
npm run cli -- devices                         # 列出探针
npm run cli -- register --id probe-1 --name "Lab probe" --capability cmsis-dap --capability uart
npm run cli -- acquire --id probe-1            # 申请独占会话，打印会话 ID
npm run cli -- exchange --session <id> --data "hello"
npm run cli -- release --session <id>
npm run cli -- watch                           # 实时打印设备/会话变化
```

`npm run cli -- --help` 列出全部命令与退出码。CLI 拒绝非回环地址，除非显式设置 `TETHERBENCH_ALLOW_REMOTE=1`（此时会警告该 API 无认证）。

原型状态仅保存在内存中，并且只监听本机回环地址。它没有设备认证能力；此 JSON API 不是探针固件协议。

## 架构状态

- **已实现原型：**本机 HTTP API（Node 参考实现）、浏览器控制台、CLI 客户端、独立模拟探针进程（多探针与故障注入）、有界请求体、会话所有权、断线清理及五层测试（单元、黑盒一致性、差分等价、稳定性、端到端集成）。
- **等价实现：**Go 版（`gateway-go/`）与 Rust 版（`gateway-rs/`）Gateway 均零第三方依赖，都通过全部等价性门禁（一致性、差分、稳定性、CLI 自检）。三者用于 ADR 0001 的生产语言等价实验，基准工具在 `bench/`，实测数据见 [ADR 0001](docs/adr/0001-gateway-runtime.md)。
- **已配置但未构建：**最小 C/C++ 混合 ESP-IDF Probe C5 工程；检查时本机没有 ESP-IDF。
- **待决事项：**正式 Gateway 语言的最终锁定（等价实验数据已产出，方向倾向 Rust，但待调试后端接入路径验证）、探针传输与分帧、设备认证、调试后端、板级引脚和 OTA 启动链，以及 GUI 框架。
- **不作出的声明：**USB High-Speed、Wi-Fi 吞吐、SWD/JTAG、烧录、OTA、硬件恢复或任何实体设备支持。

## 目录

```text
apps/gateway/       仅监听本机回环的 API 原型（Node 参考实现）
apps/console/       本地浏览器控制台
apps/cli/           命令行客户端（health/devices/register/acquire/exchange/watch/selftest）
apps/simulator/     独立模拟探针客户端（多探针、故障注入、有界时长）
gateway-go/         Go 等价 Gateway（ADR 0001 实验，仅标准库）
gateway-rs/         Rust 等价 Gateway（ADR 0001 实验，仅 std）
bench/              实现无关的负载与等价对比基准
contracts/          API 契约、一致性规范和测试向量
firmware/probe-c5/  ESP-IDF C/C++ 最小工程配置
docs/               架构、决策、研究证据、任务看板和路线图
test/               一致性、差分、稳定性、集成与生命周期测试
scripts/            仓库级检查工具（check-syntax：npm run check 的语法门禁）
```

## 对任意实现跑测试

一致性/差分/稳定性套件都是黑盒的，可指向任意实现：

```bash
npm run check                                    # Node 参考实现全套
node apps/gateway/server.mjs &                   # 或启动 gateway-go / gateway-rs 的二进制
TETHERBENCH_TARGET_URL=http://127.0.0.1:4175 node --test test/conformance.test.mjs
node bench/compare.mjs                           # ADR 0001 等价对比（构建/内存/延迟/吞吐）
```

参见[总体架构](docs/architecture/overview.md)、[一致性契约](contracts/gateway-conformance.md)、[任务看板](docs/TASK_BOARD.md)、[端口分配约定](docs/ports.md)、[本机开发环境](docs/development/environment.md)、[上游研究](docs/upstream/research.md)和[路线图](docs/roadmap.md)。
