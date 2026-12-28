#include "rpc.h"
#include "device_config.h"
#include "probe_dap.h"
#include "probe_io.h"
#include "esp_mac.h"
#include "esp_random.h"
#include <inttypes.h>
#include <stdio.h>
#include <string.h>

static struct tb_lease lease;
static uint32_t next_request;

void com_release(void)
{
    tb_io_release();
    tb_dap_reset();
    lease = (struct tb_lease){0};
}

void com_reap(uint64_t now)
{
    if (lease.id && now >= lease.deadline)
        com_release();
}

static size_t info(uint8_t *out)
{
    uint8_t mac[6];
    if (esp_read_mac(mac, ESP_MAC_WIFI_STA) != ESP_OK)
        return 0;
    int n = snprintf((char *)out, TB_DAP_PACKET,
                     "{\"id\":\"c5-%02x%02x%02x%02x%02x%02x\",\"board\":\"%s\","
                     "\"transport\":\"usb-serial-jtag\",\"protocol\":1,\"dapPacket\":%u,"
                     "\"leaseActive\":%s,\"allowedPins\":%" PRIu32 "}",
                     mac[0], mac[1], mac[2], mac[3], mac[4], mac[5], TB_BOARD_ID, TB_DAP_PACKET,
                     lease.id ? "true" : "false", tb_allowed_pins());
    return n > 0 && (size_t)n < TB_DAP_PACKET ? (size_t)n : 0;
}

static size_t config(uint8_t *out)
{
    size_t size = 0;
    for (unsigned protocol = TB_SWD; protocol < TB_PROTOCOL_COUNT; protocol++) {
        struct tb_pins pins;
        if (tb_io_get_config(protocol, &pins) != TB_OK)
            return 0;
        uint8_t *record = out + size;
        record[0] = (uint8_t)protocol;
        record[1] = pins.count;
        tb_put16(record + 2, 0);
        tb_put32(record + 4, pins.hz);
        memcpy(record + 8, pins.pin, 4);
        size += 12;
    }
    return size;
}

static enum tb_status dispatch(const struct tb_frame *f, uint8_t *out, size_t *size, uint64_t now)
{
    if (f->lease) {
        if (!tb_owned(&lease, now, f->lease))
            return TB_LEASE;
        if (f->request != next_request)
            return TB_CONFLICT;
        next_request++;
    }
    if (f->op == TB_INFO || f->op == TB_CONFIG) {
        if (f->size)
            return TB_INVALID;
        *size = f->op == TB_INFO ? info(out) : config(out);
        return *size ? TB_OK : TB_IO;
    }
    if (f->op == TB_ACQUIRE) {
        if (f->size != 4 || f->lease)
            return TB_INVALID;
        uint64_t id;
        esp_fill_random(&id, sizeof id);
        uint32_t ttl = tb_u32(f->data);
        enum tb_status status = tb_acquire(&lease, now, id, ttl);
        if (status == TB_OK) {
            next_request = f->request + 1u;
            tb_put64(out, lease.id);
            tb_put32(out + 8, ttl);
            *size = 12;
        }
        return status;
    }
    if (!f->lease)
        return TB_LEASE;
    switch (f->op) {
    case TB_RENEW:
        return f->size == 4 ? tb_renew(&lease, now, f->lease, tb_u32(f->data)) : TB_INVALID;
    case TB_RELEASE:
    case TB_REBOOT:
        if (f->size)
            return TB_INVALID;
        com_release();
        return TB_OK;
    case TB_PINS: {
        struct tb_pins pins;
        if (tb_pins_decode(f->data, f->size, &pins) != TB_OK)
            return TB_INVALID;
        if (pins.protocol != TB_SWD ||
            (pins.count && (pins.count != 2 || pins.pin[0] != COM_SWCLK || pins.pin[1] != COM_SWDIO)))
            return TB_CONFLICT;
        enum tb_status status = tb_io_configure(&pins);
        if (status == TB_OK)
            tb_dap_configure(pins.hz);
        return status;
    }
    case TB_DAP:
        return tb_dap_execute(f->data, f->size, out, size);
    default:
        return TB_UNSUPPORTED;
    }
}

size_t com_reply(const struct tb_frame *request, uint8_t *response, uint64_t now)
{
    com_reap(now);
    size_t size = 0;
    enum tb_status status = dispatch(request, response + TB_HEADER_SIZE, &size, now);
    return tb_encode(response, request, status, status == TB_OK ? size : 0);
}
