#include "native_rpc.h"
#include "tb_dap_packet.h"

enum { C5_HEADER = 24, C5_INVALID = 1, C5_STATE = 8, C5_TIMEOUT = 10 };
_Static_assert(C5_HEADER + TB_NATIVE_PACKET <= TB_LINK_DATA_MAX, "Native DAP must fit one TBLK fragment");

static bool valid_request(uint8_t op, const uint8_t *input, size_t size)
{
    if (op == C5_RELEASE) return size == 0;
    if (!input) return false;
    if (op == C5_RENEW) {
        if (size != 4) return false;
        uint32_t ttl = tb_link_get32(input);
        return ttl >= 5000 && ttl <= 60000;
    }
    return op == C5_DAP && size && tb_dap_request_size(input, size, 4000000, TB_NATIVE_PACKET) == size;
}

/* DAP.c returns timestamps for actual reads/writes, not mask or match operations. */
static size_t transfer_reply_size(const uint8_t *request, const uint8_t *reply, bool *pending)
{
    enum { AP = 1, READ = 2, MATCH = 0x10, MASK = 0x20, TIMESTAMP = 0x80 };
    unsigned count = request[2], done = reply[1], status = reply[2];
    /* SW_DP.c forwards the raw three ACK bits, or 8 for parity failure. */
    if (done > count || (status & ~0x10u) > 8 || (status == 1 && (!done || done != count))) return 0;
    const uint8_t *next = request + 3;
    size_t length = 3;
    uint8_t last = 0;
    for (unsigned i = 0; i < done; ++i) {
        last = *next++;
        if (!(last & READ) || (last & MATCH)) next += 4;
        if (last & (MATCH | MASK)) continue;
        if (last & READ) length += 4;
        if (last & TIMESTAMP) length += 4;
    }
    if (status == 1) return length;
    if (status & 0x10) return done < count && (*next & MATCH) ? length : 0;
    /* A failed RDBUFF can leave the last posted AP read counted but without a data word. */
    if ((last & (AP | READ | MATCH)) == (AP | READ)) {
        if (done == count || (*next & (AP | READ | MATCH)) == (AP | READ)) return length - 4;
        *pending = true;  /* Failure draining the AP read or executing the following request. */
    } else if (done == count && (last & READ)) {
        return 0;
    }
    return length;
}

/* At most 16 commands. Resolve any pending AP word against the complete suffix
 * before adapting packet geometry, so no failed parse modifies a later candidate. */
static bool adapt_commands(const uint8_t *input, size_t bytes, uint8_t *reply, size_t size, unsigned count)
{
    if (!count) return !bytes && !size;
    size_t used, need;
    if (size < 2 || !tb_dap_command(input, bytes, &used, &need, 4000000) || reply[0] != input[0]) return false;
    switch (input[0]) {
    case 0: /* Info */
        need = 2u + reply[1];
        if (need > size || reply[1] != tb_dap_info_size(input[1])) return false;
        if (input[1] < 0x80 && reply[1] && reply[need - 1]) return false;
        if (input[1] == 0xfe && !reply[2]) return false;
        if (input[1] == 0xff && tb_link_get16(reply + 2) != TB_C5_DAP_PACKET) return false;
        break;
    case 1: /* HostStatus */
    case 8: /* WriteABORT with the port disabled */
        if (reply[1] != 0 && reply[1] != 0xff) return false;
        break;
    case 2: /* Connect: disabled or SWD */
        if (reply[1] > 1) return false;
        break;
    case 5: {
        if (size < 3) return false;
        bool pending = false;
        need = transfer_reply_size(input, reply, &pending);
        if (!need) return false;
        if (pending && size >= need - 4 &&
            adapt_commands(input + used, bytes - used, reply + need - 4, size - (need - 4), count - 1)) return true;
        break;
    }
    case 6: {
        if (size < 4) return false;
        unsigned done = tb_link_get16(reply + 1), requested = tb_link_get16(input + 2);
        bool read = (input[4] & 2) != 0;
        if (done > requested || reply[3] > 8 || (reply[3] == 1 && done != requested) ||
            (read && done == requested && reply[3] != 1)) return false;
        need = 4 + (read ? 4 * done : 0);
        break;
    }
    case 0x0a: /* C5 ResetTarget stub */
        if (size < 3 || reply[1] || reply[2]) return false;
        break;
    case 0x10: /* SWJ_Pins: nTRST high, TDI/TDO low */
        if ((reply[1] & ~0x83u) != 0x20) return false;
        break;
    default: /* Remaining commands have a fixed DAP_OK and request-sized data. */
        if (reply[1]) return false;
    }
    if (need > size || !adapt_commands(input + used, bytes - used, reply + need, size - need, count - 1))
        return false;
    if (input[0] == 0 && input[1] == 0xfe) reply[2] = 1;
    if (input[0] == 0 && input[1] == 0xff) tb_link_put16(reply + 2, TB_NATIVE_PACKET);
    return true;
}

