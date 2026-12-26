# Local C5 Gateway API

Status: implemented and covered by host tests. The Gateway/P4/AP/STA hardware path has passed identity, lease, DAP INFO, actual pyOCD INFO and reconnect checks; target I/O and update installation remain separate gates. This API is separate from both the simulator API and the C5 firmware RPC. The firmware wire contract is [Probe C5](probe-c5.md).

## Boundary and limits

The prototype Gateway listens on loopback only and has no user authentication. Do not expose it to a LAN or forward its port. Requests use same-origin JSON unless an endpoint below specifies another content type. JSON bodies are limited to 16 KiB. C5 configuration accepts up to 16 named device profiles; responses never contain bearer tokens or private keys.

All routes share the [Gateway HTTP boundary](gateway-http.md), including TCP peer checks, exact Host/Origin matching, Fetch Metadata, strict UTF-8, request admission limits, compressed-body rejection, and the shared Expect policy. These controls do not authenticate local programs or users.

Successful operations return JSON. Errors use `{ "error": { "code": "...", "message": "..." } }`. Device path segments must be URL encoded. Each physical probe grants at most one live session. The session ID is a local bearer capability, not browser-bound user authentication; keep it inside the local workspace. It is renewed while the console is active and is separate from Gateway-to-C5 TLS certificate identity verification.

Acquisition, explicit renewal and background device renewal all request a
60000 ms device lease. Explicit renewal extends the local session deadline;
background maintenance does not extend it. An idle local session therefore
still expires and is released rather than being kept alive indefinitely by
maintenance.

P4 PING preserves typed transport errors: offline/disconnected/not-ready return HTTP 503, timeouts return 504, queue/link busy return 409, and malformed upstream frames return 502. Unexpected internal errors still return 500. These classifications do not authorize replaying an ambiguous write.

## Discovery and status

| Method and path | Behavior |
|---|---|
| `GET /api/v1/c5` | Return `{ devices, discoveryError, limits }`; configured devices are polled and unpaired discovery replies are not trusted. Limits currently report 16 devices, 4096-byte firmware payloads and 1024-byte bus transactions. |
| `POST /api/v1/c5/discover` | Refresh configured devices and return `{ devices, discoveryError }`. Request body must be empty. |
| `GET /api/v1/c5/{id}` | Return `{ info, ota, pins }` for a connected device. `pins` is ordered SWD, UART, SPI, I2C. |
| `POST /api/v1/c5/{id}/refresh` | Empty body. With `X-TetherBench-Transport: p4-local` or `p4-peer`, identify and bind that endpoint, including an initially offline profile, then return `{ info, ota, pins }`. `wifi` selects the provisioned Wi-Fi route and can reconnect an offline profile using verified address candidates. The request probes only the selected profile and does not acquire a session. |
| `GET /api/v1/c5/{id}/adapters` | Return locally active adapters, if any. |
| `GET /api/v1/p4` | Return the bounded serial-port list and active P4 bridge state. USB speed is reported as unknown until descriptor-level evidence is available. |
| `GET /api/v1/p4/status` | Return `{ portOpen, port, linkState, ap }` from the current bridge state without enumerating host serial ports or sending PING. |
| `POST /api/v1/p4/connect` | `{ path }`; open only the explicitly selected application CDC path, keep DTR/RTS low, and do not reset the board. Reject the recognized USB Serial/JTAG programming interface. |
| `POST /api/v1/p4/ping` | Empty JSON body; verify a live P4 TBLK link to an AP-role C5 before routed operations are enabled. |
| `POST /api/v1/p4/disconnect` | Empty JSON body; close the selected application CDC path. |

Each list item has `id`, `name`, `transport`, `host`, `connected`, `info`, `busy`, `sessionActive`, `lastSeenAt`, `error`, `ota`, and `adapter`. A missing or untrusted device stays offline.

## Sessions and device operations

