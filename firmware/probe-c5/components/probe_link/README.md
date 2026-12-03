# C5 SPI slave link

`probe_link` is the disabled-by-default C5 side of the `WT9932C5-TINY` P4
interconnect. An application must call `tb_service_start_with_link()` with
`TB_PROBE_LINK_PROFILE_WT_TINY_P4_C5_SPI_V1` (or call the component directly
with the same profile) before the component claims `SPI2_HOST` or GPIO24. The
normal `tb_service_start()` path selects `TB_PROBE_LINK_PROFILE_DISABLED`.
A disabled configuration returns `ESP_OK` without changing any pins; `xfer`
then returns `TB_LINK_OFFLINE`.

The component uses the ESP-IDF 6.1.1 `spi_slave` driver with SPI mode 0 and
one fixed 1024-byte DMA transaction carrying the shared `TBLK` frame. The board
profile is SCLK GPIO0, MOSI GPIO1, MISO GPIO8, CS GPIO9, and IRQ GPIO24. IRQ is
driven high while a transaction is ready and low after hardware completes it.
SPI is full-duplex and one transaction pipelined: `xfer` sends the previously
prepared response while decoding the request from the P4 master. Pass `NULL` as
the response for the initial all-zero transaction.

The component uses static DMA buffers and accepts wait timeouts from 1 through
1000 ms. A wait timeout leaves the queued transaction and its buffers intact;
the next call only collects that same descriptor. A completed transaction
shorter than 1024 bytes is also reported as `TB_LINK_TIMEOUT`: no request is
decoded, and the caller keeps its pending response for the next transaction.
Both cases preserve the initialized SPI bus and all link-pin reservations.

A full-size malformed frame, including a CRC failure, returns
`TB_LINK_INVALID` without dispatching the request. Repeated malformed frames
do not release the bus or stop the service. Later valid frames can therefore
resume the link without resetting either board. These transport failures do
not reset the service's assembly, result cache, or sequence history.

`TB_LINK_IO` also retains the SPI/pin reservation. If obtaining a completion
fails, or the driver returns a different descriptor, the original descriptor
and DMA buffers remain owned by the driver. Subsequent calls only attempt to
collect that original transaction; they never overwrite or queue it again.
The service preserves its pending response, yields for 100 ms between I/O
failures, and logs once when entering the failed state. A persistent driver
failure remains unavailable with its resources reserved; it is not reported
as recovered. `tb_probe_link_stop()` returns `ESP_ERR_INVALID_STATE` while a
transaction is pending. State and reservations are cleared only after the
transaction has been returned and `spi_slave_free()` succeeds.

One task must own the component's `xfer` and `stop` calls. The component does
not dispatch requests or start a service task. The caller processes a decoded
request only after `TB_LINK_OK` and passes the next response to
`tb_probe_link_xfer()`. `SPI2_HOST` is also used by the existing C5 target-MCU
master path, so the two profiles must not be started at the same time.
`tb_probe_link_active()` denotes ownership of the SPI bus and link pins, not
the peer's current connection state. Once active, service-side `PINS`, `BUS`,
and target-OTA requests continue to reject SPI2 or link-GPIO conflicts even
while the transport is recovering.
