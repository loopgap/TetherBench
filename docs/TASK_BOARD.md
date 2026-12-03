# 任务看板 — 产品成熟度闭环

本轮目标：把 `0.0.1-alpha` 原型推进到成熟、全面、高性能且稳定的可交付状态。
多代理并发研究、推进、审查，协调者为唯一写者（代理只回报，不改共享文件）。

> **2026-12-03 合并说明（codex/integration-20261201 并入）。** 下面"工作流状态"表与
> 基准数据是 `feat/product-maturity` 上一轮的验收记录，数字（一致性 29/0、CI 7 作业、
> 模拟器 5 回归测试等）反映的是当时的 Node 参考实现 `apps/gateway/server.mjs`。合并后
> 参考实现已迁移到 TypeScript `apps/gateway/server.ts`，下列事实**已被本轮重测取代**，
> 阅读下表时以本节为准：
> - 参考实现：`apps/gateway/server.ts`（Node 24 类型擦除直接运行 `.ts`）；`server.mjs` 已删除。
> - 一致性套件现为 **30 项**，差分 **13 项**；三实现（TS 参考、Go、Rust）本轮均实测
>   一致性 30/0、差分 13/0（Go/Rust 经 `TETHERBENCH_DIFF_*` 指向各自二进制）。
> - 模拟器已简化为**单探针**（舰队 `--probes`/`--faults` 模式移除），故"模拟器多探针 +
>   故障注入"行的 `apps/simulator/probe.test.mjs`（5 测试）已删除；其负载/故障价值由
>   `test/stability.test.mjs`（3/3）覆盖。
> - CI 现为 **8 作业**（新增 `firmware` 主机侧 Python 检查），并把 `.mjs` 契约套件纳入
>   `npm run check`（此前 glob 只含 `.test.ts`，契约套件会静默不跑）。
> - ADR 编号撞车已归并：契约/差分 ADR 由 `0003` 重编号为 **`0010`**，目标 MCU OTA 由
>   `0004` 重编号为 **`0011`**（见 [ADR 索引](adr/README.md) 的编号说明）。

## 工作流状态

| # | 工作流 | 负责 | 范围 | 状态 | 验收证据 |
|---|---|---|---|---|---|
| 1 | Gateway 一致性契约 + 测试门禁 | 协调者 | `contracts/`、`test/` | ✅ | 契约冻结；一致性 29 项 |
| 2 | Node 参考实现硬化 | 协调者 | `apps/gateway/` | ✅ | 安全审查 2 MEDIUM + 正确性审查 4 HIGH 全修 |
| 3 | Go 等价 Gateway | go-agent + 协调者修 | `gateway-go/` | ✅ | 一致性 29/0、差分 13/13、稳定 3/3、集成 5/5、selftest 32/0、`gofmt`/`go vet`/build 干净（无进程内测试，`-race` 不适用） |
| 4 | Rust 等价 Gateway | rust-agent + 协调者修 | `gateway-rs/` | ✅ | 一致性 29/0、差分 13/13、稳定 3/3、集成 5/5、selftest 32/0、clippy 干净、单测 13/13 |
| 5 | 差分等价测试 | 协调者 | `test/differential.test.mjs` | ✅ | 第二轮抓到三实现帧/安全分歧 15 项，逐条裁决并回归化（裁决表见 ADR 0010，为单一真源） |
| 6 | 稳定性/压力测试 | 协调者 | `test/stability.test.mjs` | ✅ | 并发混合负载 + 故障注入 + 敌意输入 |
| 7 | 端到端集成测试 | 协调者 | `test/integration.test.mjs` | ✅ | gateway+simulator+CLI+console 闭环 5/5 |
| 8 | 基准套件（ADR 0001 数据） | 协调者 | `bench/` | ✅ | 三实现 ×3 取中位，见下表 |
| 9 | CLI 客户端 | cli-agent | `apps/cli/` | ✅ | selftest 对 Node/Go/Rust 三实现均 32/0 |
| 10 | 模拟器多探针 + 故障注入 | simulator-agent | `apps/simulator/` | ✅ | 52 契约断言全过；64 上限钳制；5 回归测试 |
| 11 | 控制台 UI 硬化与重设计 | console-agent + 协调者修 | `apps/console/` | ✅ | 第一轮 2H+2M、第二轮 1 MEDIUM+3 LOW 全修；XSS/CSP/会话令牌零暴露（浏览器实测）；溢出修复 1024px+375px 双视口实测 |
| 12 | CI 管线硬化 | ci-agent | `.github/` | ✅ | 7 作业（node/go/rust/windows-rust/windows-node/security/docs）；CLI selftest + 差分接入门禁 |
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

