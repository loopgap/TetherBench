#include "device_config.h"
#include "pair_tcp.h"
#include "probe_wifi.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#if TB_WIFI_AP
#include "esp_wifi_ap_get_sta_list.h"
#include "lwip/inet.h"
#include "ping/ping_sock.h"
#include <inttypes.h>
#include <stdlib.h>
#include <string.h>

enum
{
    SAMPLES = 100,
    INTERVAL_MS = 100,
    TIMEOUT_MS = 50
};
struct measurement
{
    esp_ping_handle_t handle;
    TaskHandle_t owner;
    ip_addr_t target;
    uint32_t rtt[SAMPLES];
    uint32_t sent;
    int64_t reply_us;
    unsigned received;
    bool warmup, invalid;
};
static struct measurement peers[2];

static void reply(esp_ping_handle_t handle, void *arg)
{
    struct measurement *m = arg;
    ip_addr_t from;
    if (m->received >= SAMPLES || esp_ping_get_profile(handle, ESP_PING_PROF_IPADDR, &from, sizeof from) != ESP_OK ||
        !ip_addr_cmp(&from, &m->target) ||
        esp_ping_get_profile(handle, ESP_PING_PROF_TIMEGAP, &m->rtt[m->received], sizeof(uint32_t)) != ESP_OK) {
        m->invalid = true;
        return;
    }
    m->received++;
    if (m->warmup) {
        m->reply_us = esp_timer_get_time();
        if (esp_ping_stop(handle) != ESP_OK)
            m->invalid = true;
    }
}

static void done(esp_ping_handle_t handle, void *arg)
{
    struct measurement *m = arg;
    if (esp_ping_get_profile(handle, ESP_PING_PROF_REQUEST, &m->sent, sizeof m->sent) != ESP_OK)
        m->invalid = true;
    xTaskNotifyGive(m->owner);
}

static int compare_rtt(const void *a, const void *b)
{
    uint32_t x = *(const uint32_t *)a, y = *(const uint32_t *)b;
    return (x > y) - (x < y);
}

static bool get_pair(wifi_sta_mac_ip_list_t *pair, uint8_t channel)
{
    wifi_sta_list_t list;
    return tb_wifi_ready_on_channel(channel) && esp_wifi_ap_get_sta_list(&list) == ESP_OK && list.num == 2 &&
           list.sta[0].phy_11ax && list.sta[1].phy_11ax && esp_wifi_ap_get_sta_list_with_ip(&list, pair) == ESP_OK &&
           pair->num == 2 && pair->sta[0].ip.addr && pair->sta[1].ip.addr &&
           pair->sta[0].ip.addr != pair->sta[1].ip.addr && memcmp(pair->sta[0].mac, pair->sta[1].mac, 6) != 0;
}

static bool measure(int first, int count, bool warmup)
{
    for (int i = first; i < first + count; i++) {
        peers[i].warmup = warmup;
        peers[i].invalid = false;
        peers[i].sent = 0;
        peers[i].received = 0;
        if (esp_ping_start(peers[i].handle) != ESP_OK)
            return false;
    }
    for (int i = 0; i < count; i++)
        if (!ulTaskNotifyTake(pdFALSE, pdMS_TO_TICKS(13000)))
            return false;
    for (int i = first; i < first + count; i++) {
        struct measurement *m = &peers[i];
        unsigned n = m->received;
        if (m->invalid || (warmup ? n != 1 || !m->sent : m->sent != SAMPLES || n < 20)) {
            ESP_LOGE("hil",
                     "Invalid ICMP run for %s warmup=%d sent=%" PRIu32 " received=%u invalid_profile_or_reply=%d",
                     ipaddr_ntoa(&m->target), warmup, m->sent, n, m->invalid);
            return false;
        }
        if (warmup)
            continue;
        qsort(m->rtt, n, sizeof(uint32_t), compare_rtt);
        ESP_LOGI("hil", "ICMP links=%d ip=%s sent=%d received=%u p50_ms=%" PRIu32 " p95_ms=%" PRIu32 " max_ms=%" PRIu32,
                 count, ipaddr_ntoa(&m->target), SAMPLES, n, m->rtt[(n - 1) / 2], m->rtt[(n * 95 - 1) / 100],
                 m->rtt[n - 1]);
    }
    return true;
}

static bool same_pair_on(const wifi_sta_mac_ip_list_t *pair, uint8_t channel)
{
    wifi_sta_mac_ip_list_t current;
    if (!get_pair(&current, channel))
        return false;
    for (int i = 0; i < 2; i++) {
        int j = current.sta[0].ip.addr == pair->sta[i].ip.addr ? 0 : 1;
        if (current.sta[j].ip.addr != pair->sta[i].ip.addr || memcmp(current.sta[j].mac, pair->sta[i].mac, 6))
            return false;
    }
    return true;
}

static bool same_pair(const wifi_sta_mac_ip_list_t *pair)
{
    return same_pair_on(pair, TB_WIFI_AP_CHANNEL);
}

#ifdef TB_HIL_CSA_CHANNEL
static bool switch_pair(const wifi_sta_mac_ip_list_t *pair, uint8_t channel)
{
    int64_t start = esp_timer_get_time();
    if (tb_wifi_switch(channel) != TB_OK)
        return false;
    while (!tb_wifi_ready_on_channel(channel)) {
        if (esp_timer_get_time() - start >= 3000000)
            return false;
        vTaskDelay(1);
    }
    int64_t ap_us = esp_timer_get_time() - start;
    if (!measure(0, 2, true) || !same_pair_on(pair, channel))
        return false;
    // The ping task waits a full interval after a reply before notifying its owner.
    int64_t both_us = (peers[0].reply_us > peers[1].reply_us ? peers[0].reply_us : peers[1].reply_us) - start;
    ESP_LOGI("hil", "CSA channel=%d ap_us=%" PRId64 " both_us=%" PRId64 " sent=%" PRIu32 ",%" PRIu32, channel, ap_us,
             both_us, peers[0].sent, peers[1].sent);
    return both_us < 15000000;
}
#endif

