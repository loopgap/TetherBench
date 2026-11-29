# Air 链路、控制台与协议验收

日期：2026-11-29（Asia/Shanghai）。分支：`wireless-console`。状态：**下述软件与真实链路项目已验证；目标协议正向事务和完整产品验收待验证**。本轮未修改 `VERSION`，未推送、发布、烧录或改变电脑网络。

这里的 air 链路是电脑 Gateway 经 P4 应用 CDC/TBLK、AP C5 SPI link，再由 AP/STA 间认证 TLS 到达 STA C5。`p4-local` 访问 AP，`p4-peer` 访问无线 STA。当前不是 P4 原生 USB CMSIS-DAP Bulk；HTTP 是 Gateway 接口，不是固件协议。

## 本轮提交与隔离验证

| 提交 | 可独立验收的变化 | 隔离验证 |
|---|---|---|
| `0883608` | 普通引脚表单 JSON 显式携带所选 `transport`，P4 重连后不先刷新也可由 Gateway 验证并重绑原路由 | 基线加该补丁 `npm run check`：120/120 |
| `84a66d9` | HIL 显式续租当前拥有者；保留 GPIO 必须收到 `probe_3`；逐项读回 AP/STA CONFIG；不重新获取会话或重试硬件命令 | 累计提交 `npm run check`：127/127；新增 7 项回归 |
| `e50b267` | 控制台设备页统一展示 Gateway、P4、AP/STA、路由和各协议验收状态；补齐同源模块路由 | 累计提交 `npm run check`：138/138；看板 9 项回归 |

隔离目录只含已提交基线和本轮补丁，没有复制其他协作者未提交实现。完整协作工作区最终 `npm run check` 为 **260/260，0 失败、0 跳过、0 取消**，严格类型检查与 Web 构建通过。两组计数代表不同代码范围，不能互换。

本轮修复了一个实际断环：表单只在 header 携带 P4 路由，JSON 未携带；P4 connectionId 改变后，Gateway 无法按显式请求重绑，返回 `p4_connection_changed`。回归覆盖 local/peer 两路、重连后直接提交、身份与原会话保持、先 INFO 后一次 PINS，且不降级电脑直连、不重放请求。

看板复用现有刷新和状态，不新增轮询或自动硬件操作。AP 只有有效 `p4-local` 身份响应才显示绿色；仅缓存 PING 时显示“上次 PING 成功，当前未复测”。GET P4 状态不会重新 PING。Gateway 列表刷新失败会撤销看板在线状态。四项协议配置与硬件验收分开显示，空 CONFIG、已配置或能力声明均不能让协议自动变成“已验收”。

## 统一推进表

| 工作范围 | 本轮负责人及并发边界 | 已验证 | 下一验收条件 |
|---|---|---|---|
| Gateway / 控制台 | 主代理整合；控制台代理负责独立 renderer 与主机回归 | 路由修复、看板、静态模块、工作区 260 项；提交投影 138 项 | 浏览器获准控制后补桌面/移动渲染、焦点、溢出及实际点击 |
| HIL / 固件主机检查 | 固件代理只改 HIL helper 和对应测试；硬件串口由主代理串行独占 | 新版 HIL 200 轮；C5/P4 主机回归 | 不抢占串口；更长压测按现有续租规则执行 |
| 链路恢复 | 主代理独占 P4；联调代理只读审查源码与证据 | AP 单次重启恢复、P4 硬复位后复验、STA 后续功能读回 | STA 的有界重启恢复测试因客户端异常中断，需诊断后单独复验 |
| 并发调度与 HTTP 边界的另一实现 | 原协作者拥有其未提交文件；本轮不纳入 commit | 已随完整工作区通过 260 项 | 仍需其独立提交投影、审查和验收；不能由工作区通过推定已交付 |
| SWD / UART / SPI / I2C | 目标板负责人确认接线；主机/固件负责人联合执行 | 模型及未配置拒绝路径；真实 DAP INFO | 确认目标、电压、夹具和各协议正向事务，见人工指南 |
| 目标 OTA / Hosted C5 / 原生 USB | 各独立工程负责人 | 现有边界已核对 | 目标 bootloader、Hosted C5 独立工程及 P4 原生 USB DAP 尚缺实现，不是只差接线 |

各代理只写分配文件。主代理以精确补丁暂存并逐阶段提交，保留其他协作者的未提交内容；没有整工作树暂存、改写历史或推送。后续继续按“明确文件归属、隔离提交检查、独立审查、真实硬件串行验收、commit 固化”的顺序推进。

