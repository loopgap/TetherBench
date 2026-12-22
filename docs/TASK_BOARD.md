# 任务看板 — 产品成熟度闭环

本看板按可复核的软件与硬件证据记录项目状态；尚未验证的能力继续标为待验收。
多代理按文件分工研究、实现和审查，协调者负责整合与验收。

## 多代理协同约定

- 实现代理按互不重叠的文件域认领改动；共享契约、CI 和任务看板由协调者统一整合。
- 只读审查代理报告具体文件、触发条件和验证状态；协调者复核后处理发现项。
- 并行执行互相独立的工作；全量检查在整合后集中运行，专项检查由负责代理执行。
- 代理交付列出改动、运行命令和未验证限制；本地并发端口沿用 [`docs/ports.md`](../docs/ports.md)。

## 前后端续检与修复验收

本节记录当前工作区的续检结果；软件与文档检查于 2026-12-22 复验。硬件记录保留各自的实际检查日期与范围。

| 检查 | 结果 | 范围与限制 |
|---|---|---|
| Node 全套 | 2026-12-22 在当前工作区以 Node **24.24.0**、npm **12.2.3** 运行 `npm run check`：**658/658**；设置 `TETHERBENCH_INTEGRATION=1` 后运行 `npm run test:integration`：**5/5** | `npm run check` 包含类型检查、Web 构建、单元、契约、差分和稳定性测试；端到端集成单独启用；未重跑 Node 26 |
| 控制台刷新竞态 | 当前新增回归 **7/7**，已纳入 Node 全套 | Gateway 切换后，延迟的模拟器健康、P4 状态和端口请求不得覆盖新 Gateway；此前会话和探针刷新回归仍保留 |
| CLI 与模拟器 | CLI **42/42**、模拟器 **9/9**；CLI selftest 对 Node、Go、Rust 均 **31/31**（2026-12-22） | CLI 使用 UUID 隔离本次设备；仅在成功取得匹配会话后注销，删除后用只读设备列表检查，避免误删已有设备或竞争客户端会话 |
| Go Gateway | 2026-12-22，Go **1.27.5** / Windows amd64：单测、race、vet、gofmt、构建通过；conformance **50/50**、differential **21/21** | 新构建二进制的本机黑盒结果；远端 Linux CI 未运行 |
| Rust Gateway | 2026-12-22，Rust **1.100.1** / Windows amd64：离线单测 **20/20**、fmt、clippy（`-D warnings`）、release build 通过；conformance **50/50**、differential **21/21** | 新构建二进制的本机黑盒结果；契约裁决见 ADR 0010；远端 CI 未运行 |
| Gateway 响应安全头 | 2026-12-21，Node、Go、Rust 的一致性测试检查 API 成功、404 和静态响应的五项安全头；差分检查比较 `no-store` 与 CORP；Rust 套接字测试还检查普通、静态及 421 响应各只有一份头 | 仅对进入应用处理器的响应要求这五项头；解析器分派前生成的帧错误由帧规则约束，不继承应用层头要求 |
| 集成闭环 | Node **2026-12-22** **5/5**；Go **2026-12-21** **5/5**；Rust 最近于 **2026-12-17** 实测 **5/5** | 本轮 Node 集成端口已释放；Go/Rust 集成结果是各自历史实测 |
| 浏览器 | 2026-12-16 Codex 内置浏览器复验：**1280×900** 桌面代表页面、**390×844** 移动五个主导航、模拟器注册/获取会话/中文回显/释放、跳过导航的可见键盘焦点均通过；测量页面无横向溢出 | 空 C5 配置、本机回环服务；P4 仅验证未连接、链路未验证及连接按钮禁用。未连接实体 P4/C5，未验收真实文件上传；临时视口已恢复 |
| C5 双机硬件复核 | 2026-12-22，COM7/AP 与 COM8/STA 被动同步采集 60 秒；AP 与 STA 日志各 **0 B**，缺少 AP 802.11ax/20 MHz 关联行，结果未判定 | 该次结果不证明无线链路失败或通过。2026-12-17 的历史配对采集曾通过 HE20、信道 6/20 MHz、STA `192.168.4.2`，仅证明当时 AP/STA Wi-Fi 链路；TLS INFO/RPC、Gateway 会话和 DAP/目标操作仍未验收 |
| Gateway/C5 应用链路续验 | 2026-12-22 阻塞在 P4 CDC 前置：三条已枚举 COM 就是三块板（COM7/AP C5、COM8/STA C5、COM9/P4 Serial/JTAG）；刷写后仍没有同一 P4 可能额外枚举的 `303A:4001` 应用端点；刷前后三端口的被动串口采集均为 **0 B** | `303A:4001` 不代表第四块板，只是 P4 业务 CDC 逻辑接口。之后只读打开 COM9 返回 `PermissionError(13)`，占用者未查明；未发送数据或改驱动。未发送 P4 PING、C5 TLS RPC 或 Gateway 路由请求；未变更 Wi-Fi、租约或 GPIO。更早 P4/C5 结果仅作历史证据 |
| ESP-IDF 6.1.1 本机复验 | 2026-12-22：IDF `v6.1.1`、Python **3.14.11**；P4 正式 `tools/build.ps1` 退出 **0**（Ninja 增量检查，应用为 **274,112 B**）；C5 构建到达默认 profile 门禁；随后隔离目录 P4 全量构建尝试在 IDF 激活阶段以 WinError 623 退出 | P4 全量构建未进入 CMake，未重编源码；C5 在 `board_profile.h:42` 按设计拒绝不完整静态 profile，退出 **1**，未生成本轮 C5 镜像。GCC 文件存在但 Windows 无法启动；没有定位 DLL 根因，未改工具链 |
| P4 应用区重刷与读回 | 2026-12-22：COM9 确认为 ESP32-P4 v3.2；仅写入应用区 `0x10000` 的缓存镜像 **274,112 B**；写入校验和之后独立完整读回均与 SHA-256 `F0720F75A3657AA08737BE7E574A271953D51C788330AE0EDCA40AF410B73699` 匹配，读回后正常硬复位 | 未写 bootloader、分区表或 C5；缓存镜像不证明当前源码全量重建；读回复位后连续枚举仍无 `303A:4001`，COM9 被动日志 0 B，P4/C5 实机 HIL 仍未验收 |
| P4 无 HIL 验证 | 2026-12-22 当前 P4 IDF 增量构建通过；应用镜像 **274,112 B**、分区剩余 **83%**。随后只写 COM9 P4 应用区并通过哈希校验；本轮未重新编译源文件 | P4 应用 CDC 当日仍未枚举，实机 USB、SPI 与 P4/C5 链路仍未验收，详见 [P4 validation](../firmware/bridge-p4/docs/validation.md) |
| P4/C5 HIL 主机回归 | 2026-12-22：Gateway HIL 链路测试 **79/79**；C5 `test_core.py` 退出 0（含 **52** 项 Python 回归）；P4 Python 单测 **13/13** | 使用 mock、内存串流或主机替身；不替代当前三设备链路验收。C5 ESP-IDF 当前源构建到 profile 编译门禁后按设计拒绝 |
| 最低 Node 版本 | `engines.node >=24.24.0`，README、环境说明和 CI 主 Node 作业已同步 | 旧 24.15.0 拒绝合法 Content-Length 外层 HTAB；[实测记录](upstream/2026-12-14-node-http-ows.md) 保留版本对照，不修改全局运行时 |
| 文档与仓库检查 | 2026-12-22 `docs-check.mjs` 通过：**75** 个 Markdown 文件、**269** 个相对链接；当前工作区 `git diff --check` 通过 | `VERSION` 仍为唯一版本来源；本轮未重跑安全扫描脚本 |

