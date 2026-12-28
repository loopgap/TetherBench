#include "esp_event.h"
#include "esp_wifi.h"
#include "probe_wifi.h"
#include <assert.h>
#include <string.h>

#include "../components/probe_wifi/probe_wifi.c"

const int wifi_event_base = 1;
const int ip_event_base = 2;
int tb_test_wifi_ap;

struct esp_netif
{
    int unused;
};
static struct esp_netif test_netif;
static unsigned disconnect_calls, connect_calls, sta_ap_info_calls, sta_config_calls;
static bool saw_lost_ip_registration;
static esp_err_t connect_result, config_result, channel_result, station_list_result;
static wifi_sta_list_t ap_stations;
static wifi_config_t sta_config;
static uint8_t radio_channel, sta_ap_channel, configured_ap_channel;

esp_err_t esp_netif_init(void)
{
    return ESP_OK;
}
esp_err_t esp_event_loop_create_default(void)
{
    return ESP_OK;
}
esp_err_t esp_event_handler_register(esp_event_base_t event_base, int32_t event_id, esp_event_handler_t handler,
                                     void *event_handler_arg)
{
    if (event_base == IP_EVENT && event_id == IP_EVENT_STA_LOST_IP)
        saw_lost_ip_registration = handler == event;
    (void)handler;
    (void)event_handler_arg;
    return ESP_OK;
}
esp_netif_t *esp_netif_create_default_wifi_sta(void)
{
    return &test_netif;
}
esp_netif_t *esp_netif_create_default_wifi_ap(void)
{
    return &test_netif;
}
esp_err_t esp_netif_set_hostname(esp_netif_t *netif, const char *hostname)
{
    (void)netif;
    (void)hostname;
    return ESP_OK;
}
esp_err_t esp_netif_get_ip_info(esp_netif_t *netif, esp_netif_ip_info_t *info)
{
    (void)netif;
    memset(info, 0, sizeof *info);
    return ESP_OK;
}
esp_err_t esp_read_mac(uint8_t mac[6], int type)
{
    (void)type;
    memset(mac, 0, 6);
    return ESP_OK;
}
esp_err_t esp_wifi_init(const wifi_init_config_t *config)
{
    (void)config;
    return ESP_OK;
}
esp_err_t esp_wifi_set_storage(wifi_storage_t storage)
{
    (void)storage;
    return ESP_OK;
}
esp_err_t esp_wifi_set_mode(wifi_mode_t mode)
{
    (void)mode;
    return ESP_OK;
}
esp_err_t esp_wifi_set_config(wifi_interface_t interface, wifi_config_t *config)
{
    if (interface == WIFI_IF_STA)
        sta_config_calls++;
    if (config_result == ESP_OK && interface == WIFI_IF_STA)
        sta_config = *config;
    if (config_result == ESP_OK && interface == WIFI_IF_AP)
        configured_ap_channel = config->ap.channel;
    return config_result;
}
esp_err_t esp_wifi_start(void)
{
    return ESP_OK;
}
esp_err_t esp_wifi_set_band_mode(wifi_band_mode_t mode)
{
    (void)mode;
    return ESP_OK;
}
esp_err_t esp_wifi_set_protocols(wifi_interface_t interface, const wifi_protocols_t *protocols)
{
    (void)interface;
    (void)protocols;
    return ESP_OK;
}
esp_err_t esp_wifi_set_bandwidths(wifi_interface_t interface, const wifi_bandwidths_t *bandwidths)
{
    (void)interface;
    (void)bandwidths;
    return ESP_OK;
}
esp_err_t esp_wifi_set_ps(wifi_ps_type_t type)
{
    (void)type;
    return ESP_OK;
}
esp_err_t esp_wifi_connect(void)
{
    connect_calls++;
    return connect_result;
}
esp_err_t esp_wifi_get_channel(uint8_t *primary, wifi_second_chan_t *secondary)
{
    *primary = radio_channel;
    *secondary = WIFI_SECOND_CHAN_NONE;
    return channel_result;
}
esp_err_t esp_wifi_sta_get_ap_info(wifi_ap_record_t *record)
{
    sta_ap_info_calls++;
    memset(record, 0, sizeof *record);
    record->primary = sta_ap_channel;
    return sta_ap_channel ? ESP_OK : ESP_FAIL;
}
esp_err_t esp_wifi_set_channel(uint8_t primary, wifi_second_chan_t secondary)
{
    radio_channel = primary;
    (void)secondary;
    return ESP_OK;
}
esp_err_t esp_wifi_get_config(wifi_interface_t interface, wifi_config_t *config)
{
    (void)interface;
    *config = sta_config;
    return ESP_OK;
}

