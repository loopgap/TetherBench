#include "probe_service.h"
#include "probe_core.h"
#include "probe_dap.h"
#include "probe_io.h"
#include "probe_ota.h"
#include "probe_link.h"
#include "probe_link_service.h"
#include "probe_target_ota.h"
#include "probe_wifi.h"
#include "device_config.h"
#include "esp_app_desc.h"
#include "esp_https_server.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_random.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "lwip/sockets.h"
#if TB_PEER_ENABLED
#if !CONFIG_MBEDTLS_SSL_KEEP_PEER_CERTIFICATE
#error "C5 peer certificate pinning requires CONFIG_MBEDTLS_SSL_KEEP_PEER_CERTIFICATE"
#endif
#include "esp_tls.h"
#include "esp_wifi.h"
#include "esp_wifi_ap_get_sta_list.h"
#include "mbedtls/ssl.h"
#include "mbedtls/x509_crt.h"
#include <stdlib.h>
#include <strings.h>
#include <sys/time.h>
#endif
#include "esp_netif.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "psa/crypto.h"
#include <inttypes.h>
#include <stdio.h>
#include <string.h>

extern const unsigned char server_cert_start[] asm("_binary_server_crt_start");
extern const unsigned char server_cert_end[] asm("_binary_server_crt_end");
extern const unsigned char server_key_start[] asm("_binary_server_key_start");
extern const unsigned char server_key_end[] asm("_binary_server_key_end");
static struct tb_lease lease;
static struct tb_band band;
static bool band_restore_requested;
static SemaphoreHandle_t mutex;
static SemaphoreHandle_t rpc_mutex;
static uint64_t restart_at, boot_deadline;
static bool ota_available;
static uint8_t request_buffer[TB_HEADER_SIZE + TB_MAX_PAYLOAD];
static uint8_t response_buffer[TB_HEADER_SIZE + TB_MAX_PAYLOAD];
static uint8_t previous_request[TB_HEADER_SIZE + TB_MAX_PAYLOAD], previous_response[TB_HEADER_SIZE + TB_MAX_PAYLOAD];
static size_t previous_size, previous_response_size;
static uint64_t previous_at;
static struct tb_link_service link_service;
static void release_service_mutexes(void)
{
    if (rpc_mutex) {
        vSemaphoreDelete(rpc_mutex);
        rpc_mutex = NULL;
    }
    if (mutex) {
        vSemaphoreDelete(mutex);
        mutex = NULL;
    }
}
static void cleanup_start_failure(httpd_handle_t server)
{
    if (server)
        (void)httpd_ssl_stop(server);
    (void)tb_probe_link_stop();
    release_service_mutexes();
}
static uint64_t now_ms(void)
{
    return (uint64_t)esp_timer_get_time() / 1000;
}
static enum tb_status io_busy_except(unsigned except, bool *busy)
{
    if (!busy)
        return TB_INVALID;
    *busy = false;
    for (unsigned i = 1; i < TB_PROTOCOL_COUNT; i++) {
        struct tb_pins pins;
        enum tb_status status = tb_io_get_config(i, &pins);
        if (status != TB_OK)
            return status;
        if (i != except && pins.count) {
            *busy = true;
            break;
        }
    }
    return TB_OK;
}
static bool link_pin_conflict(const struct tb_pins *pins)
{
    if (!pins)
        return true;
    for (unsigned i = 0; i < pins->count; i++)
        if (tb_probe_link_uses_gpio(pins->pin[i]))
            return true;
    return false;
}
static void update_band(uint64_t now)
{
    if (tb_band_tick(&band, now) && tb_wifi_switch(band.channel) != TB_OK)
        (void)tb_band_cancel(&band, now, band.id);
    if (band.stage != TB_BAND_RESTORING)
        return;
    if (band_restore_requested && tb_wifi_ready_on_channel(band.previous)) {
        tb_band_restored(&band);
        band_restore_requested = false;
    } else if (now >= band.deadline && (!band_restore_requested || tb_wifi_ready())) {
        band_restore_requested = tb_wifi_switch(band.previous) == TB_OK;
        band.deadline = now + (band_restore_requested ? 15000 : 1000);
    }
}