Gateway 的契约、共享向量、一致性和差分用例已同步，裁决见 [ADR 0010](adr/0010-conformance-and-differential-testing.md)。Gateway 与前后端软件续检只使用本地回环服务；2026-12-22 P4 IDF 增量构建完成，随后仅刷写 P4 应用区，C5 当前源码按不完整静态板级 profile 门禁拒绝且未烧录。稍后的 P4 全量构建尝试再次遇到 WinError 623，停在 IDF 激活，根因未确定；C5 无线被动日志未判定，P4 应用 CDC 未枚举。模拟器与主机替身不证明真实探针链路可用，详见上表和两份固件验收记录。Node、Go 和 Rust 的临时 Gateway 与相关测试进程均已结束，已检查端口无监听。远端 CI 配置已更新，尚未在 GitHub Actions 执行。

2026-12-15 续检补充：Node 24/26 全套检查各 **631/631**；Go/Rust 专项、契约和差分检查已按表中日期重新运行。Gateway 集成与浏览器结果沿用表内较早验收记录；本次未重跑集成场景或浏览器验收。文档链接检查与工作区空白检查已在本次执行。CL+TE 及其与未知 `Expect`、不支持 `Content-Encoding` 的校验优先级已补充到契约、向量、原始套接字回归和 [ADR 0010](adr/0010-conformance-and-differential-testing.md)。控制台无线扫描解码拒绝非字符串、非法十六进制和奇数长度输入，生成 JavaScript 为 **98,295 B**，预算为 **98,304 B**；CLI 对非法 UTF-8 响应和轮询中的畸形超限响应保留数据错误退出码。

2026-12-16 续检补充：Node **24.24.0** / npm **12.2.3** 下 `npm run check` 通过 **647/647**，0 失败、跳过或取消。控制台为 Gateway 切换增加异步刷新代次校验，防止旧的模拟器健康、P4 状态和端口请求覆盖新连接状态；7 个延迟响应回归纳入全套。Web JavaScript **98,202 / 98,304 B**，控制台资源合计 **140,366 / 163,840 B**，gzip 参考 **40,943 / 40,960 B**。Go exchange 在完整读取请求体后重新确认会话有效，避免释放会话或删除设备期间的迟到请求继续执行；请求体等待期间不持有状态锁。该规则已同步契约、向量和 [ADR 0010](adr/0010-conformance-and-differential-testing.md)。Go **47/47**、Rust **47/47** conformance，双方 differential **20/20**；Rust 单测 **19/19**，Go 单测、`go vet`、gofmt、构建以及 Rust fmt、Clippy（`-D warnings`）和离线 release 构建通过。安全扫描脚本现覆盖未跟踪且未忽略文件，并在扫描工具异常时失败关闭、只输出命中文件路径；脚本四项检查 **4/4** 通过。C5 主机 Python **70/70** 和 7 个 C 自检通过，P4 主机 **11/11** 通过。文档检查覆盖 **75** 个 Markdown 文件及 **258** 个相对链接，`git diff --check` 通过。

前次控制台桌面与 390×844 移动视口的实际浏览器复验未完成：Computer Use 的 `node_repl` 在 Zen 窗口绑定和状态读取时连续返回 `unknown or expired continuation`，因此未能观察实际布局。全局 `h1, h2, h3, h4, p` 样式仍设置 `overflow-wrap: anywhere`；当时桌面/移动实际溢出、键盘焦点和 P4 运行态均未验收。浏览器前的功能与资源检查已通过。未运行完整 ESP-IDF 构建、未烧录、未操作真实硬件；主机测试不证明设备支持。