static bool ap_list_allocated;
static bool notify_during_stop;
static const uint8_t *scan_authmodes;
static unsigned scan_starts, scan_stops, record_reads, list_clears;
static esp_err_t start_result, stop_result, records_result, clear_result;
static esp_err_t phymode_result;
static wifi_phy_mode_t phymode_value;
static uint32_t event_status;
static uint64_t timer_us;

static void reset_test_state(void)
{
    ready = scanning = scan_done = scan_failed = scan_stop_pending = scanned = associated = false;
    sta_fast_scan = false;
    netif = &test_netif;
    saw_lost_ip_registration = false;
    memset(ip, 0, sizeof ip);
    associated_at = 0;
    retry_at = scan_at = scan_started_at = 0;
    sta_switch_channel = 0;
    sta_switch_at = 0;
    retry_ms = 1000;
    scan_round = 0;
    scan_count = 0;
    memset(scan_records, 0, sizeof scan_records);
    ap_list_allocated = false;
    notify_during_stop = false;
    scan_authmodes = NULL;
    scan_starts = scan_stops = record_reads = list_clears = 0;
    disconnect_calls = connect_calls = sta_ap_info_calls = sta_config_calls = 0;
    connect_result = ESP_OK;
    config_result = ESP_OK;
    channel_result = ESP_OK;
    station_list_result = ESP_FAIL;
    ap_stations = (wifi_sta_list_t){0};
    start_result = stop_result = records_result = clear_result = ESP_OK;
    phymode_result = ESP_FAIL;
    phymode_value = WIFI_PHY_MODE_HT20;
    event_status = 0;
    timer_us = 0;
}

static void finish_scan(uint32_t status, uint64_t now)
{
    timer_us = now * 1000;
    event_status = status;
    wifi_event_sta_scan_done_t event_data = {.status = status};
    event(NULL, WIFI_EVENT, WIFI_EVENT_SCAN_DONE, &event_data);
    tb_wifi_tick(now);
}

esp_err_t esp_wifi_scan_start(const wifi_scan_config_t *config, bool block)
{
    (void)config;
    assert(!block);
    scan_starts++;
    if (start_result == ESP_OK)
        ap_list_allocated = true;
    return start_result;
}

esp_err_t esp_wifi_scan_stop(void)
{
    scan_stops++;
    if (notify_during_stop) {
        wifi_event_sta_scan_done_t done = {.status = 1};
        event(NULL, WIFI_EVENT, WIFI_EVENT_SCAN_DONE, &done);
    }
    return stop_result;
}

esp_err_t esp_wifi_scan_get_ap_records(uint16_t *number, wifi_ap_record_t *records)
{
    record_reads++;
    if (records_result != ESP_OK)
        return records_result;
    assert(ap_list_allocated);
    assert(*number >= (scan_authmodes ? 2 : 1));
    *number = scan_authmodes ? 2 : 1;
    memset(records, 0, sizeof *records);
    records[0].bssid[5] = 1;
    records[0].primary = 6;
    records[0].phy_11ax = true;
    records[0].rssi = -42;
    if (scan_authmodes) {
        records[0].authmode = scan_authmodes[scan_round];
        records[1] = records[0];
        records[1].bssid[5] = 2;
        records[1].authmode = 3;
    }
    ap_list_allocated = false;
    return ESP_OK;
}

esp_err_t esp_wifi_clear_ap_list(void)
{
    list_clears++;
    if (clear_result == ESP_OK)
        ap_list_allocated = false;
    return clear_result;
}

uint64_t esp_timer_get_time(void)
{
    return timer_us;
}

esp_err_t esp_wifi_sta_get_negotiated_phymode(wifi_phy_mode_t *mode)
{
    if (phymode_result == ESP_OK)
        *mode = phymode_value;
    return phymode_result;
}

esp_err_t esp_wifi_disconnect(void)
{
    disconnect_calls++;
    return ESP_OK;
}

esp_err_t esp_wifi_ap_get_sta_list(wifi_sta_list_t *stations)
{
    if (station_list_result == ESP_OK)
        *stations = ap_stations;
    return station_list_result;
}

esp_err_t esp_wifi_ap_get_sta_aid(const uint8_t mac[6], uint16_t *aid)
{
    (void)mac;
    (void)aid;
    return ESP_FAIL;
}

esp_err_t esp_wifi_deauth_sta(uint16_t aid)
{
    (void)aid;
    return ESP_OK;
}

static void test_get_records_failure_clears_list(void)
{
    reset_test_state();
    uint8_t output[512];
    size_t size = 0;
    assert(tb_wifi_scan(output, &size, 100) == TB_BUSY);
    records_result = ESP_FAIL;
    finish_scan(0, 101);
    assert(record_reads == 1);
    assert(list_clears == 1);
    assert(!ap_list_allocated);
}