static bool run_pair(const wifi_sta_mac_ip_list_t *pair)
{
    // DHCP leases can precede address configuration and ARP resolution on both stations.
    vTaskDelay(pdMS_TO_TICKS(2000));
    if (!same_pair(pair))
        return false;
    for (int i = 0; i < 2; i++) {
        struct measurement *m = &peers[i];
        m->owner = xTaskGetCurrentTaskHandle();
        ip_addr_set_ip4_u32(&m->target, pair->sta[i].ip.addr);
        esp_ping_config_t cfg = ESP_PING_DEFAULT_CONFIG();
        cfg.target_addr = m->target;
        cfg.count = SAMPLES;
        cfg.interval_ms = INTERVAL_MS;
        cfg.timeout_ms = TIMEOUT_MS;
        esp_ping_callbacks_t cb = {.cb_args = m, .on_ping_success = reply, .on_ping_end = done};
        if (esp_ping_new_session(&cfg, &cb, &m->handle) != ESP_OK)
            return false;
    }
    if (!measure(0, 2, true) || !same_pair(pair))
        return false;
    ESP_LOGI("hil", "Both stations answered warm-up");
#ifdef TB_HIL_CSA_CHANNEL
#ifdef TB_HIL_CSA_SOAK
    // Leave steady traffic on each channel inside one 90 s TCP connection.
    vTaskDelay(pdMS_TO_TICKS(30000));
#endif
    ESP_LOGI("hil", "CSA start channel=%d", TB_HIL_CSA_CHANNEL);
    if (!switch_pair(pair, TB_HIL_CSA_CHANNEL)) {
        (void)tb_wifi_switch(TB_WIFI_AP_CHANNEL);
        ESP_LOGE("hil", "CSA incomplete");
        return false;
    }
#ifdef TB_HIL_CSA_SOAK
    vTaskDelay(pdMS_TO_TICKS(30000));
    ESP_LOGI("hil", "CSA start channel=%d", TB_WIFI_AP_CHANNEL);
#else
    vTaskDelay(pdMS_TO_TICKS(1000));
#endif
    if (!switch_pair(pair, TB_WIFI_AP_CHANNEL)) {
        ESP_LOGE("hil", "CSA incomplete");
        return false;
    }
    ESP_LOGI("hil", "CSA complete");
#endif
#ifdef TB_HIL_FORWARD_ONLY
    return true;
#else
    return measure(0, 1, false) && same_pair(pair) && measure(1, 1, false) && same_pair(pair) && measure(0, 2, false) &&
           same_pair(pair);
#endif
}
#endif

void app_main(void)
{
    ESP_ERROR_CHECK(tb_wifi_init());
    const int64_t end = esp_timer_get_time() + 120000000;
#if TB_WIFI_AP
    wifi_sta_mac_ip_list_t pair;
    if (!tb_wifi_ready_on_channel(TB_WIFI_AP_CHANNEL)) {
        ESP_LOGE("hil", "Unexpected AP channel, stopping Wi-Fi");
        ESP_ERROR_CHECK(esp_wifi_stop());
        return;
    }
    ESP_LOGI("hil", "ICMP start channel=%d interval_ms=%d timeout_ms=%d", TB_WIFI_AP_CHANNEL, INTERVAL_MS, TIMEOUT_MS);
    const int64_t deadline = esp_timer_get_time() + 45000000;
    bool ready = false;
    while (esp_timer_get_time() < deadline && !(ready = get_pair(&pair, TB_WIFI_AP_CHANNEL)))
        vTaskDelay(pdMS_TO_TICKS(200));
    bool complete = ready && run_pair(&pair);
    for (int i = 0; i < 2; i++) {
        if (peers[i].handle) {
            ESP_ERROR_CHECK(esp_ping_stop(peers[i].handle));
            ESP_ERROR_CHECK(esp_ping_delete_session(peers[i].handle));
        }
    }
#ifdef TB_HIL_FORWARD_ONLY
    // A probe from the AP would consume a LAN station's single pending accept().
    ESP_LOGI("hil", "Forwarding %s", complete ? "ready" : "failed");
#else
    ESP_LOGI("hil", "ICMP %s", complete ? "complete" : "incomplete");
    if (complete) {
        ESP_LOGI("hil", "TCP start frame_bytes=1024 duration_ms=5000 timing=1");
        complete = pair_tcp_measure(&pair, 0, 1) && same_pair(&pair) && pair_tcp_measure(&pair, 1, 1) &&
                   same_pair(&pair) && pair_tcp_measure(&pair, 0, 2) && same_pair(&pair);
        ESP_LOGI("hil", "TCP %s", complete ? "complete" : "incomplete");
    }
#endif
#else
    pair_tcp_serve(end);
#endif
    // Leave the radios connected until the passive capture finishes.
    while (esp_timer_get_time() < end) {
        tb_wifi_tick(esp_timer_get_time() / 1000);
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    ESP_LOGI("hil", "End of capture window, stopping Wi-Fi");
    ESP_ERROR_CHECK(esp_wifi_stop());
}
