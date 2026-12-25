import pathlib
import subprocess
import tempfile
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[1]
CONTRACT_INCLUDE = ROOT.parents[1] / "contracts" / "include"


class BridgeMainTests(unittest.TestCase):
    def test_usb_spi_forwarding_failures_and_reconnection(self):
        harness = r'''
#include <assert.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
static unsigned error_log_calls, tinyusb_init_calls;
#include "main.c"

struct mock_queue { unsigned count, item_size; uint8_t data[4][1200]; };
static struct mock_queue queues[2];
static unsigned queue_count, queue_create_calls, queue_deletes, fail_queue_at;
static unsigned ticks, wait_calls, transfer_calls, request_transfers;
static unsigned requested_timeout[3], wait_delays[3], respond_on = 2, response_delay;
static bool stale_reply;
static unsigned online_checks;
static bool first_wait_fails, transfer_fails, change_epoch_on_wait;
static bool link_online = true, link_init_result = true;
static unsigned release_ready_calls;
static bool stub_ready_reserved;
static unsigned tx_calls, tx_limit = 1024, tx_clears, rx_clears;
static uint8_t output[8192];
static size_t output_size;
static struct tb_link_frame expected;
#if CONFIG_TINYUSB_VENDOR_COUNT
static bool testing_native;
#include "native_bridge_fixture.c"
#endif

QueueHandle_t xQueueCreate(unsigned count, unsigned item_size) {
    assert(count == 4 && item_size <= 1200);
    if (++queue_create_calls == fail_queue_at) return NULL;
    assert(queue_count < 2);
    struct mock_queue *queue = &queues[queue_count++];
    queue->item_size = item_size;
    return queue;
}
void vQueueDelete(QueueHandle_t handle) { assert(handle); ++queue_deletes; }
int xQueueSend(QueueHandle_t handle, const void *item, unsigned timeout) {
    struct mock_queue *queue = handle;
    assert(timeout == 0);
    if (queue->count == 4) return 0;
    memcpy(queue->data[queue->count++], item, queue->item_size);
    return pdTRUE;
}
int xQueueReceive(QueueHandle_t handle, void *item, unsigned timeout) {
    struct mock_queue *queue = handle;
    (void)timeout;
    if (!queue->count) return 0;
    memcpy(item, queue->data[0], queue->item_size);
    --queue->count;
    memmove(queue->data[0], queue->data[1], queue->count * sizeof queue->data[0]);
    return pdTRUE;
}
int xQueueReset(QueueHandle_t handle) { ((struct mock_queue *)handle)->count = 0; return pdTRUE; }
unsigned xTaskGetTickCount(void) { return ticks; }
void vTaskDelay(unsigned delay) { ticks += delay; }
int tinyusb_driver_install(const tinyusb_config_t *config) { (void)config; ++tinyusb_init_calls; return ESP_OK; }
int tinyusb_cdcacm_init(const tinyusb_config_cdcacm_t *config) { (void)config; ++tinyusb_init_calls; return ESP_OK; }
bool tinyusb_cdcacm_initialized(int itf) { assert(itf == 0); return true; }
int tinyusb_cdcacm_read(int itf, uint8_t *data, size_t size, size_t *received) {
    (void)itf; (void)data; (void)size; *received = 0; return ESP_OK;
}
size_t tinyusb_cdcacm_write_queue(int itf, const uint8_t *data, size_t size) {
    assert(itf == 0); ++tx_calls;
    size_t copied = size < tx_limit ? size : tx_limit;
    assert(output_size + copied <= sizeof output);
    memcpy(output + output_size, data, copied); output_size += copied;
    return copied;
}
int tinyusb_cdcacm_write_flush(int itf, uint32_t timeout) {
    assert(itf == 0 && timeout == 0); return tx_limit ? ESP_OK : ESP_ERR_NOT_FINISHED;
}
bool tud_cdc_n_write_clear(uint8_t itf) { assert(itf == 0); ++tx_clears; return true; }
void tud_cdc_n_read_flush(uint8_t itf) { assert(itf == 0); ++rx_clears; }
bool tb_bridge_link_init(void) { return link_init_result; }
void tb_bridge_link_stop(void) {}
bool tb_bridge_link_is_online(void) { ++online_checks; return link_online; }
bool tb_bridge_link_wait_ready(uint32_t timeout) {
#if CONFIG_TINYUSB_VENDOR_COUNT
    if (testing_native) {
        assert(timeout > 0 && timeout <= 6000);
        if (change_epoch_on_wait) reset_cdc_connection();
        return true;
    }
#endif
    assert(wait_calls < 3 && timeout > 0);
    unsigned index = wait_calls++;
    requested_timeout[index] = timeout;
    if (change_epoch_on_wait) reset_cdc_connection();
    if (first_wait_fails && !index) { ticks += timeout; return false; }
    if (wait_delays[index] > timeout) { ticks += timeout; return false; }
    ticks += wait_delays[index];
    stub_ready_reserved = true;
    return true;
}
void tb_bridge_link_release_ready(void) { ++release_ready_calls; stub_ready_reserved = false; }
bool tb_bridge_link_transfer(const uint8_t tx[TB_BRIDGE_LINK_TRANSACTION_BYTES],
                             uint8_t rx[TB_BRIDGE_LINK_TRANSACTION_BYTES]) {
    ++transfer_calls;
    stub_ready_reserved = false;
#if CONFIG_TINYUSB_VENDOR_COUNT
    if (testing_native) return native_spi(tx, rx);
#endif
    if (!memcmp(tx, "TBLK", 4)) {
        struct tb_link_frame request;
        assert(tb_link_decode(tx, &request));
        assert(request.sequence == expected.sequence && request.op == expected.op);
        ++request_transfers;
    } else {
        for (size_t i = 0; i < TB_LINK_FRAME_BYTES; ++i) assert(tx[i] == 0);
    }
    if (transfer_fails) return false;
    memset(rx, 0, TB_LINK_FRAME_BYTES);
    if (transfer_calls == respond_on || (stale_reply && transfer_calls == 1)) {
        ticks += response_delay;
        struct tb_link_frame response = {.op = expected.op, .sequence = expected.sequence,
                                         .flags = TB_LINK_RESPONSE_FLAG, .total = 1,
                                         .length = 1, .data = {0xa5}};
        if (transfer_calls == 1) response.data[0] = 0x5a;
        assert(tb_link_encode(&response, rx));
    }
    return true;
}

static struct tb_link_frame response(void) {
    struct tb_link_frame result;
    assert(output_size == TB_LINK_FRAME_BYTES && tb_link_decode(output, &result));
    return result;
}

int main(int argc, char **argv) {
    assert(argc == 2);
    if (!strcmp(argv[1], "first-queue-allocation-failure")) {
        fail_queue_at = 1;
        app_main();
        assert(!request_queue && !error_queue && queue_count == 0 && queue_deletes == 0);
        assert(error_log_calls == 1 && tinyusb_init_calls == 0);
        return 0;
    } else if (!strcmp(argv[1], "queue-allocation-failure")) {
        fail_queue_at = 2;
        app_main();
        assert(!request_queue && !error_queue && queue_count == 1 && queue_deletes == 1);
        assert(error_log_calls == 1 && tinyusb_init_calls == 0);
        return 0;
    }
    request_queue = xQueueCreate(4, sizeof(struct queued_request));
    error_queue = xQueueCreate(4, sizeof(struct queued_error));
    atomic_store(&connection_epoch, 1); active_epoch = 1;
    expected = (struct tb_link_frame){.op = TB_LINK_LOCAL_WRITE, .sequence = 77,
                                     .total = 24, .length = 24};
    if (!strcmp(argv[1], "native")) {
#if CONFIG_TINYUSB_VENDOR_COUNT
        testing_native = true;
        exercise_native();
#else
        struct tb_bridge_frame control = {.opcode = TB_BRIDGE_NATIVE_OPEN, .sequence = 7, .length = 8};
        process_legacy(&control);
        assert(tb_bridge_decode(output, &control));
        assert(control.opcode == TB_BRIDGE_ERROR && control.payload[0] == TB_BRIDGE_BAD_VERSION);
        assert(transfer_calls == 0);
#endif
        return 0;
    }
    if (!strcmp(argv[1], "first-wait")) {
        first_wait_fails = true;
        process_link(&expected, 0);
        assert(wait_calls == 1 && transfer_calls == 0 && request_transfers == 0);
        assert((response().flags & 255) == TB_LINK_TIMEOUT);
    } else if (!strcmp(argv[1], "offline")) {
        link_online = false; link_init_result = false;
        process_link(&expected, 0);
        assert(online_checks == 1 && wait_calls == 0 && transfer_calls == 0);
        assert((response().flags & 255) == TB_LINK_OFFLINE);
    } else if (!strcmp(argv[1], "poll")) {
        process_link(&expected, 0);
        assert(transfer_calls == 2 && request_transfers == 1 && response().data[0] == 0xa5);
    } else if (!strcmp(argv[1], "last-poll")) {
        respond_on = 3;
        process_link(&expected, 0);
        assert(transfer_calls == 3 && request_transfers == 1 && response().data[0] == 0xa5);
    } else if (!strcmp(argv[1], "stale-reply")) {
        stale_reply = true;
        process_link(&expected, 0);
        assert(transfer_calls == 2 && request_transfers == 1 && response().data[0] == 0xa5);
    } else if (!strcmp(argv[1], "reply-before-deadline") || !strcmp(argv[1], "reply-at-deadline")) {
        const bool late = !strcmp(argv[1], "reply-at-deadline");
        const unsigned queued_at = UINT_MAX - 999;
        ticks = queued_at + 4000;
        respond_on = 3;
        wait_delays[2] = 1998;
        response_delay = late ? 2 : 1;
        process_link(&expected, queued_at);
        assert(transfer_calls == 3 && request_transfers == 1);
        assert(ticks - queued_at == (late ? 6000u : 5999u));
        if (late) assert((response().flags & 255) == TB_LINK_TIMEOUT && !response().length);
        else assert(response().flags == TB_LINK_RESPONSE_FLAG && response().data[0] == 0xa5);
    } else if (!strcmp(argv[1], "deadline")) {
        wait_delays[0] = 3500; wait_delays[1] = 3000;
        process_link(&expected, 0);
        assert(wait_calls == 2 && requested_timeout[0] == 6000 && requested_timeout[1] == 2500);
        assert(ticks == 6000 && transfer_calls == 1 && request_transfers == 1);
        assert((response().flags & 255) == TB_LINK_TIMEOUT);
    } else if (!strcmp(argv[1], "ready-at-deadline")) {
        wait_delays[0] = 6000;
        process_link(&expected, 0);
        assert(wait_calls == 1 && ticks == 6000 && transfer_calls == 0 && request_transfers == 0);
        assert(release_ready_calls == 1 && !stub_ready_reserved);
        assert((response().flags & 255) == TB_LINK_TIMEOUT);
    } else if (!strcmp(argv[1], "poll-ready-at-deadline")) {
        wait_delays[0] = 1000; wait_delays[1] = 5000;
        process_link(&expected, 0);
        assert(wait_calls == 2 && ticks == 6000 && transfer_calls == 1 && request_transfers == 1);
        assert((response().flags & 255) == TB_LINK_TIMEOUT);
    } else if (!strcmp(argv[1], "queue-deadline")) {
        uint8_t wire[TB_LINK_FRAME_BYTES];
        assert(tb_link_encode(&expected, wire));
        ticks = 123;
        enqueue_link(wire);
        ticks += 6000;
        struct queued_request queued;
        assert(xQueueReceive(request_queue, &queued, 0) == pdTRUE);
        process_link(&queued.frame.link, queued.queued_at);
        assert(online_checks == 0 && wait_calls == 0 && transfer_calls == 0 && request_transfers == 0);
        assert((response().flags & 255) == TB_LINK_TIMEOUT);
    } else if (!strcmp(argv[1], "queue-budget") || !strcmp(argv[1], "queue-budget-wrap")) {
        uint8_t wire[TB_LINK_FRAME_BYTES];
        assert(tb_link_encode(&expected, wire));
        ticks = !strcmp(argv[1], "queue-budget-wrap") ? UINT_MAX - 999 : 123;
        enqueue_link(wire);
        ticks += 4000;
        struct queued_request queued;
        assert(xQueueReceive(request_queue, &queued, 0) == pdTRUE);
        wait_delays[0] = 1500; wait_delays[1] = 1000;
        process_link(&queued.frame.link, queued.queued_at);
        assert(wait_calls == 2 && requested_timeout[0] == 2000 && requested_timeout[1] == 500);
        assert(ticks == queued.queued_at + 6000 && transfer_calls == 1 && request_transfers == 1);
        assert((response().flags & 255) == TB_LINK_TIMEOUT);
    } else if (!strcmp(argv[1], "transfer-failure")) {
        transfer_fails = true;
        process_link(&expected, 0);
        assert(transfer_calls == 1 && request_transfers == 1);
        assert((response().flags & 255) == TB_LINK_IO);
    } else if (!strcmp(argv[1], "connection-during-wait")) {
        change_epoch_on_wait = true;
        process_link(&expected, 0);
        assert(wait_calls == 1 && transfer_calls == 0 && output_size == 0);
        assert(release_ready_calls == 1 && !stub_ready_reserved);
    } else if (!strcmp(argv[1], "partial-output")) {
        tx_limit = 137;
        send_link_error(&expected, TB_LINK_BUSY);
        assert(tx_calls == 8 && output_size == TB_LINK_FRAME_BYTES && !atomic_load(&cdc_tx_fault));
        assert((response().flags & 255) == TB_LINK_BUSY);
    } else if (!strcmp(argv[1], "blocked-output")) {
        tx_limit = 0;
        send_link_error(&expected, TB_LINK_BUSY);
        assert(ticks == 1000 && atomic_load(&cdc_tx_fault) && tx_clears == 1);
        unsigned calls = tx_calls;
        tx_limit = 1024;
        send_link_error(&expected, TB_LINK_BUSY);
        assert(tx_calls == calls && output_size == 0);
        cdc_line_state(0, NULL); active_epoch = atomic_load(&connection_epoch);
        assert(!atomic_load(&cdc_tx_fault));
        send_link_error(&expected, TB_LINK_BUSY);
        assert((response().flags & 255) == TB_LINK_BUSY);
    } else if (!strcmp(argv[1], "reconnect")) {
        uint8_t wire[TB_LINK_FRAME_BYTES];
        assert(tb_link_encode(&expected, wire));
        parser_feed(wire, 37);
        assert(parser.used == 37);
        struct queued_request old = {.kind = QUEUED_LINK, .epoch = 1};
        assert(xQueueSend(request_queue, &old, 0) == pdTRUE);
        queue_error(QUEUED_LINK, TB_LINK_PING, 3, TB_LINK_BUSY);
        tinyusb_event_t event = {.id = TINYUSB_EVENT_DETACHED};
        usb_event(&event, NULL);
        assert(parser.used == 0 && queues[0].count == 0 && queues[1].count == 0);
        assert(atomic_load(&connection_epoch) == 2 && rx_clears == 1 && tx_clears == 1);
        send_link_error(&expected, TB_LINK_BUSY);
        assert(output_size == 0);
        active_epoch = 2;
        parser_feed(wire, sizeof wire);
        assert(parser.used == 0 && queues[0].count == 1);
        struct queued_request current;
        assert(xQueueReceive(request_queue, &current, 0) == pdTRUE && current.epoch == 2);
    } else if (!strcmp(argv[1], "full-queue")) {
        struct queued_request queued = {.kind = QUEUED_LINK, .epoch = 1};
        for (unsigned i = 0; i < 4; ++i) assert(xQueueSend(request_queue, &queued, 0) == pdTRUE);
        uint8_t wire[TB_LINK_FRAME_BYTES];
        assert(tb_link_encode(&expected, wire));
        enqueue_link(wire);
        assert(queues[1].count == 1 && tx_calls == 0 && output_size == 0);
        struct queued_error error;
        assert(xQueueReceive(error_queue, &error, 0) == pdTRUE);
        assert(error.kind == QUEUED_LINK && error.sequence == expected.sequence && error.status == TB_LINK_BUSY);
    } else if (!strcmp(argv[1], "response-as-request")) {
        expected.flags = TB_LINK_RESPONSE_FLAG;
        uint8_t wire[TB_LINK_FRAME_BYTES];
        assert(tb_link_encode(&expected, wire));
        enqueue_link(wire);
        assert(queues[0].count == 0 && transfer_calls == 0 && tx_calls == 0);
    } else return 2;
    return 0;
}
'''
        headers = {
            "esp_log.h": r'''
#pragma once
#include <stdarg.h>
static inline void mock_log(const char *tag, const char *format, ...) { (void)tag; (void)format; }
static inline void mock_error_log(const char *tag, const char *format, ...) {
    (void)tag;
    if (!strcmp(format, "Failed to allocate CDC request queues")) ++error_log_calls;
}
#define ESP_LOGW mock_log
#define ESP_LOGI mock_log
#define ESP_LOGE mock_error_log
#define ESP_ERROR_CHECK(value) assert((value) == 0)
''',
            "freertos/FreeRTOS.h": r'''
#pragma once
typedef unsigned TickType_t;
#define pdTRUE 1
#define pdMS_TO_TICKS(value) (value)
#define pdTICKS_TO_MS(value) (value)
''',
            "freertos/queue.h": r'''
#pragma once
typedef void *QueueHandle_t;
QueueHandle_t xQueueCreate(unsigned, unsigned);
void vQueueDelete(QueueHandle_t);
int xQueueSend(QueueHandle_t, const void *, unsigned);
int xQueueReceive(QueueHandle_t, void *, unsigned);
int xQueueReset(QueueHandle_t);
''',
            "freertos/task.h": "#pragma once\nunsigned xTaskGetTickCount(void);\nvoid vTaskDelay(unsigned);\n",
            "esp_random.h": "#include <stdint.h>\nstatic inline uint32_t esp_random(void) { return UINT32_MAX; }\n",
            "esp_timer.h": "#include <stdint.h>\nint64_t esp_timer_get_time(void);\n",
            "tinyusb.h": r'''
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_ERR_NOT_FINISHED 1
#define TINYUSB_PORT_HIGH_SPEED_0 1
#define CONFIG_TINYUSB_CDC_RX_BUFSIZE 1024
#define TUSB_SPEED_HIGH 2
unsigned tud_speed_get(void);
uint32_t tud_vendor_write(const void *, uint32_t);
enum { TINYUSB_EVENT_ATTACHED, TINYUSB_EVENT_DETACHED };
typedef struct { int id; } tinyusb_event_t;
typedef struct { int port; void (*event_cb)(tinyusb_event_t *, void *); } tinyusb_config_t;
int tinyusb_driver_install(const tinyusb_config_t *);
bool tud_cdc_n_write_clear(uint8_t);
void tud_cdc_n_read_flush(uint8_t);
''',
            "tinyusb_cdc_acm.h": r'''
#pragma once
#include "tinyusb.h"
#define TINYUSB_CDC_ACM_0 0
typedef struct { int type; } cdcacm_event_t;
typedef struct { int cdc_port; void (*callback_rx)(int, cdcacm_event_t *);
                 void (*callback_line_state_changed)(int, cdcacm_event_t *); } tinyusb_config_cdcacm_t;
int tinyusb_cdcacm_init(const tinyusb_config_cdcacm_t *);
bool tinyusb_cdcacm_initialized(int);
size_t tinyusb_cdcacm_write_queue(int, const uint8_t *, size_t);
int tinyusb_cdcacm_write_flush(int, uint32_t);
int tinyusb_cdcacm_read(int, uint8_t *, size_t, size_t *);
''',
            "tinyusb_default_config.h": "#pragma once\n#define TINYUSB_DEFAULT_CONFIG() ((tinyusb_config_t){0})\n",
        }
        scenarios = [
            "first-wait", "offline", "poll", "last-poll", "deadline", "ready-at-deadline", "poll-ready-at-deadline",
            "stale-reply", "reply-before-deadline", "reply-at-deadline",
            "queue-deadline", "queue-budget", "queue-budget-wrap",
            "first-queue-allocation-failure", "queue-allocation-failure",
            "transfer-failure", "connection-during-wait",
            "partial-output", "blocked-output", "reconnect", "full-queue", "response-as-request", "native",
        ]
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            for name, contents in headers.items():
                target = root / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(contents, encoding="ascii")
            source = root / "main_test.c"
            binary = root / "main_test.exe"
            source.write_text(harness, encoding="ascii")
            compile_args = [
                "gcc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-I", str(root),
                "-I", str(ROOT / "main"), "-I", str(ROOT / "tests"), "-I", str(CONTRACT_INCLUDE),
                str(ROOT / "main" / "bridge_frame.c"), str(source), "-o", str(binary),
            ]
            for native in (False, True):
                extra = ["-DCONFIG_TINYUSB_VENDOR_COUNT=1", str(ROOT / "main" / "native_rpc.c")] if native else []
                subprocess.run(compile_args + extra, check=True)
                for scenario in scenarios:
                    with self.subTest(scenario=scenario, native=native):
                        subprocess.run([str(binary), scenario], check=True)


if __name__ == "__main__":
    unittest.main()