static void test_failed_event_clears_without_reading_records(void)
{
    reset_test_state();
    uint8_t output[512];
    size_t size = 0;
    assert(tb_wifi_scan(output, &size, 100) == TB_BUSY);
    finish_scan(1, 101);
    assert(record_reads == 0);
    assert(list_clears == 1);
    assert(!ap_list_allocated);
    assert(scan_count == 0);
}

static void test_timeout_stop_clears_list(void)
{
    reset_test_state();
    uint8_t output[512];
    size_t size = 0;
    assert(tb_wifi_scan(output, &size, 100) == TB_BUSY);
    tb_wifi_tick(5101);
    assert(scan_stops == 1);
    assert(list_clears == 1);
    assert(!ap_list_allocated);
    assert(tb_wifi_scan(output, &size, 5102) == TB_BUSY);
    assert(scan_starts == 1);
    retry_at = 5102;
    tb_wifi_tick(5102);
    assert(connect_calls == 1 && scan_stops == 1);
    finish_scan(0, 5103);
    assert(record_reads == 0 && list_clears == 1);
    assert(tb_wifi_scan(output, &size, 5104) == TB_BUSY && scan_starts == 2);
    finish_scan(0, 5105);
    assert(record_reads == 1 && scan_round == 1);
}

static void test_scan_done_during_stop_allows_restart(void)
{
    reset_test_state();
    uint8_t output[512];
    size_t size = 0;
    assert(tb_wifi_scan(output, &size, 100) == TB_BUSY);
    notify_during_stop = true;
    tb_wifi_tick(5101);
    assert(scan_stops == 1 && list_clears == 1 && record_reads == 0);
    assert(tb_wifi_scan(output, &size, 5102) == TB_BUSY && scan_starts == 2);
}

static void test_scan_deadline_uses_event_time_before_tick(void)
{
    reset_test_state();
    uint8_t output[512];
    size_t size = 0;
    assert(tb_wifi_scan(output, &size, 100) == TB_BUSY);
    timer_us = 5100000;
    wifi_event_sta_scan_done_t done = {.status = 0};
    event(NULL, WIFI_EVENT, WIFI_EVENT_SCAN_DONE, &done);
    tb_wifi_tick(5101);
    assert(record_reads == 1 && scan_starts == 2);
    finish_scan(0, 10102);
    assert(record_reads == 1 && scan_starts == 2 && scan_stops == 0);
    assert(list_clears == 1 && !ap_list_allocated && !scanned);
    assert(tb_wifi_scan(output, &size, 10103) == TB_BUSY);
    assert(scan_starts == 3 && scan_count == 0 && scan_round == 0);
}

static void test_timeout_stop_failure_waits_to_clear_list(void)
{
    reset_test_state();
    uint8_t output[512];
    size_t size = 0;
    assert(tb_wifi_scan(output, &size, 100) == TB_BUSY);
    stop_result = ESP_FAIL;
    tb_wifi_tick(5101);
    assert(scan_stops == 1);
    assert(list_clears == 0);
    assert(ap_list_allocated);
    finish_scan(0, 5102);
    assert(record_reads == 0 && scan_starts == 1);
    assert(list_clears == 1 && !ap_list_allocated && !scanning && !scanned);
}

static void test_start_failure_does_not_clear_unallocated_list(void)
{
    reset_test_state();
    uint8_t output[512];
    size_t size = 0;
    start_result = ESP_FAIL;
    assert(tb_wifi_scan(output, &size, 100) == TB_IO);
    assert(scan_starts == 1);
    assert(record_reads == 0);
    assert(list_clears == 0);
    assert(!ap_list_allocated);
}

static void test_five_successful_rounds_do_not_clear_twice(void)
{
    reset_test_state();
    uint8_t output[512];
    size_t size = 0;
    assert(tb_wifi_scan(output, &size, 100) == TB_BUSY);
    for (uint64_t round = 0; round < 5; round++)
        finish_scan(0, 101 + round);
    assert(scan_starts == 5);
    assert(record_reads == 5);
    assert(list_clears == 0);
    assert(!ap_list_allocated);
    assert(tb_wifi_scan(output, &size, 110) == TB_OK);
    assert(size == 20);
    assert(output[0] == 1);
    assert(list_clears == 0);
}

