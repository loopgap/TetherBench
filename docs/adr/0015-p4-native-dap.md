# ADR 0015　P4 原生 USB DAP 的设备选择与租约

2026-12-23，暂定。2026-12-25 的[实机验证](../../firmware/bridge-p4/docs/validation.md#2026-12-25-p4-与双-c5-实机验收)已覆盖复合 RAM 镜像的系统枚举、WinUSB 绑定和 DAP_Info。经原生 USB 调试实体目标仍待验收。

调试器的 Bulk 请求只携带 CMSIS-DAP 命令。它缺少选择 AP 或 STA 所需的硬件身份，也没有 C5 租约。直接按枚举顺序选设备，可能让调试器占用另一台探针。

采用可选的 P4 HS 复合固件。主机用独占的 CDC 句柄核对预置的两台设备，确认空闲后向 STA 申请租约。P4 用同一租约续期成功后，才向该 STA 转发 Bulk 命令。控制程序在长会话中定期续期，正常结束显式释放。调试器单独打开 USB 接口无法申请租约。

默认保留空引脚映射，STA 仅允许独立的 Info、HostStatus 和 Disconnect。确认 F405 接线后，可显式启用 `--swd-f405`。主机在绑定 Bulk 前复核 STA 身份与租约，配置 GPIO9/SWCLK 和 GPIO8/SWDIO，读回确认 1 MHz 上限和其余引脚均未分配。P4 与 C5 共用命令长度校验，支持 C5 的 16 种命令，P4 另行限制 USB 包长为 512 B。目标引脚的控制和回收由 STA 负责。

CDC 与 Bulk 共用已有的 SPI 工作任务和队列。绑定期间拒绝普通 CDC TBLK，避免交叉读取或释放 AP 的单份响应缓存。控制句柄断开、超时或结果未知后停止转发，由 C5 按租期回收。重新使用前再次核对身份和状态。常规 CDC 固件与复合固件使用独立构建目录，便于在同一开发环境复验两个入口。

线格式、时限和取消规则见 [P4 USB 契约](../../contracts/bridge-p4.md#optional-native-usb-dap-session)。