| Method and path | Request | Result |
|---|---|---|
| `POST /api/v1/c5/{id}/session` | Empty body | `201` with `{ id, deviceId, deadline }` |
| `GET /api/v1/c5/{id}/session/{sessionId}` | Empty body | Current session, or `409 session_expired`. Ownership checks may include `error.sessionReason` with `missing`, `expired`, or `owner_mismatch`. Clients must also accept responses without this field. |
| `POST /api/v1/c5/{id}/session/{sessionId}/renew` | Empty body | Session with extended deadline |
| `DELETE /api/v1/c5/{id}/session/{sessionId}` | Empty body | Release ownership and active adapter |
| `PUT /api/v1/c5/{id}/pins` | `{ sessionId, protocol, hz, pins, transport? }` | `protocol`: 1 SWD, 2 UART, 3 SPI, 4 I2C; device validates available GPIO and conflicts. |
| `POST /api/v1/c5/{id}/dap` | `{ sessionId, data, transport? }` | `data` is even-length hexadecimal CMSIS-DAP bytes, at most 1024 bytes. Response contains hex `data`, `byteLength`, and `transactionMs`. |
| `POST /api/v1/c5/{id}/bus` | `{ sessionId, protocol, address?, data?, receive?, timeoutMs?, transport? }` | `protocol` is UART=2, SPI=3, or I²C=4. TX and RX are each limited to 1024 bytes; at least one is nonempty; timeout is 1..100 ms. UART/SPI require address 0; I²C requires 0x08..0x77; full-duplex SPI requires equal TX/RX lengths. Returns received raw bytes. |
| `POST /api/v1/c5/{id}/wifi/scan` | `{ sessionId }` | Start or read a STA scan for its configured SSID. An in-progress scan returns the firmware's busy status. An idle device running AP-only firmware returns `422 probe_5` (`TB_UNSUPPORTED`). Earlier AP firmware can return `422 probe_6` (`TB_IO`). |
| `POST /api/v1/c5/{id}/wifi/negotiate` | `{ sessionId, peerId, peerSessionId? }` | Coordinate five-sample Wi-Fi 6 measurements for two paired STA devices. The Gateway scans both devices, matches common candidate channels (the BSSIDs may differ across bands), verifies a ≥10-point worst-link improvement, reserves both devices, then prepares and commits together. If `peerSessionId` is absent, the Gateway acquires and releases a temporary peer lease. On a failed or partial switch, the Gateway starts BAND_CANCEL on both devices concurrently and retries while they reconnect. It verifies compensation through INFO with the old channel, idle band state, HE20 and an assigned IPv4 address on each device. |
| `POST /api/v1/c5/{id}/boot-confirm` or `/reboot` | `{ sessionId }` | Perform the named device operation. Reboot invalidates the session. |

Mutating calls require a live `sessionId`. One operation per device is active at a time. The optional `transport` field selects `wifi` (default), `p4-local` for a profile whose current INFO identifies it as AP, or `p4-peer` for a STA C5 reached through the connected P4/AP bridge. P4-routed calls require an explicit application CDC port selection and successful `/api/v1/p4/ping`; a role mismatch is rejected. The bridge wraps the same TBC5 RPC and session lease in TBLK over P4 USB High-Speed; the reported USB speed remains unknown until enumerated descriptors are captured. P4 write timeouts are result-unknown and are not replayed; read status before retrying.

The P4 bridge uses High-Speed USB for DAP and protocol data. Full-Speed USB is reserved for P4 programming and board-level debugging and is not an alternate Gateway transport. `X-TetherBench-Transport: wifi|p4-local|p4-peer` also selects the route for device status, the per-device refresh endpoint, session acquisition/validation/renewal/release, and OTA uploads. A selected P4 route does not require a host Wi-Fi connection or a previously online profile. Omitted transport preserves an already bound route; a profile that has not selected a route retains the existing Wi-Fi behavior.

A profile used for P4 must pin its hardware ID with `identity: "c5-<12 lowercase hex digits>"` in the local Gateway configuration. A hardware-shaped profile `id` or an INFO identity previously verified over the provisioned Wi-Fi TLS route can supply the same pin. Alias names alone do not establish hardware identity. Before enabling the route, the Gateway reads INFO through P4 and validates the supported board/protocol, the pinned ID, and AP role for `p4-local` or STA role for `p4-peer`. No bearer credential is sent over P4. The physical P4 connection and its provisioned C5 peer are the trust boundary for this route; ID matching does not provide USB cryptographic authentication.

After binding, background refresh, lease renewal, status reads and commands use that P4 route. Global discovery refreshes already bound routes; use the per-device refresh endpoint or a status request carrying the transport header for the initial binding. Disconnects and timeouts preserve the local session ID until its deadline, mark the route unavailable, and never replay a mutation. After reopening and pinging P4, explicitly refresh each route so the Gateway rechecks the pinned ID and AP/STA role for the new connection. The device's lease-expired response clears the Gateway session and lease without misclassifying a valid protocol rejection as a USB transport failure. Changing transport while an adapter owns the device is rejected.

Changing the logical route while a local session is live requires its owner: status and refresh requests supply `X-TetherBench-Session` alongside the transport header, while JSON commands use `sessionId`. A missing or wrong owner is rejected before route INFO or hardware commands; after waiting for device ownership the session is checked again. Refreshing the same logical route after P4 reconnect remains available, but does not grant or restore a session. The console attaches only the selected device's locally held session capability. Unknown actions, unsupported methods and invalid command parameters are rejected before changing routes.

