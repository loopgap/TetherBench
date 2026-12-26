# P4 USB Bridge Frame Contract

Status: version 1 frame format implemented in `firmware/bridge-p4`; the recorded
COM10 PING/error smoke test passes on the identified ESP32-P4 setup. The bridge
firmware is HS-only: P4 High-Speed USB carries DAP RPC and protocol data. P4
full-speed USB is reserved for flashing and board-level debugging and is not a
business transport. On 2026-12-25 the composite RAM image served native
CMSIS-DAP v2 DAP_Info over WinUSB and pyOCD 0.46.1. The composite Flash
image passed the same checks on 2026-12-26. Native USB debugging of a physical SWD target is still
open. On 2026-11-29 Windows Hub IOCTL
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

## Optional native USB DAP session

The opt-in HS composite build exposes CDC interfaces 0/1 and a CMSIS-DAP v2
vendor interface 2 (Bulk OUT 0x03, IN 0x83). Its ESP-IDF development VID/PID
is `303A:4021`. The CDC-only build uses `303A:4001`. Select an enumerated port
explicitly. A matching USB ID alone gives no authority over a C5.

One local controller holds the CDC handle for the session. It checks the AP
and STA hardware IDs against distinct provisioned IDs, their roles, assigned
IPv4 addresses, the channel reported by P4 PING, idle leases, STA HE20,
CONFIG, OTA and band state, then acquires a 60 s lease on
the verified STA via PEER_WRITE. No AP-local or direct Wi-Fi fallback exists.
Only the composite build accepts these 32-byte CDC control frames. Each uses
a nonzero sequence, an eight-byte little-endian nonzero STA lease, and zero
padding. Success echoes the opcode and sequence with a single zero status
byte. ERROR echoes the sequence and carries one status byte. The additional
statuses are BUSY (5) for an ownership conflict, UNKNOWN (6) for a lost
or unverified result, and SCAN_BUSY (7) for a declined OPEN while the STA
may be scanning. A failed session requires fresh preflight.

After observing a matching peer WIFI_SCAN BUSY reply over CDC, the composite
P4 declines OPEN before RENEW until it observes a complete matching scan result
or 30 seconds pass since the last BUSY. Changing CDC owners does not end the
scan. The guard survives CDC reconnects but cannot observe scans on other
routes or survive P4 reset. It never polls the STA or changes channels.
Only a verified SCAN_BUSY response to OPEN permits the controller to release
its newly acquired STA lease once over CDC and verify idle state. Do not
retry OPEN automatically or infer a refusal from a missing reply.

| Opcode | Action | C5 operation |
|---|---|---|
| 4 OPEN | Bind one STA lease after acknowledgment | RENEW for 60 s |
| 5 KEEP | Same owner, every 12 s in interactive mode | RENEW for 60 s |
| 6 CLOSE | Stop forwarding and release the matching lease | RELEASE |

By default the controller leaves all target pins unconfigured. The STA then
allows only top-level DAP_Info, DAP_HostStatus and DAP_Disconnect. In F405
mode the controller rechecks the leased STA, sets SWCLK/SWDIO to GPIO9/8 at
1 MHz with no reset line, and verifies all four CONFIG entries before OPEN.
The STA enforces the configured clock ceiling and owns all target I/O.

While bound, CDC TBLK requests receive BUSY. Only one native packet may be
outstanding, including its IN transfer. One HS OUT transfer carries a single
[C5 DAP command](../firmware/probe-c5/docs/protocol.md) or an ExecuteCommands
batch of 1–16 non-nested commands. The bridge parses command lengths before
discarding optional zero padding. Request and response must each fit 512 B
and satisfy the C5's 1024 B budget. A standalone TransferBlock can read up to
127 words or write up to 126. The bridge verifies the peer response and
reports packet count 1 and size 512 for Info selectors 0xfe and 0xff, even
inside a batch. ResetTarget reports no action. Unsupported requests and C5
pin or clock refusals return a single 0xff byte.

Each control or DAP RPC has one 6 s budget starting at enqueue, shared by
PEER_WRITE, READ and same-sequence CANCEL of the completed result. A late,
malformed or missing response stops forwarding and all further RPCs on this
connection. An in-flight RPC cannot be cancelled or replayed. CDC connection
changes or USB detach invalidate the binding and discard queued requests.
The bridge requires a complete Bulk IN acknowledgment within 1 s. A short
or missing transfer locks the endpoint until HUSB re-enumeration, so a new
owner cannot inherit the previous reply. After 45 s without a successful
renewal the bridge stops accepting commands. The automated pyOCD check has a
30 s deadline and sends no KEEP. On a known target mismatch it can still
CLOSE after an acknowledged Disconnect. On an interrupted session the
controller closes the port. Wait for lease expiry before repeating preflight.
Normal CLOSE requires a subsequent idle check.
The C5 remains the sole authority for lease expiry and pin ownership.

## Hardware boundary

Identify each port by USB descriptors and the running firmware. In the
recorded setup, COM9 served P4 full-speed flashing and board debugging, and
COM10 carried HS bridge data. The current bridge source initializes the provisional
`wt-tiny-p4-c5-spi-v1` GPIO profile at startup; confirm the exact P4 and C5 board
revision and wiring against that profile before connecting hardware. The profile
does not enable or reset the C5 target MCU, and an offline link must remain
reported as offline.

COM9 identifies the P4 programming interface (`303A:1001`, MAC
`80:f1:b2:d7:2b:b4`, revision 3.2). COM10 (`303A:4001`) ran the TetherBench
HS bridge image, built and flashed with ESP-IDF 6.1.1. Earlier factory-test
observations are historical only. Current and historical evidence is kept in
[`firmware/bridge-p4/docs/validation.md`](../firmware/bridge-p4/docs/validation.md).

The bridge firmware always binds its TinyUSB CDC service to the P4 High-Speed
peripheral. The separate full-speed USB connection remains available for P4
flashing and board debugging; it is not configured as an alternate bridge
transport. The two ports are separate physical roles, not two firmware-selected
business profiles.

The P4 route still needs independent evidence for High-Speed payload
throughput, cold boot of the composite image, native USB SWD transactions
with a physical target, target-MCU OTA and power-loss recovery.

The provisional Wireless-Tag Tiny wiring profile is recorded in
[`contracts/wt-tiny-pin-profile.md`](wt-tiny-pin-profile.md). Pin reservations
remain provisional until the exact P4/P4X marking, reset levels, SPI-slave
implementation, and frame error rate have been checked on the two boards.
