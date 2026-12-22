# 开发环境

本文件记录**运行本项目需要什么**，以及带日期的硬件在环（HIL）历史证据。它不记录
"某台机器当前装了哪些版本、缺哪些包"——那是每个 clone 各自解决的本机状态，写进仓库
只会随时间腐坏并误导他人。需要确认本机现状时，直接跑对应的检查命令，不要据此文件推断。

## 主机侧检查（无需硬件）

跑 `npm run check` 与各黑盒套件只需要：

- **Node.js 24.24.0+**（`package.json` 的 `engines` 约束；Node 24 以类型擦除直接运行 `.ts`，
  Gateway 本身无构建步），`npm ci` 装锁定的 `typescript` 与 `serialport`。
- 控制台静态文件是构建产物：先 `npm run build:web` 生成 `build/console/`，否则三个
  Gateway 的静态文件断言会失败。

等价实现各自需要其工具链，仅在改对应实现时装：

- `gateway-go/`：Go（版本见 `gateway-go/go.mod`，仅标准库，无第三方依赖）。
- `gateway-rs/`：Rust stable + clippy + rustfmt（仅 std，无 crates.io 依赖）。

固件主机侧 Python 检查（CI 的 `firmware` 作业）用仓库固定的 `cryptography`、`pyocd`
版本，见 `.github/workflows/ci.yml`；这些是 CI 安装的，不要求开发者本机预装。

### 测试与基准的环境变量速查

| 变量 | 消费者 | 作用（默认值） |
|---|---|---|
| `TETHERBENCH_PORT` | 三个 Gateway | 监听端口（Node 4173 / Rust 4174 / Go 4175） |
| `TETHERBENCH_TARGET_URL` | conformance/stability、CLI、bench | 指向外部实现的基址；不设则用 Node 参考 |
| `TETHERBENCH_DIFF_COMMAND` / `TETHERBENCH_DIFF_ARGS` | differential | 被测实现的启动命令与参数（参数按空格切分） |
| `TETHERBENCH_DIFF_PORT` | differential | 被测实现端口（默认 4176，见 [`../ports.md`](../ports.md)） |
| `TETHERBENCH_INTEGRATION=1` | integration | 不设则整个端到端套件跳过 |
| `TETHERBENCH_INTEGRATION_PORT` / `_TARGET` | integration | 集成端口（默认 18900）；外部实现启动命令，如 Go/Rust 二进制 |
| `TETHERBENCH_SOAK=high` | stability | 加深负载档（worker 24→60，轮 5→12） |
| `TETHERBENCH_CONCURRENCY` | stability、workload | 并发池宽度（默认 32） |
| `TETHERBENCH_URL` / `_DEVICE_ID` / `_DURATION_MS` | simulator | 探针连接的 Gateway、设备 id、自停毫秒（0 表示禁用，正值最大为 2,147,483,647） |
| `TETHERBENCH_C5_CONFIG` | Gateway | C5 设备列表 JSON 路径（默认 `firmware/probe-c5/.local/gateway.json`） |
| `TETHERBENCH_DEBUG=1` | CLI selftest | 非预期失败时把堆栈打到 stderr |
| `TETHERBENCH_BENCH_OUT` | bench/compare | 结果 JSON 输出路径（默认 `bench/results/latest.json`，不入库） |
| `TETHERBENCH_LABEL` | bench/workload | 结果里标识被测实现（compare.mjs 内部自动设置） |
| `TETHERBENCH_REPEATS` / `_IDLE_SAMPLE_MS` | bench | 重复次数与空闲采样窗，见 [`../adr/0001-gateway-runtime.md`](../adr/0001-gateway-runtime.md) |
| `TETHERBENCH_STATIC_ROUNDS` / `TETHERBENCH_STATIC_REQUESTS_PER_ASSET` / `TETHERBENCH_STATIC_CONCURRENCY` | `bench/static-assets.mjs` | 缓存与直读的配对负载轮数（默认 6）、每资源请求数（默认 2,000）与并发宽度（默认 32），见 [ADR 0013](../adr/0013-node-static-asset-cache.md) |
| `TETHERBENCH_ALLOW_REMOTE=1` | CLI | 放行非回环目标（默认拒绝并提示该 API 无认证，见 [`../../SECURITY.md`](../../SECURITY.md)） |

## 固件构建（Probe C5 / Bridge P4）

`firmware/*/tools/build.ps1` **不写死任何安装路径**：默认值取自 ESP-IDF 自己的环境
变量（`IDF_PATH` / `IDF_TOOLS_PATH` / `IDF_PYTHON_ENV_PATH`，先激活 IDF 即可），也可显式传
`-IdfPath` / `-ToolsPath` / `-PythonEnv`。`-ToolsPath` 必须指向 `IDF_TOOLS_PATH` 根目录
（其下包含 `tools/`），不要传入 `tools/` 子目录。未指定且环境里没有可用 IDF 时脚本会明确报错，
不猜路径。安装在哪台机器的哪个盘、哪个版本，属本机状态，不由仓库规定。

构建 C5 需要一个支持 `esp32c5` 的 ESP-IDF（P4 需要 `esp32p4`）。`components/soc/esp32c5`
存在不等于工具链已装好——按 Espressif 官方说明确认目标与对应工具链后再构建，并如实记录
构建结果；没有受支持的环境就报告未构建，不据主机模拟宣称硬件能力。

