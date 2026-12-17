# Wireless-Tag Tiny 板级引脚配置

状态：**暂定板级配置，用户已确认 C5 与 P4 均为启明云端（Wireless-Tag）TINY；已由官方资料交叉核对。2026-11-29 已通过 P4↔C5 实机 RPC、双 C5 无线 DAP INFO 和 pyOCD INFO；尚无示波器/逻辑分析仪电气测量或目标 SWD 证据**。

这份配置只描述启明云端（Wireless-Tag）TINY 开发板的物理引脚和建议信号角色。它不把 COM 号、芯片 GPIO 数量或模拟器结果当作接线依据。跨工程实现必须先选择本文件中的 profile，再由设备自身执行资源和冲突校验。

## 板卡身份与资料

- C5：`WT9932C5-TINY`，模块丝印为 N4，板载 CH343P，RGB 使用 GPIO6，右排针提供 GPIO24、10、9、8、7；左排针提供 GPIO0、1、2、4、5、6、13、14。官方板级资料：<https://wiki.wireless-tag.com/docs/zh/WT9932C5-TINY/board_features.html>。
- P4：当前工程按 `WT9932P4-TINY` 工作 profile 选脚。官方板级资料：<https://wiki.wireless-tag.com/docs/zh/WT9932P4-TINY/board_features.html>。`WT9932P4X-TINY` 与 P4 的芯片版本和固件不可混用；如果板上丝印包含 `P4X`，烧录前必须停止并切换到独立的 P4X profile。
- 用户确认两块 C5 和 P4 均为启明云端 TINY。当前本机角色为 COM7=C5 AP、COM8=C5 从机、COM9=P4 全速 USB、COM10=P4 高速 USB；这些端口号只用于主机测试和烧录，不替代 GPIO/排针编号。

## C5 TINY 排针索引

排针序号从板顶端向 USB-C 端排列。序号是物理排针位置，不是 GPIO 编号。

| 侧 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 |
|---|---|---|---|---|---|---|---|---|---|
| 左 | GPIO0 | GPIO1 | GPIO2 | GPIO4 | GPIO5 | GPIO6 | GPIO13 | GPIO14 | 3V3 |
| 右 | GPIO25 | GPIO26 | GPIO28 | GPIO27 | GPIO24 | GPIO10 | GPIO9 | GPIO8 | GPIO7 |

左侧继续为：10=`3V3`、11=`EN`、12=`GND`、13=`GND`、14=`GND`、15=`5V`。

右侧继续为：10=`3V3`、11=`TXD`、12=`RXD`、13=`RTS`、14=`DTR`、15=`GND`。

GPIO6 接板载 RGB，GPIO25/26/27/28 和 GPIO7 属于启动相关或板级保留候选；首版互连 profile 不使用这些脚。GPIO13/14 是 C5 原生 USB D-/D+，保留给 COM8 调试路径。C5 的 CH343 UART 不重用右侧 `TXD/RXD/RTS/DTR`。

## P4↔C5 高速互连 profile

profile 名称：`wt-tiny-p4-c5-spi-v1`。P4 是 SPI master，AP C5 运行独立 SPI slave 服务；该互连与 C5 面向目标 MCU 的 SPI master BUS 是两条独立总线，不能混为一谈。C5 slave dispatcher 与 P4 TBLK codec 已有主机回归测试，P4 PING、AP-local 和 STA-peer RPC 已通过实机检查，具体轮次和限制见 P4 验证记录。

P4 使用左排针前 6 个 GPIO，C5 使用上表标出的实际排针位置：

| 信号 | P4 GPIO / 左排针 | C5 GPIO / 排针 | 方向 | 空闲/复位要求 |
|---|---:|---:|---|---|
| `SPI_SCLK` | GPIO16 / 左1 | GPIO0 / 左1 | P4 → C5 | C5 复位期间 P4 保持低速或高阻 |
| `SPI_MOSI` | GPIO17 / 左2 | GPIO1 / 左2 | P4 → C5 | C5 复位期间 P4 高阻 |
| `SPI_MISO` | GPIO18 / 左3 | GPIO8 / 右8 | C5 → P4 | C5 未选中时高阻 |
| `SPI_CS_N` | GPIO19 / 左4 | GPIO9 / 右7 | P4 → C5 | 复位和上电阶段保持高电平 |
| `C5_IRQ` | GPIO20 / 左5 | GPIO24 / 右5 | C5 → P4 | 推挽输出，未就绪时保持低电平 |
| `GND` | 左9 | 左12/13/14 或右15 | — | 必须共地 |

