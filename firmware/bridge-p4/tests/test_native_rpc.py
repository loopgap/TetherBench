import pathlib
import subprocess
import tempfile
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[1]


class NativeRpcTests(unittest.TestCase):
    def test_peer_rpc_and_failure_boundaries(self):
        source = r'''
#include "native_rpc.h"
#include <assert.h>

static const uint32_t sequence = 0xf0123456;
static const uint64_t lease = UINT64_C(0x8877665544332211);
static const uint8_t info[] = {0, 0xff};
static const uint8_t ttl[] = {0x60, 0xea, 0, 0};
static const uint8_t *dap_reply = (const uint8_t[]){0, 2, 0, 4};
static size_t dap_reply_size = 4;
static uint8_t output[TB_NATIVE_PACKET];
static size_t length;
static unsigned calls, fail_at;
static uint8_t opcode, c5_status;
static const uint8_t *payload;
static size_t payload_size;
enum fault {
    NONE, LOST, WRONG_SEQUENCE, WRONG_OP, WRONG_FLAGS, OFFLINE, AP_OFFLINE, BAD_OFFLINE,
    BAD_TOTAL, BAD_OFFSET, HAS_DATA, BAD_MAGIC, BAD_VERSION, BAD_RPC_OP, BAD_STATUS,
    BAD_ID, BAD_SIZE, BAD_LEASE, WRONG_COMMAND, BAD_INFO_LENGTH, BAD_PACKET_WIDTH,
    TOO_LARGE, UNEXPECTED_PAYLOAD, EMPTY_DAP
};
static enum fault fault;

static bool exchange(const struct tb_link_frame *request, struct tb_link_frame *response)
{
    ++calls;
    assert(calls <= 3 && request->op == TB_LINK_PEER_WRITE + calls - 1);
    assert(request->sequence == sequence && !request->flags && !request->offset);
    static uint8_t header[] = {'T','B','C','5', 1,0,0,0, 0x56,0x34,0x12,0xf0, 0,0,0,0,
                               0x11,0x22,0x33,0x44,0x55,0x66,0x77,0x88};
    *response = (struct tb_link_frame){.op = request->op, .sequence = sequence,
                                      .flags = TB_LINK_RESPONSE_FLAG};
    if (calls == 1) {
        header[5] = opcode;
        tb_link_put32(header + 12, payload_size);
        assert(request->length == 24 + payload_size && request->total == request->length);
        assert(!memcmp(header, request->data, 24));
        if (payload_size) assert(!memcmp(payload, request->data + 24, payload_size));
        response->offset = response->total = request->length;
    } else {
        assert(!request->total && !request->length);
    }
    uint8_t *data = response->data;
    if (calls == 2) {
        memcpy(data, header, 24);
        data[6] = c5_status;
        data[7] = 0x80;
        size_t bytes = 0;
        if (!c5_status && opcode == 16) {
            bytes = dap_reply_size;
            memcpy(data + 24, dap_reply, bytes);
        }
        tb_link_put32(data + 12, bytes);
        response->total = response->length = 24 + bytes;
    }
    if (calls != fail_at) return true;
    switch (fault) {
    case LOST: return false;
    case WRONG_SEQUENCE: response->sequence++; break;
    case WRONG_OP: response->op = TB_LINK_LOCAL_WRITE; break;
    case WRONG_FLAGS: response->flags = 0; break;
    case OFFLINE:
        response->total = response->offset = response->length = 0;
        response->flags |= TB_LINK_OFFLINE; break;
    case AP_OFFLINE: response->flags |= TB_LINK_OFFLINE; break;
    case BAD_OFFLINE: response->flags |= TB_LINK_OFFLINE; response->offset--; break;
    case BAD_TOTAL: response->total++; break;
    case BAD_OFFSET: response->offset ^= 1; break;
    case HAS_DATA: response->total++; response->length++; break;
    case BAD_MAGIC: data[0]++; break;
    case BAD_VERSION: data[4]++; break;
    case BAD_RPC_OP: data[5]++; break;
    case BAD_STATUS: data[7] |= 1; break;
    case BAD_ID: data[8]++; break;
    case BAD_SIZE: data[12]++; break;
    case BAD_LEASE: data[23]++; break;
    case WRONG_COMMAND: data[24]++; break;
    case BAD_INFO_LENGTH: data[25]++; break;
    case BAD_PACKET_WIDTH:
        data[25] = 1;
        data[12] = 3;
        response->total = response->length = 27; break;
    case TOO_LARGE:
        tb_link_put32(data + 12, 513);
        response->total = response->length = 537; break;
    case UNEXPECTED_PAYLOAD:
        data[12] = 1;
        response->total = response->length = 25; break;
    case EMPTY_DAP:
        data[12] = 0;
        response->total = response->length = 24; break;
    case NONE: break;
    }
    return true;
}

static void check(uint8_t op, const uint8_t *input, size_t size, uint8_t status,
                  enum fault error, unsigned expected_calls, enum tb_native_result expected)
{
    calls = 0;
    fault = error;
    fail_at = expected_calls;
    opcode = op;
    c5_status = status;
    payload = input;
    payload_size = size;
    length = 123;
    output[0] = 0xab;
    assert(tb_native_rpc(exchange, sequence, lease, op, input, size, output, &length) == expected);
    assert(calls == expected_calls);
    if (op != 16 || expected != TB_NATIVE_OK) assert(!length && output[0] == 0xab);
}

static void check_dap(const uint8_t *command, size_t command_size, const uint8_t *reply,
                      size_t reply_size, enum tb_native_result expected)
{
    dap_reply = reply;
    dap_reply_size = reply_size;
    check(16, command, command_size, 0, NONE, expected == TB_NATIVE_OK ? 3 : 2, expected);
    if (expected == TB_NATIVE_OK) assert(length == reply_size && !memcmp(output, reply, length));
}

static void transfer_replies(void)
{
    const uint8_t read[] = {5, 0, 1, 2}, posted[] = {5, 0, 1, 3};
    check_dap(read, sizeof read, (uint8_t[]){5,0,0}, 3, TB_NATIVE_OK);
    check_dap(read, sizeof read, (uint8_t[]){5,0,2}, 3, TB_NATIVE_OK);
    check_dap(read, sizeof read, (uint8_t[]){5,0,7}, 3, TB_NATIVE_OK);
    check_dap(read, sizeof read, (uint8_t[]){5,0,8}, 3, TB_NATIVE_OK);
    check_dap(read, sizeof read, (uint8_t[]){5,0,1}, 3, TB_NATIVE_UNKNOWN);
    check_dap(read, sizeof read, (uint8_t[]){5,0,0x11}, 3, TB_NATIVE_UNKNOWN);
    check_dap(read, sizeof read, (uint8_t[]){5,1,1}, 3, TB_NATIVE_UNKNOWN);
    check_dap(read, sizeof read, (uint8_t[]){5,2,4}, 3, TB_NATIVE_UNKNOWN);
    check_dap(posted, sizeof posted, (uint8_t[]){5,1,4}, 3, TB_NATIVE_OK);
    check_dap(posted, sizeof posted, (uint8_t[]){5,1,4,0,0,0,0}, 7, TB_NATIVE_UNKNOWN);
    const uint8_t timestamp[] = {5,0,1,0x82}, stamped[] = {5,1,1,1,2,3,4,0x77,0x14,0xa0,0x2b};
    check_dap(timestamp, sizeof timestamp, stamped, sizeof stamped, TB_NATIVE_OK);
    check_dap(timestamp, sizeof timestamp, stamped, 7, TB_NATIVE_UNKNOWN);
    const uint8_t match[] = {5,0,2,0xa0,1,0,0,0,0x92,1,0,0,0};
    check_dap(match, sizeof match, (uint8_t[]){5,2,1}, 3, TB_NATIVE_OK);
    check_dap(match, sizeof match, (uint8_t[]){5,1,0x11}, 3, TB_NATIVE_OK);
    const uint8_t followed[] = {0x7f,2,5,0,2,3,2,3};
    check_dap(followed, sizeof followed, (uint8_t[]){0x7f,2,5,1,2,3,0}, 7, TB_NATIVE_OK);
    check_dap(followed, sizeof followed, (uint8_t[]){0x7f,2,5,1,2,3,0,0,0,3,0}, 11, TB_NATIVE_OK);
    check_dap(followed, sizeof followed, (uint8_t[]){0x7f,2,5,1,2,3,0,0,3,0}, 10, TB_NATIVE_UNKNOWN);

    const uint8_t block[] = {6,0,2,0,2}, partial[] = {6,1,0,4,1,2,3,4};
    check_dap(block, sizeof block, partial, sizeof partial, TB_NATIVE_OK);
    check_dap(block, sizeof block, partial, 4, TB_NATIVE_UNKNOWN);
    check_dap(block, sizeof block, (uint8_t[]){6,1,0,1,1,2,3,4}, 8, TB_NATIVE_UNKNOWN);
    check_dap(block, sizeof block, (uint8_t[]){6,0,1,4}, 4, TB_NATIVE_UNKNOWN);
    check_dap(block, sizeof block, (uint8_t[]){6,0,0,0xff}, 4, TB_NATIVE_UNKNOWN);
    const uint8_t write[9] = {6,0,1,0,0};
    check_dap(write, sizeof write, (uint8_t[]){6,1,0,2}, 4, TB_NATIVE_OK);
    check_dap(write, sizeof write, (uint8_t[]){6,1,0,1,0}, 5, TB_NATIVE_UNKNOWN);
}

int main(void)
{
    check(16, info, 2, 0, NONE, 3, TB_NATIVE_OK);
    assert(length == 4 && !memcmp(output, (uint8_t[]){0,2,0,2}, 4));
    check(3, ttl, 4, 0, NONE, 3, TB_NATIVE_OK);
    check(4, NULL, 0, 0, NONE, 3, TB_NATIVE_OK);
    calls = 0;
    assert(tb_native_rpc(exchange, sequence, lease, 4, NULL, 0, NULL, NULL) == TB_NATIVE_OK);
    assert(calls == 3);
    check(3, info, 2, 0, NONE, 0, TB_NATIVE_REJECTED);
    check(3, (uint8_t[]){1,0,0,0}, 4, 0, NONE, 0, TB_NATIVE_REJECTED);
    check(4, info, 2, 0, NONE, 0, TB_NATIVE_REJECTED);
    check(5, info, 2, 0, NONE, 0, TB_NATIVE_REJECTED);
    check(16, NULL, 2, 0, NONE, 0, TB_NATIVE_REJECTED);
    check(16, info, 0, 0, NONE, 0, TB_NATIVE_REJECTED);
    check(16, info, 513, 0, NONE, 0, TB_NATIVE_REJECTED);
    check(16, (uint8_t[]){6,0,128,0,2}, 5, 0, NONE, 0, TB_NATIVE_REJECTED);
    check(16, (uint8_t[]){0x7f,1,0x7f,1,3}, 5, 0, NONE, 0, TB_NATIVE_REJECTED);
    check(16, info, 1, 0, NONE, 0, TB_NATIVE_REJECTED);
    assert(tb_native_rpc(exchange, 0, lease, 16, info, 2, output, &length) == TB_NATIVE_REJECTED);
    assert(tb_native_rpc(exchange, sequence, 0, 16, info, 2, output, &length) == TB_NATIVE_REJECTED);
    assert(tb_native_rpc(exchange, sequence, lease, 16, info, 2, NULL, &length) == TB_NATIVE_REJECTED);
    assert(tb_native_rpc(exchange, sequence, lease, 16, info, 2, output, NULL) == TB_NATIVE_REJECTED);
    assert(!calls);
    for (unsigned stage = 1; stage <= 3; ++stage) {
        for (int f = LOST; f <= WRONG_FLAGS; ++f) check(16, info, 2, 0, f, stage, TB_NATIVE_UNKNOWN);
        for (int f = BAD_TOTAL; f <= HAS_DATA; ++f) check(16, info, 2, 0, f, stage, TB_NATIVE_UNKNOWN);
        check(16, info, 2, 0, OFFLINE, stage, stage == 1 ? TB_NATIVE_REJECTED : TB_NATIVE_UNKNOWN);
    }
    check(16, info, 2, 0, AP_OFFLINE, 1, TB_NATIVE_REJECTED);
    check(16, info, 2, 0, BAD_OFFLINE, 1, TB_NATIVE_UNKNOWN);
    for (int f = BAD_MAGIC; f <= EMPTY_DAP; ++f) check(16, info, 2, 0, f, 2, TB_NATIVE_UNKNOWN);
    check(4, NULL, 0, 0, UNEXPECTED_PAYLOAD, 2, TB_NATIVE_UNKNOWN);
    check(4, NULL, 0, 8, NONE, 3, TB_NATIVE_REJECTED);
    check(3, ttl, 4, 1, NONE, 3, TB_NATIVE_REJECTED);
    check(16, info, 2, 1, NONE, 3, TB_NATIVE_DAP_DENIED);
    check(16, info, 2, 8, NONE, 3, TB_NATIVE_DAP_DENIED);
    check(16, info, 2, 8, UNEXPECTED_PAYLOAD, 2, TB_NATIVE_UNKNOWN);
    check(16, info, 2, 1, BAD_LEASE, 2, TB_NATIVE_UNKNOWN);
    check(16, info, 2, 8, LOST, 3, TB_NATIVE_UNKNOWN);
    check(16, info, 2, 4, UNEXPECTED_PAYLOAD, 2, TB_NATIVE_UNKNOWN);
    check(16, info, 2, 4, NONE, 3, TB_NATIVE_REJECTED);
    check(16, info, 2, 4, LOST, 3, TB_NATIVE_UNKNOWN);
    check(16, info, 2, 10, NONE, 3, TB_NATIVE_UNKNOWN);
    check(16, info, 2, 11, NONE, 2, TB_NATIVE_UNKNOWN);

    const uint8_t count[] = {0, 0xfe}, host[] = {1, 0, 1}, disconnect[] = {3};
    check_dap(count, 2, (uint8_t[]){0, 1, 1}, 3, TB_NATIVE_OK);
    check_dap(count, 2, (uint8_t[]){0, 1, 0}, 3, TB_NATIVE_UNKNOWN);
    check_dap(info, 2, (uint8_t[]){0, 2, 0, 0}, 4, TB_NATIVE_UNKNOWN);
    check_dap(info, 2, (uint8_t[]){0, 2, 0, 2}, 4, TB_NATIVE_UNKNOWN);
    check_dap(host, 3, (uint8_t[]){1, 0}, 2, TB_NATIVE_OK);
    check_dap(host, 3, (uint8_t[]){1, 0xff}, 2, TB_NATIVE_OK);
    check_dap(host, 3, (uint8_t[]){1, 0x42}, 2, TB_NATIVE_UNKNOWN);
    check_dap(host, 3, (uint8_t[]){1, 0, 0}, 3, TB_NATIVE_UNKNOWN);
    check_dap(disconnect, 1, (uint8_t[]){3, 0}, 2, TB_NATIVE_OK);
    check_dap(disconnect, 1, (uint8_t[]){3, 0xff}, 2, TB_NATIVE_UNKNOWN);
    check_dap(disconnect, 1, (uint8_t[]){3, 0, 0xaa}, 3, TB_NATIVE_UNKNOWN);
    check_dap((uint8_t[]){2,1}, 2, (uint8_t[]){2,2}, 2, TB_NATIVE_UNKNOWN);
    check_dap((uint8_t[]){8,0,0,0,0,0}, 6, (uint8_t[]){8,0xff}, 2, TB_NATIVE_OK);
    check_dap((uint8_t[]){0x0a}, 1, (uint8_t[]){0x0a,0,1}, 3, TB_NATIVE_UNKNOWN);
    check_dap((uint8_t[7]){0x10}, 7, (uint8_t[]){0x10,0xff}, 2, TB_NATIVE_UNKNOWN);
    check_dap((uint8_t[]){0x1d,1,0x88}, 3, (uint8_t[]){0x1d,0}, 2, TB_NATIVE_UNKNOWN);
    check_dap((uint8_t[]){0,4}, 2, (uint8_t[]){0,6,'2','.','1','.','2','!'}, 8, TB_NATIVE_UNKNOWN);

    const uint8_t batch[] = {0x7f,3,0,0xfe,0,0xff,3};
    const uint8_t reply[] = {0x7f,3,0,1,8,0,2,0,4,3,0};
    const uint8_t adapted[] = {0x7f,3,0,1,1,0,2,0,2,3,0};
    dap_reply = reply;
    dap_reply_size = sizeof reply;
    check(16, batch, sizeof batch, 0, NONE, 3, TB_NATIVE_OK);
    assert(length == sizeof adapted && !memcmp(output, adapted, length));
    check_dap(batch, sizeof batch, reply, sizeof reply - 1, TB_NATIVE_UNKNOWN);
    check_dap(batch, sizeof batch, (uint8_t[]){0x7f,2,0,1,8,0,2,0,4,3,0}, 11, TB_NATIVE_UNKNOWN);
    check_dap(batch, sizeof batch, (uint8_t[]){0x7f,3,0,1,8,0,2,0,4,1,0}, 11, TB_NATIVE_UNKNOWN);
    check_dap(batch, sizeof batch, (uint8_t[]){0x7f,3,0,1,8,0,2,0,2,3,0}, 11, TB_NATIVE_UNKNOWN);
    const uint8_t max_request[512] = {0x7f,2,6,0,126,0,0,[511]=3};
    const uint8_t max_reply[512] = {6,127,0,1,[511]=0xa5};
    check_dap(max_request, sizeof max_request, (uint8_t[]){0x7f,2,6,126,0,1,3,0}, 8, TB_NATIVE_OK);
    check_dap((uint8_t[]){6,0,127,0,2}, 5, max_reply, sizeof max_reply, TB_NATIVE_OK);
    transfer_replies();
    return 0;
}
'''
        with tempfile.TemporaryDirectory() as directory:
            test = pathlib.Path(directory) / "native_rpc_test.c"
            binary = test.with_suffix(".exe")
            test.write_text(source, encoding="ascii")
            subprocess.run([
                "gcc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-I", str(ROOT / "main"),
                "-I", str(ROOT.parents[1] / "contracts" / "include"),
                str(ROOT / "main" / "native_rpc.c"), str(test), "-o", str(binary),
            ], check=True)
            subprocess.run([str(binary)], check=True)


if __name__ == "__main__":
    unittest.main()
