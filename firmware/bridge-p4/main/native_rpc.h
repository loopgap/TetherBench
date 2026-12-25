#pragma once

#include "tb_link.h"

#define TB_NATIVE_PACKET 512u

enum tb_native_op { C5_RENEW = 3, C5_RELEASE = 4, C5_DAP = 16 };
enum tb_native_result { TB_NATIVE_OK, TB_NATIVE_REJECTED, TB_NATIVE_UNKNOWN, TB_NATIVE_DAP_DENIED };
typedef bool (*tb_native_exchange)(const struct tb_link_frame *request, struct tb_link_frame *response);

/* Only the P4 link worker may call this function. All three exchanges share its deadline.
 * DAP requires a TB_NATIVE_PACKET-byte output and length. RENEW and RELEASE may pass NULL. */
enum tb_native_result tb_native_rpc(tb_native_exchange exchange, uint32_t sequence, uint64_t lease,
                                    uint8_t op, const uint8_t *input, size_t size,
                                    uint8_t *output, size_t *length);