static void release_lease(uint64_t now)
{
    (void)tb_band_lease_end(&band, now);
    tb_io_release();
    tb_dap_reset();
    lease = (struct tb_lease){0};
    previous_size = 0;
}
static void reap(uint64_t now)
{
    if (lease.id && now >= lease.deadline)
        release_lease(now);
}
static bool empty(const struct tb_frame *f)
{
    return f->size == 0;
}
static enum tb_status dispatch(const struct tb_frame *f, uint8_t *out, size_t *size, uint64_t now)
{
    *size = 0;
    const uint8_t *p = f->data;
    if (f->op == TB_INFO) {
        if (!empty(f))
            return TB_INVALID;
        char address[16];
        tb_wifi_ip(address);
        int written = snprintf((char *)out, TB_MAX_PAYLOAD,
                               "{\"id\":\"%s\",\"board\":\"%s\",\"version\":\"%s\",\"idf\":\"%s\","
                               "\"protocol\":1,\"maxPayload\":%u,\"dapPacket\":%u,\"leaseActive\":%s,"
                               "\"allowedPins\":%" PRIu32 ",\"freeHeap\":%" PRIu32 ",\"minHeap\":%" PRIu32 ","
                               "\"wifi\":{\"ip\":\"%s\",\"ap\":%s,\"channel\":%u,\"rssi\":%d,\"phy\":%d,\"he20\":%s},"
                               "\"otaAvailable\":%s,\"pendingBoot\":%s,\"bandStage\":%u,"
                               "\"capabilities\":[\"cmsis-dap-swd\",\"uart\",\"spi-mode0\",\"i2c\",\"signed-ota-ab\"]}",
                               tb_wifi_id(), TB_BOARD_ID, esp_app_get_description()->version, esp_get_idf_version(),
                               TB_MAX_PAYLOAD, TB_DAP_PACKET, lease.id ? "true" : "false", tb_allowed_pins(),
                               esp_get_free_heap_size(), esp_get_minimum_free_heap_size(), address,
                               tb_wifi_is_ap() ? "true" : "false", tb_wifi_channel(), tb_wifi_rssi(), tb_wifi_phy(),
                               tb_wifi_is_ap() ? "null" : (tb_wifi_he20() ? "true" : "false"),
                               ota_available ? "true" : "false", tb_ota_pending_boot() ? "true" : "false",
                               band.stage == TB_BAND_RESTORING ? TB_BAND_SWITCHED : band.stage);
        if (written < 0 || written >= TB_MAX_PAYLOAD)
            return TB_IO;
        *size = (size_t)written;
        return TB_OK;
    }
    if (f->op == TB_CONFIG) {
        if (!empty(f))
            return TB_INVALID;
        for (unsigned i = 1; i < TB_PROTOCOL_COUNT; i++) {
            struct tb_pins pins;
            if (tb_io_get_config(i, &pins) != TB_OK)
                return TB_IO;
            uint8_t *record = out + *size;
            memset(record, 0, 12);
            record[0] = (uint8_t)i;
            record[1] = pins.count;
            tb_put32(record + 4, pins.hz);
            memcpy(record + 8, pins.pin, 4);
            *size += 12;
        }
        return TB_OK;
    }
    if (f->op == TB_OTA_STATUS) {
        if (!empty(f))
            return TB_INVALID;
        *size = tb_ota_status(out);
        return ota_available ? TB_OK : TB_IO;
    }
    if (f->op == TB_ACQUIRE) {
        if (f->size != 4 || f->lease)
            return TB_INVALID;
        uint64_t id;
        do {
            esp_fill_random(&id, sizeof id);
        } while (!id);
        enum tb_status status = tb_acquire(&lease, now, id, tb_u32(p));
        if (status == TB_OK) {
            tb_put64(out, lease.id);
            tb_put32(out + 8, tb_u32(p));
            *size = 12;
        }
        return status;
    }
    if (!tb_owned(&lease, now, f->lease))
        return TB_LEASE;
    switch (f->op) {
    case TB_RENEW:
        return f->size == 4 ? tb_renew(&lease, now, f->lease, tb_u32(p)) : TB_INVALID;
    case TB_RELEASE: {
        if (!empty(f))
            return TB_INVALID;
        release_lease(now);
        return TB_OK;
    }
    case TB_PINS: {
        struct tb_pins pins;
        enum tb_status decoded = tb_pins_decode(p, f->size, &pins);
        if (decoded != TB_OK)
            return decoded;
        if (tb_ota_busy() || band.stage != TB_BAND_IDLE)
            return TB_STATE;
        if (tb_target_ota_busy() && pins.protocol != tb_target_ota_protocol())
            return TB_BUSY;
        if (tb_probe_link_active() && (pins.protocol == TB_SPI || link_pin_conflict(&pins)))
            return TB_BUSY;
        enum tb_status status = tb_io_configure(&pins);
        if (status == TB_OK && pins.protocol == TB_SWD)
            tb_dap_configure(pins.hz);
        return status;
    }
    case TB_DAP:
        if (tb_ota_busy() || tb_target_ota_busy() || band.stage != TB_BAND_IDLE)
            return TB_BUSY;
        return tb_dap_execute(p, f->size, out, size);
    case TB_BUS:
        if (tb_ota_busy() || tb_target_ota_busy() || band.stage != TB_BAND_IDLE)
            return TB_BUSY;
        if (tb_probe_link_active() && f->size >= 1 && p[0] == TB_SPI)
            return TB_BUSY;
        return tb_io_bus(p, f->size, out, size);
    case TB_TARGET_INFO: {
        if (f->size != 1 || (p[0] != TB_UART && p[0] != TB_SPI))
            return TB_INVALID;
        if (tb_ota_busy() || band.stage != TB_BAND_IDLE)
            return TB_BUSY;
        if (tb_probe_link_active() && p[0] == TB_SPI)
            return TB_BUSY;
        bool busy;
        enum tb_status status = io_busy_except(p[0], &busy);
        if (status != TB_OK)
            return status;
        if (busy)
            return TB_BUSY;
        return tb_target_ota_info(p[0], out, size);
    }
    case TB_TARGET_OTA_BEGIN: {
        if (f->size != 1 + TB_TARGET_MANIFEST_SIZE || (p[0] != TB_UART && p[0] != TB_SPI))
            return TB_INVALID;
        if (tb_ota_busy() || band.stage != TB_BAND_IDLE)
            return TB_BUSY;
        if (tb_probe_link_active() && p[0] == TB_SPI)
            return TB_BUSY;
        bool busy;
        enum tb_status status = io_busy_except(p[0], &busy);
        if (status != TB_OK)
            return status;
        if (busy)
            return TB_BUSY;
        return tb_target_ota_begin(p[0], p + 1, f->size - 1, out, size);
    }
    case TB_TARGET_OTA_WRITE:
        return tb_target_ota_write(p, f->size, out, size);
    case TB_TARGET_OTA_FINISH:
        return tb_target_ota_finish(p, f->size, out, size);
    case TB_TARGET_OTA_ACTIVATE:
        return tb_target_ota_activate(p, f->size, out, size);
    case TB_TARGET_OTA_STATUS:
        if (f->size > 1 || (f->size == 1 && p[0] != TB_UART && p[0] != TB_SPI))
            return TB_INVALID;
        if (f->size == 1) {
            if (tb_ota_busy() || band.stage != TB_BAND_IDLE)
                return TB_BUSY;
            bool busy;
            enum tb_status status = io_busy_except(p[0], &busy);
            if (status != TB_OK)
                return status;
            if (busy)
                return TB_BUSY;
        }
        return tb_target_ota_status(f->size ? p[0] : 0, out, size);
    case TB_TARGET_OTA_ABORT:
        return tb_target_ota_abort(p, f->size, out, size);
    case TB_OTA_BEGIN: {
        if (!ota_available)
            return TB_IO;
        if (tb_target_ota_busy())
            return TB_BUSY;
        if (band.stage != TB_BAND_IDLE)
            return TB_BUSY;
        bool busy;
        enum tb_status status = io_busy_except(0, &busy);
        if (status != TB_OK)
            return status;
        if (busy)
            return TB_BUSY;
        status = tb_ota_begin(p, f->size);
        *size = tb_ota_status(out);
        return status;
    }
    case TB_OTA_WRITE: {
        if (!ota_available)
            return TB_IO;
        if (tb_target_ota_busy())
            return TB_BUSY;
        enum tb_status status = tb_ota_write(p, f->size);
        *size = tb_ota_status(out);
        return status;
    }
    case TB_OTA_FINISH:
        if (!ota_available)
            return TB_IO;
        if (tb_target_ota_busy())
            return TB_BUSY;
        return f->size == 8 ? tb_ota_finish(tb_u64(p)) : TB_INVALID;
    case TB_OTA_ACTIVATE: {
        if (!ota_available || f->size != 8)
            return TB_INVALID;
        if (tb_target_ota_busy())
            return TB_BUSY;
        enum tb_status status = tb_ota_activate(tb_u64(p));
        if (status == TB_OK)
            restart_at = now + 500;
        return status;
    }
    case TB_OTA_ABORT:
        if (!ota_available)
            return TB_IO;
        if (tb_target_ota_busy())
            return TB_BUSY;
        return f->size == 8 ? tb_ota_abort(tb_u64(p)) : TB_INVALID;
    case TB_BOOT_CONFIRM:
        if (!empty(f))
            return TB_INVALID;
        if (tb_target_ota_busy())
            return TB_BUSY;
        if (!ota_available || !tb_wifi_ready())
            return TB_STATE;
        return tb_ota_confirm();
    case TB_WIFI_SCAN:
        if (!empty(f))
            return TB_INVALID;
        if (tb_ota_busy() || tb_target_ota_busy() || band.stage != TB_BAND_IDLE)
            return TB_BUSY;
        return tb_wifi_scan(out, size, now);
    case TB_BAND_PREPARE: {
        if (f->size != 60 || tb_u16(p + 10) || !p[9] || p[9] != tb_wifi_channel())
            return TB_INVALID;
        if (tb_ota_busy() || tb_target_ota_busy())
            return TB_BUSY;
        if (!tb_wifi_ready_on_channel(p[9]))
            return TB_STATE;
        bool busy;
        enum tb_status status = io_busy_except(0, &busy);
        if (status != TB_OK)
            return status;
        if (busy)
            return TB_BUSY;
        struct tb_link links[4];
        for (unsigned i = 0; i < 4; i++) {
            const uint8_t *item = p + 12 + 12 * i;
            uint32_t age = tb_u32(item + 8);
            if (age > now || age > 30000)
                return TB_INVALID;
            links[i] = (struct tb_link){.rssi = (int16_t)tb_u16(item),
                                        .loss_permille = tb_u16(item + 2),
                                        .rtt_ms = tb_u16(item + 4),
                                        .samples = tb_u16(item + 6),
                                        .measured = now - age};
        }
        return tb_band_prepare(&band, now, tb_u64(p), p[8], p[9], links, links + 2);
    }
    case TB_BAND_COMMIT:
        return f->size == 12 ? tb_band_commit(&band, now, tb_u64(p), tb_u32(p + 8)) : TB_INVALID;
    case TB_BAND_CONFIRM: {
        if (f->size != 8)
            return TB_INVALID;
        uint8_t channel = tb_wifi_channel();
        return tb_band_confirm(&band, now, tb_u64(p), tb_wifi_ready_on_channel(channel), channel, tb_wifi_rssi(),
                               tb_wifi_he20());
    }
    case TB_BAND_CANCEL:
        return f->size == 8 ? tb_band_cancel(&band, now, tb_u64(p)) : TB_INVALID;
    case TB_BAND_FINALIZE: {
        if (f->size != 8)
            return TB_INVALID;
        uint64_t id = tb_u64(p);
        if (band.stage == TB_BAND_CONFIRMED && band.id == id && now < band.deadline &&
            (tb_wifi_channel() != band.channel || !tb_wifi_ready_on_channel(band.channel) ||
             tb_wifi_rssi() < TB_BAND_CONFIRM_MIN_RSSI || !tb_wifi_he20()))
            return TB_STATE;
        return tb_band_finalize(&band, now, id);
    }
    case TB_REBOOT:
        if (!empty(f))
            return TB_INVALID;
        tb_io_release();
        tb_dap_reset();
        restart_at = now + 500;
        return TB_OK;
    default:
        return TB_UNSUPPORTED;
    }
}
static bool authorized(httpd_req_t *request)
{
    char value[72];
    if (httpd_req_get_hdr_value_len(request, "Authorization") != 71 ||
        httpd_req_get_hdr_value_str(request, "Authorization", value, sizeof value) != ESP_OK)
        return false;
    unsigned difference = 0;
    for (unsigned i = 0; i < 7; i++)
        difference |= (uint8_t)value[i] ^ (uint8_t)"Bearer "[i];
    for (unsigned i = 0; i < 64; i++)
        difference |= (uint8_t)value[7 + i] ^ TB_AUTH_TOKEN[i];
    return difference == 0;
}