2026-12-16 内置浏览器续验：在 `127.0.0.1:18720` 启动空 C5 配置的 Gateway，完成上表浏览器范围。移动端设备、原型模拟器和配置页的文档宽度/可视宽度均为 **375/375 CSS px**，会话与操作记录页均为 **390/390 CSS px**；1280×900 桌面设备页为 **1265/1265 CSS px**。原型探针发送 `浏览器验收 ✓` 后显示 **19 字节**回显；释放后发送与释放按钮禁用，获取按钮恢复可用。跳过导航链接经键盘聚焦后显示轮廓，按 Enter 将焦点移到 `main-content` 并保留当前路由。页面日志未记录错误或警告。前端只读复核及定向回归 **103/103** 通过，未发现需新增修复的缺陷。Node 全套再次通过 **647/647**；Go/Rust 本轮各 **47/47** conformance、**20/20** differential，Go 单测、vet、构建及 Rust fmt、**19/19** 单测、Clippy、离线 release 构建均通过，专项日志保存在忽略目录 `build/backend-verify-20261216/`。未修改生产代码；浏览器临时标签已关闭，视口已恢复。本次仍不包含实体 P4/C5 运行、文件上传或固件验收。

2026-12-17 控制台 taste-skill 视觉收口：样式改用中性表面和单一 TetherBench 蓝色强调，增大运行状态、元数据和结果文字，主要操作使用纯色按钮；过时的渐变测试断言已同步更新。Node **24.24.0** / npm **12.2.3** 下 `npm run check` 通过 **647/647**。控制台资源为 JavaScript **98,202 / 98,304 B**、总资源 **139,945 / 163,840 B**、gzip 参考 **40,720 / 40,960 B**。内置浏览器在 **1280×900** 桌面，以及 **390×844**、**320×780** 两个移动视口检查五个主导航页，均无横向溢出；320px 模拟器输入框实际字号 **16px**、焦点轮廓 **3px**，导航触控项 **56×54 px**。页面日志无错误或警告，视口已恢复默认。本次检查的是本机模拟界面，不构成实体设备验收。

2026-12-17 前后端与运维收口：CLI 入口、四个生产模块和回归测试已迁为 TypeScript；`npm run typecheck`、CLI 定向回归 **38/38** 与最终 `npm run check` **647/647** 通过。`test/integration.test.mjs` 已改为启动 TS 入口，启用集成测试后 **5/5** 通过，端口 `18692` 已释放，日志保存在 `build/integration-acceptance-20261217.log`。C5 的 `test_core.py` 新增主机驱动替身测试，直接编译生产 `probe_core.c` 和 `probe_io.c`，覆盖配置回滚、UART 超时、SPI 清理、I2C 设备配对及无效指针；Python **54/54** 通过。P4 主机测试 **11/11** 通过。安全扫描 **4/4**、文档检查 **75** 个 Markdown 文件及 **261** 个相对链接、`git diff --check` 均通过；安全扫描命令固定空的 global excludes 路径，避免不可读用户 ignore 文件的 Git 警告污染结果。首次全量 Node 检查中 9 个原始 HTTP 用例未收到响应；单独 conformance **47/47** 和随后的全量 **647/647** 均通过，首次失败原因未能复现。此轮没有运行 ESP-IDF 固件构建或真实硬件验收。

2026-12-17 Go Gateway 独立复验：按环境脚本激活工作区 Go **1.27.5** 后，单测、`go test -race -count=1 ./...`、`go vet ./...`、`gofmt -l .` 检查与 `go build -trimpath` 全部通过。新构建二进制对当前 Node 参考实现通过 conformance **47/47**、differential **20/20**；将其作为端到端目标运行的集成测试 **5/5** 通过。服务与集成端口 `18475`、`18575`、`18674` 均已释放。忽略目录日志：`build/go-test-20261217.log`、`go-race-20261217.log`、`go-vet-20261217.log`、`go-build-20261217.log`、`gateway-go-conformance-20261217.log`、`gateway-go-differential-20261217.log`、`gateway-go-integration-20261217.log`。Go 代码本轮未改动；这是 Windows/amd64 本机验证，不代表远端 Linux CI 已运行。

2026-12-17 Rust Gateway 独立复验：按环境脚本激活工作区 Rust/Cargo **1.100.1** 后，`cargo fmt --all --check`、`cargo test --offline`（**19/19**）、`cargo clippy --offline --all-targets -- -D warnings` 与 `cargo build --offline --release` 全部通过。release 二进制对当前 Node 参考实现通过 conformance **47/47**、differential **20/20**，并作为集成目标通过 **5/5**。测试端口 `18474`、`18574`、`18675` 已释放；日志在 `build/rust-1.100.1-differential-20261217.log`、`build/rust-1.100.1-integration-20261217.log`，conformance 汇总由 runner 输出，服务器日志在 `build/rust-gateway-1.100.1-conformance-20261217.log`。Rust 文件本轮未修改；这是 Windows/amd64 本机验证，不代表远端 Linux CI 已运行。

## 2026-12-16 单从机 C5 直接调试

按用户要求仅使用当前 COM8 从机，未连接主机 C5 或 P4。esptool 确认为 ESP32-C5HF4 revision 1.2、4 MiB，基准 MAC 为 `cc:68:c7:2d:aa:b4`；Windows 的串口和 USB JTAG 接口状态均为 OK。OpenOCD 通过板载 USB Serial/JTAG 连接成功。关闭 Flash 驱动后，GDB 读到的 256 B 应用描述中的 ELF SHA-256 与正式 STA v6 清单及本地 ELF 完全一致，能解析空闲任务调用栈、命中硬件断点并单步，PC 从 `0x4080a05c` 前进到 `0x4080a05e`。