Every INFO received by discovery refresh, status, route binding or background maintenance must satisfy the supported board/protocol schema. An explicit profile identity, a hardware-shaped profile ID, or the first certificate-authenticated INFO pins that profile's runtime identity; later INFO cannot replace it. Discovered addresses are only candidates, never replacement credentials. The registry checks complete discovery frames and bounded profile files, and discards undeclared INFO fields from public results. Once closed, late INFO cannot trigger another query or install a new transport.

A C5 executes one operation at a time, independently of other C5 devices. Adapter commands, explicit session renewals and status reads enter a per-device FIFO with at most eight foreground waiters and a six-second admission deadline. At most one background task may wait; it runs after foreground work. Admission checks the deadline again immediately before execution, even if a timer callback was delayed. Resource mutations otherwise fail immediately with `409 device_busy`; for compatibility, one foreground request may wait behind active background maintenance/refresh when no foreground waiter exists. A two-device band transaction acquires both devices atomically and rejects if either has active or queued work; it never takes one device while waiting for the other.

The shared P4 link has separate FIFO queues for `local`, `peer` and PING, rotating at complete-operation boundaries. There are at most 18 outstanding operations including the active one, at most 16 per route; each unused route retains one admission slot. A queued item expires after the configured P4 `timeoutMs` (default 8000 ms). `409 p4_queue_full` and `409 p4_queue_timeout` mean that this operation was not sent; they do not mark the healthy C5 or P4 offline. The admission deadline is separate from the existing per-exchange execution timeout. Scheduling is per RPC, not per byte, and never interleaves fragments of different RPCs.

Stopping or closing an adapter cancels commands still waiting for device ownership or the shared P4 send queue immediately. Cancellation is checked immediately before the first RPC fragment is transmitted and returns `409 adapter_stopped` without marking a healthy P4 offline. After the first fragment starts, the original command is allowed to finish receiving and release its cached result; failure can leave an unknown outcome and never causes replay. Adapter cancellation does not claim to interrupt a target transaction already dispatched. Closing the registry or P4 client promptly rejects queued work and removes its timeout and cancellation listeners.

