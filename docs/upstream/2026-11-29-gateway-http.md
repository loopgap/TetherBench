# Gateway HTTP 上游核对

核对日期：2026-11-29。本机 Node `v24.15.0`。本轮仅修改本机 Gateway，不改无线设置、串口或工具链。

| 一手来源 | 核对内容 | 工程使用 |
|---|---|---|
| [Node 24.15.0 HTTP](https://nodejs.org/docs/v24.15.0/api/http.html) | `checkContinue`/`checkExpectation` 处理请求预期；接管后不会再触发普通 request 事件；`headersTimeout` 与 `requestTimeout` 约束接收 | 统一送入同一入口，拒绝 Expect；保留 10 秒请求头、200 秒接收上限 |
| [Node 24.15.0 Stream](https://nodejs.org/docs/v24.15.0/api/stream.html#readableiteratoroptions) | `readable.iterator({ destroyOnReturn: false })` 在提前结束迭代时不自动销毁可读流 | JSON 超限时可以先写完整 413，再由关闭响应结束连接 |
| [Node 24.15.0 Buffer](https://nodejs.org/docs/v24.15.0/api/buffer.html#bufferisutf8input) | `isUtf8` 检查输入字节是否合法 UTF-8 | 先校验字节再 JSON.parse，不接受替换字符造成的输入变化 |
| [W3C Fetch Metadata](https://www.w3.org/TR/fetch-metadata/) | Sec-Fetch-Site 表示 same-origin、same-site、cross-site 或 none；缺少或未知值不是身份认证 | 拒绝 cross-site 与 same-site；继续核对实际 Origin 和 loopback TCP 来源 |

HTTP、Stream、Fetch Metadata 页面在本轮在线读取成功；Buffer 能力另通过实际运行时 `typeof isUtf8` 及坏 UTF-8 HTTP 回归核实。没有据此声称完成渗透测试、远程认证或硬件测试。
