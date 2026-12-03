#include "DAP_config.h"
#include "DAP.h"
#include <assert.h>
#include <string.h>

/* Host-only SWD target model; no GPIO or attached MCU is accessed. */
static struct
{
    bool clock_high, output_enabled, active, read, write_phase;
    uint8_t swdio, request;
    unsigned request_bits, response_bits, write_bits;
    uint8_t ack, override_ack, write_parity;
    unsigned override_count;
    uint32_t response_data, write_data;
    uint32_t csw, tar, rdbuff, ctrl_stat, select;
    uint32_t memory[SWD_MEMORY_WORDS];
} swd;

static bool memory_index(uint32_t address, size_t *index)
{
    if (address < SWD_MEMORY_BASE || address - SWD_MEMORY_BASE >= SWD_MEMORY_WORDS * 4 ||
        ((address - SWD_MEMORY_BASE) & 3))
        return false;
    *index = (address - SWD_MEMORY_BASE) / 4;
    return true;
}

uint32_t tb_dap_model_memory_read(uint32_t address)
{
    size_t index;
    assert(memory_index(address, &index));
    return swd.memory[index];
}

static bool ap_read(uint8_t address, uint32_t *value)
{
    switch (address) {
    case 0x00:
        *value = swd.csw;
        return true;
    case 0x04:
        *value = swd.tar;
        return true;
    case 0x0c: {
        size_t index;
        if (!memory_index(swd.tar, &index))
            return false;
        *value = swd.memory[index];
        if (((swd.csw >> 4) & 3u) == 1u)
            swd.tar += 4;
        return true;
    }
    default:
        return false;
    }
}

static void ap_write(uint8_t address, uint32_t value)
{
    switch (address) {
    case 0x00:
        swd.csw = value;
        break;
    case 0x04:
        swd.tar = value;
        break;
    case 0x0c: {
        size_t index;
        if (memory_index(swd.tar, &index))
            swd.memory[index] = value;
        if (((swd.csw >> 4) & 3u) == 1u)
            swd.tar += 4;
        break;
    }
    default:
        break;
    }
}

static void decode_request(void)
{
    uint8_t request = swd.request;
    uint8_t address = (uint8_t)(((request >> 3) & 3u) << 2);
    bool ap = (request & 2u) != 0;
    bool read = (request & 4u) != 0;
    unsigned parity = 0;
    for (unsigned bit = 1; bit <= 4; bit++)
        parity += (request >> bit) & 1u;

    swd.active = true;
    swd.read = read;
    swd.response_bits = 0;
    swd.write_bits = 0;
    swd.ack =
        (request & 1u) && !(request & 0x40u) && (request & 0x80u) && (((request >> 5) & 1u) == (parity & 1u)) ? 1u : 4u;
    if (swd.ack == 1u && swd.override_count) {
        swd.ack = swd.override_ack;
        swd.override_count--;
    }
    swd.response_data = 0;
    if (swd.ack != 1u)
        return;
    if (ap) {
        if (read) {
            uint32_t value;
            if (!ap_read(address, &value)) {
                swd.ack = 4u;
                return;
            }
            swd.response_data = swd.rdbuff;
            swd.rdbuff = value;
        } else if (address != 0x00 && address != 0x04 && address != 0x0c) {
            swd.ack = 4u;
        } else if (address == 0x0c) {
            size_t index;
            if (!memory_index(swd.tar, &index))
                swd.ack = 4u;
        }
    } else if (read) {
        switch (address) {
        case 0x00:
            swd.response_data = 0x2ba01477u;
            break;
        case 0x04:
            swd.response_data = swd.ctrl_stat;
            break;
        case 0x08:
            swd.response_data = swd.select;
            break;
        case 0x0c:
            swd.response_data = swd.rdbuff;
            break;
        default:
            swd.ack = 4u;
            break;
        }
    } else if (address != 0x00 && address != 0x04 && address != 0x08) {
        swd.ack = 4u;
    }
}

void tb_dap_model_reset(void)
{
    memset(&swd, 0, sizeof swd);
    swd.output_enabled = true;
    swd.csw = 0x23000052u;
}

void tb_dap_model_set_ack(unsigned ack, unsigned count)
{
    assert(ack == 1u || ack == 2u || ack == 4u);
    swd.override_ack = (uint8_t)ack;
    swd.override_count = count;
}

uint32_t tb_gpio_read(unsigned role)
{
    if (role != 1 || swd.output_enabled || !swd.active)
        return 1;
    unsigned bit = swd.response_bits++;
    if (bit < 3)
        return (swd.ack >> bit) & 1u;
    if (swd.ack != 1u || !swd.read)
        return 1;
    if (bit < 35)
        return (swd.response_data >> (bit - 3)) & 1u;
    if (bit == 35) {
        uint32_t parity = swd.response_data;
        parity ^= parity >> 16;
        parity ^= parity >> 8;
        parity ^= parity >> 4;
        parity ^= parity >> 2;
        parity ^= parity >> 1;
        return parity & 1u;
    }
    return 1;
}

void tb_gpio_write(unsigned role, uint32_t value)
{
    if (role == 1) {
        swd.swdio = (uint8_t)(value & 1u);
        return;
    }
    if (role != 0)
        return;
    bool high = (value & 1u) != 0;
    if (high && !swd.clock_high && swd.output_enabled) {
        if (swd.write_phase) {
            if (swd.write_bits < 32)
                swd.write_data |= (uint32_t)swd.swdio << swd.write_bits;
            else
                swd.write_parity = swd.swdio;
            if (++swd.write_bits == 33) {
                uint32_t data = swd.write_data;
                unsigned parity = data;
                parity ^= parity >> 16;
                parity ^= parity >> 8;
                parity ^= parity >> 4;
                parity ^= parity >> 2;
                parity ^= parity >> 1;
                if ((parity & 1u) == swd.write_parity) {
                    uint8_t address = (uint8_t)(((swd.request >> 3) & 3u) << 2);
                    bool ap = (swd.request & 2u) != 0;
                    if (ap)
                        ap_write(address, data);
                    else if (address == 0x04)
                        swd.ctrl_stat = data;
                    else if (address == 0x08)
                        swd.select = data;
                }
                swd.active = false;
                swd.write_phase = false;
                swd.request_bits = 0;
                swd.request = 0;
            }
        } else if (!swd.active && swd.request_bits < 8) {
            swd.request |= (uint8_t)(swd.swdio << swd.request_bits);
            if (++swd.request_bits == 8)
                decode_request();
        }
    }
    swd.clock_high = high;
}

void tb_swd_direction(bool output)
{
    if (!output) {
        swd.output_enabled = false;
        return;
    }
    swd.output_enabled = true;
    if (swd.active && swd.ack == 1u && !swd.read) {
        swd.write_phase = true;
        swd.write_data = 0;
        swd.write_bits = 0;
        swd.write_parity = 0;
        return;
    }
    swd.active = false;
    swd.request_bits = 0;
    swd.request = 0;
    swd.response_bits = 0;
}

void tb_swd_on(void)
{
    swd.output_enabled = true;
    swd.active = false;
    swd.request_bits = 0;
    swd.request = 0;
}

void tb_swd_off(void)
{
    swd.output_enabled = false;
}
