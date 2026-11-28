# ESP-IDF 6.1.1 SPI 与 TLS 源码核对

核对日期：2026-11-28。来源为本机实际激活并用于构建的 Espressif ESP-IDF v6.1.1 源码；本记录不代表对更新 SDK 版本的结论。

| 上游位置 | 核对内容 | 工程中的处理 |
|---|---|---|
| `components/esp_driver_spi/include/driver/spi_slave.h` | 入队后驱动拥有事务与缓冲；必须获取事务结果才可复用 | C5 保留静态 pending 事务；超时不重新入队或覆盖缓冲 |
| `components/esp_driver_spi/src/gpspi/spi_slave.c` 的 `spi_slave_transmit` | 实现是 queue 后 get-result；后者超时不会取消已入队事务 | 不再将带局部描述符的 transmit 用作可反复超时的服务循环 |
| 同文件 SPI ISR 的 `post_setup_cb` / `post_trans_cb` | 装载与完成由从机中断推进，与另一颗芯片的任务不同步 | 从机回调控制 IRQ；P4 用上升沿 semaphore 保留并消费就绪事件 |
| `examples/peripherals/spi_slave/sender/main/app_main.c` | 官方示例用握手 GPIO 中断通知发送者 | 沿用平台机制，不通过固定等待补偿竞争 |
| `components/esp-tls/esp_tls.h` 的 `esp_tls_cfg_t` | 客户端使用 `timeout_ms`；`tls_handshake_timeout_ms` 属于服务端配置 | 移除客户端不存在的字段；连接预算限制在全局 peer 截止时间内 |
| `components/mbedtls/Kconfig` 的 `MBEDTLS_SSL_KEEP_PEER_CERTIFICATE` | 默认关闭；保留证书供握手后读取，约增加 4 KiB 堆 | 为 AP peer 的指纹校验明确启用，并添加编译检查 |

这些结论对应本机 SDK 的接口与实现。构建和实机证据分别记录在 `firmware/probe-c5/docs/validation.md` 与 `firmware/bridge-p4/docs/validation.md`；不能以源码核对代替 HIL。
