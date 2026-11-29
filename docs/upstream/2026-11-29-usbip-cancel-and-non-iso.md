# USB/IP 非等时传输与取消语义核对

日期：2026-11-29。状态：已验证上游文档与本地主机协议回归；未验证操作系统枚举。

来源：Linux 内核官方文档 `https://docs.kernel.org/usb/usbip_protocol.html`，章节 `USBIP_CMD_SUBMIT`、`USBIP_RET_SUBMIT` 和 `USBIP_CMD_UNLINK`。本次读取的版本中：

- CMD_SUBMIT 和 RET_SUBMIT 的偏移 `0x20` 为 `number_of_packets`；非等时传输规定使用 `0xffffffff`。
- 成功取消后，服务端返回 RET_UNLINK，不再返回被取消请求的 RET_SUBMIT。
- 文档使用 `-ECONNRESET`（`-104`）表示成功取消的请求；取消不构成对已完成操作的回滚。

原实现仅接受零值，现有测试也使用零初始化的头，因此漏掉了规范中的非等时请求。本轮保留零值输入兼容，同时接受 `-1`，RET_SUBMIT 返回 `-1`；真正等时请求仍不支持。控制与批量 IN/OUT 均有回归。

另一个实际缺陷发生在 UART SET_LINE_CODING：控制请求排在正在执行的 BUS 后面，即使 UNLINK 已确认或连接已断开，队列仍会发送 PINS。修复将该请求的 AbortSignal 传到串行队列，在派发 PINS 前检查取消。已经派发的配置写入不声称可以撤销；正常成功完成仍记录实际波特率。回归同时检查取消后设备调用次数、波特率、后续请求以及无重复完成。

以上只证明本机 USB/IP 报文和队列行为。Windows VHCI 驱动、系统 USB 枚举、主机工具互操作与物理 UART 仍须独立验证，不能以此宣称虚拟 USB 已挂载到系统。