static void test_scan_omits_only_candidates_with_changing_authmode(void)
{
    static const uint8_t modes[][5] = {{3, 5, 5, 5, 5}, {5, 5, 5, 5, 3}, {3, 3, 5, 3, 3}};
    for (size_t i = 0; i < sizeof modes / sizeof modes[0]; i++) {
        reset_test_state();
        scan_authmodes = modes[i];
        uint8_t output[512];
        size_t size = 0;
        assert(tb_wifi_scan(output, &size, 100) == TB_BUSY);
        for (uint64_t round = 0; round < 5; round++)
            finish_scan(0, 101 + round);
        assert(tb_wifi_scan(output, &size, 110) == TB_OK);
        assert(size == 20 && tb_u32(output) == 1);
        const uint8_t *ap = output + 4;
        assert(ap[5] == 2 && ap[6] == 6 && (int8_t)ap[7] == -42 && ap[8] == 1 && ap[9] == 3 && ap[10] == 5);
        assert(ap[11] == 0 && tb_u32(ap + 12) == 9);
    }
}

static void test_non_he20_link_is_rejected_before_dhcp(void)
{
    reset_test_state();
    timer_us = 1000000;
    phymode_result = ESP_OK;
    phymode_value = WIFI_PHY_MODE_HT20;
    event(NULL, WIFI_EVENT, WIFI_EVENT_STA_CONNECTED, NULL);
    assert(associated);
    assert(!ready);
    assert(disconnect_calls == 1);

    wifi_event_sta_disconnected_t disconnected = {.reason = 201};
    timer_us = 2000000;
    event(NULL, WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED, &disconnected);
    assert(!associated);
    assert(retry_at == 32000);
    tb_wifi_tick(31999);
    assert(connect_calls == 0);
    tb_wifi_tick(32000);
    assert(connect_calls == 1);
    assert(retry_at == 0);
    tb_wifi_tick(62000);
    assert(connect_calls == 1);

    timer_us = 62000000;
    event(NULL, WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED, &disconnected);
    assert(retry_at == 92000);
    tb_wifi_tick(92000);
    assert(connect_calls == 2);
    assert(retry_at == 0);
}

static void test_associated_sta_without_dhcp_retries_after_deadline(void)
{
    reset_test_state();
    timer_us = 1000000;
    phymode_result = ESP_OK;
    phymode_value = WIFI_PHY_MODE_HE20;
    event(NULL, WIFI_EVENT, WIFI_EVENT_STA_CONNECTED, NULL);
    assert(associated && !ready);
    assert(disconnect_calls == 0);

    tb_wifi_tick(10999);
    assert(disconnect_calls == 0);
    tb_wifi_tick(11000);
    assert(!associated && !ready);
    assert(disconnect_calls == 1);
    assert(retry_at == 12000);

    wifi_event_sta_disconnected_t disconnected = {.reason = 201};
    timer_us = 11000000;
    event(NULL, WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED, &disconnected);
    tb_wifi_tick(11999);
    assert(connect_calls == 0);
    tb_wifi_tick(12000);
    assert(connect_calls == 1);
    assert(retry_at == 0);
    assert(retry_ms == 2000);
    tb_wifi_tick(13999);
    assert(connect_calls == 1);
    timer_us = 12000000;
    event(NULL, WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED, &disconnected);
    assert(retry_at == 14000);
    assert(retry_ms == 4000);
    tb_wifi_tick(14000);
    assert(connect_calls == 2);
    assert(retry_at == 0);
    tb_wifi_tick(18000);
    assert(connect_calls == 2);
}

static void test_immediate_connect_error_uses_backoff(void)
{
    reset_test_state();
    retry_at = 1000;
    connect_result = ESP_FAIL;
    tb_wifi_tick(1000);
    assert(connect_calls == 1);
    assert(retry_at == 2000);
    assert(retry_ms == 2000);
    tb_wifi_tick(1999);
    assert(connect_calls == 1);
    connect_result = ESP_OK;
    tb_wifi_tick(2000);
    assert(connect_calls == 2);
    assert(retry_at == 0);
    tb_wifi_tick(4000);
    assert(connect_calls == 2);
}

static void test_connect_in_progress_does_not_repeat_request(void)
{
    reset_test_state();
    retry_at = 1000;
    connect_result = ESP_ERR_WIFI_CONN;
    tb_wifi_tick(1000);
    assert(connect_calls == 1);
    assert(retry_at == 2000);
    timer_us = 1500000;
    phymode_result = ESP_OK;
    phymode_value = WIFI_PHY_MODE_HE20;
    event(NULL, WIFI_EVENT, WIFI_EVENT_STA_CONNECTED, NULL);
    tb_wifi_tick(2000);
    assert(retry_at == 0);
    assert(connect_calls == 1);
}

static void test_initial_connect_error_uses_backoff(void)
{
    const esp_err_t errors[] = {ESP_FAIL, ESP_ERR_WIFI_CONN};
    for (size_t i = 0; i < sizeof errors / sizeof errors[0]; i++) {
        reset_test_state();
        connect_result = errors[i];
        assert(tb_wifi_init() == ESP_OK);
        assert(saw_lost_ip_registration);
        assert(connect_calls == 1);
        assert(!tb_wifi_ready());
        tb_wifi_tick(999);
        assert(connect_calls == 1);
        connect_result = ESP_OK;
        tb_wifi_tick(1000);
        assert(connect_calls == 2 && retry_at == 0);
    }
}

