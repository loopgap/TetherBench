#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#ifdef TB_LINK_USE_ESP_ROM_CRC32
#include "esp_rom_crc.h"
#endif

#define TB_LINK_FRAME_BYTES 1024u
#define TB_LINK_DATA_MAX 1000u
#define TB_LINK_MESSAGE_MAX 4120u
#define TB_LINK_RESPONSE_FLAG 0x8000u
#define TB_LINK_RPC_TIMEOUT_MS 5000u
#define TB_LINK_BRIDGE_TIMEOUT_MS 6000u

enum tb_link_op {
    TB_LINK_PING = 1,
    TB_LINK_LOCAL_WRITE = 2,
    TB_LINK_PEER_WRITE = 3,
    TB_LINK_READ = 4,
    TB_LINK_CANCEL = 5,
};

enum tb_link_status {
    TB_LINK_OK,
    TB_LINK_INVALID,
    TB_LINK_BUSY,
    TB_LINK_OFFLINE,
    TB_LINK_TIMEOUT,
    TB_LINK_UNAUTHORIZED,
    TB_LINK_SEQUENCE,
    TB_LINK_IO,
};

struct tb_link_frame {
    uint8_t op;
    uint16_t flags;
    uint32_t sequence;
    uint16_t total;
    uint16_t offset;
    uint16_t length;
    uint8_t data[TB_LINK_DATA_MAX];
};

static inline uint16_t tb_link_get16(const uint8_t *p)
{
    return (uint16_t)p[0] | ((uint16_t)p[1] << 8);
}

static inline uint32_t tb_link_get32(const uint8_t *p)
{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static inline void tb_link_put16(uint8_t *p, uint16_t value)
{
    p[0] = (uint8_t)value;
    p[1] = (uint8_t)(value >> 8);
}

static inline void tb_link_put32(uint8_t *p, uint32_t value)
{
    p[0] = (uint8_t)value;
    p[1] = (uint8_t)(value >> 8);
    p[2] = (uint8_t)(value >> 16);
    p[3] = (uint8_t)(value >> 24);
}

static inline uint32_t tb_link_crc32(const uint8_t *data, size_t size)
{
#ifdef TB_LINK_USE_ESP_ROM_CRC32
    return esp_rom_crc32_le(0, data, size);
#else
    uint32_t crc = 0xffffffffu;
    for (size_t i = 0; i < size; ++i) {
        crc ^= data[i];
        for (unsigned bit = 0; bit < 8; ++bit)
            crc = (crc >> 1) ^ (0xedb88320u & (uint32_t)-(int32_t)(crc & 1u));
    }
    return crc ^ 0xffffffffu;
#endif
}

static inline bool tb_link_frame_valid(const struct tb_link_frame *frame)
{
    if (!frame || frame->op < TB_LINK_PING || frame->op > TB_LINK_CANCEL || !frame->sequence ||
        frame->length > TB_LINK_DATA_MAX || frame->total > TB_LINK_MESSAGE_MAX || (frame->flags & 0x7f00u))
        return false;
    bool read_request = frame->op == TB_LINK_READ && frame->flags == 0 && !frame->total && !frame->length &&
                        frame->offset <= TB_LINK_MESSAGE_MAX;
    if ((!read_request && frame->offset > frame->total) ||
        frame->length > frame->total - (frame->offset <= frame->total ? frame->offset : frame->total))
        return false;
    if (frame->flags & TB_LINK_RESPONSE_FLAG)
        return (frame->flags & 0xffu) <= TB_LINK_IO;
    return frame->flags == 0;
}

static inline bool tb_link_encode(const struct tb_link_frame *frame, uint8_t wire[TB_LINK_FRAME_BYTES])
{
    if (!wire || !tb_link_frame_valid(frame))
        return false;
    memset(wire, 0, TB_LINK_FRAME_BYTES);
    memcpy(wire, "TBLK", 4);
    wire[4] = 1;
    wire[5] = frame->op;
    tb_link_put16(wire + 6, frame->flags);
    tb_link_put32(wire + 8, frame->sequence);
    tb_link_put16(wire + 12, frame->total);
    tb_link_put16(wire + 14, frame->offset);
    tb_link_put16(wire + 16, frame->length);
    memcpy(wire + 20, frame->data, frame->length);
    tb_link_put32(wire + 1020, tb_link_crc32(wire, 1020));
    return true;
}

static inline bool tb_link_decode(const uint8_t wire[TB_LINK_FRAME_BYTES], struct tb_link_frame *frame)
{
    if (!wire || !frame || memcmp(wire, "TBLK", 4) || wire[4] != 1 || tb_link_get16(wire + 18) ||
        tb_link_get32(wire + 1020) != tb_link_crc32(wire, 1020))
        return false;
    struct tb_link_frame decoded = {
        .op = wire[5],
        .flags = tb_link_get16(wire + 6),
        .sequence = tb_link_get32(wire + 8),
        .total = tb_link_get16(wire + 12),
        .offset = tb_link_get16(wire + 14),
        .length = tb_link_get16(wire + 16),
    };
    if (!tb_link_frame_valid(&decoded))
        return false;
    for (size_t i = decoded.length; i < TB_LINK_DATA_MAX; ++i)
        if (wire[20 + i])
            return false;
    memcpy(decoded.data, wire + 20, decoded.length);
    *frame = decoded;
    return true;
}