/* rpc_mutex is held by the caller for the complete request and response lifetime. */
static enum tb_status execute_rpc_serialized(size_t received, size_t *response_size)
{
    struct tb_frame frame;
    if (!response_size || tb_decode(request_buffer, received, &frame) != TB_OK)
        return TB_INVALID;
    if (xSemaphoreTake(mutex, pdMS_TO_TICKS(500)) != pdTRUE)
        return TB_BUSY;

    uint64_t now = now_ms();
    reap(now);
    if (previous_size == received && now - previous_at < 60000 && !memcmp(previous_request, request_buffer, received)) {
        memcpy(response_buffer, previous_response, previous_response_size);
        *response_size = previous_response_size;
    } else if (previous_size && now - previous_at < 60000 && frame.request == tb_u32(previous_request + 8) &&
               frame.op == previous_request[5] && frame.lease == tb_u64(previous_request + 16)) {
        *response_size = tb_encode(response_buffer, &frame, TB_CONFLICT, 0);
    } else {
        size_t size = 0;
        enum tb_status status = dispatch(&frame, response_buffer + TB_HEADER_SIZE, &size, now);
        *response_size = tb_encode(response_buffer, &frame, status, size);
        if (!*response_size) {
            xSemaphoreGive(mutex);
            return TB_IO;
        }
        if (status == TB_OK && frame.op != TB_INFO && frame.op != TB_CONFIG && frame.op != TB_OTA_STATUS &&
            frame.op != TB_WIFI_SCAN && frame.op != TB_TARGET_INFO && frame.op != TB_TARGET_OTA_STATUS) {
            memcpy(previous_request, request_buffer, received);
            previous_size = received;
            memcpy(previous_response, response_buffer, *response_size);
            previous_response_size = *response_size;
            previous_at = now;
        }
    }
    xSemaphoreGive(mutex);
    return *response_size ? TB_OK : TB_IO;
}