static void test_he20_ip_cancels_association_timeout(void)
{
    reset_test_state();
    timer_us = 1000000;
    phymode_result = ESP_OK;
    phymode_value = WIFI_PHY_MODE_HE20;
    event(NULL, WIFI_EVENT, WIFI_EVENT_STA_CONNECTED, NULL);
    ip_event_got_ip_t got_ip = {.esp_netif = &test_netif, .ip_info = {.ip = {.addr = 0x0100007f}}};
    timer_us = 3000000;
    event(NULL, IP_EVENT, IP_EVENT_STA_GOT_IP, &got_ip);
    assert(ready);
    tb_wifi_tick(11000);
    assert(ready);
    assert(disconnect_calls == 0);
}

static void test_dhcp_deadline_before_tick_and_ready_renewal(void)
{
    ip_event_got_ip_t got = {.esp_netif = &test_netif, .ip_info = {.ip = {.addr = 0x0100007f}}};
    for (uint64_t now = 10999; now <= 11001; now++) {
        reset_test_state();
        timer_us = 1000000;
        phymode_result = ESP_OK;
        phymode_value = WIFI_PHY_MODE_HE20;
        event(NULL, WIFI_EVENT, WIFI_EVENT_STA_CONNECTED, NULL);
        timer_us = now * 1000;
        event(NULL, IP_EVENT, IP_EVENT_STA_GOT_IP, &got);
        if (now < 11000) {
            assert(tb_wifi_ready());
            timer_us = 30000000;
            ip_event_got_ip_t renewed = {.esp_netif = &test_netif, .ip_info = {.ip = {.addr = 0x0200007f}}};
            event(NULL, IP_EVENT, IP_EVENT_STA_GOT_IP, &renewed);
            tb_wifi_tick(30000);
            assert(tb_wifi_ready() && strcmp(ip, "127.0.0.2") == 0 && disconnect_calls == 0);
        } else {
            assert(!tb_wifi_ready() && !ip[0]);
            tb_wifi_tick(now);
            tb_wifi_tick(now + 1);
            assert(!associated && disconnect_calls == 1 && retry_at == now + 1000);
        }
    }
}

static void test_lost_ip_waits_for_dhcp_then_reconnects(void)
{
    test_he20_ip_cancels_association_timeout();
    ip_event_got_ip_t lost_ip = {0};
    timer_us = 12000000;
    event(NULL, IP_EVENT, IP_EVENT_STA_LOST_IP, &lost_ip);
    assert(tb_wifi_ready());
    lost_ip.esp_netif = &test_netif;
    event(NULL, IP_EVENT, IP_EVENT_STA_LOST_IP, &lost_ip);
    char address[16];
    tb_wifi_ip(address);
    assert(!tb_wifi_ready() && address[0] == '\0');
    assert(associated && associated_at == 12000);

    ip_event_got_ip_t got_ip = {.esp_netif = &test_netif, .ip_info = {.ip = {.addr = 0x0200007f}}};
    timer_us = 17000000;
    event(NULL, IP_EVENT, IP_EVENT_STA_GOT_IP, &got_ip);
    tb_wifi_tick(22000);
    tb_wifi_ip(address);
    assert(tb_wifi_ready() && strcmp(address, "127.0.0.2") == 0 && disconnect_calls == 0);

    timer_us = 23000000;
    event(NULL, IP_EVENT, IP_EVENT_STA_LOST_IP, &lost_ip);
    timer_us = 25000000;
    event(NULL, IP_EVENT, IP_EVENT_STA_LOST_IP, &lost_ip);
    tb_wifi_tick(32999);
    assert(disconnect_calls == 0);
    tb_wifi_tick(33000);
    assert(disconnect_calls == 1 && !associated);
    event(NULL, IP_EVENT, IP_EVENT_STA_GOT_IP, &got_ip);
    assert(!tb_wifi_ready());
    tb_wifi_tick(34000);
    assert(connect_calls == 1);
}

static void test_ap_scan_is_unsupported(void)
{
    reset_test_state();
    uint8_t output[512];
    size_t size = 0;
    tb_test_wifi_ap = 1;
    assert(tb_wifi_scan(output, &size, 100) == TB_UNSUPPORTED);
    assert(!scanning);
    assert(scan_starts == 0);
    assert(size == 0);
    tb_test_wifi_ap = 0;
}

static enum tb_status confirm_ap(struct tb_band *band)
{
    uint8_t channel = tb_wifi_channel();
    return tb_band_confirm(band, 100, 7, tb_wifi_ready_on_channel(channel), channel, tb_wifi_rssi(), tb_wifi_he20());
}