GPIO21/EN 不连接。P4 固件不得驱动 GPIO21，也不得依靠 P4 复位 C5；P4 可重建自身 SPI 外设，C5 按事务所有权保留 DMA 和引脚、拒绝坏帧并继续服务。两块板分别用 USB 供电，不把两个 3.3 V 稳压输出直接并联。逻辑电平均应为 3.3 V；如需要电平参考，使用受控的 VTREF 测试点而不是反向灌电。初次接线使用 8 MHz SPI，确认片选、IRQ 和错误率后再评估更高频率；短线并在 P4 的 SCLK/MOSI/CS 源端预留 22–47 Ω 串联电阻位置。

P4 左排针 GPIO16–21 在官方板级表中是普通 0V/3.3V GPIO。P4 的 GPIO37/38（UART0/strap）、GPIO2–5（JTAG）、GPIO7/8（CSI/触摸 I2C）、GPIO26/27（DSI）、GPIO35/51（按键/RGB）和 GPIO39–44（SDMMC/LDO_VO4）不用于本 profile。

## C5→STM32 SWD profile

profile 名称：`wt-c5-swd-target-v1`。它用于 C5 直接驱动目标 SWD，既可由电脑直连该 C5，也可由 P4 经 AP 中转到空闲 STA C5；和上面的 P4 互连 profile 在同一块 C5 上互斥。保留 P4 互连的 AP C5 不能同时接目标 SWD；换 profile 前释放租约、停止有界事务并重新读取 `INFO`/`CONFIG`。

| 信号 | C5 GPIO / 排针 | 目标端 |
|---|---:|---|
| `SWDIO` | GPIO8 / 右8 | SWDIO/TMS |
| `SWCLK` | GPIO9 / 右7 | SWCLK/TCK |
| `nRESET` | GPIO10 / 右6 | NRST（可选开漏） |
| 电平核对 | C5 3V3 / 左9 或左10，仅作测量参考 | 本 profile 未定义独立 VTREF 输入；不连接两板的 3V3 输出 |
| `GND` | C5 GND / 左12 或右15 | GND |

C5 GPIO8→F405 PA13/SWDIO、GPIO9→PA14/SWCLK 的接线已通过实体只读 SWD/DAP 验收，软件配置 `[SWCLK,SWDIO]=[9,8]` 并读回一致；记录见 [C5 验收日志](../firmware/probe-c5/docs/validation.md#2026-12-01-stm32f405-只读-swd-验收)。验收未测量引脚波形或实际 SWD 时钟，也未验证 NRST、电源控制、JTAG 或目标 UART。GPIO10 仍是未验证的可选建议，不能作为已支持的复位功能使用。

C5 的 3V3 不是目标 MCU 供电承诺；目标板必须有自己的受控电源。两板分别供电、只共地，用仪表分别测量各自 3V3/目标 I/O 电源相对 GND 的电压；不要用导线把两个稳压输出连起来，也不要把目标 VTREF 当作本 profile 已支持的电压检测或电平转换输入。未核对目标的 3.3 V I/O 兼容性前停止接入。不要把 P4 的 SPI 线同时接到这组三线，避免两个物理驱动源争用。人工接入与分阶段验收见[目标板接入指南](../docs/development/target-hardware-acceptance.md)。

## 备用 UART profile

只有在 SPI profile 未占用资源时才使用：P4 左7=`GPIO22` → C5 右6=`GPIO10`（TX→RX），C5 右5=`GPIO24` → P4 左8=`GPIO23`（TX→RX），另接 GND。RTS/CTS 不在首版接线中。该 profile 需要 P4 固件实现 UART 传输后才能验收，不能替代 SPI 主链路证据。

## 接线前检查

1. 先断电，按排针丝印和本表的 GPIO 编号逐根核对；不要用“左第几脚”跨板盲接。
2. 两板单独供电后先测信号空闲电平和 GND 连通性；任何 GPIO 不得接 5 V。
3. 上电时 P4 的 GPIO16–20 保持安全电平，尤其是 `SPI_CS_N` 保持高；GPIO21/EN 不接线且不由固件配置。
4. 未完成 P4 变体确认、C5↔P4 SPI slave 适配和实机帧错误率测试前，控制台只能显示“暂定 profile”，不能显示“高速 DAP 已验证”。