static esp_err_t send_http_bytes(httpd_req_t *request, const uint8_t *data, size_t size)
{
    while (size) {
        int count = httpd_send(request, (const char *)data, size);
        if (count <= 0 || (size_t)count > size)
            return ESP_FAIL;
        data += (size_t)count;
        size -= (size_t)count;
    }
    return ESP_OK;
}

/* The request is no longer needed after execution; reuse its buffer to coalesce TLS writes. */
static esp_err_t send_rpc_response(httpd_req_t *request, size_t response_size)
{
    if (response_size > sizeof response_buffer)
        return ESP_FAIL;
    int header_size = snprintf((char *)request_buffer, 128,
                               "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\n"
                               "Cache-Control: no-store\r\nContent-Length: %u\r\n\r\n",
                               (unsigned)response_size);
    if (header_size <= 0 || header_size >= 128)
        return ESP_FAIL;
    size_t first = sizeof request_buffer - (size_t)header_size;
    if (first > response_size)
        first = response_size;
    memcpy(request_buffer + header_size, response_buffer, first);
    if (send_http_bytes(request, request_buffer, (size_t)header_size + first) != ESP_OK)
        return ESP_FAIL;
    return send_http_bytes(request, response_buffer + first, response_size - first);
}

static esp_err_t rpc(httpd_req_t *request)
{
    if (!authorized(request)) {
        httpd_resp_set_hdr(request, "Connection", "close");
        httpd_resp_send_err(request, HTTPD_401_UNAUTHORIZED, "Authentication required");
        return ESP_FAIL;
    }
    char content_type[32];
    if (request->content_len < TB_HEADER_SIZE || request->content_len > sizeof request_buffer ||
        httpd_req_get_hdr_value_str(request, "Content-Type", content_type, sizeof content_type) != ESP_OK ||
        strcmp(content_type, "application/octet-stream")) {
        httpd_resp_set_hdr(request, "Connection", "close");
        httpd_resp_send_err(request, HTTPD_400_BAD_REQUEST, "Invalid frame or content type");
        return ESP_FAIL;
    }
    // Maximum responses can still span writes; avoid waiting for delayed ACKs.
    int nodelay = 1;
    if (setsockopt(httpd_req_to_sockfd(request), IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof nodelay) != 0)
        return ESP_FAIL;
    // The HTTP server can run two handlers, while the bounded frame buffers are shared.
    // Serialize only the buffer lifetime; the control mutex still protects device state.
    if (xSemaphoreTake(rpc_mutex, pdMS_TO_TICKS(5000)) != pdTRUE) {
        httpd_resp_send_err(request, HTTPD_500_INTERNAL_SERVER_ERROR, "RPC busy");
        return ESP_FAIL;
    }
    uint64_t started = now_ms();
    size_t received = 0;
    while (received < request->content_len) {
        if (now_ms() - started > 5000) {
            xSemaphoreGive(rpc_mutex);
            return ESP_FAIL;
        }
        int count = httpd_req_recv(request, (char *)request_buffer + received, request->content_len - received);
        if (count <= 0 || now_ms() - started > 5000) {
            xSemaphoreGive(rpc_mutex);
            return ESP_FAIL;
        }
        received += (size_t)count;
    }
    size_t response_size = 0;
    if (execute_rpc_serialized(received, &response_size) != TB_OK) {
        xSemaphoreGive(rpc_mutex);
        httpd_resp_send_err(request, HTTPD_400_BAD_REQUEST, "Invalid frame");
        return ESP_FAIL;
    }
    esp_err_t result = send_rpc_response(request, response_size);
    xSemaphoreGive(rpc_mutex);
    return result;
}

#define TB_LINK_SPI_TIMEOUT_MS 100u

#if TB_PEER_ENABLED
#define TB_PEER_HTTP_HEADER_MAX 1024u
#define TB_PEER_IDLE_TIMEOUT_MS 15000u
#define TB_PEER_HOST_CHECK_MS 1000u

static uint8_t peer_http_buffer[TB_PEER_HTTP_HEADER_MAX + TB_HEADER_SIZE + TB_MAX_PAYLOAD];
/* Only link_service_task may use or release this authenticated connection. */
static struct
{
    esp_tls_t *tls;
    int socket_fd;
    char host[254];
    uint64_t last_used;
    uint64_t checked_at;
} peer_connection = {.socket_fd = -1};

static void peer_connection_close(void)
{
    if (peer_connection.tls)
        (void)esp_tls_conn_destroy(peer_connection.tls);
    memset(&peer_connection, 0, sizeof(peer_connection));
    peer_connection.socket_fd = -1;
}

static bool set_socket_timeout(int socket_fd, uint64_t deadline)
{
    uint64_t now = now_ms();
    if (now >= deadline)
        return false;
    uint64_t remaining_ms = deadline - now;
    struct timeval timeout = {.tv_sec = (time_t)(remaining_ms / 1000),
                              .tv_usec = (suseconds_t)((remaining_ms % 1000) * 1000)};
    return setsockopt(socket_fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout)) == 0 &&
           setsockopt(socket_fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout)) == 0;
}

