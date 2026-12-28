#include "probe_wifi.h"
#include "device_config.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include <stdio.h>
#include <string.h>

static bool ready, associated, scanning, scan_done, scan_failed, scan_stop_pending, scanned;
static bool sta_fast_scan;
static portMUX_TYPE state_lock = portMUX_INITIALIZER_UNLOCKED;
static uint64_t retry_at, associated_at, scan_at, scan_started_at;
static uint64_t sta_switch_at;
static uint8_t sta_switch_channel;
static unsigned retry_ms = 1000;
#define STA_DHCP_TIMEOUT_MS 10000u
#define STA_RETRY_MAX_MS 30000u
#define STA_SCAN_RETRY_COUNT 2u
#define STA_CSA_WAIT_MS 1000u
static uint8_t scan_round;
static size_t scan_count;
static struct tb_scan_ap scan_records[16];
static char ip[16], identity[24];
static esp_netif_t *netif;

static void clear_scan_list(const char *reason)
{
    esp_err_t err = esp_wifi_clear_ap_list();
    if (err != ESP_OK)
        ESP_LOGW("wifi", "%s AP list cleanup failed (%d)", reason, (int)err);
}

static void schedule_retry_locked(uint64_t now)
{
    retry_at = now + retry_ms;
    if (retry_ms < STA_RETRY_MAX_MS)
        retry_ms = retry_ms * 2 > STA_RETRY_MAX_MS ? STA_RETRY_MAX_MS : retry_ms * 2;
}

static bool dhcp_expired_locked(uint64_t now)
{
    return associated && !ready && now >= associated_at && now - associated_at >= STA_DHCP_TIMEOUT_MS;
}

static bool scan_expired_locked(uint64_t now)
{
    return now >= scan_started_at && now - scan_started_at > 5000;
}

static void request_sta_connection(uint64_t now)
{
    esp_err_t err = ESP_OK;
    if (sta_fast_scan) {
        wifi_config_t config;
        err = esp_wifi_get_config(WIFI_IF_STA, &config);
        if (err == ESP_OK) {
            config.sta.scan_method = WIFI_ALL_CHANNEL_SCAN;
            config.sta.failure_retry_cnt = STA_SCAN_RETRY_COUNT;
            err = esp_wifi_set_config(WIFI_IF_STA, &config);
            if (err == ESP_ERR_WIFI_STATE)
                return;
            if (err == ESP_OK)
                sta_fast_scan = false;
        }
    }
    if (err == ESP_OK)
        err = esp_wifi_connect();
    if (err == ESP_OK)
        return;
    ESP_LOGW("wifi", "STA connect request failed (%d)", (int)err);
    // ESP_ERR_WIFI_CONN can report a driver error with no subsequent connection event.
    portENTER_CRITICAL(&state_lock);
    if (!ready && !associated && !retry_at)
        schedule_retry_locked(now);
    portEXIT_CRITICAL(&state_lock);
}

