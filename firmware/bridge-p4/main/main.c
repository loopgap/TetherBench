#include "bridge_frame.h"
#include "bridge_link.h"
#include "tb_link.h"

#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "tinyusb.h"
#include "tinyusb_cdc_acm.h"
#include "tinyusb_default_config.h"
#include <stdatomic.h>
#include <string.h>

#if CONFIG_TINYUSB_VENDOR_COUNT
#include "esp_random.h"
#include "esp_timer.h"
#include "native_rpc.h"
#include "native_usb.h"
#include "tb_dap_packet.h"
#endif

static const char *TAG = "tb-p4";
#define REQUEST_QUEUE_DEPTH 4u
#define LINK_TIMEOUT_MS TB_LINK_BRIDGE_TIMEOUT_MS
#define USB_TX_TIMEOUT_MS 1000u

enum queued_kind { QUEUED_LEGACY, QUEUED_LINK, QUEUED_NATIVE };
struct queued_request {
    enum queued_kind kind;
    unsigned epoch;
    TickType_t queued_at;
    union {
        struct tb_bridge_frame legacy;
        struct tb_link_frame link;
#if CONFIG_TINYUSB_VENDOR_COUNT
        struct {
            uint8_t bytes[TB_NATIVE_PACKET];
            uint16_t length;
        } dap;
#endif
    } frame;
};

struct queued_error {
    enum queued_kind kind;
    unsigned epoch;
    uint32_t sequence;
    uint8_t op, status;
};

static QueueHandle_t request_queue, error_queue;
static struct tb_bridge_cdc_stream parser;
static uint8_t cdc_input[CONFIG_TINYUSB_CDC_RX_BUFSIZE];
static uint8_t cdc_output[TB_LINK_FRAME_BYTES];
static atomic_uint connection_epoch;
static atomic_bool cdc_tx_fault;
static unsigned active_epoch;
static struct queued_request active_request;
static struct tb_link_frame link_received;
static uint8_t link_tx[TB_LINK_FRAME_BYTES], link_rx[TB_LINK_FRAME_BYTES];
#if CONFIG_TINYUSB_VENDOR_COUNT
#define NATIVE_LEASE_MS 60000u
#define NATIVE_WINDOW_US (45LL * 1000000)
/* Values 1..512 are the number of bytes still owned by the IN endpoint. */
enum { BULK_IDLE = 0, BULK_QUEUED = TB_NATIVE_PACKET + 1, BULK_FAULT };
static atomic_uint bulk_state;
static atomic_uint bulk_started;
/* The STA continues scanning across CDC owner changes. Only the SPI worker observes replies. */
static int64_t scan_busy_until;
/* Only the SPI worker owns the lease. USB callbacks invalidate it via connection_epoch. */
static struct {
    unsigned epoch;
    uint64_t lease;
    int64_t valid_until;
    bool fault;
} native;
#endif

static bool create_queues(void)
{
    request_queue = xQueueCreate(REQUEST_QUEUE_DEPTH, sizeof(struct queued_request));
    if (!request_queue)
        return false;
    error_queue = xQueueCreate(REQUEST_QUEUE_DEPTH, sizeof(struct queued_error));
    if (!error_queue) {
        vQueueDelete(request_queue);
        request_queue = NULL;
        return false;
    }
    return true;
}

static bool connection_current(void)
{
    return active_epoch == atomic_load(&connection_epoch) && !atomic_load(&cdc_tx_fault);
}

static void send_bytes(const uint8_t *wire, size_t length)
{
    const TickType_t start = xTaskGetTickCount();
    size_t sent = 0;
    while (sent < length && connection_current()) {
        sent += tinyusb_cdcacm_write_queue(TINYUSB_CDC_ACM_0, wire + sent, length - sent);
        esp_err_t error = tinyusb_cdcacm_write_flush(TINYUSB_CDC_ACM_0, 0);
        if (!connection_current()) {
            (void)tud_cdc_n_write_clear(TINYUSB_CDC_ACM_0);
            return;
        }
        if (error != ESP_OK && error != ESP_ERR_NOT_FINISHED) break;
        if (sent == length) return;
        if (xTaskGetTickCount() - start >= pdMS_TO_TICKS(USB_TX_TIMEOUT_MS)) break;
        vTaskDelay(1);
    }
    if (connection_current()) {
        atomic_store(&cdc_tx_fault, true);
        (void)tud_cdc_n_write_clear(TINYUSB_CDC_ACM_0);
        ESP_LOGW(TAG, "CDC response incomplete; reconnect before sending more requests");
    }
}