static bool peer_write_all(esp_tls_t *tls, int socket_fd, uint64_t deadline, const uint8_t *data, size_t size)
{
    size_t sent = 0;
    while (sent < size) {
        if (!set_socket_timeout(socket_fd, deadline))
            return false;
        size_t chunk = size - sent;
        if (chunk > MBEDTLS_SSL_OUT_CONTENT_LEN)
            chunk = MBEDTLS_SSL_OUT_CONTENT_LEN;
        ssize_t count = esp_tls_conn_write(tls, data + sent, chunk);
        if (count <= 0)
            return false;
        sent += (size_t)count;
    }
    return true;
}

static ssize_t peer_read_some(esp_tls_t *tls, int socket_fd, uint64_t deadline, uint8_t *data, size_t capacity)
{
    if (!capacity || !set_socket_timeout(socket_fd, deadline))
        return -1;
    return esp_tls_conn_read(tls, data, capacity);
}

static size_t peer_hosts(char hosts[4][254])
{
#if TB_PEER_ENABLED
    if (strcmp(TB_PEER_HOST, "auto")) {
        snprintf(hosts[0], 254, "%s", TB_PEER_HOST);
        return 1;
    }
    if (!tb_wifi_is_ap())
        return 0;
    wifi_sta_list_t stations;
    wifi_sta_mac_ip_list_t addresses;
    if (esp_wifi_ap_get_sta_list(&stations) != ESP_OK || stations.num <= 0 || stations.num > ESP_WIFI_MAX_CONN_NUM ||
        esp_wifi_ap_get_sta_list_with_ip(&stations, &addresses) != ESP_OK || addresses.num <= 0)
        return 0;
    size_t count = (size_t)(stations.num < addresses.num ? stations.num : addresses.num);
    if (count > 4)
        count = 4;
    size_t used = 0;
    for (size_t i = 0; i < count; i++) {
        if (!addresses.sta[i].ip.addr)
            continue;
        snprintf(hosts[used], 254, IPSTR, IP2STR(&addresses.sta[i].ip));
        if (hosts[used][0])
            used++;
    }
    return used;
#else
    (void)hosts;
    return 0;
#endif
}

static bool peer_host_present(char hosts[4][254], size_t count)
{
    for (size_t i = 0; i < count; i++) {
        if (!strcmp(hosts[i], peer_connection.host))
            return true;
    }
    return false;
}

static void peer_connection_reap(void)
{
    if (!peer_connection.tls)
        return;
    uint64_t now = now_ms();
    if (!tb_wifi_is_ap() || !tb_wifi_ready() || now - peer_connection.last_used >= TB_PEER_IDLE_TIMEOUT_MS) {
        peer_connection_close();
        return;
    }
    if (now - peer_connection.checked_at >= TB_PEER_HOST_CHECK_MS) {
        char hosts[4][254] = {{0}};
        size_t host_count = peer_hosts(hosts);
        if (!peer_host_present(hosts, host_count))
            peer_connection_close();
        else
            peer_connection.checked_at = now;
    }
}

static bool peer_tls_identity_matches(esp_tls_t *tls)
{
#if TB_PEER_ENABLED
    mbedtls_ssl_context *ssl = esp_tls_get_ssl_context(tls);
    const mbedtls_x509_crt *certificate = ssl ? mbedtls_ssl_get_peer_cert(ssl) : NULL;
    if (!certificate || !certificate->raw.p || !certificate->raw.len || mbedtls_ssl_get_verify_result(ssl) != 0)
        return false;
    uint8_t digest[32];
    size_t digest_size = 0;
    if (psa_hash_compute(PSA_ALG_SHA_256, certificate->raw.p, certificate->raw.len, digest, sizeof(digest),
                         &digest_size) != PSA_SUCCESS ||
        digest_size != sizeof(digest))
        return false;
    uint8_t difference = 0;
    for (size_t i = 0; i < sizeof(digest); i++)
        difference |= digest[i] ^ TB_PEER_CERT_SHA256[i];
    return difference == 0;
#else
    (void)tls;
    return false;
#endif
}

static bool peer_http_token(unsigned char value)
{
    return (value >= 'a' && value <= 'z') || (value >= 'A' && value <= 'Z') || (value >= '0' && value <= '9') ||
           (value && strchr("!#$%&'*+-.^_`|~", value));
}

static bool peer_connection_header(const char *value, bool *close)
{
    for (;;) {
        while (*value == ' ' || *value == '\t')
            value++;
        const char *token = value;
        while (peer_http_token((unsigned char)*value))
            value++;
        size_t length = (size_t)(value - token);
        if (!length)
            return false;
        if (length == 5 && !strncasecmp(token, "close", 5))
            *close = true;
        while (*value == ' ' || *value == '\t')
            value++;
        if (!*value)
            return true;
        if (*value++ != ',')
            return false;
    }
}

