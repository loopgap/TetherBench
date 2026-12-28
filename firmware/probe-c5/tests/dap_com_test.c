#include "rpc.h"
#include "probe_dap.h"
#include "probe_io.h"
#include "probe_io_dap.h"
#include "driver/gpio.h"
#include "esp_mac.h"
#include "esp_random.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

static uint32_t driven, clock_hz, dap_calls;
static uint8_t response[TB_HEADER_SIZE + TB_DAP_PACKET];
static uint8_t *const body = response + TB_HEADER_SIZE;

esp_err_t esp_read_mac(uint8_t mac[6], int type)
{
    assert(type == ESP_MAC_WIFI_STA);
    memcpy(mac, (uint8_t[]){1, 0x23, 0x45, 0x67, 0x89, 0xab}, 6);
    return ESP_OK;
}

void esp_fill_random(void *buffer, size_t size)
{
    assert(size == sizeof(uint64_t));
    memset(buffer, 0xab, size);
}

esp_err_t gpio_reset_pin(gpio_num_t pin)
{
    assert(pin == 8 || pin == 9);
    return ESP_OK;
}
esp_err_t gpio_set_direction(gpio_num_t pin, gpio_mode_t mode)
{
    assert(pin == 8 || pin == 9);
    if (mode == GPIO_MODE_INPUT)
        driven &= ~(1u << pin);
    else
        driven |= 1u << pin;
    return ESP_OK;
}
esp_err_t gpio_set_pull_mode(gpio_num_t pin, gpio_pull_mode_t mode)
{
    assert((pin == 8 || pin == 9) && mode == GPIO_FLOATING);
    return ESP_OK;
}
esp_err_t gpio_set_level(gpio_num_t pin, unsigned level)
{
    assert((pin == 8 || pin == 9) && level == 1);
    return ESP_OK;
}
esp_err_t gpio_set_drive_capability(gpio_num_t pin, gpio_drive_cap_t capability)
{
    assert((pin == 8 || pin == 9) && capability == GPIO_DRIVE_CAP_2);
    return ESP_OK;
}

void tb_dap_reset(void)
{
    clock_hz = 0;
}
void tb_dap_configure(uint32_t hz)
{
    clock_hz = hz;
}
enum tb_status tb_dap_execute(const uint8_t *input, size_t size, uint8_t *output, size_t *length)
{
    assert(size == 2 && input[0] == 2 && input[1] == 1 && clock_hz == 1000000);
    dap_calls++;
    tb_swd_on();
    memcpy(output, input, size);
    *length = size;
    return TB_OK;
}

static size_t check(uint64_t now, uint32_t seq, uint64_t lease, uint8_t op, const uint8_t *data, size_t size,
                    enum tb_status expected)
{
    struct tb_frame request = {.op = op, .request = seq, .lease = lease, .data = data, .size = size};
    size_t length = com_reply(&request, response, now);
    assert(length >= TB_HEADER_SIZE && length <= sizeof response);
    assert(!memcmp(response, "TBC5\x01", 5) && response[5] == op && tb_u16(response + 6) == (0x8000u | expected));
    assert(tb_u32(response + 8) == seq && tb_u64(response + 16) == lease);
    assert(tb_u32(response + 12) == length - TB_HEADER_SIZE && (expected == TB_OK || length == TB_HEADER_SIZE));
    return length - TB_HEADER_SIZE;
}

int main(void)
{
    uint8_t ttl[4], pins[12] = {TB_SWD, 2, 0, 0, 0, 0, 0, 0, 8, 9, 0xff, 0xff};
    const uint8_t connect[] = {2, 1};
    com_release();
    check(0, 1, 0, TB_INFO, NULL, 0, TB_OK);
    assert(strstr((char *)body, "c5-0123456789ab") && strstr((char *)body, "\"allowedPins\":768"));
    assert(check(0, 2, 0, TB_CONFIG, NULL, 0, TB_OK) == 48);
    uint8_t empty[48];
    memcpy(empty, body, sizeof empty);
    check(0, 3, 0, TB_DAP, connect, 2, TB_LEASE);
    tb_put32(ttl, 4999);
    check(0, 4, 0, TB_ACQUIRE, ttl, 4, TB_INVALID);
    tb_put32(ttl, 10000);
    assert(check(0, 5, 0, TB_ACQUIRE, ttl, 4, TB_OK) == 12);
    uint64_t owner = tb_u64(body);
    assert(owner && tb_u32(body + 8) == 10000);
    check(1, 50, 0, TB_ACQUIRE, ttl, 4, TB_BUSY);
    check(1, 6, owner ^ 1, TB_DAP, connect, 2, TB_LEASE);
    check(1, 6, owner, TB_BUS, NULL, 0, TB_UNSUPPORTED);
    check(1, 7, owner, TB_REBOOT, ttl, 4, TB_INVALID);
    tb_put32(pins + 4, 1000000);
    check(1, 8, owner, TB_PINS, pins, 12, TB_CONFLICT);
    assert(!clock_hz && !driven);
    pins[8] = 9;
    pins[9] = 8;
    check(1, 9, owner, TB_PINS, pins, 12, TB_OK);
    assert(!driven && check(1, 10, owner, TB_CONFIG, NULL, 0, TB_OK) == 48);
    assert(!memcmp(body, pins, 12) && !memcmp(body + 12, empty + 12, 36));
    assert(check(1, 11, owner, TB_DAP, connect, 2, TB_OK) == 2 && !memcmp(body, connect, 2));
    check(1, 11, owner, TB_DAP, connect, 2, TB_CONFLICT);
    check(1, 13, owner, TB_DAP, connect, 2, TB_CONFLICT);
    assert(dap_calls == 1 && driven == 0x300);
    check(5000, 12, owner, TB_RENEW, ttl, 4, TB_OK);
    com_reap(14999);
    assert(driven == 0x300);
    com_reap(15000);
    assert(!driven && !clock_hz);
    check(15000, 13, owner, TB_DAP, connect, 2, TB_LEASE);
    assert(dap_calls == 1 && check(15000, 14, 0, TB_CONFIG, NULL, 0, TB_OK) == 48);
    assert(!memcmp(body, empty, 48));
    check(15001, UINT32_MAX, 0, TB_ACQUIRE, ttl, 4, TB_OK);
    owner = tb_u64(body);
    check(15002, 0, owner, TB_PINS, pins, 12, TB_OK);
    check(15003, 1, owner, TB_DAP, connect, 2, TB_OK);
    assert(dap_calls == 2 && driven == 0x300);
    check(15004, 2, owner, TB_RELEASE, NULL, 0, TB_OK);
    assert(!driven && !clock_hz);
    check(15005, 3, owner, TB_DAP, connect, 2, TB_LEASE);
    check(15006, 4, 0, TB_REBOOT, NULL, 0, TB_LEASE);
    check(15007, 5, 0, TB_ACQUIRE, ttl, 4, TB_OK);
    owner = tb_u64(body);
    check(15008, 6, owner, TB_REBOOT, NULL, 0, TB_OK);
    check(15009, 7, owner, TB_CONFIG, NULL, 0, TB_LEASE);
    puts("COM RPC ownership, sequence, SWD pin order and expiry passed");
    return 0;
}