static void send_legacy(const struct tb_bridge_frame *frame)
{
    tb_bridge_encode(frame, cdc_output);
    send_bytes(cdc_output, TB_BRIDGE_FRAME_BYTES);
}

static void send_link(const struct tb_link_frame *frame)
{
    if (tb_link_encode(frame, cdc_output)) send_bytes(cdc_output, TB_LINK_FRAME_BYTES);
}

static void queue_error(enum queued_kind kind, uint8_t op, uint32_t sequence, uint8_t status)
{
    struct queued_error error = {.kind = kind, .epoch = atomic_load(&connection_epoch),
                                 .op = op, .sequence = sequence, .status = status};
    if (xQueueSend(error_queue, &error, 0) != pdTRUE) {
#if CONFIG_TINYUSB_VENDOR_COUNT
        if (kind == QUEUED_NATIVE) atomic_store(&bulk_state, BULK_FAULT);
#endif
        ESP_LOGW(TAG, "USB error queue full; discarded response");
    }
}

static void send_legacy_error(uint16_t sequence, uint8_t status)
{
    struct tb_bridge_frame response = {.opcode = TB_BRIDGE_ERROR, .sequence = sequence,
                                       .length = 1, .payload = {status}};
    send_legacy(&response);
}

static void send_link_error(const struct tb_link_frame *request, enum tb_link_status status)
{
    struct tb_link_frame response = {.op = request->op,
                                     .flags = TB_LINK_RESPONSE_FLAG | (uint16_t)status,
                                     .sequence = request->sequence};
    send_link(&response);
}

static bool enqueue_legacy(const uint8_t wire[TB_BRIDGE_FRAME_BYTES], void *context)
{
    (void)context;
    struct queued_request request = {.kind = QUEUED_LEGACY, .epoch = atomic_load(&connection_epoch),
                                     .queued_at = xTaskGetTickCount()};
    if (!tb_bridge_decode(wire, &request.frame.legacy)) {
        queue_error(QUEUED_LEGACY, 0, 0, TB_BRIDGE_BAD_LENGTH);
        return true;
    }
    if (xQueueSend(request_queue, &request, 0) != pdTRUE)
        queue_error(QUEUED_LEGACY, 0, request.frame.legacy.sequence, TB_BRIDGE_QUEUE_FULL);
    return true;
}

static void enqueue_link(const uint8_t wire[TB_LINK_FRAME_BYTES])
{
    struct queued_request request = {.kind = QUEUED_LINK, .epoch = atomic_load(&connection_epoch),
                                     .queued_at = xTaskGetTickCount()};
    if (!tb_link_decode(wire, &request.frame.link) || request.frame.link.flags != 0) {
        ESP_LOGW(TAG, "discarded invalid link frame");
        return;
    }
    if (xQueueSend(request_queue, &request, 0) != pdTRUE)
        queue_error(QUEUED_LINK, request.frame.link.op, request.frame.link.sequence, TB_LINK_BUSY);
}

static bool enqueue_cdc_frame(const uint8_t *wire, size_t length, void *context)
{
    (void)context;
    if (length == TB_LINK_FRAME_BYTES) enqueue_link(wire);
    else if (length == TB_BRIDGE_FRAME_BYTES) (void)enqueue_legacy(wire, NULL);
    else return false;
    return true;
}

static void parser_feed(const uint8_t *data, size_t length)
{
    if (atomic_load(&cdc_tx_fault)) return;
    if (!tb_bridge_cdc_stream_feed(&parser, data, length, enqueue_cdc_frame, NULL))
        ESP_LOGW(TAG, "CDC frame parser rejected invalid stream state");
}

