# Gateway 公共 HTTP 边界

状态：已实现，主机回归验证。适用于本机模拟 API、C5 API、P4 管理和控制台静态资源；具体设备命令仍由各自契约定义。本文件不是设备固件协议，也不提供用户认证。

> **与其他契约的分工。** 本文件规定**公共 HTTP 边界与资源上限**：访问范围、
> 输入限制、拒绝行为、状态与副作用——凡"任何调用方都必须知道的入口规则"。
> 它描述参考实现（`apps/gateway/server.ts`）的实际行为，故其中的取值（如
> `Expect` 一律 `417`、最多 128 条连接）是**该实现的具体选择**。
>
> [`gateway-conformance.md`](gateway-conformance.md) 规定**跨实现等价性**：原型
> API 的端点、响应形状、校验优先级与行为不变式，由 `test/conformance.test.mjs`
> 黑盒验证，Go/Rust 移植必须逐项满足。凡该文件写"两种处置均合规"的地方，
> 本文件记录的只是参考实现选了哪一种，不构成对移植实现的强制。
> 二者冲突时：入口边界以本文件为准，API 行为等价性以 conformance 为准。
>
> [`mock-gateway-api.md`](mock-gateway-api.md) 是原型 API 的接口说明，不重复上述两者。

## 访问范围

- 启动入口只绑定 `127.0.0.1`。处理请求时再次检查实际 TCP 对端必须是 IPv4/IPv6 loopback，不以 `Host` 代替连接来源。
- `Host` 必须是当前实际监听端口的 `127.0.0.1:<port>` 或 `localhost:<port>`。不支持反向代理、端口转发或 LAN 发布。
- 有 `Origin` 时必须与请求的 `http://<Host>` 完全匹配，两个 loopback 别名也属于不同 origin；`null` origin 不接受。
- 浏览器 `Sec-Fetch-Site` 为 `cross-site` 或 `same-site` 时拒绝。`same-origin`、地址栏导航的 `none` 及不发送此头的本机命令行客户端可继续，但仍须通过其余校验。
- 响应统一带 `Cache-Control: no-store`、`Cross-Origin-Resource-Policy: same-origin`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 和现有 CSP。不返回跨源访问许可。

这些限制防止网页跨源调用或错误暴露端口，不能鉴别本机用户或本机程序。会话 ID 是本机 bearer capability；能够读取本机进程或主动调用本机接口的程序仍处于信任范围内。不得把本边界描述为远程认证或多用户隔离。

## 输入与资源限制

| 项目 | 边界 | 拒绝行为 |
|---|---|---|
| TCP 连接 | 同一 Gateway 最多 128 条连接 | Node TCP 服务不再接受超额连接 |
| HTTP 在途请求 | 最多 64 个；直到处理逻辑结束且响应完成或断开才归还容量 | `429 request_limit`，关闭该连接 |
| 请求头接收 | `headersTimeout=10000 ms` | Node HTTP 接收超时处理 |
| 整体 HTTP 请求接收 | `requestTimeout=200000 ms` | Node HTTP 接收超时处理；不代表硬件操作可自动重试 |
| JSON 请求 | `application/json`，最多 16384 字节，严格 UTF-8；10 秒接收计时 | 错误类型立即 `415`；声明或实际长度超限 `413`；坏 UTF-8/JSON `400`；超时关闭输入连接 |
| 请求压缩 | 不解压；仅接受无 `Content-Encoding` 或 `identity` | `415 unsupported_content_encoding` |
| `Expect` | 不支持，包括 `100-continue` | `417 expectation_not_supported`，不发送 `100 Continue`，不启动设备操作 |
| GET、HEAD、DELETE | 空请求体 | `400 unexpected_body` |
| 无请求体的 POST | 心跳、模拟会话创建、P4 ping/disconnect、C5 发现/刷新/会话等按各端点约定校验 | 在状态变更前 `400 unexpected_body` |
| OTA | 显式有界 Content-Length，流式读取；单次最长 180 秒、输入停滞 15 秒 | 沿用 C5/目标 OTA 契约，不放入 JSON 缓冲 |

`headersTimeout`、`requestTimeout` 是 Node HTTP 接收限制，实际检查由运行时定时器驱动，不承诺毫秒精确中断。设备 RPC、租约和 OTA 操作另有各自期限，不能用 HTTP 超时推断设备没有执行操作。

校验失败而输入尚未读完时，返回错误并关闭连接，不继续为该请求读取无界数据。已完成的合法连接仍可复用。错误响应为 `{ "error": { "code": "...", "message": "..." } }`；HTTP 解析器在路由前拒绝的非法报文和已断开的连接不保证此 JSON 结构。

## 状态与副作用

非法 action、method、session 或命令参数在选择 C5 传输路由及分派 RPC 前拒绝。等待设备锁以后，带会话的路由选择再次检查会话，避免排队期间到期或更换所有者后继续执行。活动会话期间，非所有者不能通过状态或刷新请求改换逻辑路由；同一路由在 P4 重连后仍可重新核对固定硬件身份。

设备证书、INFO 身份、响应长度和更新检查点属于独立的上游信任边界。HTTP 接收成功不表示设备响应可信，也不表示更新已经安装。结果未知的写请求不自动重放。

## 回归与适用范围

- `test/gateway-security.test.ts`：实际 loopback HTTP、来源、包体、资源上限和拒绝路径。
- `test/c5-route-boundaries.test.ts`：路由副作用、会话及 OTA job/offset 关联。
- `test/c5-security.test.ts`：设备发现、INFO 固定身份及关闭期间的生命周期。
- 最终集成检查使用 `npm run check`。这些检查不接串口、不改变电脑网络，不替代固件或目标 MCU 验收。

决策与上游依据见 [ADR 0007](../docs/adr/0007-gateway-trust-boundaries.md) 和 [2026-11-29 核对记录](../docs/upstream/2026-11-29-gateway-http.md)。