GDB、最终 OpenOCD 复位及 45 秒串口启动采集均退出零；恢复日志确认 STA 身份、HTTPS/TLS RPC 443 和 UDP discovery 服务启动，目标引脚未分配。未烧录、擦除 Flash、改配网或分配 GPIO。最早的 watchdog-reset 和默认 GDB 连接失败记录保留，未计作通过。完整边界、复用命令和日志入口见 [C5 验收记录](../firmware/probe-c5/docs/validation.md#2026-12-16-单从机-c5-usb-serialjtag-直接调试)。该结果证明 C5 自身调试可用，未验收当前单板的 TLS 请求、联网或外部目标 SWD 路径。

## 2026-12-16 单从机本机热点测试（受阻）

仅使用 COM8 正式 STA v6 和本机 Windows 热点，未连接主机 C5 或 P4。热点临时匹配从机已有配网；Auto 下实际为 5 GHz 信道 40、`11an/he:0`，2.4 GHz 重启复验为信道 11、`11bgn/he:0`。两次均记录固件明确拒绝非 Wi-Fi 6 连接，UDP discovery 为空；没有建立满足固件要求的 HE20/IPv4 链路。TLS 认证、租约、DAP INFO、Gateway 设备会话和 pyOCD 等后续实机检查因此受阻，不能标为通过。早期 198 B 的 2.4 GHz 采集仅有 reason 201，保留为证据不足。

最终断言确认原 WLAN 配置、IPv4 和默认路由不变，物理 WLAN 连接事件为 0，原网关可达，仍为 `InternetAccess`。原热点 SSID、密码、频段和开关已精确核对恢复，最终为 Off、Auto。只重启了一次从机，没有烧录、擦除 Flash、分配目标引脚或修改生产源码；COM8 独占打开并关闭成功。原始日志、网络快照和带证据哈希的 `hotspot-c5-20261216-result.json` 保存在忽略目录 `build/`；证据自检退出 0，结果明确为 `blocked`。详细范围见 [C5 热点实测记录](../firmware/probe-c5/docs/validation.md#2026-12-16-单-sta-连接本机热点实测)。继续单从机无线验收前，需要热点实际与 C5 协商 HE20，不以 Windows 虚拟热点事件中的 `802.11ax` 替代从机结果。

## 2026-12-15 Node/npm 工具链验收

| 检查 | 本轮结果 | 范围与限制 |
|---|---|---|
| npm 严格安装策略 | npm **12.2.3** 下，Node **24.24.0** 与 **26.15.0** 均通过隔离的 `npm ci --strict-allow-scripts`；审计均为 **0 vulnerabilities** | 只执行精确批准的 `@serialport/bindings-cpp@13.0.0` 安装脚本；移除许可的负向检查以 `ESTRICTALLOWSCRIPTS` 拒绝。原生绑定在两个 Node 版本下均成功加载 |
| Node 全套检查 | Node **24.24.0** 与 **26.15.0** 搭配 npm **12.2.3** 均通过 `npm run check`，各 **597/597** | 从当前工作区复制到忽略的 `build/` 临时副本；PATH 中 npm 12 前缀先于 Node 目录；未清理或改写原有 `node_modules` |
| 工具链激活 | 空 `PATH` 会话仍可激活工作区 Node、npm、Go、Rust/Cargo 与 Python；npm/Node 路径去重通过 | 缓存位于工作区 `build/`；`rustup.exe` 未安装或升级 |

本节 **597/597** 是本轮工具链隔离验证时的记录；随后当前工作区又纳入控制台、CLI 和 CL+TE 优先级修复，最终全套结果为上方所记的 **631/631**。

本轮清理旧 Node 24.20.0 安装目录和压缩包，合计 **144,313,830 B**。历史校验材料和
诊断结果继续保留，两个本机恢复脚本已改用当前工作区 Node 24.24.0 路径。验收完成后删除临时
验证副本、负向安装副本与临时缓存，累计释放 **2,862,519,321 B**，日志保留在忽略的 `build/`。未创建备份。

> **2026-12-03 合并说明（codex/integration-20261201 并入）。** 下方工作流记录表与
> 基准数据是 `feat/product-maturity` 上一轮的验收记录，数字（一致性 29/0、CI 7 作业、
> 模拟器 5 回归测试等）反映的是当时的 Node 参考实现 `apps/gateway/server.mjs`。合并后
> 参考实现已迁移到 TypeScript `apps/gateway/server.ts`。以下是该次迁移后的补测记录，
> 保留为历史证据。2026-12-14 的验证结果见下一节。
> - 参考实现：`apps/gateway/server.ts`（Node 24 类型擦除直接运行 `.ts`）；`server.mjs` 已删除。
> - 一致性套件现为 **30 项**，差分 **13 项**；三实现（TS 参考、Go、Rust）本轮均实测
>   一致性 30/0、差分 13/0（Go/Rust 经 `TETHERBENCH_DIFF_*` 指向各自二进制）。
> - 模拟器已简化为**单探针**（舰队 `--probes`/`--faults` 模式移除），故"模拟器多探针 +
>   故障注入"行的 `apps/simulator/probe.test.mjs`（5 测试）已删除；其负载/故障价值由
>   `test/stability.test.mjs`（3/3）覆盖。
> - CI 现为 **8 作业**（新增 `firmware` 主机侧 Python 检查），并把 `.mjs` 契约套件纳入
>   `npm run check`（此前 glob 只含 `.test.ts`，契约套件会静默不跑）。

## 2026-12-14 当前工作区复核

| 检查 | 本轮结果 | 范围与限制 |
|---|---|---|
| Node 全套 | Node **26.15.0** 与 **24.24.0** 均在当前工作区通过 `npm run check`，各 **584/584** | 显式使用各便携 Node 与同目录 npm CLI，并把该目录置于进程 PATH 首位；包含构建、类型检查与项目测试。24.24.0 对齐 CI 主版本，26.15.0 为当前 LTS |
| Node 契约 | conformance **41/41**，差分 **14/14** | 当前参考实现的 HTTP 行为 |
| Go Gateway | Go **1.27.5 windows/amd64**：`go test -count=1 ./...`、`go vet ./...`、gofmt 检查和 `go build -trimpath` 通过；conformance **41/41**、差分 **14/14** | 工具链、缓存和可执行文件均位于忽略的 `build/`。验证端口 `18420` 和 `4188` 已释放 |
| Rust Gateway | Rust **1.100.1** release build；conformance **41/41**，差分 **14/14** | 使用独立 `build/gateway-rs-target-1.100.1-20261214`；黑盒服务端口 `18471` 与 `18472` 已释放 |
| Rust 本机检查 | Rust **1.100.1**：`cargo test --offline` **19/19**，`cargo fmt --check --all` 与 `cargo clippy --offline --all-targets -- -D warnings` 通过 | 隔离 `RUSTUP_HOME`、`CARGO_HOME` 和构建缓存均位于忽略的 `build/toolchains/` 与 `build/` |
| 端到端集成 | `TETHERBENCH_INTEGRATION=1 node --test test/integration.test.mjs` **5/5** | Gateway、模拟探针、CLI 与控制台 HTTP 响应，优雅退出清理通过，测试后端口 `18900` 无监听 |
| 浏览器闭环 | 桌面及 390×844 移动视口行为与截图已验收 | 真实本地 Gateway 与注入式虚拟 C5，不是真实硬件 |
| C5 检查 | `python firmware/probe-c5/tools/test_core.py` 的 Python 回归 **70/70**（主套件 54、pyOCD 传输 7、只读 SWD 工具 9），7 个主机 C 自检通过；ESP-IDF 6.1.1 默认构建因完整静态 profile 未配置而停止 | `board_profile.c` 已加入主构建入口；没有可用应用镜像，也未烧录 |
| P4 检查 | 主机侧 **11/11**；ESP-IDF 6.1.1 bootloader 与应用构建通过 | 应用镜像 `0x42ec0` B，最小应用分区剩余 83%；未烧录。构建前后 `sdkconfig` 与 `dependencies.lock` SHA-256 不变 |
| Python 3.15.3 隔离验证 | `TB_REQUIRE_PYOCD=1 python firmware/probe-c5/tools/test_pyocd_installed.py` **7/7**；P4 Python 单测 **11/11**；`pip check` 与 pyOCD 依赖导入通过 | C5 主机套件与 C harness 结果见上方 C5 检查。运行时、依赖与临时目录均位于 `build/`；ESP-IDF 使用的 Python 环境未替换。命令日志位于 `build/python-3.15.3-host-checks/` |
| 静态资源缓存配对 | Node **24.24.0**，缓存与直读各 **72,000** 请求，失败 **0** | 六轮交替顺序，每组两种模式均返回 268,934,000 B；配对中位数吞吐 +17.21%、p50 -14.72%、p99 -12.98%。吞吐 6/6 轮、p50 6/6 轮、p99 5/6 轮改善。逐轮输出保存在忽略的 `build/static-assets-node24.24-20261214.json` |
| DAP 输入缓冲微基准 | Node **24.24.0**，8 种分片、各 7 轮配对，输入比对失败 **0** | 合成 16 KiB 队列，1 B 分片中位追加 45.261 → 2.156 ms，估算复制字节 136,331,322 → 33,015 B；32 B 分片 1.525 → 0.020 ms，1460 B 分片 0.0428 → 0.0064 ms。16,512 B 单块只差约 0.0004 ms。只测内存追加，不代表端到端或硬件吞吐。逐轮数据位于忽略的 `build/dap-input-buffer-node24.24.0-20261214-repro.json`，复现脚本为 `bench/dap-input-buffer.mjs` |
| 文档同步 | `docs-check.mjs` 通过，覆盖 **74** 个 Markdown 文件和 **250** 个相对链接 | 已同步 F405 部分验收、JTAG 禁用、C5 本机配置与静态 profile 门禁，以及基准字节数的人工核对方式 |
| 安全扫描脚本 | 仓库脚本通过；工作区空白检查通过 | `security-scan.sh` 四项通过：无秘密模式命中、无未豁免 DOM sink、无已跟踪构建产物，HEAD 区间无空白错误；另对未跟踪源码和文档复核秘密模式，未命中。工作区 `git diff --check` 通过 |
| 真实硬件 | **本轮未验收** | 被动枚举发现 COM7（CH343，VID/PID `1A86:55D3`）与 COM8（Espressif USB，VID/PID `303A:1001`）；设备身份未复核。串口监听各 5 秒，DTR/RTS 均关闭且未发送数据，未收到串口输出；C5 UDP discovery 未发现设备，也未发现 P4 串口。P4 镜像未烧录；C5 默认构建因完整静态 profile 尚未完成验证而停止。2026-12-13 已有 F405 SWD/DAP 实测，范围见对应带日期验收记录 |
| CI 脚本与 Windows teardown | Git Bash runner 实跑 Go 和 Rust Gateway 契约均 **41/41**，端口 `18420`、`18405` 已释放；`bash -n` 通过 | Windows 的进程关闭行为按平台语义放宽退出码检查；未在本机运行完整 Windows CI 作业 |

浏览器中先将 I2C 地址设为 120，再切换到 UART 或 SPI 均可成功提交，两者请求地址都是 0。切回 I2C 后地址仍为 120，浏览器原生校验阻止了请求；改为合法地址 80 后提交成功。UART、SPI、I2C 三项请求均成功，响应值与提交值一致。390×844 移动视口的 DOM 宽度为 375，无横向溢出；按 Tab 可看到 3px 蓝色焦点。行为检查完成后的一次焦点检查中，临时 Gateway 已按流程关闭，页头显示 Gateway 未就绪；该状态出现在行为验收之后，不影响此前完成的有效交互验证。

一次全量运行曾在 `test/debug-transports.test.ts` 出现文件级短暂失败，原因尚未定位。
随后该文件定向检查 **16/16** 通过。Go 验证后的全量复跑另发现 CLI 心跳 watch 回归
在 20 毫秒定时中断早于响应读完时得到零失败计数；四个同类用例已改为诊断写出后中断，
截断计数用例改为第三个请求到达后中断，均保留 5 秒兜底及原断言。CLI 定向检查 **31/31**
通过，最终 `npm run check` **584/584** 通过。

静态资源缓存的实现、六轮逐轮数据、基准方法、适用范围与限制统一见
[ADR 0013](adr/0013-node-static-asset-cache.md)。

契约与差分 ADR 已由 `0003` 重编号为 **`0010`**，目标 MCU OTA 已由 `0004` 重编号为
**`0011`**。编号说明见 [ADR 索引](adr/README.md)。

本轮新增工具链安装与临时目录均放在忽略的 `build/`，已核验并删除 Go、Node 安装归档
共 **158,211,117 B**，Python 安装归档、pip cache 与离线 wheels 共 **85,240,824 B**，
归档和缓存共释放 **243,451,941 B**。随后清理没有项目消费者的独立 CMake 4.5.1
安装，共 **9,115** 个文件、**149,795,868 B**，本轮合计清理 **393,247,809 B**。
保留项目使用的已验证运行时、官方校验材料与测试日志。此前 Go
1.27.4 清理的 **433,322,068 B** 属于前一阶段记录，未计入本轮数字。ESP-IDF 6.1.1
的配套 CMake 4.0.3、Ninja 1.12.1 与 Python 继续用于固件构建。独立 CMake 4.5.1
曾完成版本与官方归档校验，清理后保留校验材料。固件构建仍使用 SDK 配套版本。

## 工作流记录（包含历史验收）

下表保留各工作流形成记录时的完成状态，包含 2026-12-02 至 2026-12-03 的历史验收。
表内完成标记不表示 2026-12-14 已重新通过全部检查。本轮结果以上方复核表为准。

| # | 工作流 | 负责 | 范围 | 状态 | 验收证据 |
|---|---|---|---|---|---|
| 1 | Gateway 一致性契约 + 测试门禁 | 协调者 | `contracts/`、`test/` | ✅ | 当时一致性 41/41；历史基准表保留 2026-12-02 的 29 项口径 |
| 2 | Node 参考实现硬化 | 协调者 | `apps/gateway/` | ✅ | 安全审查 2 MEDIUM + 正确性审查 4 HIGH 全修 |
| 3 | Go 等价 Gateway | go-agent + 协调者修 | `gateway-go/` | ✅ | 历史契约记录为 41/41、差分 14/14；CI 运行 Go build、vet、测试、conformance 与 differential |
| 4 | Rust 等价 Gateway | rust-agent + 协调者修 | `gateway-rs/` | ✅ | 历史 conformance 记录为 41/41、差分 14/14；另有 clippy、fmt 和 cargo test 门禁 |
| 5 | 差分等价测试 | 协调者 | `test/differential.test.mjs` | ✅ | 第二轮抓到三实现帧/安全分歧 15 项，逐条裁决并回归化（裁决表见 ADR 0010，为单一真源） |
| 6 | 稳定性/压力测试 | 协调者 | `test/stability.test.mjs` | ✅ | 并发混合负载 + 故障注入 + 敌意输入 |
| 7 | 端到端集成测试 | 协调者 | `test/integration.test.mjs` | ✅ | gateway+simulator+CLI+console 闭环 5/5 |
| 8 | 基准套件（ADR 0001 数据） | 协调者 | `bench/` | ✅ | 三实现 ×3 取中位，见下表 |
| 9 | CLI 客户端 | cli-agent | `apps/cli/` | ✅ | 2026-12-22 selftest 对 Node/Go/Rust 三实现均 31/0 |
| 10 | 模拟器多探针 + 故障注入 | simulator-agent | `apps/simulator/` | ✅ | 52 契约断言全过；64 上限钳制；5 回归测试 |
| 11 | 控制台 UI 硬化与重设计 | console-agent + 协调者修 | `apps/console/` | ✅ | 第一轮 2H+2M、第二轮 1 MEDIUM+3 LOW 全修；XSS/CSP/会话令牌零暴露（浏览器实测）；溢出修复 1024px+375px 双视口实测 |
| 12 | CI 管线硬化 | ci-agent | `.github/` | ✅ | 8 作业；firmware 作业覆盖 C5 core、provision、peer transport、P4 host checks 与 pyOCD 可用性 |
| 13 | 安全审查 | security-agent | 只读全仓 | ✅ | 无 CRITICAL/HIGH；发现项全修 |
| 14 | 正确性审查（Node + Go） | 审查代理 ×2 | 只读 | ✅ | Node 4H+3M、Go 1C+4H+6M，全部处理 |
| 15 | firmware/probe-c5 脚手架 | firmware-agent | `firmware/probe-c5/` | ✅ | 诚实存根，零臆造引脚；宿主语法检查通过 |

## 等价实验数据（ADR 0001，Windows 11 / Node v24.14.0，同一次调用内各 3 次取中位）

`TETHERBENCH_REPEATS=3 node bench/compare.mjs`，并发 32，三实现连续测量：

数据为 2026-12-02 17:40 UTC 那次运行（测的是**修完帧/边界缺陷之后**的代码），原始数据在 `bench/results/latest.json`（不入库），复现分析用 `node bench/analyze.mjs`。

| 指标 | Node 参考 | Go（仅标准库） | Rust（仅 std） | 稳定性 |
|---|---|---|---|---|
| 一致性门禁 ×3 | 29/0 | 29/0 | 29/0 | 确定 |
| 冷构建 | 无构建步 | 12.1 s | 8.5 s ※ | 稳定 |
| 热构建 | — | 0.6 s | 3.9 s ※ | 稳定 |
| 产物体积 | 17 KB 源 § | 6 929 KB | **272 KB** | 确定 |
| 空闲内存 | 70.7 MB | 19.8 MB | **6.1 MB** | **可排序**（区间不重叠） |
| 空闲 CPU | 0.000% | 0.000% | 0.000% † | 三者同为最优 |
| 生命周期 mean | 1.93 ms | 1.76 ms | 1.79 ms | **不可排序** ‡ |
| 生命周期 p99 | 4.65 ms | 4.68 ms | 5.21 ms | **不可排序** ‡ |
| 吞吐 @20 设备 | 3 967 rps | 3 766 rps | 3 700 rps | **不可排序** ‡ |
| 请求失败 / 泄漏 | 0 / 无 | 0 / 无 | 0 / 无 | 确定 |

※ Rust 计时含 vcvars 启动开销（约 3–4 s），与 Go 纯 `go build` 不完全同口径。
§ `compare.mjs` 对 Node 记的是 `server.ts` 源码体积，不是交付体积——Node 真实交付还需 87.1 MB 运行时。此格与 Go/Rust 的单文件二进制不是同一口径。
† Rust 空闲 CPU 首轮（修复前）1.1–2.5%，来自 accept 循环的 1ms sleep 轮询——实现缺陷，非语言成本。**已修复**：`serve()` 改为阻塞 accept + 独立唤醒线程（轮询 `SHUTDOWN`、置位后自连接唤醒主线程），本轮 9 个采样全 0.000%。
‡ **延迟/吞吐不可排序，判据是组内噪声 ≥ 组间差异**：三者 3 次运行的 `[min,max]` 区间全部重叠，组内极差 13–30%。更硬的证据是名次稳定性——**同一次调用、同一份代码**的 3 次运行之间，6 个延迟/吞吐指标有 5 个名次翻转。故不用于选型。

可用于决策的只有确定性差异：**空闲内存差一个数量级**（且是唯一可排序的性能指标）、**产物体积差一个数量级**。方向上倾向 Rust；调试后端生态成本的桌面研究已于 2026-12-03 完成，硬件互操作仍待验证。详见 [`adr/0001-gateway-runtime.md`](adr/0001-gateway-runtime.md)。

## 共享契约

所有 Gateway 实现以 [`contracts/gateway-conformance.md`](../contracts/gateway-conformance.md) 为行为真源，
输入向量来自 [`contracts/test-vectors/conformance.json`](../contracts/test-vectors/conformance.json)。验证机制见 [`adr/0010`](adr/0010-conformance-and-differential-testing.md)。

```powershell
npm run check                                    # 类型检查、Web 构建与全套测试
node bench/compare.mjs                           # 三实现等价对比
node apps/cli/tetherbench.ts selftest --url ... # 任意实现的 31 步冒烟
```

## 关键决策与发现

- **差分测试的价值**：固定向量只覆盖已知期望；差分测试用组合缺陷输入逐字段比对，抓到了一致性测试永久看不见的真实缺陷——Go 的 exchange 端点对非对象 JSON 体 panic 返回零字节（CRITICAL）、Go 重复 Origin 头绕过 CSRF 检查（HIGH）、Rust 设备名裁剪语义分歧、Rust 缺少点段归一化。每抓到一个，就往语料加一条回归。
- **第二轮：HTTP 帧与边界（对抗性审查 + 裸套接字探针）**：三实现共查出 15 项分歧，逐条裁决为「缺陷」（修实现）或「合规差异」（精确化契约并标注比对模式）。**裁决表是单一真源，见 [ADR 0010](adr/0010-conformance-and-differential-testing.md)**，本看板不重复列举以免计数漂移。概要：多数为 Rust 手写解析器的帧/安全缺陷（HEAD 发体、CL+TE 走私、超大头部零字节、Origin/Host fail-open、Expect 死锁等），也有 Node 自身的重复 Host 放行与 Go 的边界检查顺序、`%2e` 漏归一化——即"参考实现"不等于"契约"，Node 自己也有缺陷。
- **审查代理结论必须独立复核**：本轮 Rust 审查报告一度落盘为 0 字节，只剩标题；且代理声称的缺陷需协调者用裸套接字探针逐条实测坐实后才动手。另发现差分装置自身有假阴性（重复 Origin 用例用 `String.replace` 改写目标请求，只替换首个 Host 行，Origin 残留参考端口 → 两边都 403 假通过），根因是"跨 base 字符串替换"，修正为按各 base 自身构造请求。
- **契约必须精确到能区分"合规差异"与"缺陷"**：非法百分号编码上 Go 传输层拒绝、Node 应用层拒绝，两者都 400 且 fail-closed，是合规差异；据此精确化契约并给该语料标 `statusOnly`，而非强行统一或放宽整个比对。判定缺陷的准绳是 RFC 的 MUST（如 RFC 9112 §3.2 的"恰好一个 Host"），多数票只在 RFC 允许多种处置时用作 tie-breaker；且"参考实现的行为"不等于契约——Node 自己也有缺陷（重复 Host 放行），参考实现服从契约而非相反。
- **Windows 平台陷阱**：`accept()` 返回的 socket 继承 listener 非阻塞模式（Unix 不会），导致 Rust keep-alive 第二请求 ECONNRESET；`child.kill('SIGTERM')` 在 Windows 是 `TerminateProcess`，信号 handler 不运行；Git Bash 的 GNU `link.exe` 遮蔽 MSVC 链接器。均已处理或在文档中标注。

## 2026-12-02 待修项记录

以下保留当时的调查状态。当前控制台使用 TypeScript，需要 `npm run build:web`。
本轮前端审查、CLI 回归和主机验证的结果见上方 2026-12-14 记录。

- ~~**Rust 空闲 CPU 轮询**~~：✅ 已闭合——`serve()` 改为阻塞 accept + 独立唤醒线程（轮询 `SHUTDOWN`、置位后自连接唤醒），复测 0.000%。历史陷阱（轮询睡眠过长曾致每请求 +50ms）由"唤醒线程只做 100ms 原子读、accept 本身阻塞"规避，并有 `graceful_shutdown_is_woken_and_bounded` 单测钉住"必被唤醒 + 有界退出"。
- **前端选型实验未做**：`apps/console/` 是零依赖无构建步实现，从未与任何框架对照；`docs/upstream/research.md` 要求的比较仍空缺。
- **CLI H-1 的 Windows 退出码竞态**：审查代理已修（自然退出为主 + 1s unref 兜底强退，避免无条件 `process.exit` 撞上 libuv `uv_async` 句柄 `UV_HANDLE_CLOSING` 断言 → exit 127）。selftest 对三实现复测退出码均 0、5/5 稳定。此项属加固，非阻塞。
- ~~**空闲 CPU 未纳入 `bench/compare.mjs`**~~：✅ 已闭合——compare 现于零请求窗口采样 CPU 时间增量与工作集（`TETHERBENCH_IDLE_SAMPLE_MS`，默认 3s）。修复 Rust 轮询缺陷后复测，三实现 9 个采样全 0.000%（见上表 †）。
- ~~**`cargo-vcvars.bat` 硬编码 VS 路径**~~：✅ 已闭合——改为 vswhere（tier 1）→ 硬编码路径（tier 2）→ 裸 cargo（tier 3）三级定位。**注意 vswhere 对本机 VS 18 BuildTools 返回空**（3.1.7 不报告该版本），故纯换 vswhere 会弄坏本机——tier 2 兜底是必需的。另修了反引号 `for /f` 中带 `(x86)` 路径被 cmd 截断的坑（改 pushd 到目录用裸命令名），并静音 VS18 版 vcvars64.bat 内部 vswhere 的无害 stderr 噪声。CI windows-rust 走 tier 1（runner 是 VS2022）。
- **前端深度审查（当时进行中）**：只读代理核对了 `apps/console/` 的 XSS、CSP、会话令牌、可访问性和竞态。本轮复核于 2026-12-14 完成，浏览器验收记录见上方。

## 2026-12-02 至 2026-12-03 阻塞记录

以下保留当时的工具链和数据面结论。后续实现见当前 `contracts/` 与固件项目文档。
2026-12-14 初始盘点只检查 PATH，因而漏掉了已存在于 `build/toolchains/go` 的 Go 1.27.5；此项已完成本机验证，详见上方复核表。PATH 未提供 `idf.py` 也不代表 SDK 未安装：2026-12-17 本机 ESP-IDF 6.1.1 的 P4 历史构建已通过；2026-12-22 P4 增量构建通过，C5 当前源码按完整静态板级 profile 门禁停止；稍后的 P4 全量构建因 WinError 623 未进入 CMake。该历史阻塞记录形成时未烧录；本次后续仅刷写 P4 应用区，C5 仍未烧录。真实硬件状态见上方复核表和带日期的验收记录。

- 无 ESP-IDF：Probe C5 固件仅能宿主语法检查，`idf.py build` 未验证。
- 无 OpenOCD/pyOCD/probe-rs 及 STM32/C5 硬件：ADR 0001 调试后端**生态集成成本的桌面研究已于 2026-12-03 完成**（结论：probe-rs 给 Rust 一条 Go 无等价物的原生路径，强化而非推翻 Rust 倾向；关键事实经 `gh api` 复核，见 [`upstream/research.md`](upstream/research.md)）。**但硬件互操作验证仍阻塞**——probe-rs "支持 ESP32-C5" 目前仅是上游 target 文件在树，未经任何硬件验证，故语言最终选型据此保留。中间步骤：CMSIS-DAP TCP 帧协议层可先以软件对软件方式验证（无需硬件），数据面本身待 ADR 0002。
- ADR 0002（探针管理协议与数据面）仍开放；数据面二进制/流式传输未实现。
- 分支保护、CODEOWNERS、release/tag 需仓库所有者显式授权，本轮未触碰。

## 约束（全代理遵守）

- 不提交 SDK、工具链缓存、凭据、构建产物（`target/`、`bin/`、`*.exe`、`bench/results/`）。
- 不改 `VERSION`、不打 tag、不发 release、不改远端保护设置。
- 仅监听 `127.0.0.1`；未认证 API 不暴露到回环之外。