static bool parse_peer_http_response(esp_tls_t *tls, int socket_fd, uint64_t deadline, uint8_t *body, size_t *body_size,
                                     bool *keep_alive)
{
    size_t received = 0, header_end = 0;
    while (!header_end) {
        if (received >= TB_PEER_HTTP_HEADER_MAX)
            return false;
        ssize_t count =
            peer_read_some(tls, socket_fd, deadline, peer_http_buffer + received, TB_PEER_HTTP_HEADER_MAX - received);
        if (count <= 0)
            return false;
        size_t first = received < 3 ? 3 : received;
        received += (size_t)count;
        for (size_t i = first; i < received; i++) {
            if (!memcmp(peer_http_buffer + i - 3, "\r\n\r\n", 4)) {
                header_end = i + 1;
                break;
            }
        }
    }

    char header[TB_PEER_HTTP_HEADER_MAX + 1];
    if (header_end >= sizeof(header) || memchr(peer_http_buffer, 0, header_end))
        return false;
    memcpy(header, peer_http_buffer, header_end);
    header[header_end] = 0;
    char *line = header;
    char *line_end = strstr(line, "\r\n");
    if (!line_end || (strncmp(line, "HTTP/1.1 200 ", 13) && strncmp(line, "HTTP/1.0 200 ", 13)))
        return false;
    bool http11 = !strncmp(line, "HTTP/1.1 ", 9), close = false;
    line = line_end + 2;
    bool have_length = false, have_type = false;
    size_t content_length = 0;
    while ((line_end = strstr(line, "\r\n")) != NULL && line_end != line) {
        *line_end = 0;
        char *colon = strchr(line, ':');
        if (!colon || colon == line)
            return false;
        for (char *name = line; name < colon; name++) {
            if (!peer_http_token((unsigned char)*name))
                return false;
        }
        if (!strncasecmp(line, "Content-Length:", 15)) {
            char *value = line + 15;
            while (*value == ' ' || *value == '\t')
                value++;
            if (have_length || *value < '0' || *value > '9')
                return false;
            size_t parsed = 0;
            while (*value >= '0' && *value <= '9') {
                parsed = parsed * 10 + (size_t)(*value++ - '0');
                if (parsed > TB_HEADER_SIZE + TB_MAX_PAYLOAD)
                    return false;
            }
            while (*value == ' ' || *value == '\t')
                value++;
            if (*value || parsed < TB_HEADER_SIZE)
                return false;
            have_length = true;
            content_length = parsed;
        } else if (!strncasecmp(line, "Content-Type:", 13)) {
            char *value = line + 13;
            while (*value == ' ' || *value == '\t')
                value++;
            if (have_type || strncasecmp(value, "application/octet-stream", 24))
                return false;
            value += 24;
            while (*value == ' ' || *value == '\t')
                value++;
            if (*value && *value != ';')
                return false;
            have_type = true;
        } else if (!strncasecmp(line, "Transfer-Encoding:", 18)) {
            return false;
        } else if (!strncasecmp(line, "Connection:", 11)) {
            if (!peer_connection_header(line + 11, &close))
                return false;
        }
        line = line_end + 2;
    }
    if (!have_length || !have_type || received < header_end || received - header_end > content_length)
        return false;
    size_t body_received = received - header_end;
    while (body_received < content_length) {
        size_t need = content_length - body_received;
        ssize_t count = peer_read_some(tls, socket_fd, deadline, peer_http_buffer + received, need);
        if (count <= 0)
            return false;
        received += (size_t)count;
        body_received += (size_t)count;
    }
    memcpy(body, peer_http_buffer + header_end, content_length);
    *body_size = content_length;
    *keep_alive = http11 && !close;
    return true;
}

static bool peer_response_matches(const uint8_t *request, size_t request_size, const uint8_t *response,
                                  size_t response_size)
{
    struct tb_frame frame;
    if (tb_decode(request, request_size, &frame) != TB_OK || response_size < TB_HEADER_SIZE ||
        memcmp(response, "TBC5", 4) || response[4] != 1 || response[5] != frame.op ||
        !(tb_u16(response + 6) & 0x8000u) || (tb_u16(response + 6) & 0x7fffu) > TB_TIMEOUT ||
        tb_u32(response + 8) != frame.request || tb_u64(response + 16) != frame.lease ||
        tb_u32(response + 12) != response_size - TB_HEADER_SIZE || tb_u32(response + 12) > TB_MAX_PAYLOAD)
        return false;
    return true;
}
#endif

