# 实现与验收进度

更新：2026-11-29。产品版本保持由根目录 VERSION 定义。

最新 Air/控制台验收：`0883608` 修复引脚提交在 P4 重连后的路由断环，`84a66d9` 加强 HIL 续租及 CONFIG/保留引脚校验，`e50b267` 接入统一链路与协议看板。累计提交隔离检查 138/138，完整协作工作区 260/260；新版真实 HIL 200 轮、同步/异步各 8 条逐字节比较、AP 重启 40.030 秒恢复、P4 硬复位后 20 轮复验通过。STA 重启验收客户端异常中断，后续身份、HE20、新租约/INFO/释放及空 CONFIG 读回通过，但恢复时限仍待复验。初次主机无诊断异常和浏览器授权超时均保留，见[本轮统一推进与验收记录](air-console-acceptance-2026-11-29.md)。

前序补充验证：独立提交 `31b312e` 的 85/85 主机测试通过；包含其他协作者未提交改动的工作区通过 203/203 测试。C5 STA、AP/peer 与 P4 HS 构建，以及真实 P4/AP/STA 的 1000 轮 PING、22 次无线 DAP INFO、pyOCD INFO、租约和重连复验通过。完整范围、命令与未验收事项见[分支验证记录](branch-validation-2026-11-29.md)。

调试后端补充验收：独立提交 `571ef41` 的 104/104、当前协作工作区的 226/226 主机测试通过；真实 pyOCD 7/7，OpenOCD 经共用 SWD 主机模型完成 26 次命令交互。真实 P4/AP/STA 的顺序和异步流水两批各 8 条 INFO 响应逐字节、按序一致。pyOCD 在 FAULT 场景中显式 flush 失败后的旧回调限制及 OpenOCD 64 次 WSA 10035 告警仍保留，详见[多后端验收记录](debug-backend-validation-2026-11-29.md)。

前轮联调验收：P4 路由恢复降级为电脑直连的缺陷已在 `7a059c5` 修复；新增只读预检和[人工目标接入指南](target-hardware-acceptance.md)。基线加该轮独立补丁 117/117、完整协作工作区 239/239 主机测试通过，C5 与 P4 主机回归通过；真实 P4/AP/STA 的只读预检、20 轮 PING、pyOCD INFO、两批各 8 条顺序/异步 INFO 字节比较及租约清理通过。STM32 目标 bootloader、Hosted C5 和 P4 原生 USB DAP 仍缺实现或独立工程，不是仅待接线。具体完成边界与证据见[前轮联调记录](chain-integration-validation-2026-11-29.md)。

共享 C5 固件和契约已在 main 建立本地基线，并已将组件化固件、目标 MCU OTA 契约和恢复实现合入 wireless-console；分层提交但尚未推送。当前分支的 Gateway、控制台、调试适配和 TypeScript 迁移已提交并通过主机检查；每个阶段按实测证据标记，主机模拟不替代硬件验收。

| 阶段 | 交付物与验收 | 状态 |
|---|---|---|
| 原型与控制台检查 | Gateway、模拟器、设备状态、OTA、适配器、界面回归；npm run check | 严格类型检查、Web 构建通过；最新累计提交隔离检查 138/138，含其他协作者未提交改动的工作区 260/260（2026-11-29）；初次无诊断异常尚未定位 |
| C5 共享实现 | 独立 IDF 组件工程、TLS RPC、租约、GPIO 协议、签名双槽 OTA、目标 MCU UART/SPI OTA 转发、双频事务与 AP/STA 信号遥测、Arm CMSIS-DAP | 主机核心与 OTA 回归通过；组件化构建和目标 OTA 恢复检查已合入；STA 双端协调、扫描年龄、部分切换补偿及接口测试通过；P4 中转到 AP/STA 的真实 RPC/DAP 路径已通过，纯 C5 直连与双端切频仍待验收 |
| C5 真机验收 | 板卡独立备份、烧录启动、热点、发现、认证、故障输入、更新续传与回滚 | AP/STA 经 IDF 6.1.1 构建，恢复版已烧录，AP 更新 TLS 复用版；按真实 INFO 核对身份/角色。双 C5 HE20、TLS、租约、DAP INFO 与 1198064 字节签名非活动槽 OTA 验证/取消通过。安装、断点/掉电与纯 C5 直连仍待分别验证 |
| P4 高速数据桥 | HS USB TBLK/C5 RPC，FS USB 烧录与板级调试；P4 端口管理和 C5 路由 | IDF 6.1.1 构建与烧录通过；COM10 的 Windows Hub IOCTL 确认 High-Speed。P4/AP/STA 实际 RPC、P4 重启后 AP 无需复位、1000 轮 PING 与周期性 DAP INFO 通过。原生 USB DAP、有效带宽和目标 MCU 仍待验证 |
| main 交付 | 完整验证、规范归档并使用 loopgap 推送 | 等待真机验收与必要检查；loopgap gh 认证已恢复，但不提前推送 |
| wireless-console | 多设备列表、路由、引脚、终端、调试、C5/目标 OTA、无线页及响应布局 | TypeScript、Web 构建通过；最新累计提交隔离检查 138/138，工作区 260/260。统一链路/协议看板和重连后直接提交引脚的双路回归通过；不将缓存 PING 或已配置显示为当前在线/协议验收。显式 `wifi`/`p4-local`/`p4-peer` 路由及现有队列、租约回归通过。浏览器全部操作和原生 USB 仍待验证 |
| 全链路验收 | 两颗 C5 经 Wi-Fi、AP C5 经 SPI 到 P4、P4 经 HS USB 到电脑、Gateway/Console 调试与恢复 | 电脑网络不变，最终 1000 轮 PING、22 次无线 DAP INFO、pyOCD INFO、签名非活动槽 OTA 验证/取消、租约和重连通过。DAP INFO 中位时延由基线 1261 ms 降为 492 ms。目标 SWD/总线、原生 USB DAP、外部 MCU OTA 与掉电恢复仍是发布门槛 |

