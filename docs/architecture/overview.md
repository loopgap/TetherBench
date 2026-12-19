# 总体架构

## 状态与边界

本仓库包含本机模拟 API 和独立的 C5 固件协议，两者不能混用。Gateway 按模块化单体组织。2026-11-29 已验证电脑经 P4 HS USB、AP C5 SPI、双 C5 Wi-Fi 到从机的身份、租约、DAP INFO、pyOCD INFO 与重连。

2026-12-13 的 F405 实测进一步覆盖 SWD/DAP、CPU 调试控制、硬件断点、DWT 观察点、SRAM 访问与恢复。OpenOCD 和 pyOCD 经 C5 DAP TCP 后端完成了有限的只读目标访问。目标 Flash 擦写、真实 NRST 复位、完整 GDB、UART/SPI/I2C 外部总线、目标 OTA 和原生 USB CMSIS-DAP 枚举仍待验收。图中的虚线表示待验收或部分验收的路径。设备实时 SWD、UART 和其他总线事务在拥有引脚的探针上执行。具体验收范围与路线见 [C5 验收记录](../../firmware/probe-c5/docs/validation.md)。

```mermaid
flowchart LR
  UI[浏览器控制台
  已实现] -->|本机 HTTP/JSON| GW[Gateway 原型
  TypeScript / Node.js 参考实现]
  CLI[命令行客户端 apps/cli
  已实现] -->|本机 HTTP/JSON| GW
  SIM[独立模拟探针
  已实现，单探针] -->|本机 HTTP/JSON| GW
  ALT[Go 共享模拟 API 实现 gateway-go
  已过一致性契约] -.-> GW
  RST[Rust 共享模拟 API 实现 gateway-rs
  已过一致性契约] -.-> GW
  IDE[IDE / Agent 集成
  规划] -.-> GW
  GW --> AD[本机 DAP TCP 适配器]
  GW --> P4[ESP32-P4 HS USB Bridge]
  P4 --> AP[AP C5 SPI / TLS]
  AP --> P[ESP32-C5 无线从机]
  AD --> GW
  P -.-> MCU[STM32F405 参考目标
  部分 SWD/DAP 与 SRAM 已验收]
```

Gateway 存在三个实现（TypeScript 参考、Go、Rust）。三者共同的本机模拟 API 由
[`contracts/gateway-conformance.md`](../../contracts/gateway-conformance.md)
约束，验证机制见 [ADR 0010](../adr/0010-conformance-and-differential-testing.md)。
Go 和 Rust 当前只覆盖这份共享契约；它们没有实现
[`C5 Gateway API`](../../contracts/c5-gateway-api.md) 定义的设备管理路由，
不能作为 TypeScript Gateway 的全功能替代实现。

## 纯 C5 无线探针路线

Gateway 已实现配置证书身份校验、UDP 发现、设备租约与工具适配；C5 已实现 TLS RPC、固定令牌认证和 Arm CMSIS-DAP 核心。首次凭据配置仍在本机完成，尚无生产级配对和用户权限模型。纯 C5 电脑直连路线需独立验收，不能用 P4 中转路线或模拟 API 代替。

```mermaid
flowchart LR
  TOOLS[IDE / CLI / Agent] --> GW[电脑 Gateway]
  GW -->|UDP 发现 / TLS TBC5 RPC| C5[Wi-Fi C5 探针]
  TOOLS -->|标准调试后端适配：待验证| GW
  C5 -->|本地 SWD / UART / SPI / I2C| MCU[目标 MCU]
```

该路线由电脑 Gateway 直接管理 C5，设计上由 C5 执行 SWD、UART、SPI 和 I2C 事务，电脑承担发现、认证、租约和协议适配。当前默认固件构建受未完成的静态板级 profile 门禁约束。F405 实机 SWD/DAP 验收使用运行时引脚，不能证明静态 profile 或纯 C5 路线已经完整。UART、SPI、I2C 与目标 OTA 尚待验收。CMSIS-DAP 当前配置为 `DAP_SWD=1`、`DAP_JTAG=0`，JTAG 当前禁用且尚未验收。双 C5 AP/STA 的关联、DHCP、HE20 和断连证据只证明无线链路状态，RPC、DAP 和掉电恢复也需在同一条路线中分别验收。配置见 [DAP_config.h](../../firmware/probe-c5/components/probe_dap/private/DAP_config.h)。

## P4 + C5 USB 桥接路线

这条路线由 P4 HS USB 数据端点、P4↔AP C5 SPI、AP C5 到 STA C5 的 TLS peer RPC，以及 STA C5 拥有的目标引脚组成。P4 全速 USB 只用于烧录和板级调试。电脑端 OpenOCD/pyOCD 经 Gateway 的本机 DAP TCP 适配器选择 `p4-peer` 路由，再由 P4 TBLK/TBC5 承载 DAP RPC。Windows Hub IOCTL 已确认 P4 以 High-Speed 连接，应用层链路也已通过硬件检查。P4 CDC 仍不是原生 CMSIS-DAP v2 Bulk 设备；完整 P4 中转路线的目标 SWD、外部总线与更新需要各自的硬件验收。

