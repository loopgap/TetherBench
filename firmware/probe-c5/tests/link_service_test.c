#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "probe_link_service.h"

static unsigned calls;
static size_t expected_request_size;
static unsigned info_calls;
static const uint8_t info_request[24] = {'T', 'B', 'C', '5', 1, 1, 0, 0, 67};
static const char info_data[] =
    "{\"id\":\"c5-001122334455\",\"board\":\"esp32c5-n4\",\"version\":\"test\",\"idf\":\"host-test\","
    "\"protocol\":1,\"maxPayload\":4096,\"dapPacket\":1024,\"leaseActive\":false,"
    "\"allowedPins\":0,\"freeHeap\":100000,\"minHeap\":90000,\"otaAvailable\":false,"
    "\"pendingBoot\":false,\"bandStage\":0,\"capabilities\":[],"
    "\"wifi\":{\"ip\":\"192.0.2.1\",\"ap\":true,\"channel\":6,\"rssi\":0,\"phy\":0,\"he20\":null}}";

static enum tb_link_status fake_rpc(void *context, uint8_t op, const uint8_t *request, size_t request_size,
                                    uint8_t *response, size_t *response_size)
{
    (void)context;
    assert(op == TB_LINK_LOCAL_WRITE || op == TB_LINK_PEER_WRITE);
    assert(request_size == expected_request_size);
    for (size_t i = 0; i < request_size; i++)
        assert(request[i] == (uint8_t)i);
    calls++;
    *response_size = 1800;
    for (size_t i = 0; i < *response_size; i++)
        response[i] = (uint8_t)(i + 9);
    return TB_LINK_OK;
}

static enum tb_link_status fake_info(void *context, uint8_t op, const uint8_t *request, size_t request_size,
                                     uint8_t *response, size_t *response_size)
{
    (void)context;
    assert(op == TB_LINK_LOCAL_WRITE || op == TB_LINK_PEER_WRITE);
    assert(request_size == sizeof(info_request) && !memcmp(request, info_request, sizeof(info_request)));
    info_calls++;
    memcpy(response, request, sizeof(info_request));
    tb_link_put16(response + 6, 0x8000);
    tb_link_put32(response + 12, sizeof(info_data) - 1);
    memcpy(response + sizeof(info_request), info_data, sizeof(info_data) - 1);
    *response_size = sizeof(info_request) + sizeof(info_data) - 1;
    return TB_LINK_OK;
}

static struct tb_link_frame frame(uint8_t op, uint32_t sequence, uint16_t total, uint16_t offset, const uint8_t *data,
                                  uint16_t length)
{
    struct tb_link_frame result = {.op = op, .sequence = sequence, .total = total, .offset = offset, .length = length};
    if (length)
        memcpy(result.data, data, length);
    return result;
}

static void expect_response(const struct tb_link_frame *response, uint8_t op, uint32_t sequence,
                            enum tb_link_status status)
{
    assert(response->op == op && response->sequence == sequence);
    assert(response->flags == (TB_LINK_RESPONSE_FLAG | status));
}

static bool frame_is_zero(const uint8_t frame[TB_LINK_FRAME_BYTES])
{
    for (size_t i = 0; i < TB_LINK_FRAME_BYTES; i++)
        if (frame[i])
            return false;
    return true;
}

static void exchange(struct tb_link_service *service, struct tb_link_frame *pending, bool *pending_valid,
                     const uint8_t client_tx[TB_LINK_FRAME_BYTES], uint8_t client_rx[TB_LINK_FRAME_BYTES], uint64_t now,
                     const uint8_t ping[8])
{
    if (*pending_valid)
        assert(tb_link_encode(pending, client_rx));
    else
        memset(client_rx, 0, TB_LINK_FRAME_BYTES);

    struct tb_link_frame request = {0};
    const struct tb_link_frame *request_ptr = tb_link_decode(client_tx, &request) ? &request : NULL;
    tb_link_service_process(service, request_ptr, now, ping, fake_rpc, NULL, pending);
    *pending_valid = tb_link_frame_valid(pending);
    if (!*pending_valid)
        memset(pending, 0, sizeof(*pending));
}

