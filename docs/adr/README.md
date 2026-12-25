# Architecture Decision Records

- [0001：Gateway 运行时选型](0001-gateway-runtime.md)：等价实验已完成，倾向 Rust；最终锁定待调试后端接入路径验证。
- [0002：探针管理协议与数据面](0002-device-protocol.md)：本机原型 API 与固件协议分离。
- [0003：共享 C5 固件](0003-c5-shared-firmware.md)：C5 TLS、租约、总线和自更新边界。
- [0004：无线控制台视觉与动效](0004-console-visual-system.md)：控制台的视觉系统、动效与桌面/移动响应式检查。
- [0005：TINY 板间引脚](0005-wt-tiny-interconnect-pins.md)：P4 与 AP C5 的 SPI/IRQ、供电及 EN 边界。
- [0006：P4/C5 请求生命周期](0006-p4-c5-request-lifetime.md)：路由身份、响应缓存、DMA、截止时间与 USB 连接恢复。
- [0007：Gateway 信任边界](0007-gateway-trust-boundaries.md)：公共 HTTP 输入、请求上限、设备身份、会话复核与 OTA 响应关联。
- [0008：多设备调试与调度](0008-multi-device-scheduling.md)：设备 FIFO、P4 路径公平轮转、租约与恢复边界。
- [0009：不同版本的兼容边界](0009-protocol-compatibility.md)：现有协议的接收规则与主机回归，不新增线协议或自动降级。
- [0010：多实现等价性的契约与差分验证](0010-conformance-and-differential-testing.md)：契约文档 + 黑盒一致性 + 差分等价三层，支撑 ADR 0001 的等价实验。
- [0011：外接 MCU 的签名双槽更新](0011-target-mcu-ota.md)：目标端签名双槽 bootloader 契约，当前实现待完成。
- [0012：Gateway 跨实现资源上限](0012-gateway-resource-limits.md)：统一活动连接、并发请求及绝对接收期限，避免移植实现资源边界漂移。
- [0013：Node 静态资源内存缓存](0013-node-static-asset-cache.md)：对六个固定控制台资源缓存 Buffer，并通过文件元数据变化刷新。
- [0014：DAP TCP 输入缓冲](0014-dap-tcp-input-buffer.md)：使用按需分配的固定容量输入队列，减少碎片帧追加时的重复复制。
- [0015：P4 原生 USB DAP](0015-p4-native-dap.md) 规定设备身份、独占租约与断连回收。

> 编号说明：0010 与 0011 是 `feat/product-maturity` 与 `codex/integration-20261201`
> 两个分支并行开发时编号撞车的归并结果——两侧各自新增的 0003/0004 在此重新编号，
> 使索引内每个号码唯一。文件名与索引以本表为准。
