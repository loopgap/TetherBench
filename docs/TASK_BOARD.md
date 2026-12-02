# 任务看板 — 产品成熟度闭环

协调文件。各并发代理回报后由协调者统一更新，避免并发写冲突。
目标：把 `0.0.1-alpha` 原型推进到成熟、全面、高性能且稳定的可交付状态。

## 工作流状态

| # | 工作流 | 负责 | 文件范围 | 状态 | 验收 |
|---|---|---|---|---|---|
| 1 | Gateway 一致性契约 + 测试门禁 | 协调者 | `contracts/`、`test/conformance.test.mjs`、`apps/gateway/server.mjs` | ✅ 完成 | Node 参考实现 20/20，`npm run check` 25/25 |
| 2 | Rust 等价 Gateway（ADR 0001 候选） | rust-agent | `gateway-rs/` | 🔄 进行中 | 过 `TETHERBENCH_TARGET_URL` 一致性测试 |
| 3 | Go 等价 Gateway（ADR 0001 候选） | go-agent | `gateway-go/` | 🔄 进行中 | 过 `TETHERBENCH_TARGET_URL` 一致性测试 |
| 4 | 安全审查 | security-agent | 只读全仓 | 🔄 进行中 | CRITICAL/HIGH 清单 |
| 5 | 基准测试套件（产出 ADR 0001 数据） | 协调者 | `bench/` | ⏳ 待 2/3 完成 | 冷/热构建、内存、延迟对比 |
| 6 | 文档/ADR/路线图更新 | 协调者 | `docs/`、`CHANGELOG.md` | ⏳ 待数据 | ADR 0001 由待决转决策 |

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