int main(void)
{
    struct tb_link_service service;
    struct tb_link_frame request, response;
    uint8_t input[1800], ping[8] = {1, 1, 1, 6, 0xd8, 0, 0, 0};
    tb_link_service_reset(&service);
    for (size_t i = 0; i < sizeof(input); i++)
        input[i] = (uint8_t)i;

    request = frame(TB_LINK_PING, 1, 0, 0, NULL, 0);
    tb_link_service_process(&service, &request, 1, ping, fake_rpc, NULL, &response);
    expect_response(&response, TB_LINK_PING, 1, TB_LINK_OK);
    assert(response.total == sizeof(ping) && response.length == sizeof(ping) &&
           !memcmp(response.data, ping, sizeof(ping)));

    expected_request_size = sizeof(input);
    request = frame(TB_LINK_LOCAL_WRITE, 42, sizeof(input), 0, input, TB_LINK_DATA_MAX);
    tb_link_service_process(&service, &request, 2, ping, fake_rpc, NULL, &response);
    expect_response(&response, TB_LINK_LOCAL_WRITE, 42, TB_LINK_OK);
    assert(response.total == sizeof(input) && response.offset == TB_LINK_DATA_MAX && response.length == 0 && !calls);

    // A retransmitted, byte-identical last fragment is acknowledged without advancing or executing.
    tb_link_service_process(&service, &request, 3, ping, fake_rpc, NULL, &response);
    expect_response(&response, TB_LINK_LOCAL_WRITE, 42, TB_LINK_OK);
    assert(response.offset == TB_LINK_DATA_MAX && !calls);

    request = frame(TB_LINK_LOCAL_WRITE, 42, sizeof(input), TB_LINK_DATA_MAX, input + TB_LINK_DATA_MAX,
                    sizeof(input) - TB_LINK_DATA_MAX);
    tb_link_service_process(&service, &request, 4, ping, fake_rpc, NULL, &response);
    expect_response(&response, TB_LINK_LOCAL_WRITE, 42, TB_LINK_OK);
    assert(response.total == sizeof(input) && response.offset == sizeof(input) && response.length == 0 && calls == 1);

    // A duplicate final fragment must not repeat the side effect.
    tb_link_service_process(&service, &request, 5, ping, fake_rpc, NULL, &response);
    expect_response(&response, TB_LINK_LOCAL_WRITE, 42, TB_LINK_OK);
    assert(response.offset == sizeof(input) && calls == 1);

    request = frame(TB_LINK_READ, 42, 0, 0, NULL, 0);
    tb_link_service_process(&service, &request, 6, ping, fake_rpc, NULL, &response);
    expect_response(&response, TB_LINK_READ, 42, TB_LINK_OK);
    assert(response.total == 1800 && response.offset == 0 && response.length == TB_LINK_DATA_MAX &&
           response.data[0] == 9);

    request = frame(TB_LINK_READ, 42, 0, TB_LINK_DATA_MAX, NULL, 0);
    uint8_t read_wire[TB_LINK_FRAME_BYTES];
    struct tb_link_frame decoded_request;
    assert(tb_link_encode(&request, read_wire));
    assert(tb_link_decode(read_wire, &decoded_request));
    tb_link_service_process(&service, &decoded_request, 7, ping, fake_rpc, NULL, &response);
    expect_response(&response, TB_LINK_READ, 42, TB_LINK_OK);
    assert(response.total == 1800 && response.offset == TB_LINK_DATA_MAX && response.length == 800 &&
           response.data[0] == 9 + (uint8_t)TB_LINK_DATA_MAX);

    request = frame(TB_LINK_READ, 42, 0, 1800, NULL, 0);
    tb_link_service_process(&service, &request, 8, ping, fake_rpc, NULL, &response);
    expect_response(&response, TB_LINK_READ, 42, TB_LINK_OK);
    assert(response.total == 1800 && response.offset == 1800 && response.length == 0);

    request = frame(TB_LINK_LOCAL_WRITE, 43, sizeof(input), 0, input, 1);
    tb_link_service_process(&service, &request, 9, ping, fake_rpc, NULL, &response);
    expect_response(&response, TB_LINK_LOCAL_WRITE, 43, TB_LINK_BUSY);
    assert(calls == 1);

    request = frame(TB_LINK_CANCEL, 42, 0, 0, NULL, 0);
    tb_link_service_process(&service, &request, 10, ping, fake_rpc, NULL, &response);
    expect_response(&response, TB_LINK_CANCEL, 42, TB_LINK_OK);

    request = frame(TB_LINK_LOCAL_WRITE, 42, sizeof(input), 0, input, TB_LINK_DATA_MAX);
    tb_link_service_process(&service, &request, 11, ping, fake_rpc, NULL, &response);
    expect_response(&response, TB_LINK_LOCAL_WRITE, 42, TB_LINK_SEQUENCE);

    request = frame(TB_LINK_PEER_WRITE, 44, sizeof(input), 0, input, TB_LINK_DATA_MAX);
    tb_link_service_process(&service, &request, 20, ping, fake_rpc, NULL, &response);
    assert(response.offset == TB_LINK_DATA_MAX);
    request = frame(TB_LINK_CANCEL, 44, 0, 0, NULL, 0);
    tb_link_service_process(&service, &request, 21, ping, fake_rpc, NULL, &response);
    expect_response(&response, TB_LINK_CANCEL, 44, TB_LINK_OK);
    assert(!service.assembling && !service.result_ready && service.last_sequence == 0);

    request = frame(TB_LINK_PEER_WRITE, 45, sizeof(input), 0, input, TB_LINK_DATA_MAX);
    tb_link_service_process(&service, &request, 30, ping, fake_rpc, NULL, &response);
    tb_link_service_process(&service, NULL, 5031, ping, fake_rpc, NULL, &response);
    assert(!service.assembling && service.last_sequence == 0);

    // Only the most recently accepted fragment may be retransmitted while assembly is in progress.
    uint8_t fragmented[2 * TB_LINK_DATA_MAX + 1];
    for (size_t i = 0; i < sizeof(fragmented); i++)
        fragmented[i] = (uint8_t)i;
    tb_link_service_reset(&service);
    calls = 0;
    expected_request_size = sizeof(fragmented);
    for (uint16_t offset = 0; offset < 2 * TB_LINK_DATA_MAX; offset += TB_LINK_DATA_MAX) {
        request = frame(TB_LINK_LOCAL_WRITE, 46, sizeof(fragmented), offset, fragmented + offset, TB_LINK_DATA_MAX);
        tb_link_service_process(&service, &request, 6000 + offset, ping, fake_rpc, NULL, &response);
        expect_response(&response, TB_LINK_LOCAL_WRITE, 46, TB_LINK_OK);
        assert(response.offset == offset + TB_LINK_DATA_MAX && !calls);
    }
    request = frame(TB_LINK_LOCAL_WRITE, 46, sizeof(fragmented), 0, fragmented, TB_LINK_DATA_MAX);
    tb_link_service_process(&service, &request, 7001, ping, fake_rpc, NULL, &response);
    expect_response(&response, TB_LINK_LOCAL_WRITE, 46, TB_LINK_SEQUENCE);
    assert(response.offset == 2 * TB_LINK_DATA_MAX && service.request_received == response.offset && !calls);
    request = frame(TB_LINK_LOCAL_WRITE, 46, sizeof(fragmented), 2 * TB_LINK_DATA_MAX,
                    fragmented + 2 * TB_LINK_DATA_MAX, 1);
    tb_link_service_process(&service, &request, 7002, ping, fake_rpc, NULL, &response);
    expect_response(&response, TB_LINK_LOCAL_WRITE, 46, TB_LINK_OK);
    assert(response.offset == sizeof(fragmented) && calls == 1);

    for (unsigned lost_read = 0; lost_read < 2; lost_read++) {
        tb_link_service_reset(&service);
        calls = info_calls = 0;
        expected_request_size = sizeof(input);
        request = frame(TB_LINK_LOCAL_WRITE, 60, sizeof(input), 0, input, TB_LINK_DATA_MAX);
        tb_link_service_process(&service, &request, 1000, ping, fake_rpc, NULL, &response);
        expect_response(&response, TB_LINK_LOCAL_WRITE, 60, TB_LINK_OK);
        request = frame(TB_LINK_LOCAL_WRITE, 60, sizeof(input), TB_LINK_DATA_MAX, input + TB_LINK_DATA_MAX,
                        sizeof(input) - TB_LINK_DATA_MAX);
        tb_link_service_process(&service, &request, 1001, ping, fake_rpc, NULL, &response);
        expect_response(&response, TB_LINK_LOCAL_WRITE, 60, TB_LINK_OK);
        assert(service.result_ready && calls == 1);
        uint64_t expires = 31001;
        if (lost_read) {
            request = frame(TB_LINK_READ, 60, 0, 0, NULL, 0);
            tb_link_service_process(&service, &request, 1100, ping, fake_rpc, NULL, &response);
            expect_response(&response, TB_LINK_READ, 60, TB_LINK_OK);
            assert(response.length == TB_LINK_DATA_MAX && response.data[0] == 9);
            expires = 31100;
        }
        // Drop the final ACK or READ, then model host reconnection without resetting the AP's cache.
        for (uint8_t op = TB_LINK_LOCAL_WRITE; op <= TB_LINK_PEER_WRITE; op++) {
            request = frame(op, 61, sizeof(info_request), 0, info_request, sizeof(info_request));
            tb_link_service_process(&service, &request, expires - 1, ping, fake_info, NULL, &response);
            expect_response(&response, op, 61, TB_LINK_BUSY);
            assert(service.deadline == expires && calls == 1 && !info_calls);
        }
        request = frame(TB_LINK_LOCAL_WRITE, 61, sizeof(info_request), 0, info_request, sizeof(info_request));
        tb_link_service_process(&service, &request, expires, ping, fake_info, NULL, &response);
        expect_response(&response, TB_LINK_LOCAL_WRITE, 61, TB_LINK_OK);
        assert(response.offset == sizeof(info_request) && calls == 1 && info_calls == 1);
        request = frame(TB_LINK_READ, 61, 0, 0, NULL, 0);
        tb_link_service_process(&service, &request, expires + 1, ping, fake_info, NULL, &response);
        expect_response(&response, TB_LINK_READ, 61, TB_LINK_OK);
        assert(response.total == sizeof(info_request) + sizeof(info_data) - 1 && response.length == response.total);
        assert(response.data[5] == 1 && tb_link_get16(response.data + 6) == 0x8000);
        assert(tb_link_get32(response.data + 8) == 67 && tb_link_get32(response.data + 12) == sizeof(info_data) - 1);
        assert(!memcmp(response.data + sizeof(info_request), info_data, sizeof(info_data) - 1));
        assert(calls == 1 && info_calls == 1);
    }

    // Model the pipelined SPI service: first request clocks zeroes, then the response is returned
    // by the next transaction. A timeout leaves the pending response queued; an idle poll clears it.
    tb_link_service_reset(&service);
    calls = 0;
    bool pending_valid = false;
    struct tb_link_frame pending = {0}, client_response;
    uint8_t client_tx[TB_LINK_FRAME_BYTES], client_rx[TB_LINK_FRAME_BYTES], retry_wire[TB_LINK_FRAME_BYTES];
    request = frame(TB_LINK_PING, 50, 0, 0, NULL, 0);
    assert(tb_link_encode(&request, client_tx));
    exchange(&service, &pending, &pending_valid, client_tx, client_rx, 100, ping);
    assert(frame_is_zero(client_rx) && pending_valid && tb_link_frame_valid(&pending));

    assert(tb_link_encode(&pending, client_rx));
    memcpy(retry_wire, client_rx, sizeof(retry_wire)); // A transport timeout retries the same pending frame.
    assert(pending_valid && tb_link_encode(&pending, client_rx) && !memcmp(retry_wire, client_rx, sizeof(retry_wire)));
    memset(client_tx, 0, sizeof(client_tx));
    exchange(&service, &pending, &pending_valid, client_tx, client_rx, 101, ping);
    assert(tb_link_decode(client_rx, &client_response));
    expect_response(&client_response, TB_LINK_PING, 50, TB_LINK_OK);
    assert(client_response.length == sizeof(ping) && !memcmp(client_response.data, ping, sizeof(ping)));
    assert(!pending_valid && !pending.op && !pending.sequence);

    expected_request_size = sizeof(input);
    request = frame(TB_LINK_LOCAL_WRITE, 51, sizeof(input), 0, input, TB_LINK_DATA_MAX);
    assert(tb_link_encode(&request, client_tx));
    exchange(&service, &pending, &pending_valid, client_tx, client_rx, 102, ping);
    assert(frame_is_zero(client_rx) && pending_valid);
    memset(client_tx, 0, sizeof(client_tx));
    exchange(&service, &pending, &pending_valid, client_tx, client_rx, 103, ping);
    assert(tb_link_decode(client_rx, &client_response));
    expect_response(&client_response, TB_LINK_LOCAL_WRITE, 51, TB_LINK_OK);
    assert(client_response.offset == TB_LINK_DATA_MAX && !calls && !pending_valid);

    request = frame(TB_LINK_LOCAL_WRITE, 51, sizeof(input), TB_LINK_DATA_MAX, input + TB_LINK_DATA_MAX,
                    sizeof(input) - TB_LINK_DATA_MAX);
    assert(tb_link_encode(&request, client_tx));
    exchange(&service, &pending, &pending_valid, client_tx, client_rx, 104, ping);
    assert(frame_is_zero(client_rx) && pending_valid && calls == 1);
    memset(client_tx, 0, sizeof(client_tx));
    exchange(&service, &pending, &pending_valid, client_tx, client_rx, 105, ping);
    assert(tb_link_decode(client_rx, &client_response));
    expect_response(&client_response, TB_LINK_LOCAL_WRITE, 51, TB_LINK_OK);
    assert(client_response.offset == sizeof(input) && !pending_valid && calls == 1);

    request = frame(TB_LINK_READ, 51, 0, 0, NULL, 0);
    assert(tb_link_encode(&request, client_tx));
    exchange(&service, &pending, &pending_valid, client_tx, client_rx, 106, ping);
    assert(frame_is_zero(client_rx) && pending_valid);
    memset(client_tx, 0, sizeof(client_tx));
    exchange(&service, &pending, &pending_valid, client_tx, client_rx, 107, ping);
    assert(tb_link_decode(client_rx, &client_response));
    expect_response(&client_response, TB_LINK_READ, 51, TB_LINK_OK);
    assert(client_response.total == 1800 && client_response.offset == 0 && client_response.length == TB_LINK_DATA_MAX &&
           client_response.data[0] == 9 && !pending_valid);

    puts("TBLK service assembly, replay, reads, cancellation, cache recovery and deadlines passed");
    return 0;
}
