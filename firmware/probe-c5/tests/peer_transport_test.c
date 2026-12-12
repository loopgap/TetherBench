#include "peer_transport_stubs.h"
#include "probe_peer_under_test.inc"

static const char *scenario;
static uint64_t clock_ms = 100;
static unsigned allocations, connections, destructions, live_connections, requests, writes, reads;
static unsigned hosts_count = 1, connect_delay = 120, write_delay = 3, read_delay = 5;
static unsigned fail_connects, fail_write_at, fail_read_at, write_max, read_max, socket_timeout;
static unsigned connection_timeouts[4];
static bool wifi_ready = true;
static esp_tls_t tls_pool[8];
static uint8_t request_wire[640 + TB_HEADER_SIZE + TB_MAX_PAYLOAD + 1];
static size_t request_used;
static uint8_t reply_wire[1024 + TB_HEADER_SIZE + TB_MAX_PAYLOAD + 1];
static size_t reply_size, reply_offset;

static bool is(const char *value)
{
    return !strcmp(scenario, value);
}
static uint64_t now_ms(void)
{
    return clock_ms;
}
static bool tb_wifi_is_ap(void)
{
    return true;
}
static bool tb_wifi_ready(void)
{
    return wifi_ready;
}

static int esp_wifi_ap_get_sta_list(wifi_sta_list_t *stations)
{
    stations->num = (int)hosts_count;
    return ESP_OK;
}
static int esp_wifi_ap_get_sta_list_with_ip(const wifi_sta_list_t *stations, wifi_sta_mac_ip_list_t *addresses)
{
    addresses->num = stations->num;
    for (unsigned i = 0; i < hosts_count; i++)
        addresses->sta[i].ip.addr = i + 1;
    return ESP_OK;
}
static esp_tls_t *esp_tls_init(void)
{
    if (is("allocation-failed"))
        return NULL;
    assert(allocations < sizeof(tls_pool) / sizeof(tls_pool[0]));
    esp_tls_t *tls = &tls_pool[allocations++];
    assert(!tls->live && !live_connections);
    tls->live = true;
    live_connections++;
    return tls;
}
static int esp_tls_conn_new_sync(const char *host, int length, int port, const esp_tls_cfg_t *config, esp_tls_t *tls)
{
    assert(tls->live && length == (int)strlen(host) && port == TB_PEER_PORT);
    assert(config->cacert_buf == TB_PEER_CERT_PEM && config->cacert_bytes == sizeof(TB_PEER_CERT_PEM));
    assert(!strcmp(config->common_name, "TetherBench C5"));
    assert(config->timeout_ms > 0 && config->timeout_ms <= 2000);
    assert(connections < sizeof(connection_timeouts) / sizeof(connection_timeouts[0]));
    connection_timeouts[connections++] = (unsigned)config->timeout_ms;
    clock_ms += connect_delay < (unsigned)config->timeout_ms ? connect_delay : (unsigned)config->timeout_ms;
    return connections <= fail_connects || is("handshake-failed") ? -1 : 1;
}
static int esp_tls_conn_destroy(esp_tls_t *tls)
{
    assert(tls && tls->live && live_connections == 1);
    tls->live = false;
    destructions++;
    live_connections--;
    request_used = reply_size = reply_offset = 0;
    return 0;
}
static int esp_tls_get_conn_sockfd(esp_tls_t *tls, int *socket_fd)
{
    assert(tls->live);
    if (is("socket-failed"))
        return -1;
    *socket_fd = 77;
    return ESP_OK;
}
static mbedtls_ssl_context *esp_tls_get_ssl_context(esp_tls_t *tls)
{
    return tls;
}
static const mbedtls_x509_crt *mbedtls_ssl_get_peer_cert(mbedtls_ssl_context *ssl)
{
    static uint8_t certificate_bytes[] = {0};
    static const mbedtls_x509_crt certificate = {.raw = {.p = certificate_bytes, .len = 1}};
    ssl->certificate_checked = true;
    return &certificate;
}
static uint32_t mbedtls_ssl_get_verify_result(mbedtls_ssl_context *ssl)
{
    ssl->verify_checked = true;
    return is("verify-rejected") ? 1 : 0;
}
static int psa_hash_compute(unsigned algorithm, const uint8_t *data, size_t size, uint8_t *digest, size_t capacity,
                            size_t *length)
{
    assert(algorithm == PSA_ALG_SHA_256 && data && size == 1 && capacity == 32);
    memset(digest, is("pin-rejected") ? 1 : 0, capacity);
    *length = capacity;
    return PSA_SUCCESS;
}
static int setsockopt(int socket_fd, int level, int option, const void *value, size_t size)
{
    assert(socket_fd == 77 && level == SOL_SOCKET && (option == SO_RCVTIMEO || option == SO_SNDTIMEO));
    assert(size == sizeof(struct timeval));
    const struct timeval *timeout = value;
    socket_timeout = (unsigned)(timeout->tv_sec * 1000 + timeout->tv_usec / 1000);
    assert(socket_timeout && socket_timeout <= TB_LINK_RPC_TIMEOUT_MS);
    return 0;
}
static bool delay_io(unsigned delay)
{
    if (delay >= socket_timeout) {
        clock_ms += socket_timeout;
        return false;
    }
    clock_ms += delay;
    return true;
}
static void prepare_reply(const uint8_t *body, size_t size)
{
    struct tb_frame request;
    assert(tb_decode(body, size, &request) == TB_OK);
    requests++;
    if (is("wrong-rpc"))
        request.request++;
    uint8_t response[TB_HEADER_SIZE + TB_MAX_PAYLOAD];
    memcpy(response + TB_HEADER_SIZE, request.data, request.size);
    size_t response_size = tb_encode(response, &request, is("remote-error") ? TB_BUSY : TB_OK, request.size);
    char length_text[16];
    snprintf(length_text, sizeof length_text, "%u", (unsigned)response_size);
    const char *length = is("signed-length") ? "+26" : is("overflow-length") ? "18446744073709551616" : length_text;
    const char *type = is("wrong-type") ? "application/octet-stream garbage" : "application/octet-stream";
    const char *extra = is("close")                 ? "Connection: keep-alive, cLoSe\r\n"
                        : is("duplicate-length")    ? "Content-Length: 26\r\n"
                        : is("duplicate-type")      ? "Content-Type: application/octet-stream\r\n"
                        : is("transfer-encoding")   ? "Transfer-Encoding: identity\r\n"
                        : is("invalid-connection")  ? "Connection: keep-alive,\r\n"
                        : is("invalid-header-name") ? "Transfer-Encoding : identity\r\n"
                                                    : "";
    int header = snprintf((char *)reply_wire, sizeof(reply_wire),
                          "HTTP/1.%u 200 OK\r\nContent-Type: %s\r\nContent-Length: %s\r\n%s\r\n",
                          is("http10") ? 0u : 1u, type, length, extra);
    assert(header > 0 && (size_t)header + response_size + 1 < sizeof(reply_wire));
    memcpy(reply_wire + header, response, response_size);
    reply_size = (size_t)header + response_size;
    if (is("short-body"))
        reply_size--;
    if (is("extra-body"))
        reply_wire[reply_size++] = 0;
    reply_offset = 0;
}
static ssize_t esp_tls_conn_write(esp_tls_t *tls, const void *data, size_t size)
{
    assert(tls->live && tls->verify_checked && tls->certificate_checked);
    assert(!is("pin-rejected") && !is("verify-rejected"));
    assert(size <= MBEDTLS_SSL_OUT_CONTENT_LEN);
    writes++;
    if (writes == fail_write_at || !delay_io(write_delay))
        return -1;
    if (write_max && size > write_max)
        size = write_max;
    assert(size && request_used + size < sizeof(request_wire));
    memcpy(request_wire + request_used, data, size);
    request_used += size;
    request_wire[request_used] = 0;
    char *header_end = strstr((char *)request_wire, "\r\n\r\n");
    if (header_end) {
        assert(!strncmp((char *)request_wire, "POST /v1/rpc HTTP/1.1\r\n", 23));
        assert(strstr((char *)request_wire, "Connection: keep-alive\r\n"));
        assert(strstr((char *)request_wire, "Authorization: Bearer test-only-token\r\n"));
        char *length = strstr((char *)request_wire, "Content-Length: ");
        assert(length);
        size_t header_size = (size_t)(header_end + 4 - (char *)request_wire);
        size_t body_size = (size_t)strtoul(length + 16, NULL, 10);
        if (request_used >= header_size + body_size) {
            assert(request_used == header_size + body_size && reply_offset == reply_size);
            prepare_reply(request_wire + header_size, body_size);
            request_used = 0;
        }
    }
    return (ssize_t)size;
}
static ssize_t esp_tls_conn_read(esp_tls_t *tls, void *data, size_t capacity)
{
    assert(tls->live);
    reads++;
    if (reads == fail_read_at || !delay_io(read_delay))
        return -1;
    size_t count = reply_size - reply_offset;
    if (count > capacity)
        count = capacity;
    if (read_max && count > read_max)
        count = read_max;
    memcpy(data, reply_wire + reply_offset, count);
    reply_offset += count;
    if (is("late-response"))
        clock_ms += TB_LINK_RPC_TIMEOUT_MS;
    return (ssize_t)count;
}
#ifdef TB_PEER_TRACE
static unsigned traces;
static void test_trace(const char *tag, const char *format, unsigned reused, uint64_t connected, uint64_t written,
                       uint64_t received)
{
    assert(!strcmp(tag, "peer_trace") && strstr(format, "connect_ms="));
    if (is("cold-hot")) {
        assert(reused == (traces != 0));
        assert(connected == (traces ? 0u : 120u) && written == 3 && received == 5);
    }
    traces++;
}
#endif
static enum tb_link_status call_rpc(void)
{
    static uint32_t id = 10;
    uint8_t request[TB_HEADER_SIZE + TB_MAX_PAYLOAD] = {0}, response[TB_HEADER_SIZE + TB_MAX_PAYLOAD];
    size_t payload_size = is("max-frame") ? TB_MAX_PAYLOAD : 2;
    size_t request_size = TB_HEADER_SIZE + payload_size;
    memcpy(request, "TBC5", 4);
    request[4] = 1;
    request[5] = TB_DAP;
    tb_put32(request + 8, id++);
    tb_put32(request + 12, payload_size);
    tb_put64(request + 16, 42);
    request[TB_HEADER_SIZE + 1] = 0xf0;
    for (size_t i = 2; i < payload_size; i++)
        request[TB_HEADER_SIZE + i] = (uint8_t)i;
    size_t response_size = 0;
    enum tb_link_status result = peer_rpc(request, request_size, response, &response_size);
    if (result == TB_LINK_OK) {
        assert(response_size == request_size && tb_u32(response + 8) == id - 1);
        assert(tb_u64(response + 16) == 42);
        assert(!memcmp(response + TB_HEADER_SIZE, request + TB_HEADER_SIZE, payload_size));
    }
    return result;
}

