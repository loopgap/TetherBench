# 任务看板 — 产品成熟度闭环

本轮目标：把 `0.0.1-alpha` 原型推进到成熟、全面、高性能且稳定的可交付状态。
多代理并发研究、推进、审查，协调者为唯一写者（代理只回报，不改共享文件）。

## 工作流状态

| # | 工作流 | 负责 | 范围 | 状态 | 验收证据 |
|---|---|---|---|---|---|
| 1 | Gateway 一致性契约 + 测试门禁 | 协调者 | `contracts/`、`test/` | ✅ | 契约冻结；一致性 20 项 |
| 2 | Node 参考实现硬化 | 协调者 | `apps/gateway/` | ✅ | 安全审查 2 MEDIUM + 正确性审查 4 HIGH 全修 |
| 3 | Go 等价 Gateway | go-agent + 协调者修 | `gateway-go/` | ✅ | 一致性 20/0、差分 5/5、稳定 3/3、`-race` 干净 |
| 4 | Rust 等价 Gateway | rust-agent + 协调者修 | `gateway-rs/` | ✅ | 一致性 20/0、差分 5/5、稳定 3/3、clippy 干净、单测 12/12 |
| 5 | 差分等价测试 | 协调者 | `test/differential.test.mjs` | ✅ | 抓到 Go 1 CRITICAL + Rust 4 分歧，全部回归化 |
| 6 | 稳定性/压力测试 | 协调者 | `test/stability.test.mjs` | ✅ | 并发混合负载 + 故障注入 + 敌意输入 |
| 7 | 端到端集成测试 | 协调者 | `test/integration.test.mjs` | ✅ | gateway+simulator+CLI+console 闭环 5/5 |
| 8 | 基准套件（ADR 0001 数据） | 协调者 | `bench/` | ✅ | 三实现 ×3 取中位，见下表 |
| 9 | CLI 客户端 | cli-agent | `apps/cli/` | ✅ | selftest 对 Node/Go/Rust 三实现均 32/0 |
| 10 | 模拟器多探针 + 故障注入 | simulator-agent | `apps/simulator/` | ✅ | 52 契约断言全过；64 上限钳制；5 回归测试 |
| 11 | 控制台 UI 硬化与重设计 | console-agent + 协调者修 | `apps/console/` | ✅ | 审查 2 HIGH + 2 MEDIUM 全修，headless Edge 实测 |
| 12 | CI 管线硬化 | ci-agent | `.github/` | ✅ | 5 作业；CLI selftest + 差分接入门禁 |
| 13 | 安全审查 | security-agent | 只读全仓 | ✅ | 无 CRITICAL/HIGH；发现项全修 |
| 14 | 正确性审查（Node + Go） | 审查代理 ×2 | 只读 | ✅ | Node 4H+3M、Go 1C+4H+6M，全部处理 |
| 15 | firmware/probe-c5 脚手架 | firmware-agent | `firmware/probe-c5/` | ✅ | 诚实存根，零臆造引脚；宿主语法检查通过 |

## 等价实验数据（ADR 0001，Windows 11 / Node v24.14.0，同一次调用内各 3 次取中位）

`TETHERBENCH_REPEATS=3 node bench/compare.mjs`，并发 32，三实现连续测量：

| 指标 | Node 参考 | Go（仅标准库） | Rust（仅 std） | 稳定性 |
|---|---|---|---|---|
| 一致性门禁 ×3 | 20/0 | 20/0 | 20/0 | 确定 |
| 冷构建 | 无构建步 | 12.8 s | 9.0 s ※ | 稳定 |
| 热构建 | — | 0.8 s | 3.7 s ※ | 稳定 |
| 产物体积 | 13 KB 源 | 6 929 KB | **260 KB** | 确定 |
| 空闲内存 | 75.9 MB | 19.2 MB | **5.7 MB** | 稳定 |
| 空闲 CPU | 0–1.4% | **0%** | 1.1–2.5% † | 稳定（4 次采样） |
| 生命周期 mean | 2.12 ms | 2.47 ms | 1.99 ms | **不稳定** |
| 生命周期 p99 | 4.58 ms | 5.88 ms | 5.43 ms | **不稳定** |
| 吞吐 @20 设备 | 3 688 rps | 3 148 rps | 3 388 rps | **不稳定** |
| 请求失败 / 泄漏 | 0 / 无 | 0 / 无 | 0 / 无 | 确定 |

