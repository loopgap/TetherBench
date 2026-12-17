# 端口分配约定

多个组件与并发任务都需要监听本机回环端口。本文件是分配真源，避免互相冲突——
端口冲突的失败信息通常是 `server exited early` 或 `ECONNREFUSED`，不会直接说
"端口被占用"，排查成本高。

所有端口**仅绑定 `127.0.0.1`**，从不绑定 `0.0.0.0`。

## 固定分配

| 端口 | 用途 | 来源 |
|---|---|---|
| 4173 | Node 参考 Gateway 默认端口 | `apps/gateway/server.ts`、`apps/cli/lib.ts`、`apps/simulator/probe.ts` 默认值 |
| 4174 | Rust Gateway（CI 作业） | `gateway-rs/src/main.rs`、`.github/workflows/ci.yml` |
| 4175 | Go Gateway（CI 作业） | `gateway-go/main.go`、`.github/workflows/ci.yml` |
| 4310 | 端到端集成套件（CI 作业） | `.github/workflows/ci.yml` |

CI 用固定端口，因为每个作业是独立 runner，不存在竞争。Windows 作业
（`windows-node`、`windows-rust`）复用同一组固定端口：node 作业与其 soak 用
4173，windows-rust 的一致性步骤用 `RUST_GATEWAY_PORT`（4174）。它们各自跑在
独立 runner 上，与 Linux 作业不共存，故复用安全。

## 本地并发任务分段

同一台机器上并发跑多个验证任务时（多代理、多终端、基准对比），**每个任务用
独立段**，段内连续递增，段间间隔 ≥10：

| 段 | 用途 |
|---|---|
| 18400–18499 | 一致性/差分测试的目标实例 |
| 18500–18599 | 稳定性测试与故障注入 |
| 18600–18699 | 端到端集成 |
| 18700–18799 | CLI 自检与手动验证 |
| 18800–18899 | 基准对比（`bench/compare.mjs` 内部从 4200 起按实现递增，每次 +10） |
| 4200–4299 | `bench/compare.mjs` 默认段 |
| 44xx / 93xx / 94xx | 浏览器 headless 调试端口（CDP），按任务递增 |

## 规则

1. **不要在脚本里硬编码 4173**，除非确实要连默认 Gateway。测试与基准一律用
   环境变量传端口（`TETHERBENCH_PORT`、`TETHERBENCH_DIFF_PORT`、
   `TETHERBENCH_INTEGRATION_PORT`），或让服务端 `listen(0)` 由 OS 分配后回读。
2. **启动前不要盲目 `sleep`**，轮询 `/api/v1/health` 直到就绪（有界）。`.github/scripts/run-conformance.sh` 是这个模式的参考实现。
3. **结束时必须清理自己启动的进程**，并确认端口已释放。Windows 上残留进程会
   锁住 `target/release/*.exe`，导致后续 `cargo build` 以 `os error 5（拒绝访问）`
   失败——这个报错看起来像构建错误，实际是文件锁。
4. **Windows 信号语义**：`child.kill('SIGTERM')` 在 Windows 上是 `TerminateProcess`，
   目标进程的 SIGTERM handler **不会运行**。验证优雅关闭必须用 Linux CI，或用
   进程内调用 `server.close()`，或让被测程序用自己的 `--duration` 退出路径。
   `.github/scripts/run-conformance.sh` 在 Linux 检查 SIGTERM 后的零退出码；在 Windows
   只等待并确认被测进程退出，因为该平台的终止方式不验证 Gateway 的关闭处理程序。
5. 排查端口占用：`netstat -ano | grep :<port>` 取 PID，`tasklist //FI "PID eq <pid>"`
   确认是谁的进程，再决定是否终止——**不要杀掉不属于自己任务的进程**。