int main(int argc, char **argv)
{
    assert(argc == 2);
    scenario = argv[1];
    if (is("cold-hot")) {
        assert(call_rpc() == TB_LINK_OK && call_rpc() == TB_LINK_OK);
        assert(connections == 1 && requests == 2 && destructions == 0 && live_connections == 1);
        assert(writes == 2 && reads == 2);
#ifdef TB_PEER_TRACE
        assert(traces == 2);
#endif
    } else if (is("max-frame")) {
        assert(call_rpc() == TB_LINK_OK && requests == 1 && writes == 2 && reads == 2);
    } else if (is("pin-rejected") || is("verify-rejected")) {
        assert(call_rpc() == TB_LINK_UNAUTHORIZED && !writes && !requests && destructions == 1);
    } else if (is("handshake-failed")) {
        assert(call_rpc() == TB_LINK_OFFLINE && !writes && !requests && destructions == 1);
    } else if (is("allocation-failed")) {
        assert(call_rpc() == TB_LINK_BUSY && !allocations && !writes);
    } else if (is("socket-failed")) {
        assert(call_rpc() == TB_LINK_IO && !writes && destructions == 1);
    } else if (is("close") || is("http10")) {
        assert(call_rpc() == TB_LINK_OK && !live_connections && destructions == 1);
        assert(call_rpc() == TB_LINK_OK && connections == 2 && requests == 2 && destructions == 2);
    } else if (is("write-failed") || is("read-failed")) {
        assert(call_rpc() == TB_LINK_OK);
        if (is("write-failed")) {
            write_max = 7;
            fail_write_at = writes + 2;
        } else
            fail_read_at = reads + 1;
        assert(call_rpc() == TB_LINK_IO && connections == 1 && destructions == 1);
        assert(requests == (is("write-failed") ? 1u : 2u));
        fail_write_at = fail_read_at = write_max = 0;
        assert(call_rpc() == TB_LINK_OK && connections == 2);
        assert(requests == (is("write-failed") ? 2u : 3u));
    } else if (is("partial-write") || is("partial-read")) {
        if (is("partial-write"))
            write_max = 7;
        else
            read_max = 1;
        assert(call_rpc() == TB_LINK_OK && call_rpc() == TB_LINK_OK);
        assert(connections == 1 && requests == 2);
    } else if (is("deadline-candidates")) {
        hosts_count = fail_connects = 4;
        connect_delay = 2000;
        assert(call_rpc() == TB_LINK_TIMEOUT && clock_ms == 5100);
        assert(connections == 3 && destructions == 3 && !writes);
        assert(connection_timeouts[0] == 2000 && connection_timeouts[1] == 2000 && connection_timeouts[2] == 1000);
    } else if (is("deadline-write") || is("deadline-read") || is("late-response")) {
        if (is("deadline-write"))
            write_delay = TB_LINK_RPC_TIMEOUT_MS;
        if (is("deadline-read"))
            read_delay = TB_LINK_RPC_TIMEOUT_MS;
        assert(call_rpc() == TB_LINK_TIMEOUT && destructions == 1 && connections == 1);
        assert(requests == (is("deadline-write") ? 0u : 1u));
    } else if (is("idle") || is("wifi-lost") || is("host-gone")) {
        assert(call_rpc() == TB_LINK_OK);
        if (is("idle"))
            clock_ms += TB_PEER_IDLE_TIMEOUT_MS;
        else if (is("wifi-lost"))
            wifi_ready = false;
        else {
            hosts_count = 0;
            clock_ms += TB_PEER_HOST_CHECK_MS;
        }
        peer_connection_reap();
        assert(!live_connections && destructions == 1);
        if (!is("idle"))
            assert(call_rpc() == TB_LINK_OFFLINE && connections == 1);
        wifi_ready = true;
        hosts_count = 1;
        assert(call_rpc() == TB_LINK_OK && connections == 2);
    } else if (is("remote-error")) {
        assert(call_rpc() == TB_LINK_OK && call_rpc() == TB_LINK_OK);
        assert(connections == 1 && requests == 2);
    } else {
        assert(call_rpc() == (is("wrong-rpc") ? TB_LINK_INVALID : TB_LINK_IO));
        assert(connections == 1 && requests == 1 && destructions == 1);
    }
    peer_connection_close();
    assert(!live_connections && destructions == allocations && !peer_connection.tls);
    return 0;
}
