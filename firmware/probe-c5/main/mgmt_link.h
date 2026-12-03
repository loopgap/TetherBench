/*
 * Management-link seam (C5 <-> Gateway).
 *
 * The wire protocol is an OPEN decision per docs/adr/0002-device-protocol.md:
 * MCUmgr SMP/CBOR, length-framed CBOR, and Protobuf/nanopb are all candidates
 * and none is selected. Do NOT implement a wire format here until that ADR is
 * decided. The local HTTP/JSON API in contracts/ is a simulation API only;
 * the firmware does not speak it.
 *
 * This seam is where transport (Wi-Fi assoc, pairing, TLS budget), framing,
 * and the identity announcement from identity.h will plug in.
 */
#ifndef PROBE_MGMT_LINK_H
#define PROBE_MGMT_LINK_H

#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/*
 * Start the management link. Scaffold stub: performs no I/O and returns
 * ESP_ERR_NOT_SUPPORTED.
 * TODO(adr-0002): implement once the protocol is selected.
 * TODO(verified-on-hardware): Wi-Fi association, pairing, reconnect.
 */
esp_err_t mgmt_link_start(void);

/* Stop the management link. Scaffold stub: no-op. */
void mgmt_link_stop(void);

#ifdef __cplusplus
}
#endif

#endif /* PROBE_MGMT_LINK_H */