static void reset_cdc_connection(void)
{
    atomic_fetch_add(&connection_epoch, 1);
    memset(&parser, 0, sizeof parser);
    (void)xQueueReset(request_queue);
    (void)xQueueReset(error_queue);
#if CONFIG_TINYUSB_VENDOR_COUNT
    /* A line-state notification does not cancel an IN transfer owned by USB. */
    unsigned queued = BULK_QUEUED;
    atomic_compare_exchange_strong(&bulk_state, &queued, BULK_IDLE);
#endif
    if (tinyusb_cdcacm_initialized(TINYUSB_CDC_ACM_0)) {
        tud_cdc_n_read_flush(TINYUSB_CDC_ACM_0);
        (void)tud_cdc_n_write_clear(TINYUSB_CDC_ACM_0);
    }
    atomic_store(&cdc_tx_fault, false);
}

static void cdc_line_state(int itf, cdcacm_event_t *event)
{
    (void)event;
    if (itf == TINYUSB_CDC_ACM_0) reset_cdc_connection();
}

static void usb_event(tinyusb_event_t *event, void *context)
{
    (void)context;
    if (event->id == TINYUSB_EVENT_ATTACHED || event->id == TINYUSB_EVENT_DETACHED) {
        reset_cdc_connection();
#if CONFIG_TINYUSB_VENDOR_COUNT
        atomic_store(&bulk_state, BULK_IDLE);
#endif
    }
}

static void cdc_rx(int itf, cdcacm_event_t *event)
{
    (void)event;
    size_t received = 0;
    if (itf != TINYUSB_CDC_ACM_0 ||
        tinyusb_cdcacm_read(itf, cdc_input, sizeof cdc_input, &received) != ESP_OK || !received)
        return;
    parser_feed(cdc_input, received);
}

static bool link_round_trip(const struct tb_link_frame *outbound, struct tb_link_frame *received,
                            bool *transmitted, bool *timed_out, TickType_t queued_at)
{
    const TickType_t budget = pdMS_TO_TICKS(LINK_TIMEOUT_MS);
    *timed_out = false;
    if (outbound) {
        if (!tb_link_encode(outbound, link_tx)) return false;
    } else {
        memset(link_tx, 0, sizeof link_tx);
    }
    TickType_t elapsed = xTaskGetTickCount() - queued_at;
    if (elapsed >= budget) { *timed_out = true; return false; }
    uint32_t remaining_ms = pdTICKS_TO_MS(budget - elapsed);
    if (!remaining_ms) { *timed_out = true; return false; }
    bool ready = tb_bridge_link_wait_ready(remaining_ms);
    /* Return unclocked readiness so a new request can reserve it after reconnect. */
    if (!connection_current()) { tb_bridge_link_release_ready(); return false; }
    if (xTaskGetTickCount() - queued_at >= budget) { tb_bridge_link_release_ready(); *timed_out = true; return false; }
    if (!ready) { tb_bridge_link_release_ready(); return false; }
    *transmitted = true;
    if (!tb_bridge_link_transfer(link_tx, link_rx)) return false;
    /* The slave prepared the simultaneous RX frame before seeing this request. */
    if (outbound || !tb_link_decode(link_rx, received)) memset(received, 0, sizeof(*received));
    return true;
}

static enum tb_link_status exchange_link(const struct tb_link_frame *request, TickType_t queued_at,
                                         struct tb_link_frame *received)
{
    if (xTaskGetTickCount() - queued_at >= pdMS_TO_TICKS(LINK_TIMEOUT_MS)) return TB_LINK_TIMEOUT;
    if (!tb_bridge_link_is_online() && !tb_bridge_link_init()) return TB_LINK_OFFLINE;

    bool request_transmitted = false;
    for (unsigned transaction = 0; transaction < 3; ++transaction) {
        bool transmitted = false, timed_out = false;
        if (!link_round_trip(transaction ? NULL : request, received, &transmitted, &timed_out, queued_at)) {
            if (transmitted) return TB_LINK_IO;
            return timed_out || request_transmitted ? TB_LINK_TIMEOUT : TB_LINK_OFFLINE;
        }
        if (xTaskGetTickCount() - queued_at >= pdMS_TO_TICKS(LINK_TIMEOUT_MS)) return TB_LINK_TIMEOUT;
        request_transmitted = true;
        if (received->sequence == request->sequence && received->op == request->op &&
            (received->flags & TB_LINK_RESPONSE_FLAG)) return TB_LINK_OK;
    }
    return TB_LINK_TIMEOUT;
}

