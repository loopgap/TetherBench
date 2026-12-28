#include "device_config.h"
#include "pair_tcp.h"
#include "probe_wifi.h"
#include "driver/uart.h"
#include "driver/usb_serial_jtag.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_rom_crc.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lwip/inet.h"
#include <string.h>

uint8_t TB_WIFI_SSID[33], TB_WIFI_PASSWORD[64];
static bool usb, selected;
#ifdef TB_HIL_HOTSPOT
esp_netif_t *hotspot_start(void);
#endif

// stdin only covers the primary console. Lock to the first active input for this boot.
static bool read_packet(uint8_t *data, size_t size, int64_t end)
{
    size_t offset = 0;
    while (offset < size && esp_timer_get_time() < end) {
        int n = usb ? 0 : uart_read_bytes(UART_NUM_0, data + offset, size - offset, 0);
        if (!n && (!selected || usb)) {
            n = usb_serial_jtag_read_bytes(data + offset, size - offset, 0);
            if (n > 0)
                usb = true;
        }
        if (n < 0)
            return false;
        if (n) {
            selected = true;
            offset += n;
        } else
            vTaskDelay(1);
    }
    uint32_t crc = esp_rom_crc32_le(0, data, size - 4);
    return offset == size && esp_timer_get_time() < end && !memcmp(data + size - 4, &crc, 4);
}

static bool provision(void)
{
    uint8_t mac[6], config[104] = {0};
    ESP_ERROR_CHECK(esp_read_mac(mac, ESP_MAC_WIFI_STA));
    ESP_LOGI("hil", "LAN mac=" MACSTR, MAC2STR(mac));
    if (!read_packet(config, sizeof config, esp_timer_get_time() + 30000000) || memcmp(config, "LAN1", 4))
        return false;
    memcpy(TB_WIFI_SSID, config + 4, 32);
    memcpy(TB_WIFI_PASSWORD, config + 36, 64);
    memset(config, 0, sizeof config);
    return TB_WIFI_SSID[0] && !TB_WIFI_PASSWORD[63] && strlen((char *)TB_WIFI_PASSWORD) >= 8;
}

static bool report_link(esp_netif_ip_info_t *info)
{
    wifi_ap_record_t ap;
    esp_netif_t *sta = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
    if (!sta || esp_netif_get_ip_info(sta, info) != ESP_OK || !info->ip.addr || esp_wifi_sta_get_ap_info(&ap) != ESP_OK)
        return false;
    const char *phy = "HE20";
#ifdef TB_HIL_HOTSPOT
    wifi_phy_mode_t mode;
    if (esp_wifi_sta_get_negotiated_phymode(&mode) != ESP_OK)
        return false;
    if (mode == WIFI_PHY_MODE_HT20)
        phy = "HT20";
    else if (mode == WIFI_PHY_MODE_VHT20)
        phy = "VHT20";
    else if (mode != WIFI_PHY_MODE_HE20)
        return false;
#else
    if (!tb_wifi_ready_on_channel(ap.primary))
        return false;
#endif
    ESP_LOGI("hil", "READY ip=" IPSTR " bssid=" MACSTR " channel=%u phy=%s rssi=%d", IP2STR(&info->ip),
             MAC2STR(ap.bssid), ap.primary, phy, ap.rssi);
    return true;
}

#ifndef TB_HIL_HOTSPOT
static bool report_scan(int64_t end)
{
    uint8_t data[4 + 16 * 16];
    size_t size = 0;
    int64_t start = esp_timer_get_time();
    for (;;) {
        int64_t now = esp_timer_get_time();
        if (now >= end || now - start >= 30000000)
            return false;
        tb_wifi_tick(now / 1000);
        enum tb_status status = tb_wifi_scan(data, &size, now / 1000);
        if (status == TB_OK)
            break;
        if (status != TB_BUSY)
            return false;
        vTaskDelay(pdMS_TO_TICKS(20));
    }
    if (size < 4 || size > sizeof data || tb_u32(data) > 16 || size != 4 + 16 * tb_u32(data))
        return false;
    // One record per line keeps the production scan bytes within the serial line limit.
    ESP_LOGI("hil", "SCAN count=%u elapsed_us=%u", (unsigned)tb_u32(data), (unsigned)(esp_timer_get_time() - start));
    for (size_t i = 4; i < size; i += 16) {
        char hex[33] = {0};
        const char digits[] = "0123456789abcdef";
        for (size_t j = 0; j < 16; j++) {
            hex[2 * j] = digits[data[i + j] >> 4];
            hex[2 * j + 1] = digits[data[i + j] & 15];
        }
        ESP_LOGI("hil", "SCAN record=%s", hex);
    }
    return true;
}
#endif