static void event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg;
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_CONNECTED && !TB_WIFI_AP) {
        wifi_phy_mode_t mode;
        bool he20 = esp_wifi_sta_get_negotiated_phymode(&mode) == ESP_OK && mode == WIFI_PHY_MODE_HE20;
        uint64_t now = (uint64_t)esp_timer_get_time() / 1000;
        portENTER_CRITICAL(&state_lock);
        ready = false;
        associated = true;
        associated_at = now;
        retry_at = 0;
        ip[0] = 0;
        if (!he20)
            retry_ms = STA_RETRY_MAX_MS;
        portEXIT_CRITICAL(&state_lock);
        if (!he20) {
            ESP_LOGE("wifi", "Access point did not negotiate Wi-Fi 6; connection rejected");
            esp_wifi_disconnect();
        }
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        uint64_t now = (uint64_t)esp_timer_get_time() / 1000;
        portENTER_CRITICAL(&state_lock);
        ready = false;
        associated = false;
        associated_at = 0;
        ip[0] = 0;
        unsigned wait;
        if (retry_at > now)
            wait = (unsigned)(retry_at - now);
        else {
            wait = retry_ms;
            schedule_retry_locked(now);
        }
        portEXIT_CRITICAL(&state_lock);
        ESP_LOGW("wifi", "Disconnected (reason=%u); retry after %u ms", ((wifi_event_sta_disconnected_t *)data)->reason,
                 wait);
    } else if (base == IP_EVENT && id == IP_EVENT_STA_LOST_IP && !TB_WIFI_AP) {
        const ip_event_got_ip_t *lost = data;
        if (!lost || lost->esp_netif != netif)
            return;
        uint64_t now = (uint64_t)esp_timer_get_time() / 1000;
        portENTER_CRITICAL(&state_lock);
        if (associated && ready) {
            ready = false;
            ip[0] = 0;
            associated_at = now;
        }
        portEXIT_CRITICAL(&state_lock);
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP && !TB_WIFI_AP) {
        const ip_event_got_ip_t *got = data;
        if (!got || got->esp_netif != netif || !got->ip_info.ip.addr)
            return;
        wifi_phy_mode_t mode;
        bool he20 = esp_wifi_sta_get_negotiated_phymode(&mode) == ESP_OK && mode == WIFI_PHY_MODE_HE20;
        uint64_t now = (uint64_t)esp_timer_get_time() / 1000;
        char address[16] = {0};
        snprintf(address, sizeof address, IPSTR, IP2STR(&got->ip_info.ip));
        portENTER_CRITICAL(&state_lock);
        if (!associated || dhcp_expired_locked(now)) {
            portEXIT_CRITICAL(&state_lock);
            return;
        }
        if (!he20) {
            ready = false;
            ip[0] = 0;
            associated_at = now;
            retry_ms = STA_RETRY_MAX_MS;
            portEXIT_CRITICAL(&state_lock);
            ESP_LOGE("wifi", "Access point did not negotiate Wi-Fi 6; connection rejected");
            esp_wifi_disconnect();
            return;
        }
        associated_at = 0;
        memcpy(ip, address, sizeof ip);
        ready = true;
        retry_ms = 1000;
        retry_at = 0;
        portEXIT_CRITICAL(&state_lock);
        ESP_LOGI("wifi", "%s connected, IP=%s, PHY=HE20", identity, address);
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_SCAN_DONE) {
        uint64_t now = (uint64_t)esp_timer_get_time() / 1000;
        portENTER_CRITICAL(&state_lock);
        scan_stop_pending = false;
        if (scanning) {
            scan_done = true;
            if (scan_expired_locked(now) || !data || ((wifi_event_sta_scan_done_t *)data)->status != 0)
                scan_failed = true;
        }
        portEXIT_CRITICAL(&state_lock);
    } else if (TB_WIFI_AP && base == WIFI_EVENT && id == WIFI_EVENT_AP_STACONNECTED) {
        wifi_sta_list_t stations;
        if (esp_wifi_ap_get_sta_list(&stations) == ESP_OK) {
            for (unsigned i = 0; i < stations.num; i++) {
                if (stations.sta[i].phy_11ax)
                    continue;
                uint16_t aid = 0;
                if (esp_wifi_ap_get_sta_aid(stations.sta[i].mac, &aid) == ESP_OK)
                    esp_wifi_deauth_sta(aid);
                ESP_LOGW("wifi", "Rejected station without Wi-Fi 6 support");
            }
        }
    }
}
esp_err_t tb_wifi_init(void)
{
    esp_err_t err = esp_netif_init();
    if (err != ESP_OK)
        return err;
    err = esp_event_loop_create_default();
    if (err != ESP_OK)
        return err;
    netif = TB_WIFI_AP ? esp_netif_create_default_wifi_ap() : esp_netif_create_default_wifi_sta();
    if (!netif)
        return ESP_ERR_NO_MEM;
    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    err = esp_wifi_init(&init);
    if (err != ESP_OK)
        return err;
    err = esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, event, NULL);
    if (err != ESP_OK)
        return err;
    if (!TB_WIFI_AP) {
        err = esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, event, NULL);
        if (err != ESP_OK)
            return err;
        err = esp_event_handler_register(IP_EVENT, IP_EVENT_STA_LOST_IP, event, NULL);
        if (err != ESP_OK)
            return err;
    }
    uint8_t mac[6];
    esp_read_mac(mac, ESP_MAC_WIFI_STA);
    snprintf(identity, sizeof identity, "c5-%02x%02x%02x%02x%02x%02x", mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
    esp_netif_set_hostname(netif, identity);
    err = esp_wifi_set_storage(WIFI_STORAGE_RAM);
    if (err != ESP_OK)
        return err;
    err = esp_wifi_set_mode(TB_WIFI_AP ? WIFI_MODE_AP : WIFI_MODE_STA);
    if (err != ESP_OK)
        return err;
    wifi_config_t config = {0};
    if (TB_WIFI_AP) {
        memcpy(config.ap.ssid, TB_WIFI_SSID, sizeof TB_WIFI_SSID - 1);
        memcpy(config.ap.password, TB_WIFI_PASSWORD, sizeof TB_WIFI_PASSWORD - 1);
        config.ap.ssid_len = sizeof TB_WIFI_SSID - 1;
        config.ap.channel = TB_WIFI_AP_CHANNEL;
        config.ap.max_connection = 4;
        config.ap.authmode = WIFI_AUTH_WPA2_WPA3_PSK;
        config.ap.pmf_cfg.required = true;
        err = esp_wifi_set_config(WIFI_IF_AP, &config);
    } else {
        memcpy(config.sta.ssid, TB_WIFI_SSID, sizeof TB_WIFI_SSID - 1);
        memcpy(config.sta.password, TB_WIFI_PASSWORD, sizeof TB_WIFI_PASSWORD - 1);
        config.sta.threshold.authmode = WIFI_AUTH_WPA2_PSK;
        config.sta.scan_method = WIFI_ALL_CHANNEL_SCAN;
        config.sta.sort_method = WIFI_CONNECT_AP_BY_SIGNAL;
        config.sta.failure_retry_cnt = STA_SCAN_RETRY_COUNT;
        err = esp_wifi_set_config(WIFI_IF_STA, &config);
        sta_fast_scan = false;
    }
    if (err != ESP_OK)
        return err;
    err = esp_wifi_start();
    if (err != ESP_OK)
        return err;
    // C5 band-mode configuration requires a started Wi-Fi driver.
    err = esp_wifi_set_band_mode(WIFI_BAND_MODE_AUTO);
    if (err != ESP_OK)
        return err;
    wifi_protocols_t protocols = {.ghz_2g =
                                      WIFI_PROTOCOL_11B | WIFI_PROTOCOL_11G | WIFI_PROTOCOL_11N | WIFI_PROTOCOL_11AX,
                                  .ghz_5g = WIFI_PROTOCOL_11A | WIFI_PROTOCOL_11N | WIFI_PROTOCOL_11AX};
    err = esp_wifi_set_protocols(TB_WIFI_AP ? WIFI_IF_AP : WIFI_IF_STA, &protocols);
    if (err != ESP_OK)
        return err;
    wifi_bandwidths_t bandwidths = {.ghz_2g = WIFI_BW20, .ghz_5g = WIFI_BW20};
    err = esp_wifi_set_bandwidths(TB_WIFI_AP ? WIFI_IF_AP : WIFI_IF_STA, &bandwidths);
    if (err != ESP_OK)
        return err;
    err = esp_wifi_set_ps(WIFI_PS_NONE);
    if (err != ESP_OK)
        return err;
    if (TB_WIFI_AP) {
        esp_netif_ip_info_t info;
        if (esp_netif_get_ip_info(netif, &info) != ESP_OK)
            return ESP_FAIL;
        snprintf(ip, sizeof ip, IPSTR, IP2STR(&info.ip));
        ready = true;
        ESP_LOGI("wifi", "%s AP started, IP=%s", identity, ip);
    } else
        request_sta_connection((uint64_t)esp_timer_get_time() / 1000);
    return ESP_OK;
}
static esp_err_t start_scan(void)
{
    wifi_scan_config_t config = {.ssid = (uint8_t *)TB_WIFI_SSID,
                                 .show_hidden = false,
                                 .scan_type = WIFI_SCAN_TYPE_ACTIVE,
                                 .scan_time.active = {.min = 20, .max = 50},
                                 .home_chan_dwell_time = 30};
    return esp_wifi_scan_start(&config, false);
}