※ Rust 计时含 vcvars 启动开销（约 3–4 s），与 Go 纯 `go build` 不完全同口径。
† Rust 空闲 CPU 来自 accept 循环的 1ms sleep 轮询（`gateway-rs/src/main.rs` 的 `serve()`），Go/Node 用阻塞 accept 故为 0%。属可修复实现缺陷，非语言成本；修复后应与 Go 同量级，故不构成对 Rust 的反对理由。

**延迟/吞吐不可用于选型**：同一份代码前后两轮测量延迟排序发生翻转（一轮 Node 最慢、另一轮 Node 最快），三者差异落在 ±30% 量级而轮次漂移同量级。可用于决策的是确定性差异——内存与产物体积差一个数量级。方向上倾向 Rust，但 ADR 0001 的最终锁定仍待调试后端接入路径验证（硬件工具链缺失阻塞）。详见 [`adr/0001-gateway-runtime.md`](adr/0001-gateway-runtime.md)。

## 共享契约

所有 Gateway 实现以 [`contracts/gateway-conformance.md`](../contracts/gateway-conformance.md) 为行为真源，
输入向量来自 [`contracts/test-vectors/conformance.json`](../contracts/test-vectors/conformance.json)。验证机制见 [`adr/0003`](adr/0003-conformance-and-differential-testing.md)。

```powershell
npm run check                                    # Node 全套件（38 测试）
node bench/compare.mjs                           # 三实现等价对比
node apps/cli/tetherbench.mjs selftest --url ... # 任意实现的 32 步冒烟
```

## 关键决策与发现

- **差分测试的价值**：固定向量只覆盖已知期望；差分测试用组合缺陷输入逐字段比对，抓到了一致性测试永久看不见的真实缺陷——Go 的 exchange 端点对非对象 JSON 体 panic 返回零字节（CRITICAL）、Go 重复 Origin 头绕过 CSRF 检查（HIGH）、Rust 设备名裁剪语义分歧、Rust 缺少点段归一化。每抓到一个，就往语料加一条回归。
- **契约必须精确到能区分"合规差异"与"缺陷"**：非法百分号编码上 Go 传输层拒绝、Node 应用层拒绝，两者都 400 且 fail-closed，是合规差异；据此精确化契约并给该语料标 `statusOnly`，而非强行统一或放宽整个比对。
- **Windows 平台陷阱**：`accept()` 返回的 socket 继承 listener 非阻塞模式（Unix 不会），导致 Rust keep-alive 第二请求 ECONNRESET；`child.kill('SIGTERM')` 在 Windows 是 `TerminateProcess`，信号 handler 不运行；Git Bash 的 GNU `link.exe` 遮蔽 MSVC 链接器。均已处理或在文档中标注。

## 待修项（不需硬件，可立即推进）

- **Rust 空闲 CPU 轮询**：`gateway-rs/src/main.rs` 的 `serve()` 用 1ms sleep 轮询 accept，空闲占用 1.1–2.5%（Go/Node 为 0%）。改为阻塞 accept（独立线程或事件驱动）即可消除。注意其注释已记录历史：曾因轮询睡眠过长导致每请求 +50ms，修复时须避免重蹈——阻塞 accept 需确保关闭时能被唤醒（可用 `SO_REUSEADDR` + 自连接，或 `poll`/IOCP）。
- **前端选型实验未做**：`apps/console/` 是零依赖无构建步实现，从未与任何框架对照；`docs/upstream/research.md` 要求的比较仍空缺。
- ~~**空闲 CPU 未纳入 `bench/compare.mjs`**~~：✅ 已闭合——compare 现于零请求窗口采样 CPU 时间增量与工作集（`TETHERBENCH_IDLE_SAMPLE_MS`，默认 3s），三实现复测 node 0% / go 0% / rust 3.43%。

## 未解决的阻塞（需硬件或授权）

- 无 ESP-IDF：Probe C5 固件仅能宿主语法检查，`idf.py build` 未验证。
- 无 OpenOCD/pyOCD/probe-rs 及 STM32 硬件：ADR 0001 调试后端接入路径无法验证，语言最终选型据此保留。
- ADR 0002（探针管理协议与数据面）仍开放；数据面二进制/流式传输未实现。
- 分支保护、CODEOWNERS、release/tag 需仓库所有者显式授权，本轮未触碰。

## 约束（全代理遵守）

- 不提交 SDK、工具链缓存、凭据、构建产物（`target/`、`bin/`、`*.exe`、`bench/results/`）。
- 不改 `VERSION`、不打 tag、不发 release、不改远端保护设置。
- 仅监听 `127.0.0.1`；未认证 API 不暴露到回环之外。
