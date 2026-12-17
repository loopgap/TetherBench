# ADR 0005：Wireless-Tag Tiny 互连引脚

日期：2026-11-28；2026-11-29 与 2026-12-14 补充实测。状态：P4/C5 RPC 与 STA C5→F405 的只读 SWD/DAP 已验证；P4/SPI 电气波形、有效带宽及 NRST 等未验证功能仍待验收。

## 背景

本机的 COM7/COM8 是两颗 ESP32-C5，用户确认板卡为启明云端（Wireless-Tag）TINY；COM7 枚举为 CH343 USB-UART，COM8 枚举为 C5 原生 USB-Serial/JTAG。P4 为 WT9932P4-TINY 系列，已识别 P4 revision 3.2，COM10 经 SPI 到 AP、再经 Wi-Fi 到 STA 的实际 RPC 已通过。芯片 GPIO 号不能直接替代开发板排针位置，P4-TINY 和 P4X-TINY 的芯片固件也不能混用。

## 决定

- 以 `contracts/wt-tiny-pin-profile.md` 作为跨工程板级接线权威。
- P4↔C5 首版使用 P4 GPIO16、17、18、19、20；C5 使用 GPIO0、1、8、9、24。信号分别为 SPI_SCLK、SPI_MOSI、SPI_MISO、SPI_CS_N 和 C5_IRQ。
- P4 GPIO21 与 C5 `EN` 均不连接；P4 固件不控制 C5 复位。P4 可重建自身 SPI 外设；C5 保留仍由驱动持有的 DMA 和资源占用，丢弃坏帧后继续服务，不对 C5 发出复位脉冲。
- 纯 C5→STM32 SWD 使用 C5 GPIO8→SWDIO、GPIO9→SWCLK；GPIO10 可选作 nRESET，但尚未验证。F405 实机通过 `[SWCLK,SWDIO]=[9,8]` 完成只读 SWD/DAP，具体范围见 [C5 验收记录](../../firmware/probe-c5/docs/validation.md#2026-12-01-stm32f405-只读-swd-验收)。该 profile 和 P4 互连 profile 在同一块 C5 上互斥，切换前必须停止有界事务并重新读取 `INFO`/`CONFIG`。
- 两块开发板分别供电，只共地，不把两个 3.3 V 稳压输出直接并联。首轮 SPI 以 8 MHz 验证，确认波形和错误率后再评估是否提升。
- C5 provision 默认允许掩码收敛为 GPIO0、1、8、9、10、24；其他 GPIO 需要新的板级 profile、资源说明和回归测试才能启用。

## 依据与限制

排针位置来自 Wireless-Tag 的 C5/P4 板级页面和 WT_BSP 源码。GPIO8/9 的 SWD 信号角色来自 F405 实机连线及 DAP 读回，不是上游资料推定。F405 的记录证明这组目标路径可以执行已列出的 SWD/DAP 事务，但没有独立测量引脚波形或实际时钟频率；NRST 未连接。P4/AP/STA 已通过实际 PING、RPC 和 DAP INFO，但不能据此声称 P4/SPI 波形、误帧率或有效带宽通过。具体来源和实测限制见 `docs/upstream/2026-11-28-wt-tiny-pin-profile.md`、`firmware/probe-c5/docs/validation.md` 与 `firmware/bridge-p4/docs/validation.md`。