```mermaid
flowchart LR
  HOST[电脑 / 调试后端] -->|本机 DAP TCP| GW[Gateway / Console]
  HOST -->|FS USB：烧录与板级调试| P4FS[P4 FS USB Serial/JTAG]
  GW -->|HS USB CDC：TBLK/TBC5 RPC| P4[ESP32-P4 Bridge]
  P4 -->|SPI slave profile| AP[AP C5]
  AP -->|TLS peer RPC| STA[STA C5]
  STA -->|SWD / UART / SPI / I2C| MCU[目标 MCU]
  GW -.->|独立可选路线：Wi-Fi TLS| STA
```

## 工程依赖与所有权

公共契约只定义跨项目接口，不依赖任何业务工程。Gateway、模拟器和固件通过契约通信；固件工程不得引用其他固件工程的私有源码。C5 客户端、DAP、USB/IP 和链路 HIL 使用的 OTA manifest 主机工具由 Gateway 拥有；固件工程的 HIL 工具可导入这些主机端代码，但固件构建不依赖它们。

```mermaid
flowchart BT
  CONTRACTS[contracts：接口唯一来源]
  GW[apps/gateway] --> CONTRACTS
  GW -->|C5 TLS/RPC、USB/IP 与 HIL manifest 主机工具| C5HOST[apps/gateway/c5-client.ts + c5-usbip.ts + c5-ota-manifest.ts]
  CONSOLE[apps/console] --> CONTRACTS
  CLI[apps/cli] --> CONTRACTS
  SIM[apps/simulator] --> CONTRACTS
  GOGO[gateway-go] --> CONTRACTS
  GORS[gateway-rs] --> CONTRACTS
  TEST[test：一致性/差分/稳定性/集成] --> CONTRACTS
  BENCH[bench：等价实验基准] --> CONTRACTS
  PROBE[firmware/probe-c5] --> CONTRACTS
  P4[firmware/bridge-p4：独立 USB 桥接工程] --> CONTRACTS
  HOSTED[firmware/hosted-c5：规划] --> CONTRACTS
  MCU[firmware/targets/stm32f405：规划] --> CONTRACTS
```
Gateway 的 C5 协议处理和主机 USB/IP 适配集中在 `apps/gateway/`；跨项目 wire 行为仍由 `contracts/` 约束。

## 模拟链路与硬件责任

模拟 API 只在 Gateway 进程内保存设备和会话状态。设备断开或心跳超时后，Gateway 释放对应会话。真实 C5 路线另有设备端租约、证书身份和 OTA journal；P4 重连后重新验证真实 identity 与 AP/STA 角色，不以 COM 号或 profile 别名代替设备身份。结果未知的写请求不会自动重放。

```mermaid
sequenceDiagram
  participant S as 模拟探针
  participant G as Gateway 原型
  participant C as 浏览器控制台
  S->>G: 注册设备和能力
  C->>G: 查询设备
  C->>G: 申请独占会话
  G-->>C: 会话标识
  C->>G: 发送模拟数据
  G-->>C: 回显（不是 DAP）
  S->>G: 心跳
  S-xG: 断开或心跳过期
  G->>G: 删除设备并释放会话
```

## 权限与会话

Gateway 的浏览器 API 仍限定本机回环，没有用户认证和生产级权限模型。真实 C5 RPC 先校验证书再发送令牌；Gateway 独占会话对应设备租约，适配器与固件更新共享该所有权。租约、取消、断线和未知结果的处理见 `contracts/c5-gateway-api.md` 与 `contracts/p4-c5-spi-transport.md`。下图的生产配对与按用户授权仍是目标状态。

```mermaid
stateDiagram-v2
  [*] --> 未配对
  未配对 --> 已配对: 用户确认设备身份
  已配对 --> 可用: 认证与能力校验
  可用 --> 会话占用: 授权并锁定目标资源
  会话占用 --> 可用: 显式释放或租约结束
  会话占用 --> 恢复中: 连接中断
  恢复中 --> 可用: 重新认证并确认目标状态
  恢复中 --> 需人工恢复: 无法确认硬件状态
```

## OTA 生命周期

C5 自身更新已实现 P-256 签名 manifest、镜像摘要、非活动槽写入、NVS 检查点、启动确认和 IDF 回滚接口。Gateway 通过同一设备路由按块上传并查询状态。外部 MCU 的 UART/SPI OTA 契约和 C5 转发已有实现，但目标 Bootloader、签名策略、双槽和启动确认必须由目标工程独立实现并实测。主机替身测试不证明真实掉电回滚；不得覆盖唯一有效镜像，也不得在开发阶段烧写 eFuse/RDP 等不可逆配置。

```mermaid
stateDiagram-v2
  [*] --> 待下载
  待下载 --> 已接收: 按块传输并校验长度
  已接收 --> 已验证: 验签、目标与版本策略通过
  已验证 --> 安装中: 保留已知有效镜像
  安装中 --> 待启动确认: 安装完整
  待启动确认 --> 已确认: 目标自检通过
  待启动确认 --> 回滚中: 启动失败或超时
  回滚中 --> 已恢复: 启动上一有效镜像
  已接收 --> 失败: 校验或传输失败
```

## Worktree 与发布流程

```mermaid
flowchart LR
  MAIN[main：稳定基线] --> WT[独立 Git worktree + 功能分支]
  WT --> TEST[本地检查与 CI]
  TEST --> PR[审查与合并]
  PR --> MAIN
  MAIN --> REL[显式授权后建立版本 Tag / Release]
```

`VERSION` 是项目版本唯一人工维护来源；协议、Schema、硬件修订和安全版本各自独立管理。普通提交、CI 和初始化不得自动改版本、打 Tag 或发布 Release。