static enum tb_link_status peer_rpc(const uint8_t *request, size_t request_size, uint8_t *response,
                                    size_t *response_size)
{
#if !TB_PEER_ENABLED
    (void)request;
    (void)request_size;
    (void)response;
    (void)response_size;
    return TB_LINK_UNAUTHORIZED;
#else
    const uint64_t deadline = now_ms() + TB_LINK_RPC_TIMEOUT_MS;
    peer_connection_reap();
    struct tb_frame rpc_frame;
    if (!request || !response || !response_size || tb_decode(request, request_size, &rpc_frame) != TB_OK)
        return TB_LINK_INVALID;
    if (!tb_wifi_is_ap() || !tb_wifi_ready())
        return TB_LINK_OFFLINE;

    char hosts[4][254] = {{0}};
    size_t host_count = peer_hosts(hosts);
    if (peer_connection.tls && !peer_host_present(hosts, host_count))
        peer_connection_close();
    if (!host_count)
        return TB_LINK_OFFLINE;
#ifdef TB_PEER_TRACE
    bool reused = peer_connection.tls != NULL;
#endif
    bool auth_failure = false;
    for (size_t i = 0; !peer_connection.tls && i < host_count; i++) {
        uint64_t now = now_ms();
        if (now >= deadline)
            return TB_LINK_TIMEOUT;
        uint64_t remaining = deadline - now;
        esp_tls_cfg_t config = {
            .cacert_buf = TB_PEER_CERT_PEM,
            .cacert_bytes = sizeof(TB_PEER_CERT_PEM),
            .timeout_ms = (int)(remaining < 2000 ? remaining : 2000),
            .common_name = "TetherBench C5",
        };
        esp_tls_t *tls = esp_tls_init();
        if (!tls)
            return TB_LINK_BUSY;
        int connected = esp_tls_conn_new_sync(hosts[i], (int)strlen(hosts[i]), TB_PEER_PORT, &config, tls);
        if (connected != 1) {
            (void)esp_tls_conn_destroy(tls);
            continue;
        }
        if (!peer_tls_identity_matches(tls)) {
            auth_failure = true;
            (void)esp_tls_conn_destroy(tls);
            if (strcmp(TB_PEER_HOST, "auto"))
                return TB_LINK_UNAUTHORIZED;
            continue;
        }
        int socket_fd = -1;
        if (esp_tls_get_conn_sockfd(tls, &socket_fd) != ESP_OK || socket_fd < 0) {
            (void)esp_tls_conn_destroy(tls);
            return TB_LINK_IO;
        }
        peer_connection.tls = tls;
        peer_connection.socket_fd = socket_fd;
        memcpy(peer_connection.host, hosts[i], sizeof(peer_connection.host));
        peer_connection.last_used = peer_connection.checked_at = now_ms();
    }
    if (!peer_connection.tls)
        return now_ms() >= deadline ? TB_LINK_TIMEOUT : auth_failure ? TB_LINK_UNAUTHORIZED : TB_LINK_OFFLINE;
#ifdef TB_PEER_TRACE
    uint64_t connected_at = now_ms();
#endif
    int header_size =
        snprintf((char *)peer_http_buffer, TB_PEER_HTTP_HEADER_MAX,
                 "POST /v1/rpc HTTP/1.1\r\nHost: %s:%u\r\n"
                 "Authorization: Bearer %s\r\n"
                 "Content-Type: application/octet-stream\r\n"
                 "Content-Length: %u\r\nConnection: keep-alive\r\n\r\n",
                 peer_connection.host, (unsigned)TB_PEER_PORT, (const char *)TB_PEER_TOKEN, (unsigned)request_size);
    if (header_size < 0 || (size_t)header_size >= TB_PEER_HTTP_HEADER_MAX) {
        peer_connection_close();
        return TB_LINK_INVALID;
    }
    memcpy(peer_http_buffer + header_size, request, request_size);
    /* Once a write is attempted, a stale connection must never replay this RPC. */
    bool sent = peer_write_all(peer_connection.tls, peer_connection.socket_fd, deadline, peer_http_buffer,
                               (size_t)header_size + request_size);
#ifdef TB_PEER_TRACE
    uint64_t written_at = now_ms();
#endif
    size_t received_size = 0;
    bool keep_alive = false;
    bool received = sent && parse_peer_http_response(peer_connection.tls, peer_connection.socket_fd, deadline, response,
                                                     &received_size, &keep_alive);
#ifdef TB_PEER_TRACE
    ESP_LOGI("peer_trace", "reused=%u connect_ms=%" PRIu64 " write_ms=%" PRIu64 " response_ms=%" PRIu64,
             (unsigned)reused, connected_at - (deadline - TB_LINK_RPC_TIMEOUT_MS), written_at - connected_at,
             now_ms() - written_at);
#endif
    if (!received || now_ms() >= deadline) {
        peer_connection_close();
        return now_ms() >= deadline ? TB_LINK_TIMEOUT : TB_LINK_IO;
    }
    if (!peer_response_matches(request, request_size, response, received_size)) {
        peer_connection_close();
        return TB_LINK_INVALID;
    }
    *response_size = received_size;
    peer_connection.last_used = now_ms();
    if (!keep_alive)
        peer_connection_close();
    return TB_LINK_OK;
#endif
}

static enum tb_link_status link_rpc(void *context, uint8_t op, const uint8_t *request, size_t request_size,
                                    uint8_t *response, size_t *response_size)
{
    (void)context;
    if (op == TB_LINK_PEER_WRITE)
        return peer_rpc(request, request_size, response, response_size);
    if (op != TB_LINK_LOCAL_WRITE || !request || !response || !response_size || request_size < TB_HEADER_SIZE ||
        request_size > sizeof(request_buffer))
        return TB_LINK_INVALID;
    if (xSemaphoreTake(rpc_mutex, pdMS_TO_TICKS(5000)) != pdTRUE)
        return TB_LINK_BUSY;
    memcpy(request_buffer, request, request_size);
    enum tb_status status = execute_rpc_serialized(request_size, response_size);
    if (status == TB_OK)
        memcpy(response, response_buffer, *response_size);
    xSemaphoreGive(rpc_mutex);
    return status == TB_OK ? TB_LINK_OK : (status == TB_BUSY ? TB_LINK_BUSY : TB_LINK_INVALID);
}

static void link_service_task(void *arg)
{
    (void)arg;
    struct tb_link_frame outbound = {0};
    bool outbound_valid = false;
    bool transport_failed = false;
    uint8_t ping[8];
    for (;;) {
#if TB_PEER_ENABLED
        peer_connection_reap();
#endif
        struct tb_link_frame inbound = {0};
        enum tb_link_status status =
            tb_probe_link_xfer(outbound_valid ? &outbound : NULL, &inbound, TB_LINK_SPI_TIMEOUT_MS);
        if (status == TB_LINK_TIMEOUT)
            continue;
        if (status == TB_LINK_IO || status == TB_LINK_OFFLINE) {
            if (!transport_failed)
                ESP_LOGW("link", "P4 SPI transport unavailable (%u); retaining link resources", (unsigned)status);
            transport_failed = true;
            vTaskDelay(pdMS_TO_TICKS(TB_LINK_SPI_TIMEOUT_MS));
            continue;
        }
        transport_failed = false;
        const struct tb_link_frame *request = status == TB_LINK_OK ? &inbound : NULL;
        // A decoded PING with zero total also has zero offset and length.
        bool is_ping = request && request->op == TB_LINK_PING && !request->flags && !request->total;
        if (is_ping) {
            memset(ping, 0, sizeof(ping));
            ping[0] = tb_wifi_is_ap() ? 1 : 0;
            ping[1] = (uint8_t)tb_probe_link_get_profile();
            ping[2] = tb_wifi_ready() ? 1 : 0;
            ping[3] = tb_wifi_channel();
            ping[4] = (uint8_t)(int8_t)tb_wifi_rssi();
        }
        tb_link_service_process(&link_service, request, now_ms(), is_ping ? ping : NULL, link_rpc, NULL, &outbound);
        outbound_valid = tb_link_frame_valid(&outbound);
        if (!outbound_valid)
            memset(&outbound, 0, sizeof(outbound));
    }
}

