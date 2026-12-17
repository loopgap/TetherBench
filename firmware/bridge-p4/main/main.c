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

static const char *TAG = "tb-p4";
#define REQUEST_QUEUE_DEPTH 4u
#define LINK_TIMEOUT_MS TB_LINK_BRIDGE_TIMEOUT_MS
#define CDC_TX_TIMEOUT_MS 1000u

enum queued_kind { QUEUED_LEGACY, QUEUED_LINK };
struct queued_request {
    enum queued_kind kind;
    unsigned epoch;
    TickType_t queued_at;
    union {
        struct tb_bridge_frame legacy;
        struct tb_link_frame link;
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
        if (xTaskGetTickCount() - start >= pdMS_TO_TICKS(CDC_TX_TIMEOUT_MS)) break;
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
    if (xQueueSend(error_queue, &error, 0) != pdTRUE)
        ESP_LOGW(TAG, "CDC error queue full; discarded response");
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
    struct queued_request request = {.kind = QUEUED_LEGACY, .epoch = atomic_load(&connection_epoch)};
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
    if (event->id == TINYUSB_EVENT_ATTACHED || event->id == TINYUSB_EVENT_DETACHED)
        reset_cdc_connection();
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

static void process_legacy(const struct tb_bridge_frame *request)
{
    struct tb_bridge_frame response = {.sequence = request->sequence, .length = 1};
    if (request->opcode == TB_BRIDGE_PING) {
        response.opcode = TB_BRIDGE_PING;
        response.payload[0] = TB_BRIDGE_OK;
    } else if (request->opcode == TB_BRIDGE_DAP_REQUEST) {
        response.opcode = TB_BRIDGE_ERROR;
        response.payload[0] = TB_BRIDGE_LINK_OFFLINE;
    } else {
        response.opcode = TB_BRIDGE_ERROR;
        response.payload[0] = TB_BRIDGE_BAD_VERSION;
    }
    send_legacy(&response);
}

static bool link_round_trip(const struct tb_link_frame *outbound, struct tb_link_frame *received,
                            bool *transmitted, bool *timed_out, uint32_t timeout_ms)
{
    const TickType_t start = xTaskGetTickCount();
    const TickType_t budget = pdMS_TO_TICKS(timeout_ms);
    *timed_out = false;
    if (outbound) {
        if (!tb_link_encode(outbound, link_tx)) return false;
    } else {
        memset(link_tx, 0, sizeof link_tx);
    }
    TickType_t elapsed = xTaskGetTickCount() - start;
    if (elapsed >= budget) { *timed_out = true; return false; }
    uint32_t remaining_ms = pdTICKS_TO_MS(budget - elapsed);
    if (!remaining_ms) { *timed_out = true; return false; }
    bool ready = tb_bridge_link_wait_ready(remaining_ms);
    /* Every abandoned path must drop the reservation wait_ready may have armed, or the
       next request would reuse a stale IRQ edge instead of waiting for a fresh one. */
    if (!connection_current()) { tb_bridge_link_release_ready(); return false; }
    if (xTaskGetTickCount() - start >= budget) { tb_bridge_link_release_ready(); *timed_out = true; return false; }
    if (!ready) { tb_bridge_link_release_ready(); return false; }
    *transmitted = true;
    if (!tb_bridge_link_transfer(link_tx, link_rx)) return false;
    if (!tb_link_decode(link_rx, received)) memset(received, 0, sizeof(*received));
    return true;
}

static void process_link(const struct tb_link_frame *request, TickType_t queued_at)
{
    if (xTaskGetTickCount() - queued_at >= pdMS_TO_TICKS(LINK_TIMEOUT_MS)) {
        send_link_error(request, TB_LINK_TIMEOUT);
        return;
    }
    if (!tb_bridge_link_is_online() && !tb_bridge_link_init()) {
        send_link_error(request, TB_LINK_OFFLINE);
        return;
    }

    bool request_transmitted = false;
    for (unsigned transaction = 0; transaction < 3; ++transaction) {
        TickType_t elapsed = xTaskGetTickCount() - queued_at;
        if (elapsed >= pdMS_TO_TICKS(LINK_TIMEOUT_MS)) break;
        uint32_t remaining_ms = pdTICKS_TO_MS(pdMS_TO_TICKS(LINK_TIMEOUT_MS) - elapsed);
        bool transmitted = false, timed_out = false;
        if (!link_round_trip(transaction ? NULL : request, &link_received, &transmitted, &timed_out,
                             remaining_ms ? remaining_ms : 1)) {
            send_link_error(request, transmitted ? TB_LINK_IO
                                                  : timed_out || request_transmitted ? TB_LINK_TIMEOUT : TB_LINK_OFFLINE);
            return;
        }
        request_transmitted = true;
        if (link_received.sequence == request->sequence && link_received.op == request->op &&
            (link_received.flags & TB_LINK_RESPONSE_FLAG)) {
            send_link(&link_received);
            return;
        }
    }

    send_link_error(request, TB_LINK_TIMEOUT);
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
            if (error.kind == QUEUED_LEGACY) send_legacy_error((uint16_t)error.sequence, error.status);
            else {
                struct tb_link_frame request = {.op = error.op, .sequence = error.sequence};
                send_link_error(&request, (enum tb_link_status)error.status);
            }
        }
        if (xQueueReceive(request_queue, &active_request, pdMS_TO_TICKS(50)) != pdTRUE) continue;
        active_epoch = active_request.epoch;
        if (!connection_current()) continue;
        if (active_request.kind == QUEUED_LEGACY) process_legacy(&active_request.frame.legacy);
        else process_link(&active_request.frame.link, active_request.queued_at);
    }
}
