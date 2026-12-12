# ESP-IDF 6.1.1 RPC 响应与 TCP_NODELAY

核对日期：2026-12-12。来源为本机已激活并用于构建的 ESP-IDF `v6.1.1`，Git 提交 `051e4c4eb20346e043cdd47bc388fde75ff8af63`。以下结论限定于该版本。

| 上游位置 | 核对内容 |
|---|---|
| `components/esp_http_server/src/httpd_txrx.c` 的 `httpd_resp_send()` | 基础响应头、各附加字段、头部结束符和正文分别调用 `httpd_send_all()`，不是一次 TLS 写入。 |
| `components/esp_https_server/src/https_server.c` 的 `httpd_ssl_send()` | HTTP 发送经连接的 TLS 上下文调用 `esp_tls_conn_write()`。 |
| `components/lwip/lwip/src/include/lwip/priv/tcp_priv.h` | Nagle 判断包含 `TF_NODELAY`；`TCP_FAST_INTERVAL` 使用 `TCP_TMR_INTERVAL`。此次构建的 `CONFIG_LWIP_TCP_TMR_INTERVAL=250`。 |
| `components/lwip/lwip/src/include/lwip/sockets.h` | `TCP_NODELAY` 是平台原生 socket 选项，用于禁止等待合并小包。 |
| `components/esp_http_server/src/httpd_txrx.c` 的错误响应实现 | SDK 自身也使用 `setsockopt(..., IPPROTO_TCP, TCP_NODELAY, ...)` 及时发送错误响应。 |

C5 在已认证 RPC 的公共处理器中设置该选项。最初仅设置 `TCP_NODELAY` 并继续调用 `httpd_resp_send()`，改善了中位数，但仍出现约 250 ms 的尾延迟。宿主回归抽取完整生产处理器，验证设置顺序、失败时不分发、分片接收及输入拒绝。

同日后续核对了以下公开发送接口，并完成响应合并的前后及反向对照：

| 上游位置 | 核对内容 |
|---|---|
| `components/esp_http_server/include/esp_http_server.h` 的 `httpd_send()` | 允许 URI handler 构造完整 HTTP 响应；调用方负责状态行、Content-Type、Content-Length 及 CRLF。发送仍经过当前 session 的 send override。 |
| `components/esp_http_server/src/httpd_txrx.c` 的 `httpd_send()` | 返回实际发送字节数，调用方必须处理部分发送和错误。 |
| `components/esp-tls/esp_tls_mbedtls.c` 的 `esp_mbedtls_write()` | 大于 `MBEDTLS_SSL_OUT_CONTENT_LEN` 的输入由 SDK 分成 TLS 记录；中途不能继续时可返回已写入长度。宿主的 HTTP 发送调用次数不能代表实际 TLS 记录数。 |
| `components/esp_http_server/src/httpd_parse.c` 的 `httpd_req_delete()` | 处理器已读完正文时，清理请求不依赖 `httpd_resp_send()` 的高层响应事件。当前 C5 未注册依赖这些事件的业务回调。 |
| `components/esp-tls/esp_tls.c` 的 `esp_tls_set_socket_options()` | 默认设置收发超时，未设置客户端 `TCP_NODELAY`。四组交替对照未观察到为 AP 客户端加该选项的收益，因此没有加入生产代码。 |

正式实现复用执行结束后的请求缓冲区，将固定 HTTP 头和 RPC 响应合并后经 `httpd_send()` 发送，不增加静态缓冲。满帧超出该缓冲的剩余正文继续发送；两段都处理部分发送，失败返回 `ESP_FAIL` 关闭连接。重放缓存已在执行阶段复制，原始响应缓冲区保持完整。继续保留 `TCP_NODELAY`、认证和原有连接期限。200 次旧响应、200 次合并响应、200 次切回旧响应的 p95 分别为 150.289、21.900、231.382 ms，至少 150 ms 的次数为 11、0、22；这支持响应分段是本次可消除的延迟来源，不构成长期时限保证。

此记录不能证明其他 SDK 版本的行为，也不能把主机替身中的 TLS 调用次数当作实机次数。测量范围与剩余限制见 [C5 验收记录](../../firmware/probe-c5/docs/validation.md)。
