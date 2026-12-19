# P4–C5 SPI transport contract

Status: the shared framing, C5 service dispatcher, P4 firmware link, Gateway TBLK client, explicit P4 routes, and console controls are implemented. On 2026-11-29 the real Gateway/P4/AP/STA chain passed identity, session, DAP INFO, pyOCD INFO and serial-reconnect checks without joining C5 Wi-Fi on the computer. Windows Hub IOCTL confirmed P4 High-Speed negotiation. Target SWD, external buses, OTA installation, power-loss recovery and payload throughput remain separate acceptance gates; simulator and unit-test results do not establish those capabilities.

This contract covers the `WT9932P4-TINY` to `WT9932C5-TINY` interconnect. Board identity, pin direction, and header locations are defined in the [TINY board profile](wt-tiny-pin-profile.md). It does not change the independent pure-C5 wireless route.

## Physical link

P4 is the SPI master and C5 is the SPI slave. Each board uses its own USB supply. Connect ground; do not connect the boards' 3.3 V outputs together. Both GPIO sides use 3.3 V logic.

| Signal | P4 | C5 | Direction |
|---|---:|---:|---|
| SCLK | GPIO16 | GPIO0 | P4 to C5 |
| MOSI | GPIO17 | GPIO1 | P4 to C5 |
| MISO | GPIO18 | GPIO8 | C5 to P4 |
| CS_N | GPIO19 | GPIO9 | P4 to C5 |
| IRQ | GPIO20 | GPIO24 | C5 to P4 |
| GND | left header pin 9 | any GND | common |

GPIO21 and C5 EN are not connected. P4 firmware must not configure GPIO21 or claim that it can reset C5. Initial SPI speed is 8 MHz, mode 0, MSB first. Increase speed only after measuring the wired link. A fixed 1024-byte DMA transaction carries one encoded `TBLK` frame.

## TBLK frame

The authoritative codec is [`tb_link.h`](include/tb_link.h). The shared byte-level golden frame in [`contracts/test-vectors/tblk.json`](test-vectors/tblk.json) is checked independently by the Gateway TypeScript codec, the P4 HIL Python codec, and the C header tests. A frame is always 1024 bytes: `TBLK` magic, version 1, opcode, flags, nonzero sequence, total message size, fragment offset and length, zero reserved field, up to 1000 data bytes, zero padding, and CRC-32 over bytes 0–1019. The largest assembled request or response is 4120 bytes. Receivers reject bad magic, version, CRC, reserved fields, sequence, status, bounds, or nonzero padding before dispatch.

Request opcodes are `PING`, `LOCAL_WRITE`, `PEER_WRITE`, `READ`, and `CANCEL`. Request flags are zero. A response sets `TB_LINK_RESPONSE_FLAG`; its low byte is a `tb_link_status`. For data responses, `total`, `offset`, and `length` describe a bounded response fragment.

`PING` reports the AP C5 role and current link state in eight bytes: role (`1` means AP), link-profile identifier, Wi-Fi-ready byte, channel, signed RSSI, then three zero bytes. `LOCAL_WRITE` dispatches an assembled TBC5 RPC against AP C5 state. `PEER_WRITE` dispatches through the AP-to-STA TLS client. Neither operation changes which device owns target GPIOs: the AP has no target-pin ownership when configured as the SPI bridge.

For `LOCAL_WRITE` and `PEER_WRITE`, `total` is the complete TBC5 frame size (24–4120), `offset` is the start of this fragment, and `length` is its byte count. Fragments use one opcode and sequence, have a stable total, and arrive contiguously from offset zero. Each accepted fragment receives a zero-length ACK whose `total` is the request size and whose `offset` is the next expected byte; the final ACK has `offset == total`. The final `PEER_WRITE` ACK means the request was accepted; it is not the RPC result. The caller then sends `READ` with the same sequence, `total=0`, `length=0`, and `offset` set to the desired response offset. `READ` returns up to 1000 bytes from the cached TBC5 response; its response `total` is the full response size. Requesting `offset == total` returns an empty final fragment. `LOCAL_WRITE` uses the same request and response assembly rules. Only an exact duplicate of the most recently accepted fragment, with the same opcode, sequence, total, offset, length and bytes, is idempotently ACKed. During assembly, an older exact duplicate returns `SEQUENCE` without advancing assembly or dispatching the RPC; gaps, conflicting duplicates and overlaps also fail. While a completed result is cached, only an exact duplicate of the final fragment receives that ACK; other writes return `BUSY`. The fixed assembly and response buffers are bounded to 4120 bytes.

