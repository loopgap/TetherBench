#pragma once

#include "esp_err.h"
#include "tb_link.h"

#ifdef __cplusplus
extern "C" {
#endif

#define TB_PROBE_LINK_SCLK_GPIO 0
#define TB_PROBE_LINK_MOSI_GPIO 1
#define TB_PROBE_LINK_MISO_GPIO 8
#define TB_PROBE_LINK_CS_GPIO 9
#define TB_PROBE_LINK_IRQ_GPIO 24
#define TB_PROBE_LINK_MAX_TIMEOUT_MS 1000u

enum tb_probe_link_profile
{
    TB_PROBE_LINK_PROFILE_DISABLED,
    TB_PROBE_LINK_PROFILE_WT_TINY_P4_C5_SPI_V1
};

struct tb_probe_link_config
{
    bool enabled;
    enum tb_probe_link_profile profile;
};

/* A disabled configuration leaves SPI and all link pins untouched. */
esp_err_t tb_probe_link_init(const struct tb_probe_link_config *config);
/* Refuse to release SPI or pins while a queued transaction still owns DMA. */
esp_err_t tb_probe_link_stop(void);
/* Active means this component reserves SPI2 and its pins, including on errors. */
bool tb_probe_link_active(void);
enum tb_probe_link_profile tb_probe_link_get_profile(void);
bool tb_probe_link_uses_gpio(int gpio);

/*
 * Send one fixed-size response and receive one fixed-size request. Responses are
 * pipelined by one SPI transaction: response is clocked while the P4 sends the
 * next request. A NULL response sends a zero-filled first transaction.
 *
 * One task must own xfer/stop. TIMEOUT leaves the response unconsumed, including
 * a completed short transaction; keep the same response for the next call.
 * INVALID rejects a full-size frame without dispatching it. IO never releases
 * the component's SPI/pin reservation. If completion ownership is uncertain,
 * later calls only collect the original descriptor; DMA buffers remain intact.
 */
enum tb_link_status tb_probe_link_xfer(const struct tb_link_frame *response, struct tb_link_frame *request,
                                       uint32_t timeout_ms);

#ifdef __cplusplus
}
#endif
