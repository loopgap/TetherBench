# 路线图

版本维持 `0.0.1-alpha`。以下是依赖真实证据的工程阶段，不代表已经完成。

| 阶段 | 目标 | 进入条件/验收 |
|---|---|---|
| A. 工作区基线 | 可运行本机 Gateway 模拟器和 Console；稳定公共接口 | 本地自动测试与 CI 通过；原型限制明确 |
| B. 关键技术选型 | 以 TypeScript Gateway 为基线；只有测量到主机链路的时延、吞吐或资源瓶颈时，才对 Go/Rust 热路径做小范围对照实验 | 使用同一硬件、负载和故障场景比较 p50/p95/p99 时延、有效吞吐、资源占用与恢复时间；结果形成 ADR，不因语言偏好启动整站重写 |
| C. C5 Probe 最小固件 | Wi-Fi 接入、身份、能力和有界会话的 ESP-IDF C/C++ 工程 | 已实现 TLS RPC、租约、GPIO 总线、CMSIS-DAP、签名双槽 OTA、扫描与切频状态机；真实 Gateway/P4/双 C5 的 HE20、认证 RPC 和非活动槽 OTA 验证/取消通过。双端切频、目标 SWD、电气与掉电仍待补齐 |
| D. 调试互操作 | 通过无线探针连接 OpenOCD 或其他经验证后端 | 主机解析器、TCP 分帧和错误恢复已测；pyOCD 0.46.1 已经 P4/双 C5 打开后端读取 INFO。目标 GDB server 和授权 MCU 硬件证据待完成 |
| E. 首个端到端硬件里程碑 | 电脑经 Wi-Fi/C5 探针对授权 STM32F405 烧录和调试 | 可恢复的目标板、真实烧录/调试记录和故障恢复检查 |
| F. P4 / OTA / 外设扩展 | 与纯 C5 路径并行验证 P4 HS USB、P4↔AP C5 SPI、从机路由、目标 OTA 和逐项总线能力 | 2026-11-29 已通过真实 Gateway/P4/AP/STA 的身份、会话、DAP INFO、pyOCD INFO 和串口重连；USB Hub 报告 High-Speed。仍须验证原生 USB CMSIS-DAP、目标总线、有效带宽和更新/掉电恢复 |
| G. 端到端性能与恢复优化 | 在首个 STM32 硬件里程碑后，按实际调试与更新负载优化电脑—Gateway—C5—STM32 链路的时延、有效带宽、稳定性与自恢复 | 先固定工作负载和验收阈值，再记录基线；验证分块传输、断线续接、会话恢复、更新校验与失败回滚。Go/Rust 仅在对照数据证明收益且互操作、维护成本可接受时用于明确的热点路径 |

主机侧（Gateway/控制台/CLI）另有独立的软件门禁，不依赖硬件即可验证：TypeScript
单元 + 黑盒一致性 + 差分等价 + 稳定性 + 端到端集成五层测试全绿，CI 八作业门禁。
`gateway-go/` 与 `gateway-rs/` 作为差分对照实现，与 TypeScript 参考实现一起跑同一套
黑盒契约；语言等价实验的实测数据见 [ADR 0001](adr/0001-gateway-runtime.md)，
裁决方法见 [ADR 0010](adr/0010-conformance-and-differential-testing.md)。语言**最终
锁定仍被下方调试后端阻塞**——延迟/吞吐差异落在测量漂移内不可用于选型。

## 当前未解决的阻塞

- **本机没有 ESP-IDF / OpenOCD / pyOCD**（2026-12-04 核实：`idf.py`、`openocd`、`pyocd` 均不在 PATH，`IDF_PATH` 未设）。Probe C5 固件因此只能做宿主语法检查，`idf.py build` **未验证**；真实 STM32 目标接入、目标工具链与 GDB 调试同样待验证。CI 的 `firmware` 作业会 `pip install cryptography==48.0.1 pyocd==0.46.1` 以跑宿主 Python 检查，但那不提供 ESP-IDF 工具链，**不构成固件已构建的证据**。无测量依据时不为更换语言预装 Go/Rust 工具链。
- Wireless-Tag TINY profile 的 P4 GPIO16–20 与 AP C5 GPIO0/1/8/9/24 已承载实际 RPC；GPIO21/EN 不连接。已确认 P4 revision 3.2 和 USB High-Speed，但连续性测量、SWD 波形、SPI 误帧率和有效带宽仍无仪器证据。
- 仓库治理仍未就位（2026-12-04 经 `gh api` 核实）：`main` **没有分支保护**（`branches/main/protection` 返回 404），仓库**没有 CODEOWNERS**。`gh` 已认证为 `loopgap`，main 已推送远端、PR #1 已合并——硬件验收不再是推送的前置条件。启用分支保护与 CODEOWNERS 需仓库所有者授权。
- **GitHub 私有漏洞上报未启用**（2026-12-02 经 `gh api` 核实为 `enabled: false`），因此当前不存在私密上报通道；`SECURITY.md` 已据此写明替代上报方式。启用需仓库所有者授权。secret scanning 与 push protection 已启用，Dependabot 安全更新未启用。
- C5 采用本机预置证书 pin、token 和更新密钥；Gateway 浏览器 API 仍是仅回环访问的无用户认证原型。正式配对、密钥轮换、真实 STM32 Bootloader 与生产权限模型仍待验收。
- 探针管理协议与数据面（[ADR 0002](adr/0002-device-protocol.md)）的管理编码选型仍未做：比较 MCUmgr SMP/CBOR、有限帧加 CBOR、Protobuf/nanopb，按设备端代码体积/RAM/解析耗时/跨语言生成产出决策。

后续按以下验收结果推进，不同时打开互相依赖的实现：

1. 当前链路基线已通过：P4 重启后 AP 无需复位；最终 1000 次 PING、22 次无线 DAP INFO、租约、pyOCD INFO 与重连通过。签名 OTA 在非活动槽完整验证后取消，未验证安装和掉电。保留历史失败，不以主机回归替代这些结果。
2. TLS 单连接复用已实现并保留 5 秒总期限、凭据前验 pin 和失败不重放。真实无线 DAP INFO 中位时延由 1261 ms 降为 492 ms；1198064 字节 OTA 上传约 75 秒。下一步用已有默认关闭的 `TB_PEER_TRACE` 分离连接、写入和响应时延，再决定是否调整发送方式、TCP 或批处理；尚未测量的部分不预先归因为 Wi-Fi 或 USB 瓶颈。
3. 完成 P4 原生 CMSIS-DAP v2 Bulk 枚举与驱动互操作，分别验收控制台和调试后端；不能用 CDC RPC 或 USB/IP 模型替代。
4. 接入有明确电源、接线和可恢复镜像的 STM32，逐项验收 SWD、UART/SPI 透传、C5 OTA、目标 OTA、掉电回滚和有效带宽。
5. 独立验证 AP/STA 双频协商及 Windows 热点 HE 模式，最后扩展前端视觉与全功能管理。
