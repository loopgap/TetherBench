# Gateway 一致性规范

状态：原型级公共契约。所有 Gateway 实现（Node 参考实现、Rust 实验、Go 实验）必须逐项满足本文件，并由 `test/conformance.test.mjs` 以黑盒方式验证。本文件是行为真源；语言实现不得各自解释。

本规范不定义探针固件协议，见 [`adr/0002-device-protocol.md`](../docs/adr/0002-device-protocol.md)。

## 传输与边界

- 仅监听 `127.0.0.1`，HTTP/1.1，必须支持 keep-alive 连接复用。
- 请求与响应均为 UTF-8。JSON 响应带 `Content-Type: application/json; charset=utf-8`。
- `Host` 必须是 `127.0.0.1:<port>` 或 `localhost:<port>`，否则 `421 invalid_host`。
- 存在 `Origin` 头时必须是 `http://127.0.0.1:<port>` 或 `http://localhost:<port>`，否则 `403 origin_not_allowed`。
- 所有响应必须带 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、以及 `default-src 'self'` 起首的 CSP。
- 静态资源响应带 `Cache-Control: no-store`。

## 资源限制

| 名称 | 上限 | 超限行为 |
|---|---|---|
| JSON 请求体 | 16 KiB | `413 body_too_large`，并终止读取 |
| 设备总数 | 64 | `429 device_limit` |
| 单设备能力数 | 16 | `400 invalid_capabilities` |
| 设备 ID / 能力名长度 | 64 字符 | `400 invalid_device_id` / `400 invalid_capabilities` |
| 设备名长度 | 1–64 字符（首尾空白裁剪后非空） | `400 invalid_device_name` |
| 交换数据 | 4096 UTF-8 字节 | `413 data_too_large` |
| 每设备活动会话 | 1 | `409 session_busy` |
| 心跳超时 | 默认 15 s，可由实现配置 | 删除设备并释放其会话 |

设备 ID 格式：`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`。能力名格式：`^[a-z][a-z0-9._-]{0,63}$`，同一设备内不得重复（`400 duplicate_capability`）。

## 端点

| 方法与路径 | 请求体 | 成功响应 |
|---|---|---|
| `GET /api/v1/health` | 无 | `200` `{ "state": "prototype", "version", "devices", "sessions" }` |
| `GET /api/v1/devices` | 无 | `200` `{ "devices": [设备对象] }` |
| `POST /api/v1/devices` | 设备注册对象 | `201` 设备对象 |
| `POST /api/v1/devices/{id}/heartbeat` | 忽略 | `200` `{ "id", "lastSeenAt" }` |
| `DELETE /api/v1/devices/{id}` | 忽略 | `200` `{ "disconnected": true, "releasedSession": bool }` |
| `POST /api/v1/devices/{id}/sessions` | 忽略 | `201` `{ "id", "deviceId", "createdAt" }` |
| `POST /api/v1/sessions/{id}/exchange` | `{ "data": string }` | `200` `{ "data", "byteLength" }` |
| `DELETE /api/v1/sessions/{id}` | 忽略 | `200` `{ "released": true, "id" }` |
| `GET /` `GET /app.js` `GET /styles.css` | 无 | 控制台静态文件 |

设备对象：`{ "id", "name", "capabilities", "connected": true, "lastSeenAt", "sessionActive": bool }`。不得暴露内部会话 ID 字段。

`version` 必须等于仓库 `VERSION` 文件内容，不得来自其他来源。

## 状态码

| 码 | 触发 |
|---|---|
| `400` | JSON 解析失败、字段校验失败、请求 URL 非法 |
| `403` | `Origin` 不在允许集合 |
| `404` | 路径不存在，或设备/会话不存在 |
| `405` | 路径结构匹配某端点但方法不支持；必须带 `Allow` 头。对资源不存在的请求返回 `404` 或 `405` 均合规 |
| `409` | 设备 ID 已注册，或设备已有活动会话 |
| `413` | 请求体或交换数据超限 |
| `415` | 带体端点的 `Content-Type` 不是 `application/json` |
| `421` | `Host` 不在允许集合 |
| `429` | 设备数量达上限 |
| `500` | 实现内部错误；不得泄漏内部细节 |

错误响应统一为 `{ "error": { "code", "message" } }`。

**畸形百分号编码的例外。** 对非法转义序列（如 `%A` 只含一个十六进制位）有两种合规实现：
（a）在 HTTP 解析/传输层拒绝，返回 `400` 纯文本（Go `net/http` 的行为，畸形 request-target 不进入应用代码）；
（b）将原始路径交给路由，在百分号解码失败时返回 JSON `400 invalid_path`（Node `decodeURIComponent` 抛 `URIError` 的行为）。
两者均合规，要求是：状态码 `400`、进程不崩溃、连接不泄漏、后续请求正常。差分测试对该语料仅比对状态码，不比对错误体。

## 必须满足的行为不变式

1. **请求体必须被消费或丢弃。** 忽略请求体的端点（heartbeat、DELETE、sessions 创建）在响应前必须完整读取或销毁请求流，使 keep-alive 连接可安全复用。不得让残留字节被下一请求误读。
2. **超限请求体必须尽快断开。** 达到 16 KiB 时立即返回 `413` 并停止读取；不得为读完整个请求体而缓冲无界内存。
3. **心跳超时删除设备时必须同时删除其会话。** `/api/v1/health` 的 `devices` 与 `sessions` 同时归零。
4. **会话与设备所有权双向一致。** 设备删除后其会话不可用；会话释放后设备可再次获取会话。
5. **单线程内串行化状态变更。** 并发注册同一设备 ID 只能有一个 `201`，另一个 `409`；并发获取同一设备会话只能有一个 `201`。
6. **畸形输入不得使进程崩溃或泄漏连接。** 非法 UTF-8、深层嵌套 JSON、超长路径、畸形百分号编码均返回错误状态码，服务继续可用。
7. **交换端点是无状态回显。** `byteLength` 为 UTF-8 字节数，不是字符数。
8. **优雅关闭。** 收到终止信号后停止接受新连接，等待在途请求完成（有界等待），并停止后台心跳扫荡定时器。
9. **进程退出码。** 配置非法（如端口越界）时退出码非零且不监听端口。

## 一致性测试

```powershell
npm run check                      # Node 参考实现
$env:TETHERBENCH_TARGET_URL='http://127.0.0.1:4174'; node --test test/conformance.test.mjs
```

`TETHERBENCH_TARGET_URL` 未设置时，测试自行在临时端口启动 Node 参考实现。设置为外部地址时，测试只发请求、不启动进程，用于验证 Rust/Go 实现。

`contracts/test-vectors/conformance.json` 是唯一输入向量来源。新增行为先加向量，再加断言。