static void control(void *arg)
{
    (void)arg;
    for (;;) {
        if (xSemaphoreTake(mutex, pdMS_TO_TICKS(100)) == pdTRUE) {
            uint64_t now = now_ms();
            reap(now);
            update_band(now);
            tb_wifi_tick(now);
            if (restart_at && now >= restart_at) {
                tb_io_release();
                tb_dap_reset();
                esp_restart();
            }
            if (boot_deadline && now >= boot_deadline && tb_ota_pending_boot()) {
                tb_io_release();
                tb_dap_reset();
                ESP_LOGE("ota", "Boot confirmation timed out; rolling back");
                esp_ota_mark_app_invalid_rollback_and_reboot();
            }
            xSemaphoreGive(mutex);
        }
        vTaskDelay(pdMS_TO_TICKS(100));
    }
}
static void discover(void *arg)
{
    (void)arg;
    int socket_fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (socket_fd < 0) {
        vTaskDelete(NULL);
        return;
    }
    struct sockaddr_in address = {.sin_family = AF_INET, .sin_port = htons(4440), .sin_addr.s_addr = htonl(INADDR_ANY)};
    if (bind(socket_fd, (struct sockaddr *)&address, sizeof address) < 0) {
        close(socket_fd);
        vTaskDelete(NULL);
        return;
    }
    uint64_t last = 0;
    for (;;) {
        uint8_t query[17];
        struct sockaddr_in peer;
        socklen_t peer_size = sizeof peer;
        int count = recvfrom(socket_fd, query, sizeof query, 0, (struct sockaddr *)&peer, &peer_size);
        uint64_t now = now_ms();
        if (count != 16 || memcmp(query, "TBC5DISC", 8) || now - last < 1000 || !tb_wifi_ready())
            continue;
        uint8_t reply[124] = {0};
        memcpy(reply, "TBC5HERE", 8);
        memcpy(reply + 8, query + 8, 8);
        snprintf((char *)reply + 16, 24, "%s", tb_wifi_id());
        tb_put16(reply + 40, 443);
        reply[42] = 1;
        reply[43] = tb_wifi_is_ap();
        memcpy(reply + 44, TB_CERT_SHA256, 32);
        // The discovery fingerprint is a hint only; clients verify their provisioned DER certificate pin.
        snprintf((char *)reply + 76, 32, "%s", esp_app_get_description()->version);
        snprintf((char *)reply + 108, 16, "%s", TB_BOARD_ID);
        sendto(socket_fd, reply, sizeof reply, 0, (struct sockaddr *)&peer, peer_size);
        last = now;
    }
}
esp_err_t tb_service_start_with_link(enum tb_probe_link_profile profile)
{
    if (profile != TB_PROBE_LINK_PROFILE_DISABLED && !tb_wifi_is_ap())
        return ESP_ERR_INVALID_STATE;
    if (psa_crypto_init() != PSA_SUCCESS)
        return ESP_FAIL;
    mutex = xSemaphoreCreateMutex();
    rpc_mutex = xSemaphoreCreateMutex();
    if (!mutex || !rpc_mutex) {
        release_service_mutexes();
        return ESP_ERR_NO_MEM;
    }
    tb_io_release();
    esp_err_t link_status = tb_probe_link_init(
        &(struct tb_probe_link_config){.enabled = profile != TB_PROBE_LINK_PROFILE_DISABLED, .profile = profile});
    if (link_status != ESP_OK) {
        release_service_mutexes();
        return link_status;
    }
    tb_dap_init();
    esp_err_t status = tb_ota_init();
    ota_available = status == ESP_OK;
    if (!ota_available)
        ESP_LOGE("ota", "Journal unavailable: %s; updates disabled", esp_err_to_name(status));
    enum tb_status target_status = tb_target_ota_init();
    if (target_status != TB_OK)
        ESP_LOGE("target_ota", "Recovery journal unavailable (%d); target resources locked", target_status);
    if (tb_ota_pending_boot())
        boot_deadline = now_ms() + 45000;
    httpd_ssl_config_t config = HTTPD_SSL_CONFIG_DEFAULT();
    config.servercert = server_cert_start;
    config.servercert_len = server_cert_end - server_cert_start;
    config.prvtkey_pem = server_key_start;
    config.prvtkey_len = server_key_end - server_key_start;
    config.httpd.max_open_sockets = 2;
    config.httpd.lru_purge_enable = true;
    config.httpd.stack_size = 10240;
    config.httpd.recv_wait_timeout = 2;
    config.httpd.send_wait_timeout = 2;
    config.httpd.max_uri_handlers = 2;
    config.tls_handshake_timeout_ms = 5000;
    httpd_handle_t server = NULL;
    status = httpd_ssl_start(&server, &config);
    if (status != ESP_OK) {
        cleanup_start_failure(server);
        return status;
    }
    httpd_uri_t endpoint = {.uri = "/v1/rpc", .method = HTTP_POST, .handler = rpc};
    status = httpd_register_uri_handler(server, &endpoint);
    if (status != ESP_OK) {
        cleanup_start_failure(server);
        return status;
    }
    TaskHandle_t control_task = NULL;
    if (xTaskCreate(control, "probe_control", 4096, NULL, 4, &control_task) != pdPASS) {
        cleanup_start_failure(server);
        return ESP_ERR_NO_MEM;
    }
    TaskHandle_t discovery_task = NULL;
    if (xTaskCreate(discover, "probe_discovery", 3072, NULL, 3, &discovery_task) != pdPASS) {
        vTaskDelete(control_task);
        cleanup_start_failure(server);
        return ESP_ERR_NO_MEM;
    }
    if (profile != TB_PROBE_LINK_PROFILE_DISABLED) {
        tb_link_service_reset(&link_service);
        TaskHandle_t link_task = NULL;
        if (xTaskCreate(link_service_task, "probe_spi_link", 10240, NULL, 4, &link_task) != pdPASS) {
            vTaskDelete(discovery_task);
            vTaskDelete(control_task);
            cleanup_start_failure(server);
            return ESP_ERR_NO_MEM;
        }
    }
    ESP_LOGI("probe", "TLS RPC :443/v1/rpc; discovery UDP :4440; target pins are unassigned");
    return ESP_OK;
}

esp_err_t tb_service_start(void)
{
    return tb_service_start_with_link(TB_PROBE_LINK_PROFILE_DISABLED);
}