C5 还需要先运行 [provision.py](../../firmware/probe-c5/tools/provision.py)，生成本机
`firmware/probe-c5/.local/device_config.h`。[构建脚本](../../firmware/probe-c5/tools/build.ps1)
会拒绝缺少该文件的情况。ESP-IDF 构建同时检查
[board_profile.h](../../firmware/probe-c5/main/board_profile.h) 中的完整静态板级 profile。当前
`PROBE_BOARD_IDENTIFIED=0`，默认构建会在这一编译门禁停止。已确认的 WT9932C5-TINY
板型与运行时 F405 SWD 接线尚未补齐全部静态字段，未验证引脚继续保持 `PROBE_PIN_UNSET`。
板级保护门禁的历史依据见 [2026-12-14 C5 默认构建与板卡保护记录](../../firmware/probe-c5/docs/validation.md#2026-12-14-c5-默认构建与板卡保护)；本机当前源复验见该文档的 2026-12-22 记录。

## 硬件在环记录（历史证据，带日期）

以下为已完成的实机验收记录，按发生日期保留。它们证明"当时在某套硬件上发生了什么"，
**不**代表任何当前环境可复现——设备身份、串口号、ESP-IDF 版本都是那次的本机状态。
权威验收细节见 [C5 验收记录](../../firmware/probe-c5/docs/validation.md) 与
[P4 验收记录](../../firmware/bridge-p4/docs/validation.md)。

### 2026-11-29 C5/P4 链路验收

设备身份通过芯片、固件 INFO 和角色核对：COM7 为 AP C5 `c5-d0cf13e78a98`，COM8 为
STA C5 `c5-cc68c72daab4`，COM9 为 P4 编程口（MAC `80:f1:b2:d7:2b:b4`），COM10 为同板业务
CDC。Windows Hub IOCTL 报告 COM10 实际为 High-Speed（480 Mbit/s），不代表有效负载带宽。
`Win32_SerialPort` 会漏报当时的 CH343 COM7；用 pyserial 枚举并结合 present PnP 状态，
不能据一种空枚举判定拔线。pyOCD 0.46.1 在 C5 本地隔离环境中经真实 Gateway/P4/AP/STA
链路打开并读取 DAP INFO；未连接目标 MCU。详见各 `validation.md`。

### 2026-11-27 Probe C5 首次构建

当时的 ESP-IDF 构建通过，最新镜像 0x120950 字节；构建用的具体 ESP-IDF 安装路径属那次
的本机状态，不在此固化。详见 C5 [验收记录](../../firmware/probe-c5/docs/validation.md)。

## 约定

- SDK 与完整编译器装在仓库外。仓库只记录工程配置、必要版本约束和构建命令；**不提交**
  用户 SDK 路径、设备配置、SDK 缓存、工具链归档，也不把本机当前工具版本当作项目事实。
- Gateway 语言选型仍未锁定：等价实验数据见 [ADR 0001](../adr/0001-gateway-runtime.md)
  与 [`../TASK_BOARD.md`](../TASK_BOARD.md)。只有同负载测量证明存在主机性能瓶颈时才启动
  新的语言对照实验；不预装候选工具链或全局切换环境。

### 本机便携工具链的激活方式

本机可用的便携运行时存放于被 Git 忽略的 `build/toolchains/`。在 PowerShell 中点源
[`tools/activate-toolchains.ps1`](../../tools/activate-toolchains.ps1)，即可将脚本指定的运行时
加到当前会话的 `PATH`。脚本在改动会话环境前检查每个可执行文件的版本；工具缺失或版本不符
时会报错退出。它把 Go、Cargo/Rustup 数据目录、npm 与 Python 缓存定向到工作区 `build/`，不修改
用户或系统环境变量。脚本优先使用便携 Python 的 `Scripts` 目录。可用 `pip --version` 和
`python -m pip --version` 比对安装路径。便携环境缺少 `pip.exe` 时，请用 `python -m pip`，
避免调用系统 Python 的 pip。`rustc` 与 `cargo` 指向工作区固定版本；`rustup.exe` 仍使用用户级
命令，脚本不安装或更新 Rust toolchain。

脚本将 npm 12.2.3 放在 Node 前面的 `PATH` 中，让嵌套 `npm run` 也解析到该版本。仓库的
`allowScripts` 只批准锁定版本 `@serialport/bindings-cpp@13.0.0` 的安装脚本。干净安装使用
`npm ci --strict-allow-scripts`，让任何新增或未批准的依赖安装脚本都以错误结束。升级该依赖时，
应先复核脚本来源，再同步更新精确版本许可。

此入口依赖本机已有的便携目录，不会下载或安装工具链，也不表示其他克隆具有这些目录。
固件构建应使用独立的 PowerShell 会话，不要在点源此工作区脚本后再运行 ESP-IDF 的
`export.ps1`：工作区脚本会把自己的 Python 放到 `PATH` 前部，而 ESP-IDF 在启动时用当前
`python` 选择 SDK 虚拟环境。请在未激活工作区工具链的新会话中激活 ESP-IDF，或在固件
`build.ps1` 中显式传入 `-IdfPath`、`-ToolsPath` 和 `-PythonEnv`。网关开发和固件构建需要
同时进行时，分别使用两个 PowerShell 会话。