可用于决策的只有确定性差异：**空闲内存差一个数量级**（且是唯一可排序的性能指标）、**产物体积差一个数量级**。方向上倾向 Rust，但 ADR 0001 自定的最高权重项（调试后端生态集成成本）仍待验证——硬件互操作被工具链缺失阻塞，桌面研究本轮进行中。详见 [`adr/0001-gateway-runtime.md`](adr/0001-gateway-runtime.md)。

## 共享契约

所有 Gateway 实现以 [`contracts/gateway-conformance.md`](../contracts/gateway-conformance.md) 为行为真源，
输入向量来自 [`contracts/test-vectors/conformance.json`](../contracts/test-vectors/conformance.json)。验证机制见 [`adr/0010`](adr/0010-conformance-and-differential-testing.md)。

```powershell
npm run check                                    # Node 全套件（535 测试）
node bench/compare.mjs                           # 三实现等价对比
node apps/cli/tetherbench.mjs selftest --url ... # 任意实现的 32 步冒烟
```

## 关键决策与发现

- **差分测试的价值**：固定向量只覆盖已知期望；差分测试用组合缺陷输入逐字段比对，抓到了一致性测试永久看不见的真实缺陷——Go 的 exchange 端点对非对象 JSON 体 panic 返回零字节（CRITICAL）、Go 重复 Origin 头绕过 CSRF 检查（HIGH）、Rust 设备名裁剪语义分歧、Rust 缺少点段归一化。每抓到一个，就往语料加一条回归。
- **第二轮：HTTP 帧与边界（对抗性审查 + 裸套接字探针）**：三实现共查出 15 项分歧，逐条裁决为「缺陷」（修实现）或「合规差异」（精确化契约并标注比对模式）。**裁决表是单一真源，见 [ADR 0010](adr/0010-conformance-and-differential-testing.md)**，本看板不重复列举以免计数漂移。概要：多数为 Rust 手写解析器的帧/安全缺陷（HEAD 发体、CL+TE 走私、超大头部零字节、Origin/Host fail-open、Expect 死锁等），也有 Node 自身的重复 Host 放行与 Go 的边界检查顺序、`%2e` 漏归一化——即"参考实现"不等于"契约"，Node 自己也有缺陷。
- **审查代理结论必须独立复核**：本轮 Rust 审查报告一度落盘为 0 字节，只剩标题；且代理声称的缺陷需协调者用裸套接字探针逐条实测坐实后才动手。另发现差分装置自身有假阴性（重复 Origin 用例用 `String.replace` 改写目标请求，只替换首个 Host 行，Origin 残留参考端口 → 两边都 403 假通过），根因是"跨 base 字符串替换"，修正为按各 base 自身构造请求。
- **契约必须精确到能区分"合规差异"与"缺陷"**：非法百分号编码上 Go 传输层拒绝、Node 应用层拒绝，两者都 400 且 fail-closed，是合规差异；据此精确化契约并给该语料标 `statusOnly`，而非强行统一或放宽整个比对。判定缺陷的准绳是 RFC 的 MUST（如 RFC 9112 §3.2 的"恰好一个 Host"），多数票只在 RFC 允许多种处置时用作 tie-breaker；且"参考实现的行为"不等于契约——Node 自己也有缺陷（重复 Host 放行），参考实现服从契约而非相反。
- **Windows 平台陷阱**：`accept()` 返回的 socket 继承 listener 非阻塞模式（Unix 不会），导致 Rust keep-alive 第二请求 ECONNRESET；`child.kill('SIGTERM')` 在 Windows 是 `TerminateProcess`，信号 handler 不运行；Git Bash 的 GNU `link.exe` 遮蔽 MSVC 链接器。均已处理或在文档中标注。

