#include "rpc.h"
#include "driver/usb_serial_jtag.h"
#include "ram_return.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "psa/crypto.h"

#define TAG_SIZE 32u
#define MAC_ALG PSA_ALG_HMAC(PSA_ALG_SHA_256)

extern const uint8_t com_key[] asm("_binary_com_key_start");
static mbedtls_svc_key_id_t key;
static uint8_t request[TB_HEADER_SIZE + TB_DAP_PACKET + TAG_SIZE];
static uint8_t response[sizeof request];

static bool init_key(void)
{
    if (psa_crypto_init() != PSA_SUCCESS)
        return false;
    psa_key_attributes_t attributes = PSA_KEY_ATTRIBUTES_INIT;
    psa_set_key_type(&attributes, PSA_KEY_TYPE_HMAC);
    psa_set_key_usage_flags(&attributes, PSA_KEY_USAGE_SIGN_MESSAGE | PSA_KEY_USAGE_VERIFY_MESSAGE);
    psa_set_key_algorithm(&attributes, MAC_ALG);
    return psa_import_key(&attributes, com_key, TAG_SIZE, &key) == PSA_SUCCESS;
}

static uint64_t now_ms(void)
{
    return (uint64_t)esp_timer_get_time() / 1000u;
}

// Keep reaping expired leases while a host is absent or sends a partial frame.
static bool read_exact(uint8_t *out, size_t count, uint64_t deadline)
{
    while (count) {
        uint64_t now = now_ms();
        com_reap(now);
        if (now >= deadline)
            return false;
        int n = usb_serial_jtag_read_bytes(out, count, pdMS_TO_TICKS(20));
        if (n < 0 || now_ms() >= deadline)
            return false;
        count -= n;
        out += n;
    }
    return true;
}

static bool exchange(void)
{
    if (!read_exact(request, 1, now_ms() + 300000))
        return false;
    uint64_t deadline = now_ms() + 1000;
    if (!read_exact(request + 1, TB_HEADER_SIZE - 1, deadline))
        return false;
    uint32_t size = tb_u32(request + 12);
    if (size > TB_DAP_PACKET || !read_exact(request + TB_HEADER_SIZE, size + TAG_SIZE, deadline))
        return false;
    size_t length = TB_HEADER_SIZE + size;
    struct tb_frame frame;
    if (psa_mac_verify(key, MAC_ALG, request, length, request + length, TAG_SIZE) != PSA_SUCCESS ||
        tb_decode(request, length, &frame) != TB_OK)
        return false;
    length = com_reply(&frame, response, now_ms());
    size_t tag_size;
    if (!length || length > sizeof response - TAG_SIZE ||
        psa_mac_compute(key, MAC_ALG, response, length, response + length, TAG_SIZE, &tag_size) != PSA_SUCCESS ||
        tag_size != TAG_SIZE)
        return false;
    size_t total = length + tag_size;
    return usb_serial_jtag_write_bytes(response, total, pdMS_TO_TICKS(250)) == (int)total &&
           usb_serial_jtag_wait_tx_done(pdMS_TO_TICKS(250)) == ESP_OK &&
           !(frame.op == TB_REBOOT && response[6] == TB_OK);
}

void app_main(void)
{
    usb_serial_jtag_driver_config_t cfg = {.tx_buffer_size = 4096, .rx_buffer_size = 2048};
    com_release();
    if (init_key() && usb_serial_jtag_driver_install(&cfg) == ESP_OK) {
        while (exchange()) {
        }
        com_release();
        usb_serial_jtag_driver_uninstall();
    }
    tb_ram_return_to_flash();
}