## 实际硬件与传输准确度

本轮核对 AP 为 `c5-d0cf13e78a98`、STA 为 `c5-cc68c72daab4`。P4 经 ROM 识别为 ESP32-P4 rev3.2，随后 RTS hard reset 返回应用，未写 Flash。应用 CDC 本次为 COM10，P4 USB Serial/JTAG 为 COM9，AP 诊断为 COM7，STA 诊断为 COM8；COM 号不是永久身份，复测前必须重新枚举并核对所有权。

| 检查 | 实际结果 | 证据边界 |
|---|---|---|
| 新版 HIL | 200 轮 PING；中位数 4.6785 ms；无线 DAP INFO 6 个样本，中位数 254.3483 ms | 真实 P4/AP/STA；不访问目标 GPIO |
| 同步与异步交叉 | 顺序、异步流水各 8 条 INFO，逐字节、条数及顺序一致；本次总耗时 2250.0624 / 2001.3234 ms | 小样本，不构成稳定吞吐或性能提升结论 |
| AP/STA 并发 | HTTP 顺序与跨设备并发 DAP INFO 的响应一致，均为 `00020004` | 证明当前 INFO 路径，不覆盖目标事务并发 |
| 调试适配 | pyOCD 0.46.1 实际安装包经链路读取 INFO；DAP 2.1.2、1024 字节包 | 不等于 SWD、GDB 或 Flash 验收 |
| 引脚与会话 | AP 保留引脚明确返回 `probe_3`；双端 CONFIG 与初始快照一致；独占、续租、释放、CDC 重连通过 | 未配置目标协议引脚；生产 60 秒 TTL 未改变 |
| 协议拒绝 | AP/STA 的 SWD、UART、SPI、I2C 各测一次；AP SPI 为 `probe_3`，其余为 `probe_8` | 源码核对拒绝发生在目标 GPIO I/O 前；不是正向协议收发 |

## 重启与恢复

**AP 重启已验证。** 经实际 Gateway HTTP API 发送一次 REBOOT，串口记录包含 ROM、`rst:0xc SW_CPU`、应用启动、STA ax20 加入及 DHCP。观察到 AP 暂不可用和 STA 离线；恢复循环在 **40,030 ms** 内完成。期间仅重复 PING、INFO、refresh 等读取，没有重放 REBOOT、PINS 或总线写入。最终固定身份、STA HE20、空 CONFIG、无 lease、DAP INFO、新会话与释放通过。

**P4 硬复位后恢复已验证。** 经 USB Serial/JTAG 识别后执行一次 RTS hard reset。AP 不复位，随后 HIL 20 轮、顺序/流水各 8 条字节比较、pyOCD INFO、租约清理通过。两批耗时为 2245.7835 / 2016.4748 ms。本轮未重新测量 USB 协商速度或有效带宽。

**STA 有界恢复验收中断。** 14:43:02（+08:00）唯一一次 STA REBOOT 收到 HTTP 200，随后两次只读 refresh 返回离线；客户端在最终断言与 `finally` 前以 `-1073740791` 异常退出，没有最终结果 JSON。串口捕获了真实重启、HE20 重新关联、IP 和 TLS 握手，但缺少连续的最终检查，不能宣称 90 秒恢复时限已通过。

14:46:13–14:46:14，独立 PowerShell HTTP 客户端确认 P4 PING 和双端 refresh 均为 200；14:46:49–14:46:52，双端新租约、DAP INFO、释放、固定身份、空 CONFIG、空闲 band/OTA、无 lease 均通过。没有再次发送 REBOOT。这证明后续功能可用，不能补出中断期间的恢复耗时。最后 P4 `portOpen=false`，临时 Gateway 已关闭，监听端口不再响应。

客户端使用 Node v24.15.0 / Windows x64，仅加载纯 JavaScript 校验及渲染模块；原生串口在另一 Gateway 进程。现有证据不足以把异常归因于 serialport。查询 14:42:30–14:44:30 的 Windows Application Error/WER 事件未找到匹配项；未获得 dump，根因待验证，不据此修改生产恢复逻辑。

## 主机回归与保留异常

