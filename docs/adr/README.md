# Architecture Decision Records

- [0001：Gateway 运行时选型](0001-gateway-runtime.md)：生产语言待等价实验后决定。
- [0002：探针管理协议与数据面](0002-device-protocol.md)：本机原型 API 与固件协议分离。
- [0003：共享 C5 固件](0003-c5-shared-firmware.md)：C5 TLS、租约、总线和自更新边界。
- [0004：外接 MCU OTA](0004-target-mcu-ota.md)：目标端签名双槽 bootloader 契约，当前实现待完成。
- [0005：TINY 板间引脚](0005-wt-tiny-interconnect-pins.md)：P4 与 AP C5 的 SPI/IRQ、供电及 EN 边界。
- [0006：P4/C5 请求生命周期](0006-p4-c5-request-lifetime.md)：路由身份、响应缓存、DMA、截止时间与 USB 连接恢复。
- [0007：Gateway 信任边界](0007-gateway-trust-boundaries.md)：公共 HTTP 输入、请求上限、设备身份、会话复核与 OTA 响应关联。
- [0008：多设备调试与调度](0008-multi-device-scheduling.md)：设备 FIFO、P4 路径公平轮转、租约与恢复边界。
