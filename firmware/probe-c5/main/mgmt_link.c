/*
 * Management-link stub. See mgmt_link.h and docs/adr/0002-device-protocol.md:
 * the protocol is undecided, so this file must not grow a wire format.
 */
#include "mgmt_link.h"

#include "esp_err.h"
#include "esp_log.h"

static const char *TAG = "mgmt_link";

esp_err_t mgmt_link_start(void)
{
    /* TODO(adr-0002): select protocol (MCUmgr SMP/CBOR vs framed CBOR vs
     * nanopb), then implement transport + framing here. */
    ESP_LOGW(TAG, "stub: management protocol undecided per ADR 0002; link not started");
    return ESP_ERR_NOT_SUPPORTED;
}

void mgmt_link_stop(void)
{
    /* TODO(adr-0002): teardown once start() exists. */
}
