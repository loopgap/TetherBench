# 任务看板 — 产品成熟度闭环

协调文件。各并发代理回报后由协调者统一更新，避免并发写冲突。
目标：把 `0.0.1-alpha` 原型推进到成熟、全面、高性能且稳定的可交付状态。

## 工作流状态

| # | 工作流 | 负责 | 文件范围 | 状态 | 验收 |
|---|---|---|---|---|---|
| 1 | Gateway 一致性契约 + 测试门禁 | 协调者 | `contracts/`、`test/conformance.test.mjs`、`apps/gateway/server.mjs` | ✅ 完成并提交 | Node 参考实现 20/20，全套件 25/25（commit fd8389b） |
| 2 | Rust 等价 Gateway（ADR 0001 候选） | rust-agent | `gateway-rs/` | 🔄 进行中（已 ping 性能缺陷，代理修复中） | 一致性须 20/0；实测两缺陷：200 并发 ECONNRESET、每请求 ~50ms（Node 的 ~25×，300 轮 75.9s vs 0.73s）。修复后须重测 |
| 3 | Go 等价 Gateway（ADR 0001 候选） | go-agent | `gateway-go/` | ✅ 完成并提交 | 一致性 20/0（协调者独立复测）；7.1MB；冷 11s/热 0.6s |
| 4 | 安全审查 | security-agent | 只读全仓 | ✅ 完成 | 无 CRITICAL/HIGH；2 MEDIUM + 6 LOW 已由协调者修复（见提交） |
| 5 | 基准测试套件（产出 ADR 0001 数据） | 协调者 | `bench/` | ✅ 完成并提交 | compare.mjs 三路径验证；node/go 数据已出，待 rust |
| 6 | 控制台 UI 硬化与重设计 | console-agent | `apps/console/` | ✅ 完成（协调者复测 25/25，sink grep 干净） | 2s 轮询+离线态+错误码指引+键盘导航+a11y；暗/亮双主题设计令牌 |
| 7 | 模拟器多探针 + 故障注入 | simulator-agent | `apps/simulator/` | 🔄 进行中 | 语法门禁通过；待代理报告 + 复测 |
| 8 | CI 管线硬化 | ci-agent | `.github/` | ✅ 完成并提交 | 协调者本地实跑复核：docs-check、security-scan、run-conformance（Node 20/0）均 exit 0 |
| 9 | 差分等价测试 | 协调者 | `test/differential.test.mjs` | ✅ 完成并提交 | 自检 3/3、对 Go 3/3；抓到并修正契约中百分号编码歧义 |
| 10 | CLI 客户端（补 IDE/CLI/Agent 面） | cli-agent | `apps/cli/` | ✅ 落地（协调者复测中） | `selftest` 对 Node 32/0、Go 32/0 双绿（协调者实测）；Rust 待其修好再测 |
| 11 | Go 实现对抗审查 | go-reviewer | 只读 `gateway-go/` | 🔄 进行中 | 差分/并发/排空/关闭语义分歧清单 |
| 12 | 控制台对抗审查 | react-reviewer | 只读 `apps/console/` | ✅ 完成 | 无 CRITICAL；2 HIGH+2 MEDIUM 已由协调者修复并 headless Edge 实测（commit b03b9f7） |
| 13 | 文档/ADR/README 更新 | 协调者 | `docs/`、`README.md`、`CHANGELOG.md` | ⏳ 待 Rust 数据与审查结果 | ADR 0001 由待决转决策 |

## 已测数据（ADR 0001，本机 Windows 11 / Node v24.14.0，冷/热各 3 次取中位）

`TETHERBENCH_REPEATS=3 node bench/compare.mjs --only node,go`，并发 32：

| 实现 | 一致性 ×3 | 冷构建 | 热构建 | 产物大小 | 空闲 RSS | 生命周期 mean | 生命周期 p99 | 吞吐 dev=1/5/20 (rps) | 失败/泄漏 |
|---|---|---|---|---|---|---|---|---|---|
| Node 参考 | 20/0 ×3 | 无构建步 | — | 13 KB 源 | ~72 MB | 2.95 ms | 6.86 ms | 1480 / 3049 / 2750 | 0 / 无 |
| Go (std) | 20/0 ×3 | 14.4 s | 0.83 s | 7.09 MB | ~19.6 MB | 2.01 ms | 4.95 ms | 1639 / 3195 / 3419 | 0 / 无 |
| Rust | 待补 | 待补 | 待补 | 待补 | 待补 | 待补 | 待补 | 待补 | 待补 |

方向性结论（待 Rust 补齐后定稿）：
- **内存**：Go 空闲 RSS ~19.6 MB，Node ~72 MB，约 3.7× 差距。Go 编译为单一原生二进制，无 V8 堆基线。
- **延迟**：Go 生命周期 mean 2.01ms / p99 4.95ms，Node 2.95ms / 6.86ms，Go 低约 28–32%。
- **规模吞吐**：20 设备下 Go 3419 rps、Node 2750 rps，Go 高约 24%；且 Go 吞吐随设备数上升更平稳。
- **构建成本**：Node 无构建步、零产物；Go 冷构建 14.4s（含 `go clean -cache`）、热 0.83s、7.09MB 产物。
- **稳定性**：两者 3×一致性全绿，工作负载 0 请求失败、0 状态泄漏。

> 注：延迟含 Node 客户端 `fetch` 开销，为两实现的共同基线；本机单跑仍不足以覆盖跨平台/负载谱，正式发布前应在目标部署环境复测。ADR 0001 的门槛还包括 OpenOCD/probe-rs 接入路径验证，该项因无硬件工具链仍未完成，故语言决策可先定"倾向 Go"，最终锁定待调试后端接入验证。

## 共享契约

所有 Gateway 实现以 [`contracts/gateway-conformance.md`](../contracts/gateway-conformance.md) 为行为真源，
输入向量来自 [`contracts/test-vectors/conformance.json`](../contracts/test-vectors/conformance.json)，
黑盒验证：

```powershell
$env:TETHERBENCH_TARGET_URL='http://127.0.0.1:<port>'; node --test test/conformance.test.mjs
```

## 约束（全代理遵守）

- Node 原型保持为参考实现，不被替换；Rust/Go 是 ADR 0001 等价实验。
- 不提交 SDK、工具链缓存、凭据、构建产物（`target/`、`bin/`、`.exe`）。
- 不改 `VERSION`、不打 tag、不发 release、不改远端保护设置。
- 仅监听 `127.0.0.1`；未认证 API 不得暴露到回环之外。

## 决策日志

- 2026-12-02：本机有 Go 1.27.3 / Rust 1.99.1 / Node 24.14，ADR 0001 等价实验现在可执行（之前 roadmap 记为阻塞）。
- 2026-12-02：一致性契约冻结为原型级公共接口，三实现共用同一黑盒测试。