#if CONFIG_TINYUSB_VENDOR_COUNT
static unsigned bulk_status(void)
{
    unsigned state = atomic_load(&bulk_state);
    if (state > 0 && state <= TB_NATIVE_PACKET &&
        xTaskGetTickCount() - atomic_load(&bulk_started) >= pdMS_TO_TICKS(USB_TX_TIMEOUT_MS)) {
        if (atomic_compare_exchange_strong(&bulk_state, &state, BULK_FAULT)) return BULK_FAULT;
    }
    return state;
}

static bool native_exchange(const struct tb_link_frame *request, struct tb_link_frame *response)
{
    TickType_t start = active_request.queued_at;
    return connection_current() && bulk_status() != BULK_FAULT && exchange_link(request, start, response) == TB_LINK_OK &&
           connection_current() && xTaskGetTickCount() - start < pdMS_TO_TICKS(LINK_TIMEOUT_MS);
}

static enum tb_native_result peer_command(uint64_t lease, uint8_t op, const uint8_t *input,
                                          size_t size, uint8_t *output, size_t *length)
{
    static uint32_t sequence;
    if (!sequence) sequence = esp_random();
    if (++sequence == 0) sequence = 1;
    enum tb_native_result result = tb_native_rpc(native_exchange, sequence, lease, op, input, size,
                                                 output, length);
    if (result == TB_NATIVE_UNKNOWN || (op == C5_DAP && result == TB_NATIVE_REJECTED)) native.fault = true;
    return result;
}

static void observe_peer_scan(const struct tb_link_frame *request, const struct tb_link_frame *reply)
{
    enum { HEADER = 24, SCAN_BUSY = 0x8003, SCAN_OK = 0x8000 };
    static const uint8_t scan[] = {'T', 'B', 'C', '5', 1, 48};
    static uint32_t sequence;
    static uint16_t used;
    static uint8_t header[HEADER];
    if (reply->flags != TB_LINK_RESPONSE_FLAG) return;
    if (request->op == TB_LINK_PEER_WRITE || request->op == TB_LINK_LOCAL_WRITE || request->op == TB_LINK_CANCEL) {
        if (!request->offset) {
            sequence = request->sequence;
            used = 0;
            memset(header, 0, sizeof header);
        }
        /* Only empty RPCs can be scans. Count each acknowledged fragment once. */
        if (request->op == TB_LINK_PEER_WRITE && request->sequence == sequence && request->total == HEADER &&
            request->offset == used && request->length <= HEADER - used && !reply->length &&
            reply->offset == used + request->length && reply->total == HEADER) {
            memcpy(header + used, request->data, request->length);
            used = reply->offset;
        }
        return;
    }
    const uint8_t *p = reply->data;
    if (request->op != TB_LINK_READ || request->sequence != sequence || request->offset || reply->offset ||
        used != HEADER || memcmp(header, scan, sizeof scan) || tb_link_get16(header + 6) || tb_link_get32(header + 12) ||
        !(tb_link_get32(header + 16) || tb_link_get32(header + 20)) ||
        reply->length < HEADER || reply->length != reply->total || memcmp(p, scan, sizeof scan) ||
        memcmp(p + 8, header + 8, 4) || memcmp(p + 16, header + 16, 8) ||
        tb_link_get32(p + 12) != reply->length - (unsigned)HEADER) return;
    if (tb_link_get16(p + 6) == SCAN_BUSY && reply->length == HEADER)
        scan_busy_until = esp_timer_get_time() + 30000000LL;
    if (tb_link_get16(p + 6) == SCAN_OK && reply->length >= HEADER + 4) {
        uint32_t count = tb_link_get32(p + HEADER);
        if (count <= 16 && reply->length == HEADER + 4 + 16 * count) scan_busy_until = 0;
    }
}