static bool run(void)
{
    int64_t end = esp_timer_get_time() + 25000000;
#ifdef TB_HIL_HOTSPOT
    esp_netif_t *sta = hotspot_start();
    if (!sta)
        return false;
    memset(TB_WIFI_PASSWORD, 0, sizeof TB_WIFI_PASSWORD);
    esp_netif_ip_info_t addr;
    while (esp_timer_get_time() < end && (esp_netif_get_ip_info(sta, &addr) != ESP_OK || !addr.ip.addr))
        vTaskDelay(pdMS_TO_TICKS(100));
#else
    ESP_ERROR_CHECK(tb_wifi_init());
    memset(TB_WIFI_PASSWORD, 0, sizeof TB_WIFI_PASSWORD);
    while (!tb_wifi_ready() && esp_timer_get_time() < end) {
        tb_wifi_tick(esp_timer_get_time() / 1000);
        vTaskDelay(pdMS_TO_TICKS(100));
    }
#endif
    end = esp_timer_get_time() + 120000000;
    for (int i = 0; i < 32; i++) {
        esp_netif_ip_info_t info;
        uint8_t cmd[13] = {0};
        if (!report_link(&info) || !read_packet(cmd, sizeof cmd, end))
            return false;
        if (cmd[0] == 'X')
            return true;
        if (cmd[0] == 'P')
            continue;
#ifndef TB_HIL_HOTSPOT
        if (cmd[0] == 'Q') {
            if (!report_scan(end))
                return false;
            continue;
        }
#endif
        uint32_t peer, id;
        memcpy(&peer, cmd + 1, 4);
        memcpy(&id, cmd + 5, 4);
        if (cmd[0] == 'G') {
            if (!pair_lan_arrival(id, peer))
                return false;
            continue;
        }
        uint32_t mask = info.netmask.addr;
        bool serve = cmd[0] == 'S' || cmd[0] == 's' || cmd[0] == 'L' || cmd[0] == 'T';
        bool fast = cmd[0] == 's' || cmd[0] == 'c' || cmd[0] == 'L';
        bool soak = cmd[0] == 'L' || cmd[0] == 'T' || cmd[0] == 'D';
#ifdef TB_HIL_HOTSPOT
        if (!serve && peer == info.gw.addr)
            return false;
#else
        if (!tb_wifi_ready() || peer == info.gw.addr)
            return false;
#endif
        if (!id || !mask || (peer & mask) != (info.ip.addr & mask) || peer == info.ip.addr || !(peer & ~mask) ||
            (peer | mask) == UINT32_MAX || end - esp_timer_get_time() < (soak ? LAN_SOAK_SECONDS + 4 : 9) * 1000000)
            return false;
        if (serve) {
            if (!pair_lan_serve(peer, id, end, fast, soak))
                return false;
        } else if (cmd[0] == 'C' || cmd[0] == 'c' || cmd[0] == 'D') {
            bool warmup_eof;
            if (!pair_lan_client(peer, id, end, fast, soak, &warmup_eof)) {
                // Keep Wi-Fi up for our FIN until the host confirms the rejecting peer has stopped.
                if (warmup_eof) {
                    int64_t stop = esp_timer_get_time() + 2000000;
                    if (read_packet(cmd, sizeof cmd, stop < end ? stop : end) && cmd[0] == 'X')
                        ESP_LOGI("hil", "STOP run=%u", (unsigned)id);
                }
                return false;
            }
        } else
            return false;
    }
    return false;
}

void app_main(void)
{
    usb_serial_jtag_driver_config_t cfg = USB_SERIAL_JTAG_DRIVER_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(usb_serial_jtag_driver_install(&cfg));
    ESP_ERROR_CHECK(uart_driver_install(UART_NUM_0, 256, 0, 0, NULL, 0));
    bool ok = provision();
    if (ok) {
        ok = run();
        ESP_ERROR_CHECK(esp_wifi_stop());
    }
    ESP_LOGI("hil", "LAN %s", ok ? "stopped" : "failed");
    ESP_ERROR_CHECK(uart_driver_delete(UART_NUM_0));
    ESP_ERROR_CHECK(usb_serial_jtag_driver_uninstall());
}
