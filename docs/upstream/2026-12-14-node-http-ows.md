# Node HTTP Content-Length OWS 核对

核对日期：2026-12-14。此记录仅涉及 Windows 上 Node 自带 HTTP 解析器的请求帧处理，不涉及固件或真实设备。

`contracts/gateway-conformance.md` 要求 `Content-Length` 首尾可含 HTTP OWS，即 SP 和 HTAB；去除后必须是一个或多个 ASCII 十进制数字。[RFC 9112 §5.1](https://www.rfc-editor.org/rfc/rfc9112.html#section-5.1) 定义字段值两侧的 OWS，[§6.3](https://www.rfc-editor.org/rfc/rfc9112.html#section-6.3) 规定消息体长度的处理。

使用相同的 `node:http` 服务器与 `node:net` 原始请求核对三个本机版本。服务器仅绑定 `127.0.0.1`，收到请求即返回 200；每条请求带 `Connection: close`，分别发送下列字段值。SP 表示空格，HTAB 表示制表符。

| Content-Length 字段值 | Node 24.15.0 | Node 24.24.0 | Node 26.15.0 |
|---|---|---|---|
| `0` | 200 | 200 | 200 |
| SP + `0` + SP | 200 | 200 | 200 |
| HTAB + `0` + HTAB | 400 | 200 | 200 |
| SP + HTAB + `0` + SP + HTAB | 400 | 200 | 200 |

原始脚本保存在忽略的 `build/runtime-http-ows.mjs`。项目中的永久回归为 `test/conformance.test.mjs` 的 `accepts only HTTP OWS around an ASCII decimal Content-Length`，以及 `test/differential.test.mjs` 的 `rejects malformed Content-Length syntax with statusOnly transport comparison`。对同一份脚本显式切换 Node 可复现表中结果，未修改全局 PATH。

项目将最低运行版本设为已验证的 24.24.0，并在 CI 主 Node 作业固定验证它。没有继续定位上游首次修复版本，也没有为兼容旧解析器放宽契约或替换 HTTP 解析器；较早补丁及未测试的大版本不在本次验收范围内。运行时决策见 [ADR 0009](../adr/0009-protocol-compatibility.md)。