## 待修项（不需硬件，可立即推进）

- ~~**Rust 空闲 CPU 轮询**~~：✅ 已闭合——`serve()` 改为阻塞 accept + 独立唤醒线程（轮询 `SHUTDOWN`、置位后自连接唤醒），复测 0.000%。历史陷阱（轮询睡眠过长曾致每请求 +50ms）由"唤醒线程只做 100ms 原子读、accept 本身阻塞"规避，并有 `graceful_shutdown_is_woken_and_bounded` 单测钉住"必被唤醒 + 有界退出"。
- **前端选型实验未做**：`apps/console/` 是零依赖无构建步实现，从未与任何框架对照；`docs/upstream/research.md` 要求的比较仍空缺。
- **CLI H-1 的 Windows 退出码竞态**：审查代理已修（自然退出为主 + 1s unref 兜底强退，避免无条件 `process.exit` 撞上 libuv `uv_async` 句柄 `UV_HANDLE_CLOSING` 断言 → exit 127）。selftest 对三实现复测退出码均 0、5/5 稳定。此项属加固，非阻塞。
- ~~**空闲 CPU 未纳入 `bench/compare.mjs`**~~：✅ 已闭合——compare 现于零请求窗口采样 CPU 时间增量与工作集（`TETHERBENCH_IDLE_SAMPLE_MS`，默认 3s）。修复 Rust 轮询缺陷后复测，三实现 9 个采样全 0.000%（见上表 †）。
- ~~**`cargo-vcvars.bat` 硬编码 VS 路径**~~：✅ 已闭合——改为 vswhere（tier 1）→ 硬编码路径（tier 2）→ 裸 cargo（tier 3）三级定位。**注意 vswhere 对本机 VS 18 BuildTools 返回空**（3.1.7 不报告该版本），故纯换 vswhere 会弄坏本机——tier 2 兜底是必需的。另修了反引号 `for /f` 中带 `(x86)` 路径被 cmd 截断的坑（改 pushd 到目录用裸命令名），并静音 VS18 版 vcvars64.bat 内部 vswhere 的无害 stderr 噪声。CI windows-rust 走 tier 1（runner 是 VS2022）。
- **前端深度审查进行中**：已派只读代理核对 `apps/console/`（XSS/CSP 兼容/会话令牌/可访问性/竞态），重点验证前端是否跟上本轮契约新增的错误码路径（400/431/501）与 `%2e` 归一化。发现项回来后处理。

## 未解决的阻塞（需硬件或授权）

- 无 ESP-IDF：Probe C5 固件仅能宿主语法检查，`idf.py build` 未验证。
- 无 OpenOCD/pyOCD/probe-rs 及 STM32/C5 硬件：ADR 0001 调试后端**生态集成成本的桌面研究已于 2026-12-03 完成**（结论：probe-rs 给 Rust 一条 Go 无等价物的原生路径，强化而非推翻 Rust 倾向；关键事实经 `gh api` 复核，见 [`upstream/research.md`](upstream/research.md)）。**但硬件互操作验证仍阻塞**——probe-rs "支持 ESP32-C5" 目前仅是上游 target 文件在树，未经任何硬件验证，故语言最终选型据此保留。中间步骤：CMSIS-DAP TCP 帧协议层可先以软件对软件方式验证（无需硬件），数据面本身待 ADR 0002。
- ADR 0002（探针管理协议与数据面）仍开放；数据面二进制/流式传输未实现。
- 分支保护、CODEOWNERS、release/tag 需仓库所有者显式授权，本轮未触碰。

## 约束（全代理遵守）

- 不提交 SDK、工具链缓存、凭据、构建产物（`target/`、`bin/`、`*.exe`、`bench/results/`）。
- 不改 `VERSION`、不打 tag、不发 release、不改远端保护设置。
- 仅监听 `127.0.0.1`；未认证 API 不暴露到回环之外。
