# TetherBench Gateway — Rust 实验实现

ADR 0001（生产运行时选型 Rust vs Go vs Node）的等价性实验。行为真源为
[`contracts/gateway-conformance.md`](../contracts/gateway-conformance.md)，
参考实现为 [`apps/gateway/server.ts`](../apps/gateway/server.ts)。

- 仅依赖 Rust std（无 crates.io 依赖）：手写最小 HTTP/1.1 keep-alive 服务器 + JSON
  解析/序列化（`src/json.rs`，解析深度上限 64，深层嵌套返回 400 而非栈溢出）。
- 仅监听 `127.0.0.1`；每连接一个阻塞工作线程；状态在 `Mutex<State>` 后串行化变更。
- 设备表为插入序 `Vec`（上限 64，差分测试要求 `GET /devices` 顺序与 Node `Map` 一致）。
- 心跳扫荡线程 1 s 一跳、15 s 超时，超时删除设备并级联删除其会话。
- 优雅关闭：SIGINT/SIGTERM（Windows 为控制台 Ctrl+C/Ctrl+Close 事件）置位
  `SHUTDOWN` 标志。accept 循环用**阻塞 accept**（空闲 0% CPU），由一个独立唤醒线程
  轮询标志、置位后自连接一次把主线程从 `accept` 中唤醒；随后 `drop(listener)` 让新连接
  在 TCP 层被拒，并轮询 `ACTIVE_CONNECTIONS` 给在途连接有界宽限（`SHUTDOWN_GRACE`，5 s）
  而非定长 sleep。每连接线程包 `catch_unwind`，panic 只终结该连接、不留零字节响应。
- 控制台静态文件按请求读盘，带 `Cache-Control: no-store`；启动时自动向上探测
  仓库根（标志：`VERSION` + `apps/console/index.html`）。共 6 条固定路由：
  `/`、`/styles.css` 来自 `apps/console/`，四个 `.js`（`/app.js`、`/wireless.js`、
  `/control-model.js`、`/chain-dashboard.js`）来自 `build/console/`，故需先跑
  `npm run build:web`。
- 端口来自 `TETHERBENCH_PORT`（默认 4174，避开 Node 的 4173）；非 1–65535 整数
  时退出码 2 且不监听。

## 构建（Windows）

Git Bash 的 GNU `link.exe` 会遮蔽 MSVC 链接器，需在 vcvars64 环境中构建。
`cargo-vcvars.bat` 依次使用 `vswhere`、已知 VS BuildTools 路径回退和裸 `cargo` 定位构建环境；
不同机器可用各自安装的 Visual Studio，通常不必修改脚本。当前源码的 Rust 检查结果见
[`docs/TASK_BOARD.md`](../docs/TASK_BOARD.md#前后端续检与修复验收)。

```bash
cd gateway-rs
cmd //c cargo-vcvars.bat build --release     # 产物: target/release/tetherbench-gateway-rs.exe
cmd //c cargo-vcvars.bat test   # 当前源码包含 19 个单元测试
cmd //c cargo-vcvars.bat clippy --release -- -D warnings
```

Unix / 已激活 MSVC 环境的 shell 里直接 `cargo build --release` 即可。

## 运行

```bash
TETHERBENCH_PORT=4184 ./target/release/tetherbench-gateway-rs.exe   # 仓库根下运行
# stdout: TetherBench prototype (Rust): http://127.0.0.1:4184
```

## 一致性验证（仓库根目录执行）

```bash
# 官方 runner：起服务、跑契约套件、teardown（同时演练优雅关闭）
TB_PORT=18400 TB_LOG=/tmp/gwrs.log sh .github/scripts/run-conformance.sh \
  ./gateway-rs/target/release/tetherbench-gateway-rs.exe
# 结果（2026-12-03，Windows 11 / Rust 1.99.1）: tests 29 / pass 29 / fail 0
#（heartbeat 计时用例对外部目标自跳过，29 通过即全量外部通过）
# 套件此后增至 30 项；上面是当时的带日期实测值，不改写。

# 差分等价套件：与 Node 参考实现逐字段比对（含列表顺序、错误码顺序语义）
TETHERBENCH_DIFF_COMMAND='./gateway-rs/target/release/tetherbench-gateway-rs.exe' \
TETHERBENCH_DIFF_PORT=18405 node --test test/differential.test.mjs
# 结果: tests 13 / pass 13 / fail 0

# 稳定性/压力套件（可选加测）
TETHERBENCH_TARGET_URL='http://127.0.0.1:18420' node --test test/stability.test.mjs
# 结果: tests 3 / pass 3 / fail 0

# 或手动：先起服务器再跑裸测试
TETHERBENCH_TARGET_URL='http://127.0.0.1:4184' node --test test/conformance.test.mjs
```

## 实测指标（2026-12-02，Windows 11 x86_64，Rust 1.99.1，release+LTO+strip）

| 指标 | 值 |
|---|---|
| 契约套件 | 29/29 通过 |
| 差分套件 | 13/13 通过 |
| 稳定性套件 | 3/3 通过 |
| 300 轮生命周期 soak | ~0.5 s（早期非阻塞 socket bug 修复前为 76 s） |
| 单请求延迟（keep-alive 复用） | ≤1 ms（原始套接字实测） |
| release 二进制大小 | 278,016 bytes |
| cargo 编译耗时（冷，target 清空） | ~4.9 s |
| 峰值内存（3× 全套件压力下） | ~12.7 MB working set（静息 ~6.4 MB，线程数无泄漏） |

契约套件此后增至 30 项（2026-12-03 合并后实测 30/30 通过）；上表 29/29 是
2026-12-02 的带日期实测值，保留不改写。

## 与 Node 参考实现的已知差异

- 请求体超过 16 KiB：两者都返回 `413 body_too_large` 并保持连接可用；Node 在
  `response.end` 后以 resume 丢弃剩余字节，本实现显式读弃（8 KiB 缓冲循环，内存
  有界），行为等价。
- 非法 UTF-8 请求目标字节：Node 按 latin1 解释 `request.url`，本实现替换为
  U+FFFD；两者结果同为路由不匹配（404），不可观测差异。
- chunked 请求体：Node 按流式读取并同样受 16 KiB 限制；本实现返回
  `501 not_implemented`（契约要求客户端使用 Content-Length；差分语料无此用例）。
- 会话 ID 为 v4 形状 UUID，熵源为进程内 getrandom 播种的 std RandomState +
  计数器 + 时钟 + 栈地址，非加密强度（本机回环原型足够，与 Node 的
  `randomUUID` 密码学强度不同，但对测试与契约不可观测）。
- `Content-Length` 仅接受首尾 SP/HTAB 与一个或多个 ASCII 数字；空值、正号和
  Unicode 空白返回 400 并关闭连接。Node/Go 在 HTTP 解析层也以 400 关闭连接。
