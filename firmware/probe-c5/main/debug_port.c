/*
 * Local debug/UART stub. See debug_port.h. No peripheral is touched here.
 */
#include "debug_port.h"

#include "board_profile.h"
#include "esp_err.h"
#include "esp_log.h"

static const char *TAG = "debug_port";

esp_err_t debug_port_start(void)
{
    if (!board_profile_is_usable()) {
        ESP_LOGE(TAG, "board profile not identified; refusing to start debug/UART paths");
        return ESP_ERR_INVALID_STATE;
    }
    /* TODO(verified-on-hardware): configure SWDIO/SWCLK (CMSIS-DAP), optional
     * JTAG lines, and the UART bridge from the identified board profile. */
    ESP_LOGW(TAG, "stub: no CMSIS-DAP/SWD/JTAG/UART engine implemented");
    return ESP_ERR_NOT_SUPPORTED;
}

void debug_port_stop(void)
{
    /* TODO(verified-on-hardware): release pins and UART controller. */
}