`CANCEL` uses `total=offset=length=0` and may discard an incomplete, not-yet-dispatched assembly or release a completed cached result. It cannot interrupt a synchronous local or peer RPC once dispatch starts. A timed-out or disconnected write can have an unknown result; clients must not replay it with a new sequence.

For a final `LOCAL_WRITE` or `PEER_WRITE`, a complete, valid response matching the outstanding opcode and sequence with status `OFFLINE` proves that the current RPC was not submitted to its destination only when its data is empty and it has one of two canonical shapes. A P4-generated rejection uses `total=offset=0` and means the current fragment was never clocked to C5. An AP-generated rejection uses `total=offset=request.total` and must mean the assembled RPC was rejected before local execution or forwarding to STA. The current local handler does not emit `OFFLINE`; AP peer discovery, role/readiness and connection establishment may return `OFFLINE` only before attempting any HTTP/RPC write. After a write is attempted, send/receive failures use `IO` or `TIMEOUT`, preserving an unknown outcome. This guarantee does not apply to `READ` or `CANCEL`, because the earlier RPC may already have executed. Invalid shapes, unmatched responses, CRC failures and missing responses do not establish rejection before submission. The Gateway never automatically replays an RPC, including a clearly rejected one.

This `OFFLINE` classification relies on P4 and AP firmware implementing the preceding semantics. It is verified against the current repository sources in `firmware/bridge-p4/main/main.c`, `firmware/probe-c5/components/probe_service/probe_service.c` and `probe_link_service.c`; TBLK version 1 alone does not establish the behavior of an unverified historical or third-party build. Record and verify firmware build provenance before applying this guarantee to hardware acceptance. The wire format contains no capability negotiation for this guarantee.

The AP holds one completed result shared by the local and peer routes. Its initial expiry is 30 seconds after the link-service timestamp used to dispatch the RPC, so synchronous RPC execution consumes part of that window. Each valid `READ` restarts the 30-second window from that read's service timestamp; `BUSY` responses do not extend it. Until same-sequence `CANCEL` or expiry, a new-sequence write, including an envelope carrying read-only `INFO`, returns `BUSY`. Host reconnection does not clear this cache. A client that retained the original sequence may read its cached result; otherwise it must wait for expiry before querying status with a new sequence. At the expiry boundary the stale result is removed before the new request is processed. These cache and no-replay rules are covered by host service tests; they do not establish real-hardware recovery acceptance.

## SPI transaction and response timing

The C5 asserts IRQ from the SPI `post_setup_cb`, after the DMA transaction is loaded, and clears it in `post_trans_cb`. P4 captures each rising edge in a binary semaphore and consumes it once per transaction. An already-high IRQ is captured once during initialization; a previous transaction's high level must never authorize another clock. This also retains a short low/high transition that occurs before the P4 task resumes. The transaction sends the response prepared by the preceding service iteration and receives the P4's next frame. The first transaction after initialization sends zeroes. P4 clocks the request, then clocks an all-zero frame to retrieve the response. A zero input is an idle poll: C5 consumes any response sent during that transaction, ignores the invalid request frame, and does not dispatch it or replace the response with an error. It does not repeat the same `LOCAL_WRITE` or `PEER_WRITE` to collect a response. A C5 wait timeout retains the queued transaction descriptor and DMA buffers until `spi_slave_get_trans_result` returns ownership; it does not requeue or overwrite them.

The shared header defines a 5-second C5 peer RPC budget and a 6-second P4 request budget; the Gateway waits 8 seconds per exchange. C5 peer discovery, all candidate connection attempts, TLS and HTTP share one deadline. Each connection timeout is at most 2 seconds and is clamped to the remaining budget. P4 starts its deadline when the complete USB frame enters the request queue; queue waiting, the request and all response polls share this budget. A request that expires in the queue returns `TIMEOUT` without initializing or clocking SPI. P4 makes no automatic request retry. If no IRQ arrives before the first request is clocked, P4 reports `OFFLINE`. If the request was clocked but its response is absent or malformed, P4 reports an ambiguous I/O or timeout result; the host must query state and must not replay a non-idempotent RPC.