static void test_ap_confirm_requires_all_clients_ax_and_adequate_rssi(void)
{
    reset_test_state();
    tb_test_wifi_ap = 1;
    ready = true;
    radio_channel = 40;
    struct tb_band band = {.stage = TB_BAND_SWITCHED, .id = 7, .deadline = 15000, .channel = 40};
    assert(!tb_wifi_he20() && tb_wifi_rssi() == -127 && confirm_ap(&band) == TB_STATE);
    station_list_result = ESP_OK;
    assert(!tb_wifi_he20() && tb_wifi_rssi() == -127 && confirm_ap(&band) == TB_STATE);
    ap_stations.num = 2;
    ap_stations.sta[0] = (wifi_sta_info_t){.phy_11ax = true, .rssi = -40};
    ap_stations.sta[1] = (wifi_sta_info_t){.phy_11ax = false, .rssi = -60};
    assert(!tb_wifi_he20() && confirm_ap(&band) == TB_STATE);
    ap_stations.sta[1].phy_11ax = true;
    ap_stations.sta[1].rssi = -81;
    assert(tb_wifi_he20() && tb_wifi_rssi() == -81 && confirm_ap(&band) == TB_STATE);
    assert(band.stage == TB_BAND_SWITCHED && band.deadline == 15000);
    ap_stations.sta[1].rssi = -80;
    assert(tb_wifi_rssi() == -80 && confirm_ap(&band) == TB_OK && band.stage == TB_BAND_CONFIRMED);
    tb_test_wifi_ap = 0;
}

static void test_sta_switch_preserves_ready_he20_after_csa(void)
{
    test_he20_ip_cancels_association_timeout();
    radio_channel = 6;
    sta_ap_channel = 11;
    assert(tb_wifi_switch(11) == TB_OK);
    assert(tb_wifi_ready() && associated && strcmp(ip, "127.0.0.1") == 0);
    assert(!disconnect_calls && !connect_calls && !sta_config_calls);
    assert(radio_channel == 6 && sta_ap_channel == 11);
}

static void test_sta_switch_waits_for_csa(void)
{
    test_he20_ip_cancels_association_timeout();
    timer_us = 12000000;
    radio_channel = sta_ap_channel = 11;
    assert(tb_wifi_switch(6) == TB_OK);
    tb_wifi_tick(12400);
    assert(tb_wifi_ready() && !disconnect_calls && !connect_calls && !sta_config_calls);
    sta_ap_channel = 6;
    tb_wifi_tick(12600);
    tb_wifi_tick(14000);
    assert(tb_wifi_ready() && associated && strcmp(ip, "127.0.0.1") == 0);
    assert(!disconnect_calls && !connect_calls && !sta_config_calls);
}

static void test_sta_switch_falls_back_once_without_csa(void)
{
    test_he20_ip_cancels_association_timeout();
    timer_us = 12000000;
    radio_channel = sta_ap_channel = 11;
    assert(tb_wifi_switch(6) == TB_OK);
    tb_wifi_tick(12999);
    assert(tb_wifi_ready() && !disconnect_calls && !connect_calls && !sta_config_calls);
    tb_wifi_tick(13000);
    assert(!tb_wifi_ready() && !associated && !ip[0]);
    assert(disconnect_calls == 1 && connect_calls == 1 && sta_config_calls == 1);
    assert(sta_config.sta.channel == 6 && sta_config.sta.scan_method == WIFI_FAST_SCAN);
    tb_wifi_tick(14000);
    assert(disconnect_calls == 1 && connect_calls == 1 && sta_config_calls == 1);
}

static void test_sta_switch_does_not_wait_after_lost_ip(void)
{
    test_he20_ip_cancels_association_timeout();
    timer_us = 12000000;
    radio_channel = sta_ap_channel = 11;
    assert(tb_wifi_switch(6) == TB_OK);
    ip_event_got_ip_t lost_ip = {.esp_netif = &test_netif};
    timer_us = 12100000;
    event(NULL, IP_EVENT, IP_EVENT_STA_LOST_IP, &lost_ip);
    tb_wifi_tick(12100);
    assert(!tb_wifi_ready() && !associated && !ip[0]);
    assert(disconnect_calls == 1 && connect_calls == 1 && sta_config_calls == 1);
    tb_wifi_tick(14000);
    assert(disconnect_calls == 1 && connect_calls == 1 && sta_config_calls == 1);
}