## 路线图阶段验收摘要

截至 2026-11-29，阶段 A 的本地主机检查通过；CI 结果未核实。阶段 B 继续以 TypeScript 为基线，当前没有足以触发 Go/Rust 对照的已定性能门槛。阶段 C、D、F 已完成部分真实链路验收，但未达到各自完整目标。阶段 E 尚无目标 MCU 硬件验收；阶段 G 依赖阶段 E，尚未开始。

当前影响闭环的验收项是：授权 STM32 的真实 SWD/GDB 与 UART/SPI；目标 bootloader 的 OTA 安装、续传和掉电回滚；P4 原生 CMSIS-DAP v2 的 USB 枚举与主机驱动互操作；USB/IP 的 VHCI 驱动和系统枚举；以及板级连续性、SPI 误帧率和有效带宽测量。Gateway/P4/AP/STA 的 DAP INFO 和非活动槽 OTA 验证/取消不覆盖这些项。

C5 专属文档和测试放在 firmware/probe-c5/；contracts/ 保留跨工程接口入口。编译目录、Flash 备份、证书私钥和本机凭据不提交。

## 编程规范

Gateway、模拟器和控制台统一使用 TypeScript；C5 固件按 ESP-IDF 组件分层，跨工程接口只从 `contracts/` 引用。新增非平凡逻辑必须有针对性的回归检查；缓冲区、队列、超时和租约保持有界，错误沿调用链返回，不用空 catch 隐藏失败。文档状态只使用“已验证”“暂定”或“待验证”，不得用主机模拟替代硬件证据。

可用模拟器是否覆盖目标必须由实际工具支持确认；C3 模拟结果不能替代 C5 GPIO 和射频测量。虚拟 USB 依赖具体操作系统驱动，不能将普通网络代理标为已完成的 USB 设备。

| 子系统 | 检查 | 状态 |
|---|---|---|
| 跨工程契约 | 固件帧协议、Gateway 浏览器 API、状态和资源恢复 | contracts 与 C5 文档已补齐；host 路由测试通过，仍需硬件验收 |
| OpenOCD | 本机 OpenOCD 经 loopback 适配器调用固定 Arm 解析器 | ESP-IDF 配套 v0.12.0-esp32-20260831：26 次命令完成初始化、模型 IDCODE、AP 块写读及 FAULT 后新请求；仍有 64 次 WSA 10035。使用主机 SWD 模型，无实体目标证据 |
| pyOCD | CMSIS-DAP TCP 适配、同步/deferred 读写、分包和错误映射 | 标准库 7/7、真实安装包 7/7；Gateway/P4/AP/STA INFO 通过（协议 2.1.2、1024 字节包、单并发）。本轮 FAULT 场景中显式 flush 失败后的旧回调触发上游 AssertionError，丢弃旧回调后新请求可复用连接；断线或超时须显式重连。目标 GDB 与 SWD 尚未验证 |
| USB/IP | DAP、UART CDC、SPI/I2C 设备模型与 USB/IP 报文 | 原主机协议回归及新增 9 项同步/异步字节准确度检查通过；Windows VHCI 和系统枚举未验证，VID/PID 仍为实验分配 |
| 全链路验收 | 多设备隔离、端到端更新、调试、错误恢复和硬件资源预算 | 未完成 |
