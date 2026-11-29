# TetherBench

TetherBench 是面向嵌入式调试探针的本地优先工作台。规划中的系统由电脑端 Gateway、可独立构建的无线探针、成熟调试工具和浏览器控制台组成；项目不重新实现 OpenOCD、pyOCD、probe-rs 或厂商烧录器。

**版本：**`0.0.1-alpha`（唯一来源为 `VERSION`）
**当前状态：**本机 Gateway/控制台原型、C5 共享固件与协议已有首轮实现。2026-11-29 已通过真实 Gateway/P4/AP/STA 链路、会话、DAP INFO、pyOCD INFO，以及签名 C5 OTA 的非活动槽验证/取消；这些结果尚未证明目标 MCU 调试或启动、原生 USB DAP、目标 OTA 安装与回滚。阶段状态见[实现与验收进度](docs/development/implementation-status.md)。

## 运行原型

需要 Node.js 24 或更新版本。首次运行前执行 `npm ci` 安装锁定的开发依赖。

```powershell
npm run check
npm run dev
```

打开 `http://127.0.0.1:4173`。另开终端运行 `npm run simulate` 注册模拟探针。控制台可查看能力、申请独占调试会话、交换模拟数据并释放会话。按 Ctrl+C 停止模拟探针。

前端开发可另开终端运行 `npm run dev:web` 持续编译 TypeScript；开发流程、硬件测试时的进程边界及产物体积预算见[控制台开发](docs/development/console.md)。

多设备调试使用独立 C5 队列和共享 P4 公平调度；会话续租、断线恢复、取消边界和验收方法见[多设备操作](docs/development/multi-device.md)。

原型状态仅保存在内存中，并且只监听本机回环地址。它没有设备认证能力；此 JSON API 不是探针固件协议。

## 架构状态

- **Gateway 与控制台：**本机回环 HTTP API、设备会话、C5 TLS 路由、C5 与目标 MCU OTA 状态/上传恢复、USB/IP 主机模型及 TypeScript 控制台；API 仍是本地 Gateway 接口，不是固件协议。
- **Probe C5：**独立 ESP-IDF 6.1.1 组件工程，包含 TLS RPC、可配置 GPIO 总线、CMSIS-DAP、签名双槽 OTA、目标 MCU UART/SPI OTA 转发和 STA 切频协调；详细范围与验证状态见 [C5 协议](firmware/probe-c5/docs/protocol.md) 和 [验收记录](firmware/probe-c5/docs/validation.md)。
- **硬件限制：**P4/AP/STA 中转路径已通过 HE20 和无线 DAP INFO；Windows 热点仍未提供固件要求的 HE20，纯 C5 直连与双端切频仍待验收。P4 原生 CMSIS-DAP v2 枚举/驱动互操作、目标 MCU 的 SWD/GDB 与总线操作、目标 bootloader 的 OTA 安装/续传/掉电回滚、板级电气和有效带宽，以及 USB/IP 的 VHCI 驱动枚举均未验证。
- **待完成：**连接有可恢复固件和明确接线的授权目标 MCU，完成真实调试与目标 OTA 恢复验收；并独立完成原生 USB DAP 与 USB/IP 系统枚举验收。不要用主机模拟、DAP INFO 或 C5 OTA 验证/取消替代这些结果。

## 目录

```text
apps/gateway/       本机 API、C5 设备管理与调试适配
apps/console/       本地浏览器控制台
apps/simulator/     独立模拟探针客户端
contracts/          Gateway 与 C5 跨工程契约
firmware/probe-c5/  ESP-IDF 固件、工具、测试与协议文档
docs/               架构、决策、验收记录和研究证据
test/               Gateway、控制台、模拟器和适配器测试
```

参见[总体架构](docs/architecture/overview.md)、[本机开发环境](docs/development/environment.md)、[上游研究](docs/upstream/research.md)和[路线图](docs/roadmap.md)。
