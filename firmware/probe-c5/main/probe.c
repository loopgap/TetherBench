/*
 * Probe lifecycle orchestration. Wires the seams together and reports their
 * (stub) status honestly. No hardware behavior is performed here.
 */
#include "probe.h"

#include "board_profile.h"
#include "debug_port.h"
#include "esp_log.h"
#include "identity.h"
#include "mgmt_link.h"

static const char *TAG = "probe";

void probe_init(void)
{
    const probe_identity_t *id = identity_get();

    ESP_LOGI(TAG, "%s %s; board: %s",
             id->firmware_name, id->firmware_version,
             id->board_identified ? id->board_name : "<not identified>");

    /* Stub calls: both return error codes by design; log, do not abort. */
    ESP_LOGI(TAG, "debug_port_start -> %d", (int)debug_port_start());
    ESP_LOGI(TAG, "mgmt_link_start  -> %d", (int)mgmt_link_start());
}