The AP link-service task owns at most one authenticated peer HTTPS connection.
Before sending any token or RPC, a new connection must pass the provisioned CA,
common-name and SHA-256 certificate-pin checks. A complete HTTP/1.1 response may
retain that connection; HTTP/1.0 or `Connection: close` releases it. Responses
require one bounded `Content-Length`, one `application/octet-stream` type, no
`Transfer-Encoding`, and a complete TBC5 frame matching the request ID, opcode
and lease. The connection is released on protocol, TLS, send or receive failure,
Wi-Fi loss, candidate disappearance, or 15 seconds of inactivity; while idle,
candidate membership is rechecked on the next link-task iteration after one second. Once transmission
of the current request is attempted, failure must not reconnect or replay that
request. A later independent request may establish a new authenticated
connection within its own deadline. There is no connection pool or parallel
peer dispatch. `TB_PEER_TRACE` is an optional diagnostic compile definition;
normal firmware does not log every RPC.

The C5 SPI link starts only when the AP service explicitly selects `wt-tiny-p4-c5-spi-v1`. A disabled profile leaves SPI and all interconnect GPIOs untouched. When active, SPI2 and the link pins remain reserved; conflicting C5 `PINS`, `BUS`, and target-OTA requests fail with `BUSY`. P4 initialization and recovery never touch GPIO21/EN; link failures release the P4 SPI peripheral and later requests may initialize it again without resetting C5.

C5 keeps its SPI2 and GPIO ownership after malformed or short transactions. A completed short transaction does not dispatch an RPC and retains the outbound response for the next transaction. A complete bad-CRC frame is discarded without disabling the link. If the driver has not returned the original descriptor, C5 retains the descriptor and both DMA buffers, does not free or requeue them, and waits for ownership to return; persistent driver failure remains a fault. Explicit stop rejects a still-pending transaction, and a failed peripheral free keeps the resource reservation. The service task stays alive after transport errors; it never resets the assembly/result/sequence cache to recover, and never replays a hardware RPC.

## USB boundary

P4 High-Speed USB is the sole business-data path for DAP and protocol RPC. Full-Speed USB is reserved for P4 flashing and board debugging and is not built as an alternate bridge profile. The HS CDC stream accepts the legacy fixed 32-byte frame for local `PING` and fixed 1024-byte `TBLK` frames for C5 RPC. These are distinct wire formats; the parser selects by their version byte (`1`) or `TBLK` magic (`T`) and never truncates one format into the other. CDC framing does not establish USB High-Speed enumeration or native CMSIS-DAP v2 USB-class compatibility.

The Gateway exposes explicit P4 port listing, connection, disconnection, and TBLK PING operations. It never selects a serial port automatically and rejects an interface identified as USB Serial/JTAG. Routed C5 operations select `wifi`, `p4-local`, or `p4-peer`; P4 routes require a successful PING, a provisioned hardware identity, and a C5 AP/STA role match. Status, session acquire/renew/release, refresh, DAP, bus operations, adapters and OTA use the selected route without requiring the computer to join C5 Wi-Fi. A new P4 connection invalidates the old route binding and requires identity validation again. After reading a complete RPC response, the client sends `CANCEL` with the same sequence to release its cache before starting another request. This applies to valid error RPC responses as well as successes; an incomplete or unknown response is not automatically replayed.

The P4 USB worker is the single response writer. It accounts for partial CDC FIFO writes and faults the stream if it cannot queue a complete frame within one second. Reconnection clears partial input and queued requests; a connection generation prevents an old in-flight result from being sent to the new connection. A CDC DTR value of false does not mean the bridge is disconnected.

## Verification still required

Unit tests establish frame codec behavior and bounded resource handling only. Hardware acceptance requires recording P4/C5 board revisions, checking GND and 3.3 V levels, capturing CS/SCLK/MOSI/MISO/IRQ, and completing at least 1000 transactions with a measured CRC error count. Then test P4 CDC `PING`, AP `PING`, local RPC, AP-to-STA TLS RPC, fragmented response reads, disconnect/reconnect, and error recovery while the host stays off the C5 Wi-Fi network. Do not report SWD, CMSIS-DAP, or OTA as passed until each operation has a target-specific test and retained evidence.