static void test_sta_switch_replaces_pending_request(void)
{
    test_he20_ip_cancels_association_timeout();
    timer_us = 12000000;
    radio_channel = sta_ap_channel = 11;
    assert(tb_wifi_switch(6) == TB_OK);
    timer_us = 12200000;
    assert(tb_wifi_switch(1) == TB_OK);
    sta_ap_channel = 1;
    tb_wifi_tick(12900);
    tb_wifi_tick(14000);
    assert(tb_wifi_ready() && !disconnect_calls && !connect_calls && !sta_config_calls);

    timer_us = 14000000;
    assert(tb_wifi_switch(6) == TB_OK);
    assert(tb_wifi_switch(1) == TB_OK);
    tb_wifi_tick(15000);
    assert(tb_wifi_ready() && !disconnect_calls && !connect_calls && !sta_config_calls);
}

static void test_sta_switch_fallback_error_uses_retry(void)
{
    test_he20_ip_cancels_association_timeout();
    timer_us = 12000000;
    radio_channel = sta_ap_channel = 11;
    assert(tb_wifi_switch(6) == TB_OK);
    connect_result = ESP_FAIL;
    tb_wifi_tick(13000);
    assert(disconnect_calls == 1 && connect_calls == 1 && retry_at == 14000);
    tb_wifi_tick(13999);
    assert(connect_calls == 1);
    connect_result = ESP_OK;
    tb_wifi_tick(14000);
    assert(disconnect_calls == 1 && connect_calls == 2 && !retry_at);
    assert(sta_config.sta.scan_method == WIFI_ALL_CHANNEL_SCAN);
}

static void test_sta_switch_reconnects_same_channel_after_lost_ip(void)
{
    test_he20_ip_cancels_association_timeout();
    radio_channel = sta_ap_channel = 6;
    ip_event_got_ip_t lost_ip = {.esp_netif = &test_netif};
    event(NULL, IP_EVENT, IP_EVENT_STA_LOST_IP, &lost_ip);
    assert(!tb_wifi_ready());
    assert(tb_wifi_switch(6) == TB_OK);
    assert(!tb_wifi_ready() && !associated && !ip[0]);
    assert(disconnect_calls == 1 && connect_calls == 1 && sta_config_calls == 1);

    ip_event_got_ip_t got_ip = {.esp_netif = &test_netif, .ip_info = {.ip = {.addr = 0x0200007f}}};
    event(NULL, IP_EVENT, IP_EVENT_STA_GOT_IP, &got_ip);
    assert(!tb_wifi_ready());
    event(NULL, WIFI_EVENT, WIFI_EVENT_STA_CONNECTED, NULL);
    assert(!tb_wifi_ready());
    event(NULL, IP_EVENT, IP_EVENT_STA_GOT_IP, &got_ip);
    assert(tb_wifi_ready() && strcmp(ip, "127.0.0.2") == 0);
}

static void test_sta_switch_reconnects_without_he20_on_same_channel(void)
{
    const esp_err_t results[] = {ESP_OK, ESP_FAIL};
    for (size_t i = 0; i < sizeof results / sizeof results[0]; i++) {
        test_he20_ip_cancels_association_timeout();
        radio_channel = sta_ap_channel = 6;
        phymode_value = WIFI_PHY_MODE_HT20;
        phymode_result = results[i];
        assert(!tb_wifi_ready_on_channel(6));
        assert(tb_wifi_switch(6) == TB_OK);
        assert(!tb_wifi_ready() && !associated && !ip[0]);
        assert(disconnect_calls == 1 && connect_calls == 1 && sta_config_calls == 1);
    }
}

static void test_sta_switch_requires_fresh_ip_on_requested_channel(void)
{
    test_he20_ip_cancels_association_timeout();
    radio_channel = 40;
    sta_ap_channel = 40;
    assert(tb_wifi_ready_on_channel(40));
    assert(sta_ap_info_calls == 1);
    timer_us = 12000000;
    assert(tb_wifi_switch(6) == TB_OK);
    assert(tb_wifi_ready() && !disconnect_calls);
    tb_wifi_tick(13000);
    assert(sta_config.sta.channel == 6 && sta_config.sta.scan_method == WIFI_FAST_SCAN);
    assert(radio_channel == 40 && !tb_wifi_ready() && ip[0] == '\0');

    ip_event_got_ip_t got_ip = {.esp_netif = &test_netif, .ip_info = {.ip = {.addr = 0x0200007f}}};
    sta_ap_channel = 6;
    event(NULL, IP_EVENT, IP_EVENT_STA_GOT_IP, &got_ip);
    assert(!tb_wifi_ready_on_channel(6));
    assert(sta_ap_info_calls == 3);
    event(NULL, WIFI_EVENT, WIFI_EVENT_STA_CONNECTED, NULL);
    assert(!tb_wifi_ready_on_channel(6));
    assert(sta_ap_info_calls == 3);
    event(NULL, IP_EVENT, IP_EVENT_STA_GOT_IP, &got_ip);
    assert(tb_wifi_ready_on_channel(6));
    assert(sta_ap_info_calls == 4);
    sta_ap_channel = 40;
    assert(!tb_wifi_ready_on_channel(6));
    assert(sta_ap_info_calls == 5);

    tb_test_wifi_ap = 1;
    phymode_result = ESP_FAIL;
    assert(tb_wifi_switch(6) == TB_OK && tb_wifi_ready_on_channel(6));
    channel_result = ESP_FAIL;
    assert(!tb_wifi_ready_on_channel(6) && !tb_wifi_channel());
    tb_test_wifi_ap = 0;
}

