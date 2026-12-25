#pragma once

#include "tb_link.h"

#define TB_C5_DAP_PACKET 1024u

/* C5 DAP_Info payload bytes, including any terminating NUL. */
static inline size_t tb_dap_info_size(uint8_t selector)
{
    switch (selector) {
    case 0x01: return 12; /* vendor */
    case 0x02: return 22; /* product */
    case 0x04: return 6;  /* protocol version */
    case 0xf0: return 2;  /* capabilities */
    case 0xf1: return 4;  /* timestamp clock */
    case 0xfe: return 1;  /* packet count */
    case 0xff: return 2;  /* packet size */
    default: return 0;
    }
}

/* Parse one command. ExecuteCommands is only valid at the packet boundary. */
static inline bool tb_dap_command(const uint8_t *p, size_t n, size_t *used, size_t *out, uint32_t max_hz)
{
    if (!p || !n)
        return false;
    size_t need = 0, response = 2;
    switch (p[0]) {
    case 0x00:
        need = 2;
        response = 258;
        break;
    case 0x01:
        need = 3;
        break;
    case 0x02:
        need = 2;
        if (n >= 2 && p[1] > 1)
            return false;
        break;
    case 0x03:
        need = 1;
        break;
    case 0x04:
        need = 6;
        if (n >= 6 && p[1] > 32)
            return false;
        break;
    case 0x05: {
        if (n < 3 || p[1] != 0)
            return false;
        need = 3;
        response = 3;
        for (unsigned i = 0; i < p[2]; i++) {
            if (need >= n)
                return false;
            uint8_t r = p[need++];
            if (r & 0x40 || ((r & 0x10) && !(r & 0x02)) || ((r & 0x20) && (r & 0x02)))
                return false;
            if (!(r & 2) || (r & 0x10))
                need += 4;
            if ((r & 2) && !(r & 0x10))
                response += 4;
            if (r & 0x80)
                response += 4;
            if (need > n)
                return false;
        }
        break;
    }
    case 0x06: {
        if (n < 5 || p[1] != 0 || (p[4] & 0xf0))
            return false;
        size_t count = tb_link_get16(p + 2);
        if (!count || count > 255)
            return false;
        need = 5;
        response = 4;
        if (p[4] & 2)
            response += count * 4;
        else
            need += count * 4;
        break;
    }
    case 0x08:
        need = 6;
        break;
    case 0x09:
        need = 3;
        if (n >= 3 && tb_link_get16(p + 1) > 10000)
            return false;
        break;
    case 0x0a:
        need = 1;
        response = 3;
        break;
    case 0x10:
        need = 7;
        if (n >= 7 && ((p[2] & ~0x83u) || tb_link_get32(p + 3) > 10000))
            return false;
        break;
    case 0x11:
        need = 5;
        if (n >= 5 && (tb_link_get32(p + 1) < 1000 || tb_link_get32(p + 1) > max_hz))
            return false;
        break;
    case 0x12:
        if (n < 2)
            return false;
        need = 2 + ((p[1] ? p[1] : 256) + 7u) / 8;
        break;
    case 0x13:
        need = 2;
        if (n >= 2 && p[1] & 0xf8)
            return false;
        break;
    case 0x1d:
        if (n < 2 || !p[1] || p[1] > 64)
            return false;
        need = 2;
        for (unsigned i = 0; i < p[1]; i++) {
            if (need >= n)
                return false;
            uint8_t info = p[need++];
            if (info & 0x40)
                return false;
            size_t bytes = ((info & 63) ? (info & 63) : 64) + 7u;
            bytes /= 8;
            if (info & 0x80)
                response += bytes;
            else
                need += bytes;
            if (need > n)
                return false;
        }
        break;
    default:
        return false;
    }
    if (need > n || response > TB_C5_DAP_PACKET)
        return false;
    *used = need;
    *out = response;
    return true;
}

/* Return the consumed prefix. USB may append zero padding, C5 RPC requires an exact match. */
static inline size_t tb_dap_request_size(const uint8_t *p, size_t n, uint32_t max_hz, size_t packet_limit)
{
    if (!p || !n || n > packet_limit || n > TB_C5_DAP_PACKET)
        return 0;
    bool batch = p[0] == 0x7f;
    if (batch && (n < 2 || !p[1] || p[1] > 16))
        return 0;
    unsigned count = batch ? p[1] : 1;
    size_t pos = batch ? 2 : 0;
    size_t c5_budget = pos, reply = pos;
    for (unsigned i = 0; i < count; ++i) {
        size_t used, out;
        if (!tb_dap_command(p + pos, n - pos, &used, &out, max_hz))
            return 0;
        /* C5 reserves 258 bytes per Info. The narrower USB endpoint carries the actual payload. */
        c5_budget += out;
        reply += p[pos] == 0 ? 2 + tb_dap_info_size(p[pos + 1]) : out;
        if (c5_budget > TB_C5_DAP_PACKET || reply > packet_limit)
            return 0;
        pos += used;
    }
    return pos;
}
