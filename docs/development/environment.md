# 本机开发环境

检查日期：2026-11-29。本文件记录当前工作区机器的观察结果，不自动更新全局环境。

## 已发现

| 工具 | 本机版本/状态 | 用途 |
|---|---|---|
| Git | 2.49.0.windows.1 | 仓库与 worktree |
| GitHub CLI | 2.105.0，已认证为 `loopgap` | 推送仍须等待 main 硬件验收，不在本阶段写远端 |
| Node.js / npm | 24.15.0 / 11.15.0 | 本机 Gateway 原型与测试 |
| Rust / Cargo | 1.97.1 | 候选；未安装依赖或构建生产 Gateway |
| Python | 3.14.3 | 已用于 pyOCD/自动化兼容检查 |
| CMake / Ninja | 4.3.2 / 1.13.2 | 可供原生固件构建使用 |
| Go | 未发现 | Rust/Go 比较前再补充 |
| ESP-IDF / `idf.py` | v6.1.1 已安装；新 PowerShell 默认未激活 | 通过 `firmware/probe-c5/tools/build.ps1` 激活并构建 |
| OpenOCD / pyOCD | ESP-IDF 配套 OpenOCD；C5 本地隔离环境 pyOCD 0.46.1 | pyOCD 已经实际 Gateway/P4/AP/STA 链路打开并读取 DAP INFO；未连接目标 MCU |

设备身份通过芯片、固件 INFO 和角色核对：COM7 为 AP C5 `c5-d0cf13e78a98`，COM8 为 STA C5 `c5-cc68c72daab4`，COM9 为 P4 编程口（MAC `80:f1:b2:d7:2b:b4`），COM10 为同板业务 CDC。2026-11-29 Windows Hub IOCTL 报告 COM10 实际为 High-Speed（480 Mbit/s），不代表有效负载带宽。`Win32_SerialPort` 会漏报当前 CH343 COM7；使用 pyserial 枚举并结合 present PnP 状态，不能据一种空枚举判定拔线。

本轮保持电脑原有 WLAN 连接，HIL 的 C5 直连客户端被显式禁用；不启动、配置或切换 Windows 热点。原始网络、USB 和串口证据留在忽略目录。

AP/STA 的独立凭据和镜像保留在 C5 的 `.local/profiles/ap/`、`.local/profiles/sta/`。切换构建输入须刷新文件修改时间；保留旧时间的复制曾使 Ninja 复用另一角色的对象文件。烧录前核对角色、身份和镜像差异，不依据文件名判断。

## 增补（2026-11-27）

ESP-IDF v6.1.1 安装在 `D:\esp-idf\v6.1.1\esp-idf`。新 shell 默认没有激活环境，直接调用 `idf.py` 不可用。运行 `firmware/probe-c5/tools/build.ps1` 会激活对应工具链；2026-11-27 构建通过，最新镜像 0x120950 字节。详见 C5 [验收记录](../../firmware/probe-c5/docs/validation.md)。

## 当前可执行

当前 Gateway、控制台和模拟器检查使用现有 Node.js/npm；最新检查见[验收进度](implementation-status.md)。C5/P4 构建使用已安装的 ESP-IDF v6.1.1，通过各自 `tools/build.ps1` 激活；不另行安装工具链。

## 后续按里程碑补充

1. 只有同负载测量证明存在主机性能瓶颈时才开展 Gateway 语言实验；届时核实需要的工具版本，不预装候选工具链或全局切换环境。
2. 新主机首次构建 Probe C5 前：按 Espressif 官方安装说明单独安装 ESP-IDF v6.1.1 及其 C5 工具链；本机使用 `firmware/probe-c5/tools/build.ps1` 激活已安装环境，不安装其他芯片目标。
3. 硬件调试里程碑前：根据选定后端补充 OpenOCD/pyOCD/probe-rs 和对应 STM32 工具，不提前同时安装所有候选。
4. P4 当前 HS CDC 使用已安装的驱动和 TinyUSB 缓存；原生 CMSIS-DAP USB 或 USB/IP 系统挂载仍须各自验证驱动和真实枚举。

SDK 与完整编译器应安装在仓库外。仓库只记录工程配置、必要版本约束和构建命令；不提交用户 SDK 路径、设备配置、SDK 缓存或工具链归档。
