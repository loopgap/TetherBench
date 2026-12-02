# Probe C5

ESP32-C5 无线探针固件的 **未构建脚手架（scaffold）**。这是结构骨架，不是探针实现：没有板卡引脚映射、Wi-Fi 配置、CMSIS-DAP 引擎、目标电源控制或 OTA 代码。作者机器上没有安装 ESP-IDF，因此 **compilation remains unverified** —— 本目录任何内容都不构成"能编译、能运行"的声明。

## 结构

```text
probe-c5/
├── CMakeLists.txt          # ESP-IDF 顶层项目文件（project.cmake + project()）
├── sdkconfig.defaults      # 最小脚手架默认值（无硬件声明）
└── main/
    ├── CMakeLists.txt      # idf_component_register；C11/C++17
    ├── Kconfig.projbuild   # 板卡必需开关 + 管理协议未决占位（未经构建验证）
    ├── app_main.cpp        # C++ 入口；extern "C" app_main（有意为之的 C/C++ 拆分）
    ├── probe.c / probe.h   # 生命周期编排（C）
    ├── identity.c/.h       # (a) 身份报告接缝；能力字段待 ADR 0002 后再加
    ├── mgmt_link.c/.h      # (b) 管理链路接缝；协议未决（ADR 0002），仅存根
    ├── debug_port.c/.h     # (c) 本地调试/UART 事务接缝（CMSIS-DAP/SWD/JTAG），仅存根
    └── board_profile.c/.h  # (d) 板卡档案接缝；全部为 PROBE_PIN_UNSET 哨兵值
```

所有接缝都是"签名正确、行为存根"的形态，行为类断言处标注 `TODO(verified-on-hardware):` 或 `TODO(adr-0002):`。存根返回 `ESP_ERR_NOT_SUPPORTED` / `ESP_ERR_INVALID_STATE`，绝不假装成功。

## 板卡引脚

板卡尚未确认。按 `AGENTS.md` 规则，`board_profile.c` 中每个引脚都是 `PROBE_PIN_UNSET (-1)` 哨兵，禁止从芯片名臆造引脚号。`PROBE_BOARD_PROFILE_REQUIRED=1`（Kconfig 打开时）会让构建直接失败，直到有人用已确认板卡的资料填好档案；脚手架默认关闭该项，运行时守卫 `board_profile_is_usable()` 则以 `ESP_ERR_INVALID_STATE` 拒绝启动调试/UART 路径。

## 管理协议

C5↔Gateway 管理报文格式是 **开放决定**（[ADR 0002](../../docs/adr/0002-device-protocol.md)）：MCUmgr SMP/CBOR、定长帧头+CBOR、Protobuf/nanopb 均为候选。`main/mgmt_link.*` 只是插入点，不实现任何线格式。`contracts/` 下的 HTTP/JSON 是本机模拟 API，固件不使用它。实时 SWD/JTAG、UART、复位操作按架构要求留在 C5 本地。

## 未来的构建验证步骤（尚未执行）

安装支持 ESP32-C5 的 ESP-IDF v6.1.1 环境后：

```powershell
idf.py set-target esp32c5
idf.py build
```

首次构建预期需要处理的事项见下方清单；构建结果（成功或失败）都应如实记录，不得虚构。

## 硬件/构建验证清单

在任何能力被声明之前，必须在真实硬件上验证：

- [ ] `idf.py set-target esp32c5 && idf.py build` 在 ESP-IDF v6.1.1 下通过（本仓库从未构建过）
- [ ] `Kconfig.projbuild` 菜单项在 menuconfig 中正确出现（语法未经构建验证）
- [ ] 板卡被确认：厂商、版本、原理图；`board_profile.c` 全部引脚来自该资料并打开 `CONFIG_PROBE_BOARD_PROFILE_REQUIRED`
- [ ] Wi-Fi 关联、配对、断线重连行为（无任何吞吐量声明）
- [ ] 管理协议按 ADR 0002 选定后，实现并验证 `mgmt_link` 的帧长、超时、错误码语义
- [ ] CMSIS-DAP/SWD/JTAG 位翻转时序与 UART 桥接（`debug_port`）在目标板上实测
- [ ] 目标电源/复位时序（若板卡具备）
- [ ] 功耗与 RAM/Flash 预算（含 TLS 若选用）——目前无任何数字声明
- [ ] OTA 生命周期（架构文档中为规划状态）

## 已在无 ESP-IDF 条件下做过的检查

无 ESP-IDF 依赖的宿主可编译子集（`board_profile.c/.h`、`identity.c/.h`）已用 `clang -fsyntax-only -std=c11` 通过语法检查。依赖 `esp_log.h`/`esp_err.h` 的文件（`probe.c`、`mgmt_link.c`、`debug_port.c`、`app_main.cpp`）在本机 **无法** 检查，需 ESP-IDF 环境验证。

本项目有意保持 C（`probe.c`）与 C++（`app_main.cpp`）分离，公共 C 函数使用显式 `extern "C"` 链接。添加板卡引脚与组件只能在确认实际探针板卡之后进行。