static bool matched(tb_native_exchange exchange, const struct tb_link_frame *request,
                    struct tb_link_frame *response)
{
    return exchange(request, response) && response->sequence == request->sequence &&
           response->op == request->op && tb_link_frame_valid(response);
}

enum tb_native_result tb_native_rpc(tb_native_exchange exchange, uint32_t sequence, uint64_t lease,
                                    uint8_t op, const uint8_t *input, size_t size,
                                    uint8_t *output, size_t *length)
{
    if (length) *length = 0;
    if (!exchange || !sequence || !lease || !valid_request(op, input, size) ||
        (op == C5_DAP && (!output || !length)))
        return TB_NATIVE_REJECTED;

    /* Single worker, fixed storage outside its 4 KiB stack. */
    static struct tb_link_frame request, response;
    request.op = TB_LINK_PEER_WRITE;
    request.sequence = sequence;
    request.total = request.length = (uint16_t)(C5_HEADER + size);
    memcpy(request.data, "TBC5", 4);
    request.data[4] = 1;
    request.data[5] = op;
    tb_link_put16(request.data + 6, 0);
    tb_link_put32(request.data + 8, sequence);
    tb_link_put32(request.data + 12, (uint32_t)size);
    tb_link_put32(request.data + 16, (uint32_t)lease);
    tb_link_put32(request.data + 20, (uint32_t)(lease >> 32));
    if (size) memcpy(request.data + C5_HEADER, input, size);

    if (!matched(exchange, &request, &response) || response.length || response.offset != response.total)
        return TB_NATIVE_UNKNOWN;
    if (response.flags == (TB_LINK_RESPONSE_FLAG | TB_LINK_OFFLINE) &&
        (response.total == 0 || response.total == request.total))
        return TB_NATIVE_REJECTED;
    if (response.flags != TB_LINK_RESPONSE_FLAG || response.total != request.total)
        return TB_NATIVE_UNKNOWN;

    request.op = TB_LINK_READ;
    request.total = request.length = 0;
    if (!matched(exchange, &request, &response) || response.flags != TB_LINK_RESPONSE_FLAG ||
        response.offset || response.total != response.length || response.length < C5_HEADER ||
        response.length > C5_HEADER + TB_NATIVE_PACKET)
        return TB_NATIVE_UNKNOWN;

    uint8_t *rpc = response.data;
    uint16_t flags = tb_link_get16(rpc + 6);
    size_t bytes = response.length - C5_HEADER;
    if (memcmp(rpc, request.data, 6) || flags < 0x8000 || flags > 0x8000 + C5_TIMEOUT ||
        tb_link_get32(rpc + 8) != sequence || tb_link_get32(rpc + 12) != bytes ||
        memcmp(rpc + 16, request.data + 16, 8))
        return TB_NATIVE_UNKNOWN;
    uint8_t status = (uint8_t)flags;
    if (status || op != C5_DAP) {
        if (bytes) return TB_NATIVE_UNKNOWN;
    } else {
        size_t prefix = input[0] == 0x7f ? 2 : 0;
        if (bytes < prefix || memcmp(input, rpc + C5_HEADER, prefix) ||
            !adapt_commands(input + prefix, size - prefix, rpc + C5_HEADER + prefix, bytes - prefix,
                            prefix ? input[1] : 1)) return TB_NATIVE_UNKNOWN;
        /* Keep the reply private until CANCEL confirms the AP cache is free. */
        memcpy(request.data, rpc + C5_HEADER, bytes);
    }

    request.op = TB_LINK_CANCEL;
    if (!matched(exchange, &request, &response) || response.flags != TB_LINK_RESPONSE_FLAG ||
        response.total || response.offset || response.length || status == C5_TIMEOUT)
        return TB_NATIVE_UNKNOWN;
    /* C5 checks the configured SWD clock and pin map before executing any DAP command. */
    if (op == C5_DAP && (status == C5_INVALID || status == C5_STATE)) return TB_NATIVE_DAP_DENIED;
    if (status) return TB_NATIVE_REJECTED;
    if (bytes) {
        memcpy(output, request.data, bytes);
        *length = bytes;
    }
    return TB_NATIVE_OK;
}