static void test_sta_returns_to_all_channel_scan_on_disconnect(void)
{
    reset_test_state();
    assert(tb_wifi_init() == ESP_OK);
    assert(tb_wifi_switch(6) == TB_OK && sta_config.sta.scan_method == WIFI_FAST_SCAN);
    wifi_event_sta_disconnected_t disconnected = {.reason = 1};
    timer_us = 1000000;
    event(NULL, WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED, &disconnected);
    config_result = ESP_FAIL;
    tb_wifi_tick(2000);
    assert(connect_calls == 2 && retry_at == 4000);
    config_result = ESP_OK;
    tb_wifi_tick(4000);
    assert(connect_calls == 3 && sta_config.sta.scan_method == WIFI_ALL_CHANNEL_SCAN);
    assert(sta_config.sta.failure_retry_cnt == 2);
}

static void test_sta_inflight_switch_does_not_increase_retry_backoff(void)
{
    reset_test_state();
    assert(tb_wifi_init() == ESP_OK);
    assert(tb_wifi_switch(11) == TB_OK && sta_config.sta.scan_method == WIFI_FAST_SCAN);
    wifi_event_sta_disconnected_t disconnected = {.reason = 8};
    timer_us = 1000000;
    event(NULL, WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED, &disconnected);
    assert(retry_at == 2000 && retry_ms == 2000);

    config_result = ESP_ERR_WIFI_STATE;
    tb_wifi_tick(2000);
    assert(connect_calls == 2 && !retry_at && retry_ms == 2000 && sta_fast_scan);
    tb_wifi_tick(4000);
    tb_wifi_tick(8000);
    assert(connect_calls == 2 && !retry_at && sta_config.sta.scan_method == WIFI_FAST_SCAN);

    disconnected.reason = 201;
    timer_us = 11400000;
    event(NULL, WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED, &disconnected);
    assert(retry_at == 13400 && retry_ms == 4000);
    config_result = ESP_OK;
    tb_wifi_tick(13400);
    assert(connect_calls == 3 && !retry_at && !sta_fast_scan);
    assert(sta_config.sta.scan_method == WIFI_ALL_CHANNEL_SCAN && sta_config.sta.failure_retry_cnt == 2);
}

int main(void)
{
    reset_test_state();
    tb_test_wifi_ap = 1;
    assert(tb_wifi_init() == ESP_OK && configured_ap_channel == TB_WIFI_AP_CHANNEL);
    tb_test_wifi_ap = 0;
    test_ap_scan_is_unsupported();
    test_ap_confirm_requires_all_clients_ax_and_adequate_rssi();
    test_get_records_failure_clears_list();
    test_failed_event_clears_without_reading_records();
    test_timeout_stop_clears_list();
    test_scan_done_during_stop_allows_restart();
    test_scan_deadline_uses_event_time_before_tick();
    test_timeout_stop_failure_waits_to_clear_list();
    test_start_failure_does_not_clear_unallocated_list();
    test_five_successful_rounds_do_not_clear_twice();
    test_scan_omits_only_candidates_with_changing_authmode();
    test_non_he20_link_is_rejected_before_dhcp();
    test_associated_sta_without_dhcp_retries_after_deadline();
    test_immediate_connect_error_uses_backoff();
    test_connect_in_progress_does_not_repeat_request();
    test_initial_connect_error_uses_backoff();
    test_dhcp_deadline_before_tick_and_ready_renewal();
    test_lost_ip_waits_for_dhcp_then_reconnects();
    test_sta_switch_preserves_ready_he20_after_csa();
    test_sta_switch_waits_for_csa();
    test_sta_switch_falls_back_once_without_csa();
    test_sta_switch_does_not_wait_after_lost_ip();
    test_sta_switch_replaces_pending_request();
    test_sta_switch_fallback_error_uses_retry();
    test_sta_switch_reconnects_same_channel_after_lost_ip();
    test_sta_switch_reconnects_without_he20_on_same_channel();
    test_sta_switch_requires_fresh_ip_on_requested_channel();
    test_sta_returns_to_all_channel_scan_on_disconnect();
    test_sta_inflight_switch_does_not_increase_retry_backoff();
    return 0;
}
