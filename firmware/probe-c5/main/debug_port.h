/*
 * Local debug/UART transaction seam (probe <-> target MCU).
 *
 * Scope per docs/architecture/overview.md: real-time SWD/JTAG, UART, and
 * reset operations stay local on the C5; the Gateway only manages sessions.
 * Naming per docs/standards/README.md: Arm CMSIS-DAP (probe command protocol)
 * is distinct from GDB RSP and from Microsoft Debug Adapter Protocol.
 *
 * This header is a stub surface only. It must not fabricate DAP command
 * handling, bit-bang timing, or UART bridging until the board profile is
 * identified and hardware is available.
 */
#ifndef PROBE_DEBUG_PORT_H
#define PROBE_DEBUG_PORT_H

#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/*
 * Bring up the local debug/UART paths described by the board profile.
 * Scaffold stub: touches no peripherals; returns ESP_ERR_INVALID_STATE when
 * the board profile is unidentified, otherwise ESP_ERR_NOT_SUPPORTED.
 * TODO(verified-on-hardware): CMSIS-DAP engine, SWD/JTAG bit-bang timing,
 * UART bridge, target reset and power sequencing.
 */
esp_err_t debug_port_start(void);

/* Stop the local debug/UART paths. Scaffold stub: no-op. */
void debug_port_stop(void);

#ifdef __cplusplus
}
#endif

#endif /* PROBE_DEBUG_PORT_H */