static enum tb_status switch_sta(uint8_t channel)
{
    wifi_config_t config;
    if (esp_wifi_get_config(WIFI_IF_STA, &config) != ESP_OK)
        return TB_IO;
    if (esp_wifi_disconnect() != ESP_OK)
        return TB_IO;
    portENTER_CRITICAL(&state_lock);
    ready = associated = false;
    associated_at = retry_at = 0;
    ip[0] = 0;
    portEXIT_CRITICAL(&state_lock);
    config.sta.channel = channel;
    config.sta.scan_method = WIFI_FAST_SCAN;
    config.sta.failure_retry_cnt = 0;
    if (esp_wifi_set_config(WIFI_IF_STA, &config) != ESP_OK)
        return TB_IO;
    sta_fast_scan = true;
    return esp_wifi_connect() == ESP_OK ? TB_OK : TB_IO;
}

static bool sta_ready(void)
{
    return tb_wifi_ready() && tb_wifi_he20();
}

static bool sta_on_channel(uint8_t channel)
{
    wifi_ap_record_t ap;
    return esp_wifi_sta_get_ap_info(&ap) == ESP_OK && ap.primary == channel;
}

void tb_wifi_tick(uint64_t now)
{
    if (sta_switch_channel) {
        uint8_t channel = sta_switch_channel;
        bool connected = sta_ready();
        if (connected && sta_on_channel(channel))
            sta_switch_channel = 0;
        else if (!connected || now >= sta_switch_at) {
            sta_switch_channel = 0;
            if (switch_sta(channel) != TB_OK) {
                ESP_LOGW("wifi", "STA channel switch failed");
                portENTER_CRITICAL(&state_lock);
                if (!ready && !associated && !retry_at)
                    schedule_retry_locked(now);
                portEXIT_CRITICAL(&state_lock);
            }
        }
    }
    portENTER_CRITICAL(&state_lock);
    bool dhcp_timeout = !TB_WIFI_AP && dhcp_expired_locked(now);
    if (dhcp_timeout) {
        associated = false;
        associated_at = 0;
        if (retry_at <= now) {
            schedule_retry_locked(now);
        }
    }
    bool retry = !TB_WIFI_AP && !ready && retry_at && now >= retry_at && !scanning;
    if (retry)
        retry_at = 0;
    bool timed_out = scanning && !scan_done && scan_expired_locked(now);
    if (timed_out) {
        scan_failed = true; // A failed stop can still deliver SCAN_DONE after the deadline.
        scan_started_at = now;
    }
    bool completed = scanning && scan_done;
    bool failed = completed && scan_failed;
    if (completed) {
        scan_done = false;
        scan_failed = false;
    }
    portEXIT_CRITICAL(&state_lock);
    if (dhcp_timeout) {
        ESP_LOGW("wifi", "STA association did not obtain an IP within %u ms; retry scheduled", STA_DHCP_TIMEOUT_MS);
        esp_wifi_disconnect();
    }
    if (timed_out) {
        esp_err_t err = esp_wifi_scan_stop();
        if (err == ESP_OK) {
            clear_scan_list("Timed-out scan");
            portENTER_CRITICAL(&state_lock);
            // ESP-IDF also posts SCAN_DONE on stop. It may arrive before stop returns.
            scan_stop_pending = !scan_done;
            scanning = false;
            scanned = false;
            scan_done = false;
            scan_failed = false;
            portEXIT_CRITICAL(&state_lock);
            ESP_LOGW("wifi", "SSID scan timed out and stopped");
        } else
            ESP_LOGW("wifi", "SSID scan timeout stop failed (%d)", (int)err);
    }
    if (completed) {
        if (failed) {
            clear_scan_list("Failed scan");
            portENTER_CRITICAL(&state_lock);
            scanning = false;
            scanned = false;
            portEXIT_CRITICAL(&state_lock);
        } else {
            wifi_ap_record_t found[16];
            uint16_t count = 16;
            if (esp_wifi_scan_get_ap_records(&count, found) != ESP_OK) {
                clear_scan_list("Failed result retrieval");
                portENTER_CRITICAL(&state_lock);
                scanning = false;
                scanned = false;
                portEXIT_CRITICAL(&state_lock);
            } else {
                for (unsigned i = 0; i < count; i++) {
                    struct tb_scan_ap sample = {.channel = found[i].primary,
                                                .wifi6 = found[i].phy_11ax,
                                                .authmode = (uint8_t)found[i].authmode,
                                                .sightings = 1,
                                                .rssi = {(int8_t)found[i].rssi}};
                    sample.first_seen = now;
                    memcpy(sample.bssid, found[i].bssid, 6);
                    (void)tb_scan_merge(scan_records, &scan_count, 16, &sample);
                }
                portENTER_CRITICAL(&state_lock);
                scan_round++;
                bool again = scan_round < 5;
                if (!again) {
                    scanning = false;
                    scanned = true;
                } else
                    scan_started_at = now;
                portEXIT_CRITICAL(&state_lock);
                if (again && start_scan() != ESP_OK) {
                    portENTER_CRITICAL(&state_lock);
                    scanning = false;
                    scanned = false;
                    portEXIT_CRITICAL(&state_lock);
                }
            }
        }
    }
    if (retry)
        request_sta_connection(now);
}
bool tb_wifi_ready(void)
{
    portENTER_CRITICAL(&state_lock);
    bool value = ready;
    portEXIT_CRITICAL(&state_lock);
    return value;
}
bool tb_wifi_ready_on_channel(uint8_t channel)
{
    if (TB_WIFI_AP)
        return tb_wifi_ready() && tb_wifi_channel() == channel;
    return sta_ready() && sta_on_channel(channel);
}
bool tb_wifi_is_ap(void)
{
    return TB_WIFI_AP;
}
void tb_wifi_ip(char address[16])
{
    portENTER_CRITICAL(&state_lock);
    memcpy(address, ip, 16);
    portEXIT_CRITICAL(&state_lock);
}
const char *tb_wifi_id(void)
{
    return identity;
}
uint8_t tb_wifi_channel(void)
{
    uint8_t channel = 0;
    wifi_second_chan_t secondary;
    return esp_wifi_get_channel(&channel, &secondary) == ESP_OK ? channel : 0;
}
int tb_wifi_rssi(void)
{
    if (TB_WIFI_AP) {
        wifi_sta_list_t stations;
        if (esp_wifi_ap_get_sta_list(&stations) != ESP_OK)
            return -127;
        int8_t samples[sizeof stations.sta / sizeof stations.sta[0]];
        if (stations.num < 0 || (size_t)stations.num > sizeof samples)
            return -127;
        for (unsigned i = 0; i < stations.num; i++)
            samples[i] = stations.sta[i].rssi;
        return tb_worst_rssi(samples, stations.num);
    }
    wifi_ap_record_t ap;
    return esp_wifi_sta_get_ap_info(&ap) == ESP_OK ? ap.rssi : -127;
}
int tb_wifi_phy(void)
{
    wifi_phy_mode_t mode;
    return esp_wifi_sta_get_negotiated_phymode(&mode) == ESP_OK ? (int)mode : -1;
}
bool tb_wifi_he20(void)
{
    if (!TB_WIFI_AP) {
        wifi_phy_mode_t mode;
        return esp_wifi_sta_get_negotiated_phymode(&mode) == ESP_OK && mode == WIFI_PHY_MODE_HE20;
    }
    wifi_sta_list_t stations;
    if (esp_wifi_ap_get_sta_list(&stations) != ESP_OK || stations.num <= 0 ||
        (size_t)stations.num > sizeof stations.sta / sizeof stations.sta[0])
        return false;
    for (int i = 0; i < stations.num; i++)
        if (!stations.sta[i].phy_11ax)
            return false;
    return true;
}
enum tb_status tb_wifi_scan(uint8_t *out, size_t *size, uint64_t now)
{
    if (TB_WIFI_AP)
        return TB_UNSUPPORTED;
    portENTER_CRITICAL(&state_lock);
    if (scanning || scan_stop_pending) {
        portEXIT_CRITICAL(&state_lock);
        return TB_BUSY;
    }
    if (!scanned || now - scan_at > 30000) {
        scanning = true;
        scan_done = false;
        scan_failed = false;
        scanned = false;
        scan_round = 0;
        scan_count = 0;
        scan_at = now;
        scan_started_at = now;
        portEXIT_CRITICAL(&state_lock);
        memset(scan_records, 0, sizeof scan_records);
        if (start_scan() != ESP_OK) {
            portENTER_CRITICAL(&state_lock);
            scanning = false;
            scan_done = false;
            scan_failed = false;
            portEXIT_CRITICAL(&state_lock);
            return TB_IO;
        }
        return TB_BUSY;
    }
    portEXIT_CRITICAL(&state_lock);
    *size = 4;
    for (unsigned i = 0; i < scan_count; i++) {
        if (scan_records[i].authmode_changed)
            continue;
        uint8_t *p = out + *size;
        memcpy(p, scan_records[i].bssid, 6);
        p[6] = scan_records[i].channel;
        p[7] = (uint8_t)tb_scan_median_rssi(&scan_records[i]);
        p[8] = scan_records[i].wifi6;
        p[9] = scan_records[i].authmode;
        p[10] = scan_records[i].sightings;
        p[11] = 0;
        tb_put32(p + 12, (uint32_t)(now >= scan_records[i].first_seen ? now - scan_records[i].first_seen : UINT32_MAX));
        *size += 16;
    }
    tb_put32(out, (*size - 4) / 16);
    portENTER_CRITICAL(&state_lock);
    scanned = false;
    portEXIT_CRITICAL(&state_lock);
    return TB_OK;
}
enum tb_status tb_wifi_switch(uint8_t channel)
{
    if (TB_WIFI_AP) {
        return esp_wifi_set_channel(channel, WIFI_SECOND_CHAN_NONE) == ESP_OK ? TB_OK : TB_IO;
    }
    sta_switch_channel = 0;
    if (sta_ready()) {
        if (sta_on_channel(channel))
            return TB_OK;
        sta_switch_channel = channel;
        sta_switch_at = (uint64_t)esp_timer_get_time() / 1000 + STA_CSA_WAIT_MS;
        return TB_OK;
    }
    return switch_sta(channel);
}
