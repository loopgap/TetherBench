# 任务看板 — 产品成熟度闭环

协调文件。各并发代理回报后由协调者统一更新，避免并发写冲突。
目标：把 `0.0.1-alpha` 原型推进到成熟、全面、高性能且稳定的可交付状态。

## 工作流状态

| # | 工作流 | 负责 | 文件范围 | 状态 | 验收 |
|---|---|---|---|---|---|
| 1 | Gateway 一致性契约 + 测试门禁 | 协调者 | `contracts/`、`test/conformance.test.mjs`、`apps/gateway/server.mjs` | ✅ 完成并提交 | Node 参考实现 20/20，全套件 25/25（commit fd8389b） |
| 2 | Rust 等价 Gateway（ADR 0001 候选） | rust-agent | `gateway-rs/` | 🔄 进行中（已 ping 状态） | 过 `TETHERBENCH_TARGET_URL` 一致性测试 |
| 3 | Go 等价 Gateway（ADR 0001 候选） | go-agent | `gateway-go/` | ✅ 完成并提交 | 一致性 20/0（协调者独立复测）；7.1MB；冷 11s/热 0.6s |
| 4 | 安全审查 | security-agent | 只读全仓 | ✅ 完成 | 无 CRITICAL/HIGH；2 MEDIUM + 6 LOW 已由协调者修复（见提交） |
| 5 | 基准测试套件（产出 ADR 0001 数据） | 协调者 | `bench/` | ✅ 完成并提交 | compare.mjs 三路径验证；node/go 数据已出，待 rust |
| 6 | 控制台 UI 硬化与重设计 | console-agent | `apps/console/` | ✅ 完成（协调者复测 25/25，sink grep 干净） | 2s 轮询+离线态+错误码指引+键盘导航+a11y；暗/亮双主题设计令牌 |
| 7 | 模拟器多探针 + 故障注入 | simulator-agent | `apps/simulator/` | 🔄 进行中 | 语法门禁通过；待代理报告 + 复测 |
| 8 | CI 管线硬化 | ci-agent | `.github/` | 🔄 进行中 | 待代理报告 + 本地 dry-run 复核 |
| 9 | 文档/ADR/路线图更新 | 协调者 | `docs/`、`CHANGELOG.md` | ⏳ 待数据齐 | ADR 0001 由待决转决策 |

## 已测数据（ADR 0001，本机 Windows 11 / Node v24.14.0，单跑）

| 实现 | 一致性 | 冷构建 | 热构建 | 产物大小 | 空闲 RSS | 生命周期 p99 | 吞吐 dev=1/5/20 (rps) |
|---|---|---|---|---|---|---|---|
| Node 参考 | 20/0 | — | — | 13 KB 源 | 78 MB | 4.6 ms | 1821 / 3820 / 4115 |
| Go (std) | 20/0 | 11.1 s | 0.71 s | 7.09 MB | 18 MB | 5.8 ms | 1691 / 3363 / 3794 |
| Rust | 待补 | 待补 | 待补 | 待补 | 待补 | 待补 | 待补 |

> 单跑数据仅供方向参考；ADR 0001 要求冷/热各 ≥3 次取中位。数据齐后由协调者跑 `TETHERBENCH_REPEATS=3 node bench/compare.mjs` 定稿。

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