- C5：7 组 C 构建和执行通过；DAP 包含 2066 个接受的 fuzz 输入；pyOCD transport 7/7；Python unittest 41/41。
- P4：Python unittest 11/11，覆盖帧/CRC、流式解析、USB/SPI 转发、失败、重连与缓存释放。
- C5 OTA 主机检查使用 SDK/crypto doubles，不能替代真实密码学、安装、掉电或电气证据。本轮无生产固件源码改动，未重新 ESP-IDF 构建或烧录。
- 首次 `npm run check` 出现 `test/p4-chain-integration.test.ts` 文件级无诊断退出：238 项中 237 通过、1 失败，文件内两项未执行出来。单独复跑 2/2、相关六文件并发 75/75、四个独立并发子进程各 2/2 均通过；后续完整检查 258/258、最终 260/260。未找到可证实根因，后续通过不等于已修复偶发异常。
- 一次中间检查误发现本机 checkpoint 目录中的 `.test.ts` 副本；副本已改为 `.snapshot`，未放宽测试发现规则或断言。此验证环境问题与上述无诊断退出分别记录。
- 浏览器控制授权等待超时，没有完成浏览器点击或视觉检查。前端 VM 回归、HTML renderer、同源资源 HTTP 加载、真实 Gateway API 及实际快照渲染输入已经检查；生成 HTML 片段不是浏览器渲染证据。

## 复现入口与本地证据

已有配置、设备空闲且串口所有权明确时，先运行只读预检，再执行主动 HIL。以下端口及本机路径仅对应本轮环境，其他环境应替换为已核实值：

```powershell
node firmware/bridge-p4/tools/hil-chain.ts --port COM10 --config firmware/probe-c5/.local/gateway-chain.json --ap c5-ap --sta c5-sta --preflight-only
node firmware/bridge-p4/tools/hil-chain.ts --port COM10 --config firmware/probe-c5/.local/gateway-chain.json --ap c5-ap --sta c5-sta --cycles 200 --pyocd-python firmware/probe-c5/.local/debug-venv/Scripts/python.exe
npm run check
```

HIL 不适用于已配置目标引脚、有其他拥有者或更新中的设备。恢复核查先读当前身份、lease、CONFIG、OTA 和路由；链路返回结果未知时不重放原写入。重启测试需要串口启动日志、仅一次重启的 HTTP 审计、有界只读观察以及最终状态断言；客户端中断时该轮不算通过。

原始日志留在忽略目录 `build/air-console-20261129/`：`final-check.log`、三个 `*-isolated-check.log`、`c5-core.log`、`p4-host.log`、`hardware-preflight.log`、`hardware-chain-final.log`、`console-chain-result.json`、`console-http.jsonl`、AP/STA 串口日志、`p4-reset.log`、`p4-reset-chain.log` 及 `sta-recovery-*-readback.json`。这些本机证据、临时脚本和凭据未提交；提交的是可复用实现、回归与本验收范围记录。

## 同日补充：诊断、协议与目录管理

以下是前述验收之后的独立软件阶段；没有追加真机重启、串口访问、烧录或网络设置操作。

| 提交与范围 | 已验证 | 边界 |
|---|---|---|
| `1427e4b`，正式测试发现 | `npm test` 使用显式 `test/**/*.test.ts`，当时 27 个正式测试文件均被发现；隔离目录中的故意失败副本直接运行退出 1，而完整入口 138/138 通过 | `.gitignore` 不隔离测试发现；未修改断言、并发或失败语义。不能改成当前 Node 不支持的 `node --test test/` |
| `930d704`，Node 诊断入口、6 项回归及使用说明 | 一次启动、启动前记录、双流各 256 KiB、参数转义、stdin EOF、JS 失败、报告隐私默认项、启动失败和 signed/unsigned/hex 状态保存通过 | 显式模拟退出码与真实原生断言分开；report 不是 dump。命令行和原始输出仍可能含应用数据，不提交原始日志或凭据 |
| `3cdcec2`，C 服务测试及 TBLK 契约 | 较早重复片不推进组装；丢 final ACK/首个 READ 后保留服务实例，新序号 local/peer 在期限前 BUSY，到期可读取模拟 INFO；原 handler 派发一次 | 服务状态模型，不是实际 CDC 重连或真机硬件副作用证明；生产固件和帧格式没有变化 |

