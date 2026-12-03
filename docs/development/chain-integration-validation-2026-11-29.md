# P4 路由、人工接入与联调验收

日期：2026-11-29；分支 `wireless-console`；基于 `7696782`，路由修复提交为 `7a059c5`。产品版本仍为根目录 `VERSION` 的 `0.0.1-alpha`。本记录区分可独立交付的本轮补丁、含其他协作者未提交修改的工作区，以及真实硬件验证。

## 已修复与新增检查

**已验证：P4 路由恢复不再创建电脑直连 Wi-Fi 客户端。** `C5Registry.replaceClient()` 原先无条件调用直连工厂；换信道测量、确认或补偿中的恢复可能让界面仍显示 `p4-peer`，实际却连接 Wi-Fi host。修复保留原 RPC、连接编号、已固定硬件身份与租约，并让换信道过程中的发现地址只更新直连设备。原 P4 连接编号失效后仍拒绝请求，不自动绑定新端口。

七项回归覆盖共享恢复路径、补偿、过期连接编号及既有 Wi-Fi 行为。裸 `Error` 的恢复测试和实际 HTTP 路由包装的 `ControlError` 分开：后者会终止采样或执行原有补偿，再返回原错误，不代表能自动恢复任意 P4 故障，也不重放结果未知的硬件操作。

**已验证：新增 `hil-chain.ts --preflight-only`。** 它经真实路由读取身份、CONFIG、OTA 状态并检查 AP/STA、HE20、空闲租约/切频、OTA 服务和四条空引脚映射，不获取租约、不发 DAP/PINS、不更新固件。互斥的 pyOCD/OTA 参数在读取配置前拒绝；离线时不主动重连。原主动 HIL 保留，使用同一预检。接线、电压、目标工具配置及续租/收尾步骤见[人工接入指南](target-hardware-acceptance.md)。

**已验证：生产 HTTP/TCP 与 P4 codec 的软件联调。** 新测试从实际 loopback HTTP server 经路由、会话、P4Bridge、P4TblkClient、TBLK/TBC5 到内存中的两个设备响应器；每条路由都比较八条顺序 INFO 和相同的八条拆帧流水请求，检查完整响应、数量、顺序、独立租约、续租/释放及结果缓存清理。立即/延后完成均覆盖；错误身份/角色在 ACQUIRE 前拒绝，跨设备会话不产生 RPC。底端是替身，不证明 GPIO 或目标固件。

## 本轮执行结果

| 范围 | 命令/证据 | 结果 |
|---|---|---|
| 完整协作工作区 | `npm run check` | 类型检查、Web 构建、239/239 测试通过；0 失败/跳过/取消；前后 158 个源码/配置 SHA-256 未变化 |
| 独立补丁 | `git archive 7696782` 后仅叠加本轮源码/测试，在临时目录复用相同 lockfile 的现有依赖；`npm run check` | 117/117 通过；未复制其他协作者的未提交实现，不能与工作区 239 项混用 |
| C5 主机回归 | `CC=D:/mingw64/bin/gcc.exe`，IDF Python 运行 `firmware/probe-c5/tools/test_core.py` | 7 组 C 编译/执行、7 项标准库 pyOCD 传输测试和 41 项 Python 回归通过；DAP 模型执行 2066 个接受的模糊输入 |
| P4 主机回归 | IDF Python 运行 `-m unittest discover -s firmware/bridge-p4/tests -v` | 11/11 通过；包含可移植 C codec、USB/SPI 替身、错误与重连测试 |
| 新增定向测试 | `test/c5-routed-recovery.test.ts`、`test/hil-chain-preflight.test.ts`、`test/p4-chain-integration.test.ts` | 合计 13 项，已计入上面两种 Node 验收范围 |
| 真实只读预检 | COM10，固定 AP/STA profile，`--preflight-only` | `passed`；两台 C5 均无租约、无目标引脚配置、无待启动 OTA；STA HE20 |
| 真实主动链路 HIL | 同一端口/profile，20 轮 PING，实际 pyOCD 0.46.1 | `passed`；DAP INFO、会话独占/续租/释放、保留引脚拒绝、串口重连通过；结束时两台租约均已释放 |

独立验收最初使用 `node_modules` 下的隔离目录，被 Node 的 TypeScript 路径限制拒绝；移至系统临时目录后按原命令通过，没有修改源码或放宽检查。

## 真实链路样本

