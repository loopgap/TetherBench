#include "probe.h"
#include "probe_service.h"
#include "probe_wifi.h"
#include "nvs_flash.h"
#include "esp_err.h"

void probe_init(void)
{
    ESP_ERROR_CHECK(nvs_flash_init());
    ESP_ERROR_CHECK(tb_wifi_init());
    ESP_ERROR_CHECK(tb_service_start_with_link(tb_wifi_is_ap() ? TB_PROBE_LINK_PROFILE_WT_TINY_P4_C5_SPI_V1
                                                               : TB_PROBE_LINK_PROFILE_DISABLED));
}