最终代码检查使用 `930d704` 的全新 Git archive，加上随后提交为 `3cdcec2` 的两份文件；隔离目录在系统临时目录，依赖用现有 `node_modules` junction 复用，没有复制协作者实现。便携 Node 24.20.0 下 `npm run check` **144/144**；完整协作工作区同一命令 **266/266**。两者均包含严格类型检查、Web 构建，且 0 失败、0 跳过、0 取消。较早一次正确隔离检查在全局 Node 24.15.0 下同样为 144/144。C 服务测试用已安装 GCC 16.1.0、`-std=c11 -Wall -Wextra -Werror -O2` 定向编译和执行通过；没有生产固件变化，未重新构建 ESP-IDF 或烧录。

验证中发现诊断初版未设置 `Process.StartInfo.WorkingDirectory`：PowerShell 切换位置后，Node 仍继承宿主旧目录。首次所谓隔离运行实际得到工作区 266 项，已排除出隔离证据。修复后显式传递当前目录，测试先 `Set-Location` 再核对 `process.cwd()`；在隔离副本撤去该修复，新增断言确实失败，恢复修复后通过。最终上述 144/266 检查来自新建快照，不依赖这次误目录运行。

**原异常继续保留。** 原 `p4-chain-integration.test.ts` 的首次诊断加 12 次有界复跑均通过，共 26 个测试执行；没有复现原文件级无诊断退出。另一个无硬件 loopback HTTP 重定向后 `process.exit(0)` 场景，在 Node 24.15.0 下真实触发 libuv `async.c:76` 断言并退出 `0xC0000409`；同脚本在临时 Node 24.20.0 下退出 0。官方发布页确认该版本包含对应修复，见[上游与本机对照](../upstream/2026-11-29-node-windows-exit.md)。没有更换全局 Node，不能将同一退出码等同于原 STA 事故的根因，也未据此修改生产恢复逻辑。

**无线协议核查及下次实测方法。** 现行路径按共享 P4 串行执行，保留 CRC、请求 ID/op/lease 匹配、完整结果后的同序号 CANCEL，以及未知写结果不重放的约束。契约原来对“任意旧重复片”的幂等 ACK 承诺过宽，已纠正为最近接受片；外部实现不能依赖更宽保证。结果缓存由 local/peer 共享，初始 30 秒从派发使用的服务时间戳计算，有效 READ 续期，BUSY 不续期，host 重连不清除；这些是本轮已测试的服务规则。

历史 `build/air-console-20261129/console-chain-check.mjs` 的固定 10 秒 HTTP 超时仍不适合作为下一次恢复验收入口：状态查询包含三次串行 RPC，首次绑定还增加 INFO；HTTP Abort 不代表 Gateway 停止后台查询。下一轮应直接使用 refresh 返回的详情，删除紧接的重复 GET；每次请求使用剩余 90 秒预算，响应体消费完后再次核对总期限；只在已消费明确错误响应后继续只读观察。客户端超时或中止时结束该轮并记录请求完成状态未知，不能再固定等待 750 ms 后发起探测或立即重绑、续租、断连。维护入口 `hil-chain.ts` 的 30 秒也不是完整调用链的已证明上界，当前没有它误报的执行证据；简单改为 32 秒不能算闭环。本轮没有把历史脚本调整或此方法记作已实现、已实测。

| 协作责任与文件管理 | 本轮结果 | 下一条件 |
|---|---|---|
| 固件子代理 | 独占诊断工具初版，交接冻结后再独占 C 服务测试及 SPI 契约；未触碰硬件或 Git | 共享契约修改均明确移交；后续同一文件只保留一个写入者 |
| 独立审查子代理 | 审查测试发现、诊断、目录修复及协议回归，交接后保持只读 | 审查未发现必须修正的问题；模型与真机证据分别记载 |
| 主代理 | 修正目录传递、完成版本对照、串行全量检查和精确提交；原有 28 个协作者文件 SHA-256 核对通过，package 仅扣除已提交的测试入口行后比较 | 并发调度与 HTTP 边界的另一实现仍待其独立提交验收；不代为提交 |
| 真机与人工接入 | 自动审批两次超时，预检工具均未启动；无新增真机或浏览器证据 | 先取得工具可执行条件并核对端口归属；STA 有界恢复、目标接线、电压及各协议正向事务仍待验收 |