static uint8_t control_native(const struct tb_bridge_frame *request)
{
    if (!request->sequence || request->length != 8) return TB_BRIDGE_BAD_LENGTH;
    for (size_t i = 8; i < sizeof request->payload; ++i)
        if (request->payload[i]) return TB_BRIDGE_BAD_LENGTH;
    uint64_t lease = tb_link_get32(request->payload) | ((uint64_t)tb_link_get32(request->payload + 4) << 32);
    if (!lease) return TB_BRIDGE_BAD_LENGTH;
    if (native.fault || bulk_status() == BULK_FAULT) return TB_BRIDGE_UNKNOWN;
    if (tud_speed_get() != TUSB_SPEED_HIGH) return TB_BRIDGE_LINK_OFFLINE;
    if (request->opcode == TB_BRIDGE_NATIVE_OPEN) {
        if (native.lease || atomic_load(&bulk_state) != BULK_IDLE) return TB_BRIDGE_BUSY;
        if (esp_timer_get_time() < scan_busy_until) return TB_BRIDGE_SCAN_BUSY;
    } else if (lease != native.lease) {
        return TB_BRIDGE_BUSY;
    }

    const bool close = request->opcode == TB_BRIDGE_NATIVE_CLOSE;
    uint8_t ttl[4];
    tb_link_put32(ttl, NATIVE_LEASE_MS);
    int64_t start = esp_timer_get_time();
    enum tb_native_result result = peer_command(lease, close ? C5_RELEASE : C5_RENEW, ttl,
                                                close ? 0 : sizeof ttl, NULL, NULL);
    if (result != TB_NATIVE_OK) {
        native.lease = 0;
        return native.fault ? TB_BRIDGE_UNKNOWN : TB_BRIDGE_LINK_OFFLINE;
    }
    native.lease = close ? 0 : lease;
    native.valid_until = start + NATIVE_WINDOW_US;
    return TB_BRIDGE_OK;
}

static size_t dap_command_size(const uint8_t *data, size_t length)
{
    size_t size = tb_dap_request_size(data, length, 4000000, TB_NATIVE_PACKET);
    if (!size) return 0;
    for (size_t i = size; i < length; ++i)
        if (data[i]) return 0;
    return size;
}

void tud_vendor_tx_cb(uint8_t itf, uint32_t sent_bytes)
{
    if (itf) return;
    unsigned expected = bulk_status();
    if (expected && expected <= TB_NATIVE_PACKET)
        atomic_compare_exchange_strong(&bulk_state, &expected, sent_bytes == expected ? BULK_IDLE : BULK_FAULT);
}

static void send_bulk(const uint8_t *reply, unsigned length, unsigned epoch)
{
    unsigned queued = BULK_QUEUED;
    atomic_store(&bulk_started, xTaskGetTickCount());
    if (!atomic_compare_exchange_strong(&bulk_state, &queued, length)) return;
    if (epoch != atomic_load(&connection_epoch) || tud_vendor_write(reply, length) != length)
        atomic_compare_exchange_strong(&bulk_state, &length, BULK_FAULT);
}

void tud_vendor_rx_cb(uint8_t itf, const uint8_t *data, uint16_t length)
{
    if (itf || !length || tud_speed_get() != TUSB_SPEED_HIGH) return;
    unsigned idle = BULK_IDLE;
    if (!atomic_compare_exchange_strong(&bulk_state, &idle, BULK_QUEUED)) return;
    struct queued_request request = {.kind = QUEUED_NATIVE, .epoch = atomic_load(&connection_epoch),
                                     .queued_at = xTaskGetTickCount()};
    if (length <= sizeof request.frame.dap.bytes) {
        request.frame.dap.length = length;
        memcpy(request.frame.dap.bytes, data, length);
    }
    if (xQueueSend(request_queue, &request, 0) != pdTRUE) {
        queue_error(QUEUED_NATIVE, 0, 0, TB_BRIDGE_QUEUE_FULL);
    }
}

static void process_native(void)
{
    static uint8_t reply[TB_NATIVE_PACKET];
    const uint8_t *data = active_request.frame.dap.bytes;
    size_t size = dap_command_size(data, active_request.frame.dap.length), length = 0;
    if (!size || !native.lease || native.fault ||
        peer_command(native.lease, C5_DAP, data, size, reply, &length) != TB_NATIVE_OK) {
        reply[0] = 0xff;
        length = 1;
    }
    if (connection_current()) send_bulk(reply, length, active_epoch);
}
#endif

