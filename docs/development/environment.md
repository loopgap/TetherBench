# 本机开发环境

检查日期：2026-12-02（复核）。本文件记录当前工作区机器的观察结果，不自动更新全局环境。

## 已发现

| 工具 | 本机版本/状态 | 用途 |
|---|---|---|
| Git | 2.56.0.windows.2 | 仓库与 worktree |
| GitHub CLI | 2.x，已认证（账号 loopgap，含 `repo`/`workflow` 权限） | 仓库读写与 CI；2026-11-22 的 401 已解除 |
| Node.js / npm | 24.14.0 / 11.9.0 | Gateway 参考实现与测试 |
| Rust / Cargo | 1.99.1 | ADR 0001 候选；`gateway-rs/` 等价实验中 |
| Go | 1.27.3（`GOPROXY=https://goproxy.cn,direct`） | ADR 0001 候选；`gateway-go/` 已通过一致性 29/0 |
| Python | 3.13.13 | 以后用于 pyOCD/自动化兼容检查 |
| CMake / Ninja | 4.4.2 / 1.13.2 | 可供原生固件构建使用 |
| ESP-IDF / `idf.py` | 未发现 | Probe C5 固件目前只能静态检查 |
| OpenOCD / ARM GNU 工具链 | 未发现 | 真实烧录/调试未验证 |

CPU/RAM 查询在当前受限会话失败，且未发现可枚举的串口设备；不填推测值。本机 Node 24.14.0 能运行原型测试与一致性套件。建议下一次本机工具更新时只更新 Node 24 LTS 补丁，不需要同时安装 Node 26。

## 需要现在安装什么

只需要当前已安装的 Node.js。原型仅使用 Node 内置 HTTP、测试和浏览器能力，无第三方 npm 依赖。CI 在 Node 24 上执行相同检查。

## 后续按里程碑补充

1. Gateway 语言实验：本机已具备 Go 1.27.3 与 Rust 1.99.1，`gateway-go/` 已通过一致性 29/0，`gateway-rs/` 实验进行中。实验结论与基准数据见 [`../TASK_BOARD.md`](../TASK_BOARD.md) 与 `bench/results/`。
2. Probe C5 首次构建前：按 Espressif 官方安装说明单独安装 ESP-IDF v6.1.1 及其 C5 工具链；先只构建最小工程，不安装其他芯片目标。
3. 硬件调试里程碑前：根据选定后端补充 OpenOCD/pyOCD/probe-rs 和对应 STM32 工具，不提前同时安装所有候选。
4. 只有 P4 USB 验证启动后，才安装其 USB/ESP-IDF 所需工具和驱动。

SDK 与完整编译器应安装在仓库外。仓库只记录工程配置、必要版本约束和构建命令；不提交用户 SDK 路径、设备配置、SDK 缓存或工具链归档。