证据统一放在忽略的 `build/diagnostics-20261129/`：`discovery/` 保存发现范围与 canary；`test-runner/` 保存原测试的有界诊断；`upstream/` 保存官方资料、校验及版本对照；`cwd-regression-before/` 保存目录回归的修复前失败；`final/checks.json` 指向最终隔离和工作区输出；`management/collaborator-verification.json` 保存协作者内容核对。C 定向编译产物在 `build/branch-link-service-20261129/`。可复用工具和正式回归分别留在所属工程 `tools/` 与 `test/`，历史证据不搬动或删除，具体规则见[目录与证据管理](collaboration.md#目录与证据管理)。

## 同日补充：版本兼容

本轮代码与契约提交为 `bcf4ae9`，基于 `97c9dc1`。设计规则见 [ADR 0009](../adr/0009-protocol-compatibility.md)：产品版本不作为线协议版本使用；INFO 允许新字段及合法新能力字符串，保留旧 `he20` 缺省表示未知；未知二进制版本、目标能力位和非法状态仍拒绝。目标 HELLO 的主版本 1 可接受保持既有结构和语义的其他次版本，不能以此声称旧固件支持所有新功能。

| 负责范围 | 已验证结果 | 仍需满足的条件 |
|---|---|---|
| TypeScript 客户端及正式兼容回归 | INFO 校验与 Gateway 已知字段范围一致；目标 OTA 校验 phase/result、非零任务长度、完成状态及 1..983 字节分块；97/97 兼容回归 | 未知 INFO 能力字符串只被接收，不据此自动启用功能；Gateway 上传路径原本已有 983 上限，本次统一的是通用解码行为 |
| Python 客户端、确认命令及 HIL | `INFO → ACQUIRE → BOOT_CONFIRM → RELEASE → INFO` 顺序回归通过；不兼容 INFO 仅发出查询，未获取租约或确认；旧 STA 缺少 HE20 字段时明确拒绝且无后续 RPC | INFO 检查只验证当前接口前提，不是自动批准镜像的完整功能或硬件验收 |
| C 主机边界回归 | minor 1/65535 在合法既有记录下接受；major 0/2、未知能力位、984 字节分块及带有效 CRC 的未知 SPI 标志被拒绝 | 生产 C 固件及帧格式未改变；没有新增 ESP-IDF 构建或烧录 |
| 主代理集成与文件管理 | 两位子代理交接冻结后相互只读审查；独立范围 241/241、完整协作工作区 363/363 | 协作者的 Gateway 调度与 HTTP 边界实现仍待其独立提交验收，不纳入本次 commit |

**可复现验证。** 将全新 `97c9dc1` Git archive 解包到系统临时目录，仅复制新增回归时，未修复 TypeScript 为 35 通过、62 失败（包含失败父测试）；Python 客户端新增回归失败，旧 HIL 对缺失 HE20 抛出 KeyError。覆盖本轮明确列出的 11 份实现、测试和契约文件后，便携 Node 24.20.0 下 `npm run check` 241/241；完整工作区同一命令 363/363。两者均包含严格类型检查、Web 构建，0 失败、0 跳过、0 取消。新增定向回归在全局 Node 24.15.0 与便携 24.20.0 下分别 97/97；这不是所有 Node 24 补丁或后续大版本的认证。

已执行 `CC=D:/mingw64/bin/gcc.exe` 环境下的 `python firmware/probe-c5/tools/test_core.py`，7 个 C 主机测试程序均编译、运行成功，另有 49 项 Python 回归及 7 项 pyOCD 传输回归通过。Python 使用已安装的 3.14.3 环境；C 编译采用脚本现有告警和错误选项。测试用模型和 doubles 不建立实体目标、电气或掉电证明。

**协作者改动。** 起始 28 个 modified/untracked 文件中，27 个 SHA-256 完全不变；未跟踪的 `test/c5-security.test.ts` 只把模拟 ABORT 回复的 phase 从 6（ROLLED_BACK）改为 5（ABORTED），其余字节还原比较一致。这是让既有 fixture 满足原契约，没有降低新校验；该协作者文件没有纳入本轮提交。没有修改 VERSION、全局工具链、网络或任何设备。

证据放在忽略的 `build/compatibility-20261129/`：`before-node/`、`before-python-*.log` 保存修复前失败；`isolated-check/`、`workspace-check/` 和两个 `node24.*` 目录保存原始输出及真实退出状态；`firmware-host.log` 保存 C/Python 检查；`owned-source.json` 和 `collaborator-verification.json` 分别核对本轮来源与协作者内容；`checks.json` 汇总结果。没有把该轮合成版本测试记作旧新实体 P4/AP/STA 互联验收，STA 恢复时限和历史恢复脚本的问题继续保留。

## 同日补充：共享看板与 HIL 恢复推进

本轮从 `7f911a3` 继续，沿用 [implementation-status.md](implementation-status.md) 的共享任务看板。最多两个子代理同时工作：固件子代理独占已移交文件，主机子代理独立只读审查；主代理负责集成、全量检查、串口和 Git。文件交接后冻结，不覆盖他人的暂存区，也没有推送、改版本或烧录。

**另一实现已集成。** 原有28个协作文件先按 SHA-256 建立基线，经独立审查后，投影到系统临时目录中的 `7f911a3` Git archive，复用已安装依赖。Node 24.20.0 下类型检查、Web构建和363/363测试通过，精确提交为 `b65cabf`。该提交覆盖 HTTP 信任边界、有界设备/P4调度、会话与迟到响应归属，以及控制台开发和预算检查；没有混入当时进行中的 HIL 改动。`docs/development/multi-device.md` 中207/207仍是此前运行记录，不代替此次结果。

**HIL 期限与停止规则已验证。** `9883740` 交付 `hil-chain.ts`、新 `hil-recovery.ts`、正式回归和两份用法文档。请求独占范围覆盖响应体，恢复请求使用剩余绝对期限；refresh直接返回详情，不再紧跟重复GET。网络、Abort、JSON解析失败、结果未知或期限到期后停止后续RPC，包括清理；仅停用此维护入口私有Registry的后台维护。显式 `--reboot-sta` 在双端空闲预检后发送一次重启，在从REBOOT请求开始的同一90秒预算内检查恢复、新会话、DAP INFO、释放及空闲状态，默认不重启。

新HIL回归26/26、原有主动/预检回归11/11通过，独立互审未发现阻断问题。主代理集中执行 `npm run check`，类型检查、Web构建及389/389测试通过，无失败、跳过或取消。修复前证据是旧 `detailWhenReady` 函数源码快照的VM回归：45秒预算内的函数在46秒才交付响应体仍成功；不是旧整仓或真机复现。

**首次真实重启验收未通过，停止行为符合设计。** COM10实际独占打开后，P4到AP/STA的只读预检通过：固定身份、AP/STA角色、STA HE20、空闲租约/OTA和四组空CONFIG均符合要求。随后主动HIL抵达STA重启阶段，重启确认后第一次STA refresh收到完整 `OFFLINE`，但被传输层归为 `p4_outcome_unknown`；工具退出1，没有重放REBOOT或发送清理RPC。距该轮退出超过60秒后，独立只读预检重新通过，双端无租约、OTA phase=0、CONFIG为空且STA HE20；该读回不证明90秒恢复通过。

**该分类断环已修复。** 两位子代理分别核对 P4 `process_link`、AP `peer_rpc` 和link service：当前实现的规范WRITE OFFLINE发生在RPC尚未提交时。`adc0294` 只对通过CRC、flags及op/sequence关联检查的最终WRITE、空数据、两种规范total/offset形状解除未知标志。READ/CANCEL OFFLINE、TIMEOUT/IO、畸形或丢失响应仍未知，底层不自动重放。新增20项回归先出现8个预期失败，再31/31通过；定向断言明确拒绝时dispatch=0，丢最终回复时dispatch=1且仅一帧。最终独立互审通过，集中 `npm run check` 类型检查、Web构建和409/409测试通过，无失败、跳过或取消。

修复后的独立真实HIL退出0：20轮PING、pyOCD 0.46.1 INFO、同步/异步各8条响应逐字节且按顺序一致、串口重连和释放均通过。STA从单次REBOOT请求开始至新会话、DAP INFO、释放及最终空闲refresh用时 **19.107秒**，在90秒总预算内；两端身份保持、STA HE20、无待启动OTA且CONFIG为空。该结果只覆盖现有实体P4/AP/STA链路及INFO业务，不证明目标SWD或总线事务。不同固件构建仍须分别核对来源；产品版本或TBLK版本1不提供该保证的能力协商。

随后为补齐既定重启证据，只追加一轮带审计的真实HIL，没有再次运行软件全量检查。复用现有 `serial_log.py`，在HIL前开始COM8只读采集，不启用 `--reset`，打开前将RTS/DTR设为false，采集不主动复位；以Node内置diagnostics channel记录HTTP方法、脱敏路径和状态，不读取或重复响应体。最终HIL与采集进程均退出0：HTTP只有一次REBOOT请求及一次200确认，9501字节串口日志中只有一次 `SW_CPU` 软件重启，启动ELF摘要前缀 `5541264bc` 与现有STA产物匹配，无所检查的panic/watchdog标记。**从REBOOT请求开始的完整业务恢复为19.402秒**，包含确认、恢复观察、新会话、DAP、释放和最终空闲读回；20轮PING、同步/异步各8条逐字节比较及pyOCD INFO同时通过。两次通过是两个独立运行，各一次重启；首次失败仍单独保留，不是自动重放。

本轮只离线检查已有P4/AP/STA镜像元数据及SHA-256，并核对历史烧录/启动记录，没有重新构建、烧录或独立读回当前Flash。AP/STA本地产物的ELF摘要分别以前缀 `8c11cd876`、`5541264bc` 开头；P4本地产物的应用版本为构建来源字符串 `e17678e-dirty`，不是根目录产品VERSION的替代值。这些来源限制记入 `firmware-provenance.json`；本次真实结果仅覆盖当前既有部署，不能扩展为所有历史/第三方TBLK版本1的兼容证明。

**此前浏览器未验收（下节已补齐部分范围）。** 读取窗口仅得到禁用窗格，激活失败；按要求改为新Chrome会话后，浏览器接入服务不可用，原生Chrome启动又等待审批超时。没有取得新浏览器中的页面交互、桌面或移动端实际渲染证据。仅用于软件浏览器验收的空配置loopback Gateway已停止，未留下本轮测试服务；没有操作电脑Wi-Fi或关闭他人进程。

原始证据统一放在忽略目录 `build/recovery-integration-20261129/`：`checks.json`汇总最终结果；`collaborator-baseline.json`、`host-check.json/.log`、`hil-frozen.json`、`final-check.json/.log`、`offline-final-check.json/.log`保存输入范围和检查；`browser-attempt.json`、`firmware-provenance.json`保存限制。`preflight/`、`reboot-sta/`、`post-stop-preflight/`、`reboot-sta-known-offline/`、`reboot-sta-audited/`各自包含诊断父进程记录的命令、stdout/stderr和真实退出码；`reboot-http.jsonl`、`sta-audited-boot.log`及`audited-capture.json`对应最后一轮重启审计。可执行隔离副本位于系统临时目录，未进入正式测试发现范围；凭据仍留在忽略的 `.local/`。

## 同日补充：内置浏览器验收

本轮从 `0b00488` 继续。ChatGPT 内置浏览器已可用，替代前轮接入阻塞；此前的审批超时和失败记录仍保留。先使用无 C5 配置、关闭发现的隔离 loopback Gateway 验证软件，再使用现有双 C5 配置验证实际 P4/AP/STA；没有修改凭据、电脑网络或设备固件。

| 浏览器范围 | 已验证结果 | 验收边界 |
|---|---|---|
| 主导航与路由 | 五个主导航、空态、未知路由、返回及前进/后退；键盘跳转到 main-content；桌面与 390×844 移动布局 | 已浏览所有 STA 子页；页面可见不等于所有硬件操作可用 |
| 原型模拟器 | 添加与重复添加禁用、获取/释放会话、刷新恢复会话；中文/表情/特殊字符 52 字节准确回显；4098 字节拒绝后仍可发送 12 字节数据 | 软件模拟，不是无线字节准确度或目标硬件证明 |
| Gateway 断线恢复 | 实际停止后显示未连接；同端口恢复后旧设备/会话状态清理并可重新添加 | 本轮独占的隔离进程，不涉及其他服务 |
| P4/AP/STA | COM10 打开与 PING；AP/STA 分别绑定 p4-local/p4-peer 并核对身份、角色和路径；STA 信道6、HE20已协商 | 当前既有部署；USB速度由界面明确显示未报告，不据此推断带宽 |
| 真实 DAP INFO | STA 会话内发送 `00 f0`，收到 `00023100`（4 B）；畸形 `00 f` 被拒绝且保留输入及上一响应；会话成功释放并禁用发送 | 页面单次记录146.38 ms，仅为观测，不作性能结论；未启动OpenOCD/pyOCD/USB-IP适配器 |
| 子页与操作保护 | 概览、引脚、协议事务、调试后端、固件更新、无线页均实际导航；未持有会话时写入/扫描按钮禁用；OTA空闲、无待确认启动 | 未配置引脚、执行目标总线、上传/激活OTA、扫描或切频 |
| 移动端 | STA六个子页在390px viewport下的documentWidth均等于clientWidth（375px），无整页横向溢出，导航焦点为c5-page-title；原型按钮44px | 保留桌面及移动端JPEG截图；不是所有设备/浏览器组合认证 |

**首次串口写入失败仍待定位。** 由受限Node子进程启动的Gateway成功打开端口后，首次PING返回 `Writing to COM port (GetOverlappedResult): Invalid handle`。客户端使该连接失效并关闭端口，没有自动重连或重放。停止该进程后，以相同配置启动独立系统进程，浏览器完成上述真实链路及DAP INFO。当前证据不能确定是进程环境、驱动或其他原因；后续通过不表示根因已修复。

**浏览器发现的缓存在线缺陷已修复。** 点击“断开P4”后，链路看板已标为未连接，但统计和设备卡片仍使用Registry列表缓存中的 `connected:true`，显示2台在线并提供控制入口。控制台现复用看板已有的 `deviceConnectionState()`，统一统计、卡片、获取控制权、六个设备子页及导航自动读取的判定；P4不可用、Gateway失败或所选路径与绑定路径不符时禁用设备操作。缓存、路由和原会话保留，释放会话仍可用；P4失败不禁用直连Wi-Fi设备。没有修改Gateway、固件、后台轮询或重放规则。

新增4项正式回归覆盖P4断开、P4状态读取失败、Gateway不可达和路径不匹配。先添加的3项回归在旧实现上失败；修复后隔离编译及两份聚焦测试40/40通过。主代理独立检查差异，集中运行Node 24.20.0的 `npm run check`，严格类型检查、Web构建及 **413/413** 通过，0失败、跳过或取消。这是本轮新运行，前轮409/409记录保留为历史结果。

随后用修复后的构建重新启动独占loopback Gateway，浏览器选择COM10、PING并分别绑定AP/STA。在线数量为2时点击断开，立即读回0台在线，两张卡片均为“P4未就绪”，不再显示可获取控制权；STA页面的获取、读取状态和DAP发送均禁用。此轮未获取会话或执行DAP；前表DAP结果来自本轮较早的独立浏览器操作。结束后已断开P4、关闭本轮全部临时Gateway并确认监听端口释放；viewport临时设置已恢复，未关闭他人进程。原型和真实链路页面最终采集的error/warn日志均为空，首次串口失败另行保留。

证据留在忽略目录 `build/browser-acceptance-20261129/`：`prototype.json`、Gateway停止/恢复JSON、桌面及移动端JPEG、AP/STA与DAP的DOM快照保存操作结果；`p4-first-failure-*`与`p4-elevated-ping-dom.txt`保留首次失败及独立进程通过；`ui-online-before.log`、`ui-online-after.log`、`final-check.json/.log`保存回归和实际退出状态；`online-fix-connected-dom.txt`、`online-fix-disconnected-dom.txt`、`online-fix-browser.json`、`online-fix-actions.json`及`desktop-p4-disconnected-fixed.jpg`保存修复后的真机浏览器复验；`cleanup.json`、`online-fix-cleanup.json`及`checks.json`记录收尾与范围。原始日志、截图、临时脚本和本机配置均不提交。

## 尚未闭环的功能

按[人工目标接入指南](target-hardware-acceptance.md)确认目标板型号、I/O 电压、独立供电、SWD 线序和 UART/SPI/I2C 夹具后，才能实测目标协议正向事务。SWD 应接 STA C5 GPIO8/9；AP 对应引脚被 P4 SPI link 占用，两板 3V3 不并联。UART 回环、SPI 已知响应端、I2C 地址与上拉分别确认，不能从 INFO 或拒绝结果推定其可用。

以下仍是独立的交付或验收门槛：真实SWD/GDB/Flash与UART/SPI/I2C收发；STM32目标bootloader；Hosted C5独立工程；P4原生USB CMSIS-DAP v2 Bulk；USB/IP Windows VHCI与系统枚举；目标OTA安装、断点/掉电恢复；真实电气波形、误帧率和有效带宽；双STA切频；新旧实体固件逐组合互联；尚未执行的浏览器硬件操作。STA在当前部署的90秒INFO业务恢复已于本轮通过，不再列为同一未完成项。前序[多后端记录](debug-backend-validation-2026-11-29.md)中的pyOCD旧回调限制和OpenOCD WSA 10035告警也继续保留。