此次明确选择 COM10 的 P4 应用 CDC，经 AP `c5-d0cf13e78a98` 到 STA `c5-cc68c72daab4`；电脑直连 C5 的客户端工厂被禁止。未改变电脑网络、烧录、上传 OTA、分配目标 GPIO 或执行目标 SWD。主动 HIL 的保留引脚配置请求按预期被固件拒绝，没有配置目标脚。

| 检查 | 本轮结果 |
|---|---|
| 顺序 INFO | 8 条，1984.850 ms |
| 异步流水 INFO | 同序列 8 条，2003.655 ms；响应逐字节、数量和顺序相同 |
| P4 PING | 20 轮；中位 4.848 ms，P95 5.332 ms |
| HTTP 无线 DAP INFO | 3 个样本；中位 357.573 ms，仅本轮控制请求 |
| pyOCD INFO | 0.46.1，DAP 协议 2.1.2，1024 字节包，能力 49，`targetIo=false` |

INFO 交叉检查的选择器为 `F0, FE, FF, 01, 02, 04, F0, FF`。本轮没有观察到流水提速，不据此宣称性能提升或更改单命令执行限制。完整命令如下；再次执行前须重新核对端口、profile 和拥有者：

```powershell
node firmware/bridge-p4/tools/hil-chain.ts --port COM10 --config firmware/probe-c5/.local/gateway-chain.json --ap c5-ap --sta c5-sta --preflight-only
node firmware/bridge-p4/tools/hil-chain.ts --port COM10 --config firmware/probe-c5/.local/gateway-chain.json --ap c5-ap --sta c5-sta --cycles 20 --pyocd-python firmware/probe-c5/.local/debug-venv/Scripts/python.exe
```

## 尚未闭环的实现与人工条件

| 项目 | 当前状态 | 完成条件 |
|---|---|---|
| 当前 Gateway 多设备/HTTP 边界实现 | 含其他协作者未提交内容的工作区检查及本轮真实链路通过；其余改动保留原归属 | 各自提交与完整验收记录；本轮不替其他协作者提交整个脏文件 |
| STM32 目标 SWD/GDB、UART/SPI/I2C | 待人工目标接入和实测；尚无确认的目标板 profile | 提供准确板卡/MCU、目标接线、电压、应用可暂停条件及恢复方法，再分别验收 |
| STM32 目标 OTA bootloader | **尚无独立目标工程**；`probe_target_ota` 是 C5 转发/恢复锁，`model_target` 是测试替身 | 实现目标侧 Flash 布局、验签、持久检查点、试启动、确认和回滚；人工接线本身不能补齐代码 |
| Hosted C5 | **规划**；没有 `firmware/hosted-c5` 工程 | 独立实现及可构建验收；现有 AP SPI link 不等同 Hosted，当前 TBLK 路线不依赖它 |
| P4 原生 CMSIS-DAP v2 USB Bulk | **尚未实现**；当前是 HS CDC/TBLK，旧 DAP_REQUEST 分支返回 LINK_OFFLINE | 实现原生 USB 接口，再验证驱动与工具；不能只补枚举测试 |
| USB/IP Windows 枚举 | loopback server 和设备模型已有实现；VHCI/系统枚举待验证 | 兼容的本机客户端/驱动及独立系统验收，实验 VID/PID 不作分发承诺 |
| 目标电气、掉电恢复与带宽 | 待验证 | 示波器/逻辑分析仪与目标专属实验；本轮 INFO 不覆盖这些项目 |

工程存在性与路线以[架构说明](../architecture/overview.md)、[路线图](../roadmap.md)、[目标 OTA 契约](../../contracts/target-mcu-ota.md) 和 [P4 工程说明](../../firmware/bridge-p4/README.md) 为准。软件测试与现有硬件 INFO 通过不表示整个产品或另一条规划路线完成。

本轮没有新增生产固件改动，未重复 ESP-IDF 构建；沿用前序[分支构建证据](branch-validation-2026-11-29.md)。未复跑实体 OpenOCD 目标调试、安装包 deferred 故障矩阵、USB 系统枚举或浏览器视觉验收；之前的 pyOCD 旧回调与 OpenOCD WSA 告警限制仍见[后端验收记录](debug-backend-validation-2026-11-29.md)。CLI 成功模式已有本轮实机证据；离线不重连分支经控制流核查，没有人为切断硬件来注入该故障。

本机日志与源码清单保留在忽略的 `build/manual-integration-20261129/`；本地凭据仍在 `.local/`。没有推送远端、修改版本或创建标签，未提交 SDK、工具链、凭据和生成输出。
