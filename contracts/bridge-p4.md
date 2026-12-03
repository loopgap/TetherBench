# P4 USB Bridge Frame Contract

Status: version 1 frame format implemented in `firmware/bridge-p4`; the recorded
COM10 PING/error smoke test passes on the identified ESP32-P4 setup. The bridge
firmware is HS-only: P4 High-Speed USB carries DAP RPC and protocol data. P4
full-speed USB is reserved for flashing and board-level debugging and is not a
business transport. Native CMSIS-DAP v2 USB bulk interoperability remains
unverified. On 2026-11-29 Windows Hub IOCTL
confirmed COM10 negotiated High-Speed (480 Mbit/s); the real Gateway/P4/AP/STA
chain passed identity, session, DAP INFO, TCP adapter, pyOCD INFO and serial
reconnect checks. Negotiated speed is not a payload-throughput measurement.

This contract is independent of the pure C5 wireless route. A host must not infer
that a successful C5 RPC or Wi-Fi test proves P4 USB behavior.

## Frame

Every frame is exactly 32 bytes and is little-endian:

| Offset | Size | Field |
|---:|---:|---|
| 0 | 1 | `version`, currently `1` |
| 1 | 1 | `opcode` |
| 2 | 2 | `sequence`, echoed by the response |
| 4 | 2 | `payload_length`, `0..24` |
| 6 | 24 | payload; bytes after `payload_length` are zero-filled |
| 30 | 2 | CRC-16/IBM over bytes `0..29`, initial `0xffff`, polynomial `0xa001` |

The receiver rejects a wrong version, a payload length greater than 24, or a bad
CRC before enqueueing the frame. The queue is bounded to four frames; queue
exhaustion is reported as `QUEUE_FULL` when a response can be emitted.

## Opcodes and status

`PING` (`3`) is the only operation that may complete without a C5 link. A valid
PING response echoes the sequence and returns status `OK` in payload byte zero.
Other operations are held behind the C5 transport and return `LINK_OFFLINE` while
that transport is not provisioned. `ERROR` (`0x7f`) carries one status byte.

Status values are `OK=0`, `BAD_VERSION=1`, `BAD_LENGTH=2`, `QUEUE_FULL=3`, and
`LINK_OFFLINE=4`. A malformed frame has no trusted sequence and may be answered
with `BAD_LENGTH`; hosts must not retry a non-idempotent request after a lost
response without first reconciling the target state.

## Hardware boundary

COM9 and COM10 are host-visible port names for the currently connected setup,
not a portable mapping of USB speed or board role. In this setup, COM9 is used
for P4 full-speed flashing/board debugging and COM10 is the intended HS bridge
data interface; identify them by USB descriptors and the running firmware, not
by ordinal alone. The current bridge source initializes the provisional
`wt-tiny-p4-c5-spi-v1` GPIO profile at startup; confirm the exact P4 and C5 board
revision and wiring against that profile before connecting hardware. The profile
does not enable or reset the C5 target MCU, and an offline link must remain
reported as offline.

COM9 identifies the P4 programming interface (`303A:1001`, MAC
`80:f1:b2:d7:2b:b4`, revision 3.2). COM10 (`303A:4001`) runs the TetherBench
HS bridge image, built and flashed with ESP-IDF 6.1.1. Earlier factory-test
observations are historical only. Current and historical evidence is kept in
[`firmware/bridge-p4/docs/validation.md`](../firmware/bridge-p4/docs/validation.md).

The bridge firmware always binds its TinyUSB CDC service to the P4 High-Speed
peripheral. The separate full-speed USB connection remains available for P4
flashing and board debugging; it is not configured as an alternate bridge
transport. The two ports are separate physical roles, not two firmware-selected
business profiles.

The P4 route still needs independent evidence for High-Speed payload
throughput, native CMSIS-DAP v2 USB interoperability, SWD transactions,
target-MCU OTA, interruption recovery, and power-loss recovery.

The provisional Wireless-Tag Tiny wiring profile is recorded in
[`contracts/wt-tiny-pin-profile.md`](wt-tiny-pin-profile.md). Pin reservations
remain provisional until the exact P4/P4X marking, reset levels, SPI-slave
implementation, and frame error rate have been checked on the two boards.
