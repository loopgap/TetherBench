# 基准测试

无 P4 的 C5 直连测试使用 [c5-wifi.ts](c5-wifi.ts)。`--config-only` 离线核对配置，省略时长则只做在线预检。`--matrix --seconds 30` 按指定顺序测各站基线和并发，四站时追加原三站复测。原始结果存入 `bench/results/`。接法、命令和指标见[多设备验收](../docs/development/multi-device.md#去掉-p4-后的多站测试)。

ADR 0001（Gateway 运行时选型）要求的等价实验工具。零第三方依赖，仅 Node 内置模块。

## 文件

| 文件 | 用途 |
|---|---|
| `workload.mjs` | 对单个 Gateway 跑固定工作负载，输出 JSON |
| `compare.mjs` | 编排三种实现的构建 + 一致性 + 负载测量，输出对比报告 |
| `analyze.mjs` | 读 `results/latest.json`，判定每个指标**能否用于选型** |
| `static-assets.mjs` | 测量 Node 参考 Gateway 的六个静态控制台资源路由 |
| `dap-input-buffer.mjs` | 对比 DAP 收包的重复拼接与固定容量缓冲区 |

`results/` 已被 `.gitignore` 排除；测量产物不入库，只把结论写进 ADR 与 [`../docs/TASK_BOARD.md`](../docs/TASK_BOARD.md)。

## 工作负载内容

`workload.mjs` 对目标实现跑同一组场景，使不同语言的结果可比：

1. **生命周期延迟** — 200 轮串行的注册→获取会话→交换→释放→删除，报告 mean/min/p50/p90/p99/max。
2. **稳态吞吐** — 分别在 1/5/20 个设备上做受控并发 `exchange`（默认并发 32），报告 rps 与延迟分布。ADR 0001 指定 1/5/20 档位。
3. **注册延迟随规模增长** — 1/5/20 个设备下的注册与列表查询延迟。
4. **状态泄漏检查** — 全部场景结束后 `devices`/`sessions` 必须回到基线，否则退出码非零。

并发上限默认 32，刻意低于服务端 listen backlog（Node 默认 511）。若调得过高，测到的是连接被拒而非实现性能。用 `TETHERBENCH_CONCURRENCY` 覆盖。

## 用法

单实现测量：

```bash
node bench/workload.mjs                                    # 自启 Node 参考实现
TETHERBENCH_TARGET_URL=http://127.0.0.1:4175 \
TETHERBENCH_LABEL=gateway-go node bench/workload.mjs       # 测外部实现
```

结果 JSON 走 stdout，进度走 stderr，便于管道分离。

三实现对比（ADR 0001 数据）：

```bash
node bench/compare.mjs                 # 全部已存在的实现
node bench/compare.mjs --only go,node   # 指定子集
TETHERBENCH_REPEATS=3 node bench/compare.mjs
```

`compare.mjs` 对每个实现：冷构建（先清缓存）→ 热构建 → 记录产物体积 → 启动服务 → 就绪轮询 → 跑一致性套件 → 跑工作负载 → 在零请求窗口采样空闲工作集与空闲 CPU。重复 `TETHERBENCH_REPEATS` 次（ADR 0001 要求至少 3 次）。目录不存在的实现记为 `skipped`，不算失败。

报告写入 `bench/results/latest.json`，并在 stdout 打印精简对比表。任一实现一致性失败或构建失败时退出码为 1。

判定指标能否用于选型：

```bash
node bench/analyze.mjs
```

`analyze.mjs` 读 `results/latest.json`，对每个指标做两项判定并输出决策矩阵：

- **分离性**：各实现 N 次运行的 `[min, max]` 区间是否两两不重叠。不重叠 = 差异真实、可排序；重叠 = 组内漂移掩盖组间差异、**不可排序**。全同值（如三者空闲 CPU 都是 0.000%）单列为"同为最优"，不算不可排序。
- **名次稳定性**：同一次调用内各次运行的名次是否翻转。这比跨轮次对比更硬——翻转发生在连续几秒内，排除了"机器负载随时段变化"的借口。

ADR 0001 的延迟/吞吐"不可用于选型"结论由此脚本的这两项判定支撑，不要凭单次运行的中位数下结论。

## Node 静态资源负载

`static-assets.mjs` 对 Node 参考 Gateway 的 `/`、`/app.js`、`/wireless.js`、
`/control-model.js`、`/chain-dashboard.js` 和 `/styles.css` 配对比较缓存读取与逐请求直读。
两种模式都先核对响应字节与当前构建文件一致，并检查 `Cache-Control: no-store`。相同预热
和负载下按轮次交替先后顺序，顺序测量两种模式，输出每轮吞吐、延迟分位数、响应字节数、
失败数和配对中位变化百分比。

```bash
npm run build:web
node bench/static-assets.mjs
TETHERBENCH_STATIC_ROUNDS=6 TETHERBENCH_STATIC_REQUESTS_PER_ASSET=4000 node bench/static-assets.mjs
```

`TETHERBENCH_STATIC_CONCURRENCY`、`TETHERBENCH_STATIC_REQUESTS_PER_ASSET` 与
`TETHERBENCH_STATIC_ROUNDS` 可调整负载，默认六轮。基准在同一 Node 进程中运行 HTTP 客户端和两个
Gateway 实例，因此适合比较相同机器、相同 Node 版本下的端到端路由吞吐与延迟；不能把结果
解释为 Gateway 独立 CPU 使用率、跨语言性能排名或实体探针吞吐。一次运行的配对中位数用于
复核方向，结论应结合逐轮数据和主机负载波动判断。

## DAP 输入缓冲追加微基准

`dap-input-buffer.mjs` 对比旧的逐块 `Buffer.concat` 与当前固定容量缓冲区追加方式。场景模拟一条 DAP RPC 尚未完成时，输入缓冲达到 16 个最大帧长度，共 16×1032 字节。输入使用可重复生成的字节模式，不做 DAP 帧解析。队列开头保留 4 字节，读游标从已消费 9 字节的位置开始，因此追加到容量上限时会触发一次压缩。每轮还核对两种方式产生的字节完全一致，并检查固定缓冲区恰好压缩一次。

分块大小固定为 1、16、32、64、256、1460、4096 和 16512 字节。每种大小先预热两轮，再做七轮配对测量，交替两种方式的先后顺序。JSON 包含每轮原始耗时、算法估算的拷贝字节数、输入一致性检查、压缩次数和汇总中位数。默认输出到 stdout。需要保存时，可指定相对仓库根目录且位于 `build/` 下的路径：

```bash
node bench/dap-input-buffer.mjs
node bench/dap-input-buffer.mjs --output build/dap-input-buffer.json
```

脚本拒绝绝对路径和解析后逃出 `build/` 的路径，避免把基准结果写到其他目录。

该脚本只测内存追加与压缩，不经过 TCP、帧解析、Gateway RPC 或实体设备。拷贝字节数按代码中的 Buffer 操作计算，不包含分配器、V8 和操作系统可能产生的额外复制。因此结果用于比较碎片追加算法，不能当作常见网络分块分布、端到端延迟或硬件吞吐数据。

## 结果解读注意

- 本机单跑数据只指示方向；ADR 0001 要求冷/热各 ≥3 次取中位数后再下结论。
- 延迟含 Node 客户端 `fetch` 开销，被测实现与测量端共用一台机器，跨语言对比时这部分是共同基线。
- 空闲工作集在 Windows 上用 `Get-Process.WorkingSet64` 读取，是工作集而非严格 RSS；空闲 CPU 是零请求窗口内 `TotalProcessorTime` 的增量占窗口时长的百分比（单核 = 100%）。两者其他平台均记为 `null`。窗口长度用 `TETHERBENCH_IDLE_SAMPLE_MS` 调整（默认 3000）。
- 空闲 CPU 能暴露"阻塞式 accept"与"轮询式 accept"的实现差异：轮询实现即使零请求也持续唤醒。这类占用属实现缺陷而非语言成本，解读时须区分（见 ADR 0001 的 † 脚注）。
- 模拟器不是实体吞吐测试，不能据此宣称探针容量或硬件性能。
