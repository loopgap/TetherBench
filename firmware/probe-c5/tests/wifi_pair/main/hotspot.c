// Test-only Windows hotspot station. Production firmware continues to require HE20.
#include "device_config.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_wifi.h"
#include <string.h>

static void disconnected(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    ESP_LOGW("wifi", "Disconnected (reason=%u)", ((wifi_event_sta_disconnected_t *)data)->reason);
}

esp_netif_t *hotspot_start(void)
{
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_t *sta = esp_netif_create_default_wifi_sta();
    if (!sta)
        return NULL;
    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&init));
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED, disconnected, NULL));
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    wifi_config_t config = {0};
    memcpy(config.sta.ssid, TB_WIFI_SSID, sizeof config.sta.ssid);
    memcpy(config.sta.password, TB_WIFI_PASSWORD, sizeof config.sta.password);
    config.sta.threshold.authmode = WIFI_AUTH_WPA2_PSK;
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &config));
    ESP_ERROR_CHECK(esp_wifi_start());
    ESP_ERROR_CHECK(esp_wifi_set_band_mode(WIFI_BAND_MODE_AUTO));
    wifi_bandwidths_t widths = {.ghz_2g = WIFI_BW20, .ghz_5g = WIFI_BW20};
    ESP_ERROR_CHECK(esp_wifi_set_bandwidths(WIFI_IF_STA, &widths));
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));
    ESP_ERROR_CHECK(esp_wifi_connect());
    return sta;
}