static void process_link(const struct tb_link_frame *request, TickType_t queued_at)
{
#if CONFIG_TINYUSB_VENDOR_COUNT
    if (native.lease || native.fault) {
        send_link_error(request, TB_LINK_BUSY);
        return;
    }
#endif
    enum tb_link_status status = exchange_link(request, queued_at, &link_received);
    if (status != TB_LINK_OK) {
        send_link_error(request, status);
        return;
    }
#if CONFIG_TINYUSB_VENDOR_COUNT
    observe_peer_scan(request, &link_received);
#endif
    send_link(&link_received);
}

static void process_legacy(const struct tb_bridge_frame *request)
{
    struct tb_bridge_frame response = {.opcode = request->opcode, .sequence = request->sequence, .length = 1};
    switch (request->opcode) {
    case TB_BRIDGE_PING:
        break;
#if CONFIG_TINYUSB_VENDOR_COUNT
    case TB_BRIDGE_NATIVE_OPEN:
    case TB_BRIDGE_NATIVE_KEEP:
    case TB_BRIDGE_NATIVE_CLOSE:
        response.payload[0] = control_native(request);
        break;
#endif
    case TB_BRIDGE_DAP_REQUEST:
        response.payload[0] = TB_BRIDGE_LINK_OFFLINE;
        break;
    default:
        response.payload[0] = TB_BRIDGE_BAD_VERSION;
    }
    if (response.payload[0]) response.opcode = TB_BRIDGE_ERROR;
    send_legacy(&response);
}

static void process_request(void)
{
    active_epoch = active_request.epoch;
    if (!connection_current()) return;
#if CONFIG_TINYUSB_VENDOR_COUNT
    if (native.epoch != active_epoch) {
        memset(&native, 0, sizeof native);
        native.epoch = active_epoch;
    }
    /* Finish the previous IN transfer before allowing renewal or release. */
    unsigned state = bulk_status();
    while (state > 0 && state <= TB_NATIVE_PACKET && connection_current()) {
        vTaskDelay(1);
        state = bulk_status();
    }
    if (!connection_current()) return;
    if (native.lease && (state == BULK_FAULT || esp_timer_get_time() >= native.valid_until)) native.fault = true;
    if (active_request.kind == QUEUED_NATIVE) {
        process_native();
        return;
    }
#endif
    if (active_request.kind == QUEUED_LEGACY) process_legacy(&active_request.frame.legacy);
    else process_link(&active_request.frame.link, active_request.queued_at);
}

void app_main(void)
{
    if (!create_queues()) {
        ESP_LOGE(TAG, "Failed to allocate CDC request queues");
        return;
    }

    tinyusb_config_t tusb_cfg = TINYUSB_DEFAULT_CONFIG();
    tusb_cfg.port = TINYUSB_PORT_HIGH_SPEED_0;
    tusb_cfg.event_cb = usb_event;
#if CONFIG_TINYUSB_VENDOR_COUNT
    tb_native_usb_configure(&tusb_cfg);
#endif
    ESP_ERROR_CHECK(tinyusb_driver_install(&tusb_cfg));
    ESP_ERROR_CHECK(tinyusb_cdcacm_init(&(tinyusb_config_cdcacm_t){
        .cdc_port = TINYUSB_CDC_ACM_0, .callback_rx = cdc_rx,
        .callback_line_state_changed = cdc_line_state}));

    bool link_ready = tb_bridge_link_init();
    ESP_LOGI(TAG, "P4 bridge online; C5 SPI profile %s", link_ready ? "ready" : "offline");
    while (true) {
        struct queued_error error;
        while (xQueueReceive(error_queue, &error, 0) == pdTRUE) {
            active_epoch = error.epoch;
            if (!connection_current()) continue;
#if CONFIG_TINYUSB_VENDOR_COUNT
            if (error.kind == QUEUED_NATIVE) {
                const uint8_t invalid = 0xff;
                send_bulk(&invalid, 1, active_epoch);
                continue;
            }
#endif
            if (error.kind == QUEUED_LEGACY) send_legacy_error((uint16_t)error.sequence, error.status);
            else {
                struct tb_link_frame request = {.op = error.op, .sequence = error.sequence};
                send_link_error(&request, (enum tb_link_status)error.status);
            }
        }
        if (xQueueReceive(request_queue, &active_request, pdMS_TO_TICKS(50)) != pdTRUE) continue;
        process_request();
    }
}
