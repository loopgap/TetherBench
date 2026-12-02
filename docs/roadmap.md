# 路线图

版本维持 `0.0.1-alpha`。以下是依赖真实证据的工程阶段，不代表已经完成。

| 阶段 | 目标 | 进入条件/验收 | 状态（2026-12-02） |
|---|---|---|---|
| A. 工作区基线 | 可运行本机 Gateway 模拟器和 Console；稳定公共接口 | 本地自动测试与 CI 通过；原型限制明确 | ✅ **软件部分达成**：一致性契约冻结，五层测试全绿，CI 七作业门禁。硬件相关验收仍不适用 |
| B. 关键技术选型 | Rust/Go 等价 Gateway 实验；管理编码和 C5 链路小实验 | 官方资料与测量数据形成 ADR；没有数据的项目保持未验证 | ◐ **部分达成**：Gateway 语言等价实验完成（[ADR 0001](adr/0001-gateway-runtime.md) 记倾向但不锁定）；等价性验证方法成型（[ADR 0003](adr/0003-conformance-and-differential-testing.md)）；管理编码选型与 C5 链路实验仍未做 |
| C. C5 Probe 最小固件 | Wi-Fi 接入、身份、能力和有界会话的 ESP-IDF C/C++ 工程 | 明确板卡、ESP-IDF 版本、构建结果和功耗/RAM 预算 | ◐ **仅脚手架**：`firmware/probe-c5/` 已成结构化接缝存根，但无板卡、无 ESP-IDF、从未构建 |
| D. 调试互操作 | 通过无线探针连接 OpenOCD 或其他经验证后端 | CMSIS-DAP 命令、超时、错误恢复及授权目标的硬件证据 | ⛔ 阻塞：无调试后端工具链与硬件 |
| E. 首个端到端硬件里程碑 | 电脑经 Wi-Fi/C5 探针对授权 STM32F405 烧录和调试 | 可恢复的目标板、真实烧录/调试记录和故障恢复检查 | ⛔ 阻塞：无硬件 |
| F. P4 / OTA / 外设扩展 | 在前序边界稳定后验证 USB、OTA 和逐项总线能力 | 每个功能有具体硬件、资源测量、安全验证及回退路径 | ⛔ 阻塞：前序未达 |

阶段 A/B 的"达成"仅指**本机软件**层面：不因此宣称任何硬件、烧录、OTA、SWD/JTAG 或吞吐能力。C–F 全部依赖实体硬件，无法在当前环境推进。

## 当前未解决的阻塞

- 本机已具备 Go 1.27.3、Rust 1.99.1、Node 24.14；**ADR 0001 语言等价实验已完成**：Node 参考、Go、Rust 三实现均通过五层等价门禁，冷/热各 3 次基准数据见 [`TASK_BOARD.md`](TASK_BOARD.md) 与 [ADR 0001](adr/0001-gateway-runtime.md)。但语言**最终锁定仍被下方调试后端阻塞**——延迟/吞吐差异落在测量漂移内不可用于选型，且门槛要求先验证 OpenOCD/probe-rs 接入路径。
- 无 ESP-IDF、OpenOCD、pyOCD、probe-rs 或 STM32 硬件工具链，固件构建、调试后端接入与真实烧录/调试均未完成。
- 没有确认具体 C5/P4 板卡和电气设计，不能给出引脚、SWD 时钟或 USB High-Speed 声明。
- 探针管理协议与数据面（[ADR 0002](adr/0002-device-protocol.md)）仍未选型；`firmware/probe-c5/` 的 mgmt_link 接缝据此留空。
- `gh` 已认证（loopgap，含 repo/workflow 权限）；分支保护、Draft PR 与 CODEOWNERS 责任人仍待仓库策略确认。
- **GitHub 私有漏洞上报未启用**（2026-12-02 经 `gh api` 核实为 `enabled: false`），因此当前不存在私密上报通道；`SECURITY.md` 已据此写明替代上报方式。启用需仓库所有者授权。secret scanning 与 push protection 已启用，Dependabot 安全更新未启用。
- 设备配对、远端身份、TLS、升级密钥和 STM32 Bootloader 安全模型仍需决策。

下一项最小工作（均不依赖硬件，可立即推进）：
1. **管理编码选型实验**：比较 MCUmgr SMP/CBOR、有限帧加 CBOR、Protobuf/nanopb，按设备端代码体积/RAM/解析耗时/跨语言生成产出 ADR 0002 决策——这是 C5 固件与数据面的前置。
2. **调试后端接入路径核验**：在本机安装 probe-rs 或 OpenOCD，用现有三实现之一验证能否以可接受成本接入，据此把 ADR 0001 由"倾向"转为最终锁定。

硬件相关（板卡确认后）：只安装 C5 目标所需 ESP-IDF 构建 `firmware/probe-c5/`，填 `board_profile` 并跑 9 项硬件验证清单。
