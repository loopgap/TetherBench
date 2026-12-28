#pragma once
#include "device_config.h"
#include <stdbool.h>
#include <stdint.h>

#if defined(TB_HIL_LAN)
enum
{
    LAN_SOAK_SECONDS = 90
};
bool pair_lan_serve(uint32_t source, uint32_t run, int64_t deadline_us, bool fast, bool soak);
bool pair_lan_arrival(uint32_t run, uint32_t seq);
bool pair_lan_client(uint32_t target, uint32_t run, int64_t deadline_us, bool fast, bool soak, bool *warmup_eof);
#elif TB_WIFI_AP
#include "esp_wifi_ap_get_sta_list.h"
bool pair_tcp_measure(const wifi_sta_mac_ip_list_t *pair, int first, int count);
#else
void pair_tcp_serve(int64_t end_us);
#endif