Maintenance has one execution in progress. During sustained debugging, C5 commands renew the remote 60-second lease at completed RPC boundaries no more often than every 20 seconds; neither this renewal nor background maintenance extends the local session deadline. Only an explicit owner renewal (or the active upload's existing owner renewal) extends local ownership. Queued renewals check the owner after acquiring the device and after the renewal response, so an expired session is not revived. Background diagnostics yield after a completed lease/INFO transaction when foreground work is waiting.

Offline C5 recovery probes back off independently by 15, 30, then at most 60 seconds after failed refreshes, evaluated on the five-second maintenance cycle; a successful validated INFO clears that device's backoff. A manual discovery refresh bypasses the delay. If background recovery is already running, manual requests wait for it and share one manual refresh before returning. Recovery verifies the pinned identity using the selected route, preserves an unexpired local session ID, and never reacquires ownership or repeats a bus, DAP or OTA mutation. Reopening P4 still requires explicit port selection, PING and route validation for its new connection. A failed adapter is closed; restarting its debugger listener remains explicit. See [multi-device operation and acceptance](../docs/development/multi-device.md).

Each completely received TBC5 response, including a C5 error status, is followed by a TBLK CANCEL with the same sequence to release the AP result cache before the next RPC. This cleanup never resends the original RPC. The device lease, pin release rules, protocol payloads, and firmware timeouts are defined in [the firmware protocol](../firmware/probe-c5/docs/protocol.md).

BUS forwards one bounded transaction over the existing wireless RPC. It does not provide continuous or asynchronous serial streaming; repeated requests are not a substitute for flow control. A future streaming transport needs its own versioned contract for duplex framing, backpressure, reconnect behavior, and lease-bound cancellation.

Automatic channel switching requires two idle Wi-Fi 6 HE20 stations with no active protocol pins or adapters. Each C5 scans its configured SSID. Five Gateway INFO probes measure the current path to each C5. Scan misses and median RSSI describe each station's reception of an access point. Neither measurement isolates C5-to-C5 packet loss. This transaction cannot move a C5 AP+STA pair or control a Windows hotspot.

For each station and channel, keep the highest [link score](../firmware/probe-c5/docs/protocol.md#wi-fi-和协商切频) including the penalty for missed scans. Require Wi-Fi 6, four of five sightings, at least −80 dBm and a supported personal network (ESP-IDF auth modes 3, 4, 6 or 7). Only channels 1–11, 36, 40, 44 and 48 outside both current channels qualify. Skip ineligible observations within a valid scan. Malformed frames still fail the operation. Maximize the weaker station's score and break ties by lower channel number, independent of station and record order.

Count time spent waiting for the other station and probing current links toward the 30-second sample limit. Recheck freshness before preparing either station. Abort if a current sample no longer matches the original channel, assigned IPv4, idle state or HE20 requirement. On failure, stop polling and retain both reservations until outstanding operations settle.

An active adapter blocks a manual scan on that C5 with `409 adapter_active`. If a manual or coordinated scan reports BUSY, the Gateway defers adapter startup on that C5 with `409 wifi_scan_busy` until it receives the results or 30 seconds pass since the last BUSY. The guard is local to this Gateway instance. It does not start a scan, interrupt a running scan or queue a later adapter start.

## OTA and local adapters

The `wireless-console` branch exposes C5-native OTA opcodes 32..38 and the C5-side target-forwarding opcodes 39..45. The target route validates the target HELLO capability record and manifest structure before forwarding; the C5 firmware performs the signed-manifest preflight. Neither layer establishes that a connected target bootloader is secure or conformant, so target hardware remains an independent acceptance gate.

| Method and path | Request | Behavior |
|---|---|---|
| `POST /api/v1/c5/{id}/ota` | `application/octet-stream`, `X-TetherBench-Session`, explicit `Content-Length`; 176-byte signed manifest followed by image | Streams bounded chunks to the inactive C5 slot and resumes from the device checkpoint. Request size is limited to the manifest plus one OTA slot. Response reports device validation state; it does not activate the image. |
| `POST /api/v1/c5/{id}/ota/activate` or `/ota/abort` | `{ sessionId, jobId }`; nonzero decimal u64 job ID | Activate or abort the named OTA job. Activation reboots and invalidates the session. |
| `POST /api/v1/c5/{id}/target-ota/info` | `{ sessionId, protocol }`; protocol `uart`/`spi` or 2/3 | Read and return the 180-byte target HELLO capability, identity, and status record after the C5 has the matching UART/SPI pins configured. This information query reports capabilities even when OTA requirements are unmet; the upload endpoint rejects targets missing required capabilities. |
| `POST /api/v1/c5/{id}/target-ota` | `application/octet-stream`, `X-TetherBench-Session`, `X-TetherBench-Protocol`, explicit `Content-Length`; 184-byte target manifest followed by image | Validate target capability and manifest structure, then let C5 perform signed-manifest preflight and stream bounded resumable blocks over UART or SPI. The response is the target status record; it does not activate the image. |
| `POST /api/v1/c5/{id}/target-ota/status` | `{ sessionId, protocol? }`; optional protocol is `uart`/`spi` or 2/3 | With `protocol`, read the selected UART/SPI target HELLO status while idle, or read the matching journaled update while one is active. Without it, preserve the legacy active-update query; C5 rejects it when no update is locked. Locked queries validate the journaled target UID and clear the durable lock only after the returned terminal status matches the journaled job and image bounds. |
| `POST /api/v1/c5/{id}/target-ota/activate` or `/target-ota/abort` | `{ sessionId, jobId }` | Forward target activation or abort. The target bootloader remains authoritative for trial boot, confirmation and rollback. |
| `POST /api/v1/c5/{id}/adapters` | `{ sessionId, type }` | Start one local adapter: `openocd`, `usb-dap`, `usb-uart`, `usb-spi`, or `usb-i2c`. Response includes loopback host, ephemeral port, and launch instructions. |
| `POST /api/v1/c5/{id}/adapters/stop` | `{ sessionId }` | Stop the adapter and release its socket. |

The OpenOCD adapter is a loopback CMSIS-DAP TCP relay. USB/IP protocol support does not establish Windows VHCI driver installation, device enumeration, or hardware functionality. The USB model uses laboratory VID/PID `1209:0001`; assign a project VID/PID before distributing it. See [debug backend status](../firmware/probe-c5/docs/debug-backends.md).

Before accepting a resumed C5 OTA upload, the Gateway validates the returned job against the manifest, phase, total, received offset, and durable checkpoint. Each WRITE must acknowledge exactly the sent end offset, and checkpoints cannot go backwards. FINISH requires an empty acknowledgement followed by a STATUS for the same job in VERIFIED with `received == checkpoint == total`. For target OTA, FINISH and the final STATUS must both confirm the same job in VERIFIED with a complete durable checkpoint; valid previously terminal BEGIN states retain the existing status-return behavior. A malformed state is treated as an untrusted device response and the connection is closed; the upload is not replayed automatically.

Discovery, bearer credentials, Wi-Fi, SWD waveforms, target identity and OTA rollback depend on hardware and must be verified independently of host route tests.
