# ESP-IDF 6.1.1 的 C5 切频与连接状态

核对日期：2026-12-12。SDK 为本机 ESP-IDF `v6.1.1`，提交 `051e4c4eb20346e043cdd47bc388fde75ff8af63`。本记录只用于该版本的 Probe C5 固件。

| 上游位置 | 核对内容 |
|---|---|
| `components/esp_wifi/include/esp_wifi.h` 的 `esp_wifi_set_channel()` | SoftAP 已有 STA 连接时，调用会启动 CSA。成功受理切频不等于关联客户端已经到达新信道。 |
| `components/esp_wifi/include/esp_wifi.h` 的 `esp_wifi_set_config()` | 返回 `ESP_ERR_WIFI_STATE` 表示 STA 仍在连接，不能修改配置；不能据此认定当前连接已经失败。 |
| 同文件的 `esp_wifi_sta_get_ap_info()` | 查询当前已关联 AP 的记录。固件用记录中的 `primary` 核对目标信道，避免把全信道扫描时的射频信道当成关联状态。 |
| `components/esp_wifi/include/esp_wifi_types_generic.h` | `WIFI_REASON_INVALID_PMKID=49`；此原因与 TCP、TLS 或 HTTP 解析错误不同。 |

双 C5 的 `no-udp` 串口日志显示 STA 在收到 AP 的 CSA 后，于启动后 113402 ms 切到信道 11。固件随后于 113472 ms 主动断开；重新认证遇到临时关联拒绝和原因 49，扫描延续到自动回退之后。这说明继续拆除已满足目标信道、HE20 和有效 IPv4 的连接会增加一次不必要的认证过程。

固件因此保留连续有效的 CSA 连接。该路径仍查询当前关联 AP 和 HE20；`ready` 由事件维护，断线、重新关联或丢失 IP 都会清除它。STA 仍在其他信道但连接有效时，TetherBench 设置请求后 1000 ms 的截止时间，由原有控制任务检查，给 AP 公告及驱动切频留出时间。CSA 等待逻辑不增加阻塞等待或休眠；到达目标即清除待执行切换，截止时间到达或连接失效则执行原有快速扫描和重新取址。新请求替换目标和期限，请求当前已就绪信道会清除等待。最终仍由 INFO 的实际关联信道、HE20、有效 IPv4 和空闲切频状态判定回退完成。

1000 ms 是 TetherBench 选择的等待期限，SDK 文档未给出 CSA 完成时限。主机回归覆盖延迟 CSA、到期后只执行一次重连、等待时丢失 IP、替换请求及延后重连失败后的退避。随后两轮双 C5 实机测试各完成 100 次 DAP INFO RPC，全部成功；每轮四次 CSA 切换均保持已取得的 HE20 连接和 IPv4，未出现断连。两端应答显式取消后，分别于 860 ms、570 ms 通过 INFO 核实旧信道、IDLE、HE20 和有效 IPv4；自动回退分别在提交后 18.414 s、18.486 s 完成相同核验。这些结果支持本次 CSA 等待行为，不证明复位后的重连延迟已经解决。连接期间的配置拒绝等待驱动事件，其他错误保留退避处理。证据范围和日志见 [C5 验收记录](../../firmware/probe-c5/docs/validation.md)。

这些证据没有确定此前间歇性 TCP 长时间超时的根因，也不支持关闭 WPA3、PMF、证书校验或放宽 HE20 要求。
