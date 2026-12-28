#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "nvs.h"
#include "nvs_flash.h"
#include "probe_target_ota.h"
#include "probe_ota.h"
#include "probe_io.h"
#include "probe_link.h"

static struct tb_pins test_pin_config[TB_PROTOCOL_COUNT];
static uint8_t mock_mode, mock_status, mock_response[TB_TARGET_UART_MAX];
static size_t mock_response_size, mock_response_offset;
static uint8_t hello[TB_TARGET_HELLO_SIZE], target_status[TB_TARGET_STATUS_SIZE];
static uint8_t target_manifest[TB_TARGET_MANIFEST_SIZE], target_image[128 * 1024];
static uint8_t pending_spi[TB_TARGET_SPI_SIZE];
static uint32_t request_sequence, random_value = 0x12345678;
static unsigned busy_polls, target_calls;
static int64_t mock_time;
static uint8_t durable[256];
static size_t durable_size;
static uint8_t staged[256];
static size_t staged_size;
static bool persisted, staged_write, staged_erase;
static bool valid_manifest = true, fail_save, fail_erase, fail_commit;
static bool fail_target_begin;
static bool defer_checkpoint;
static bool link_active;
static struct tb_lease lease;
static struct tb_band band;
static bool band_restore_requested, wifi_ready;
static uint8_t wifi_channel, wifi_requested_channel, radio_channel;
static bool wifi_he20;
static int wifi_rssi = -60;
static unsigned wifi_switch_calls;
static enum tb_status wifi_switch_status;
static size_t previous_size;

bool tb_ota_busy(void)
{
    return false;
}
bool tb_probe_link_active(void)
{
    return link_active;
}
bool tb_probe_link_uses_gpio(int gpio)
{
    return gpio == TB_PROBE_LINK_SCLK_GPIO || gpio == TB_PROBE_LINK_MOSI_GPIO || gpio == TB_PROBE_LINK_MISO_GPIO ||
           gpio == TB_PROBE_LINK_CS_GPIO || gpio == TB_PROBE_LINK_IRQ_GPIO;
}
static enum tb_status tb_wifi_switch(uint8_t channel)
{
    wifi_requested_channel = channel;
    wifi_switch_calls++;
    if (wifi_switch_status == TB_OK)
        wifi_ready = false;
    return wifi_switch_status;
}
static bool tb_wifi_ready(void)
{
    return wifi_ready;
}
static bool tb_wifi_ready_on_channel(uint8_t channel)
{
    return wifi_ready && wifi_channel == channel;
}
static uint8_t tb_wifi_channel(void)
{
    return radio_channel;
}
static int tb_wifi_rssi(void)
{
    return wifi_rssi;
}
static bool tb_wifi_he20(void)
{
    return wifi_he20;
}
static void tb_dap_reset(void) {}
static void tb_dap_configure(uint32_t hz)
{
    (void)hz;
}
static void esp_fill_random(void *buffer, size_t size)
{
    const uint64_t id = 0x1234;
    assert(size == sizeof id);
    memcpy(buffer, &id, size);
}

void tb_io_release(void)
{
    memset(test_pin_config, 0, sizeof test_pin_config);
    for (unsigned i = 0; i < TB_PROTOCOL_COUNT; i++)
        memset(test_pin_config[i].pin, -1, sizeof test_pin_config[i].pin);
}

enum tb_status tb_io_configure(const struct tb_pins *pins)
{
    uint32_t occupied = 0;
    for (unsigned i = 1; i < TB_PROTOCOL_COUNT; i++)
        if (i != pins->protocol)
            for (unsigned k = 0; k < test_pin_config[i].count; k++)
                occupied |= 1u << test_pin_config[i].pin[k];
    enum tb_status status = tb_validate_pins(pins, 0x1fffffffu, occupied);
    if (status == TB_OK)
        test_pin_config[pins->protocol] = *pins;
    return status;
}

#include "probe_control_under_test.inc"

enum tb_status tb_io_get_config(unsigned protocol, struct tb_pins *pins)
{
    if (!pins || protocol < TB_SWD || protocol >= TB_PROTOCOL_COUNT)
        return TB_INVALID;
    *pins = test_pin_config[protocol];
    return TB_OK;
}

esp_err_t nvs_flash_init_partition(const char *part)
{
    assert(!strcmp(part, "ota_journal"));
    return ESP_OK;
}
esp_err_t nvs_open_from_partition(const char *part, const char *name, int mode, nvs_handle_t *handle)
{
    assert(!strcmp(part, "ota_journal") && !strcmp(name, "target") && mode == NVS_READWRITE);
    *handle = 1;
    return ESP_OK;
}
esp_err_t nvs_get_blob(nvs_handle_t handle, const char *key, void *out, size_t *size)
{
    assert(handle == 1 && !strcmp(key, "job"));
    if (!persisted)
        return ESP_ERR_NVS_NOT_FOUND;
    assert(*size >= durable_size);
    memcpy(out, durable, durable_size);
    *size = durable_size;
    return ESP_OK;
}
esp_err_t nvs_set_blob(nvs_handle_t handle, const char *key, const void *data, size_t size)
{
    assert(handle == 1 && !strcmp(key, "job") && size <= sizeof durable);
    if (fail_save)
        return ESP_FAIL;
    memcpy(staged, data, size);
    staged_size = size;
    staged_write = true;
    staged_erase = false;
    return ESP_OK;
}
esp_err_t nvs_commit(nvs_handle_t handle)
{
    assert(handle == 1);
    if (fail_commit)
        return ESP_FAIL;
    if (staged_erase) {
        persisted = false;
        durable_size = 0;
    } else if (staged_write) {
        memcpy(durable, staged, staged_size);
        durable_size = staged_size;
        persisted = true;
    }
    staged_write = false;
    staged_erase = false;
    return ESP_OK;
}
esp_err_t nvs_erase_key(nvs_handle_t handle, const char *key)
{
    assert(handle == 1 && !strcmp(key, "job"));
    if (fail_erase)
        return ESP_FAIL;
    staged_erase = true;
    staged_write = false;
    return ESP_OK;
}
enum tb_status tb_ota_validate_target_manifest(const uint8_t *manifest, size_t size)
{
    assert(manifest && size == TB_TARGET_MANIFEST_SIZE);
    return valid_manifest ? TB_OK : TB_INTEGRITY;
}

uint32_t esp_random(void)
{
    return random_value++;
}
int64_t esp_timer_get_time(void)
{
    return mock_time;
}

static void fill_hello(void)
{
    memset(hello, 0, sizeof hello);
    tb_put16(hello, 1);
    tb_put32(hello + 4, TB_TARGET_CAPABILITY_MASK);
    tb_put32(hello + 8, 128 * 1024);
    tb_put16(hello + 12, 983);
    memcpy(hello + 16, "test-mcu", 9);
    memcpy(hello + 48, "1.2", 4);
    memcpy(hello + 80, "boot-1", 7);
    memset(hello + 96, 0x5a, 12);
    tb_put64(hello + 108, 4);
}

static void refresh_target_status(void)
{
    memcpy(hello + 116, target_status, sizeof target_status);
}

static void model_target(const struct tb_target_frame *request, const uint8_t **data, size_t *size)
{
    *data = NULL;
    *size = 0;
    target_calls++;
    switch (request->op) {
    case TB_TARGET_HELLO:
        assert(!request->size);
        refresh_target_status();
        *data = hello;
        *size = sizeof hello;
        return;
    case TB_TARGET_BEGIN:
        assert(request->size == TB_TARGET_MANIFEST_SIZE && persisted);
        memcpy(target_manifest, request->data, request->size);
        memset(target_status, 0, sizeof target_status);
        memcpy(target_status, target_manifest, 8);
        target_status[8] = TB_TARGET_RECEIVING;
        tb_put32(target_status + 20, tb_u32(target_manifest + 12));
        memcpy(hello + 116, target_status, sizeof target_status);
        *data = target_status;
        *size = sizeof target_status;
        return;
    case TB_TARGET_WRITE: {
        assert(request->size >= 15 && tb_u64(request->data) == tb_u64(target_manifest));
        uint32_t offset = tb_u32(request->data + 8);
        size_t count = tb_u16(request->data + 12);
        assert(count == request->size - 14 && offset + count <= sizeof target_image);
        uint32_t received = tb_u32(target_status + 12);
        if (offset == received) {
            memcpy(target_image + offset, request->data + 14, count);
            received += (uint32_t)count;
        } else {
            assert(offset + count <= received && !memcmp(target_image + offset, request->data + 14, count));
        }
        tb_put32(target_status + 12, received);
        if (!defer_checkpoint)
            tb_put32(target_status + 16, received);
        defer_checkpoint = false;
        *data = target_status;
        *size = sizeof target_status;
        return;
    }
    case TB_TARGET_FINISH:
        assert(request->size == 8 && tb_u64(request->data) == tb_u64(target_manifest));
        assert(tb_u32(target_status + 12) == tb_u32(target_manifest + 12));
        target_status[8] = TB_TARGET_VERIFIED;
        *data = target_status;
        *size = sizeof target_status;
        return;
    case TB_TARGET_ACTIVATE:
        assert(request->size == 8 && target_status[8] == TB_TARGET_VERIFIED);
        target_status[8] = TB_TARGET_TRIAL;
        target_status[9] = TB_TARGET_BOOT_TRIAL_PENDING;
        *data = target_status;
        *size = sizeof target_status;
        return;
    case TB_TARGET_STATUS:
        assert(request->size == 8 && tb_u64(request->data) == tb_u64(target_manifest));
        *data = target_status;
        *size = sizeof target_status;
        return;
    case TB_TARGET_ABORT:
        assert(request->size == 8 && target_status[8] < TB_TARGET_TRIAL);
        target_status[8] = TB_TARGET_ABORTED;
        *data = target_status;
        *size = sizeof target_status;
        return;
    default:
        assert(false);
    }
}

static size_t make_response(const struct tb_target_frame *request, uint8_t status, const uint8_t *data, size_t size,
                            uint8_t *wire, size_t capacity, bool spi)
{
    if (status != TB_TARGET_OK && mock_mode != 4) {
        data = NULL;
        size = 0;
    }
    if (mock_mode == 4) {
        data = hello;
        size = sizeof hello;
    }
    struct tb_target_frame response = {
        .op = request->op, .status = status, .sequence = request->sequence, .data = data, .size = size};
    if (spi)
        return tb_target_spi_encode(&response, wire);
    return tb_target_uart_encode(&response, wire, capacity);
}

enum tb_status tb_io_bus(const uint8_t *input, size_t size, uint8_t *output, size_t *length)
{
    assert(input && length && size >= 12);
    uint8_t protocol = input[0];
    size_t tx_size = tb_u16(input + 4), rx_size = tb_u16(input + 6);
    uint32_t timeout = tb_u16(input + 8);
    assert(!input[1] && !tb_u16(input + 2) && !tb_u16(input + 10));
    assert(size == 12 + tx_size && timeout && timeout <= 100);
    *length = 0;

    if (protocol == TB_UART) {
        if (tx_size) {
            struct tb_target_frame request = {0};
            uint8_t payload[TB_TARGET_PAYLOAD_MAX];
            assert(tb_target_uart_decode(input + 12, tx_size, &request, payload) == TB_OK);
            if (request.op == TB_TARGET_HELLO)
                assert(!request.size);
            if (mock_mode == 5) {
                mock_time += 100000;
                return TB_OK;
            }
            if (mock_mode == 1)
                request.sequence++;
            request_sequence = request.sequence;
            if (mock_mode == 3)
                tb_put32(hello + 4, TB_TARGET_CAPABILITY_MASK | 0x100);
            const uint8_t *data = NULL;
            size_t data_size = 0;
            uint8_t response_status = mock_status;
            if (response_status == TB_TARGET_OK && fail_target_begin && request.op == TB_TARGET_BEGIN)
                response_status = TB_TARGET_IO;
            if (response_status == TB_TARGET_OK)
                model_target(&request, &data, &data_size);
            mock_response_size =
                make_response(&request, response_status, data, data_size, mock_response, sizeof mock_response, false);
            mock_response_offset = 0;
            return TB_OK;
        }
        if (mock_mode == 2) {
            mock_time += (int64_t)timeout * 1000;
            return TB_OK;
        }
        assert(output && rx_size);
        size_t available = mock_response_size - mock_response_offset;
        size_t count = available < 5 ? available : 5;
        if (count > rx_size)
            count = rx_size;
        memcpy(output, mock_response + mock_response_offset, count);
        mock_response_offset += count;
        *length = count;
        mock_time += 500;
        return TB_OK;
    }

    assert(protocol == TB_SPI && tx_size == TB_TARGET_SPI_SIZE && rx_size == TB_TARGET_SPI_SIZE && output);
    struct tb_target_frame request = {0};
    uint8_t payload[TB_TARGET_PAYLOAD_MAX];
    assert(tb_target_spi_decode(input + 12, tx_size, &request, payload) == TB_OK);
    uint8_t response[TB_TARGET_SPI_SIZE] = {0};
    if (mock_mode == 5) {
        mock_time += 100000;
        memcpy(output, response, sizeof response);
        *length = sizeof response;
        return TB_OK;
    }
    if (request.op == TB_TARGET_HELLO) {
        request_sequence = request.sequence;
        const uint8_t *data = NULL;
        size_t size = 0;
        if (mock_status == TB_TARGET_OK)
            model_target(&request, &data, &size);
        size_t response_size = make_response(&request, mock_status, data, size, pending_spi, sizeof pending_spi, true);
        assert(response_size == 20 + (mock_status == TB_TARGET_OK ? size : mock_mode == 4 ? sizeof hello : 0));
    } else {
        if (request.op == TB_TARGET_POLL) {
            assert(request.sequence == request_sequence);
        } else {
            request_sequence = request.sequence;
            const uint8_t *data = NULL;
            size_t size = 0;
            model_target(&request, &data, &size);
            make_response(&request, TB_TARGET_OK, data, size, pending_spi, sizeof pending_spi, true);
        }
        if (request.op == TB_TARGET_POLL && busy_polls) {
            struct tb_target_frame busy = {
                .op = TB_TARGET_HELLO, .status = TB_TARGET_BUSY, .sequence = request.sequence};
            tb_target_spi_encode(&busy, response);
            busy_polls--;
        } else {
            memcpy(response, pending_spi, sizeof response);
        }
    }
    memcpy(output, response, sizeof response);
    *length = sizeof response;
    mock_time += 1000;
    return TB_OK;
}

static void reset_mock(void)
{
    memset(test_pin_config, 0, sizeof test_pin_config);
    test_pin_config[TB_UART].count = 2;
    test_pin_config[TB_SPI].count = 4;
    mock_mode = 0;
    mock_status = TB_TARGET_OK;
    mock_response_size = 0;
    mock_response_offset = 0;
    busy_polls = 0;
    mock_time = 0;
    memset(target_manifest, 0, sizeof target_manifest);
    memset(target_image, 0, sizeof target_image);
    memset(target_status, 0, sizeof target_status);
    target_calls = 0;
    persisted = false;
    durable_size = 0;
    staged_size = 0;
    staged_write = false;
    staged_erase = false;
    valid_manifest = true;
    fail_save = false;
    fail_erase = false;
    fail_commit = false;
    fail_target_begin = false;
    defer_checkpoint = false;
    link_active = false;
    lease = (struct tb_lease){0};
    band = (struct tb_band){0};
    previous_size = 0;
    fill_hello();
    assert(tb_target_ota_init() == TB_OK && !tb_target_ota_busy());
}

static void make_manifest(uint64_t job_id, uint32_t image_size)
{
    memset(target_manifest, 0, sizeof target_manifest);
    tb_put64(target_manifest, job_id);
    target_manifest[8] = 1;
    tb_put32(target_manifest + 12, image_size);
    memset(target_manifest + 16, 0x37, 32);
    memcpy(target_manifest + 48, "2.0", 4);
    memcpy(target_manifest + 80, "test-mcu", 9);
    tb_put64(target_manifest + 112, 5);
    memset(target_manifest + 120, 0xa5, 64);
}

static enum tb_status write_target_chunk(uint64_t job_id, uint32_t offset, const uint8_t *bytes, size_t count,
                                         uint8_t *out, size_t *size)
{
    uint8_t request[12 + 983];
    tb_put64(request, job_id);
    tb_put32(request + 8, offset);
    memcpy(request + 12, bytes, count);
    return tb_target_ota_write(request, 12 + count, out, size);
}

static enum tb_status configure_pins(unsigned protocol, int first_pin, uint32_t hz)
{
    uint8_t wire[12] = {0};
    wire[0] = (uint8_t)protocol;
    wire[1] = protocol == TB_SPI ? 4 : 2;
    tb_put32(wire + 4, hz);
    memset(wire + 8, -1, 4);
    wire[8] = (uint8_t)first_pin;
    for (unsigned i = 1; i < wire[1]; i++)
        wire[8 + i] = (uint8_t)(4 + i);
    struct tb_frame frame = {.op = TB_PINS, .lease = lease.id, .data = wire, .size = sizeof wire};
    return test_service_control(&frame, (uint64_t)mock_time / 1000);
}

static void acquire_lease(void)
{
    assert(tb_acquire(&lease, (uint64_t)mock_time / 1000, 0x1234, 60000) == TB_OK);
}

static void exercise_pin_recovery(void)
{
    const uint64_t job_id = 0x8877665544332211ULL;
    uint8_t out[TB_TARGET_HELLO_SIZE], id[8];
    tb_put64(id, job_id);
    size_t size;
    for (unsigned protocol = TB_UART; protocol <= TB_SPI; protocol++) {
        for (unsigned recovery = 0; recovery < 3; recovery++) {
            reset_mock();
            tb_io_release();
            acquire_lease();
            assert(configure_pins(protocol, 4, 1000000) == TB_OK);
            make_manifest(job_id, 32);
            assert(tb_target_ota_begin(protocol, target_manifest, sizeof target_manifest, out, &size) == TB_OK);
            if (recovery == 0) {
                struct tb_frame release = {.op = TB_RELEASE, .lease = lease.id};
                assert(test_service_control(&release, (uint64_t)mock_time / 1000) == TB_OK);
            } else if (recovery == 1) {
                mock_time = (int64_t)lease.deadline * 1000;
                previous_size = 1;
                reap(lease.deadline);
                assert(!previous_size);
            } else {
                tb_io_release();
                lease = (struct tb_lease){0};
                assert(tb_target_ota_init() == TB_OK);
            }
            assert(!lease.id && !test_pin_config[protocol].count && tb_target_ota_busy() && persisted);
            assert(tb_target_ota_protocol() == protocol);
            assert(tb_target_ota_status(protocol, out, &size) == TB_STATE && !size);
            acquire_lease();
            for (unsigned other = TB_SWD; other < TB_PROTOCOL_COUNT; other++)
                if (other != protocol)
                    assert(configure_pins(other, 4, 1000000) == TB_BUSY);
            enum tb_status restored = configure_pins(protocol, 4, 1000000);
            if (restored != TB_OK)
                fprintf(stderr, "target OTA pin recovery: protocol %u path %u returned %d\n", protocol, recovery,
                        restored);
            assert(restored == TB_OK);
            assert(configure_pins(protocol, 4, 0) == TB_INVALID);
            assert(configure_pins(protocol, 5, 1000000) == TB_CONFLICT);
            link_active = true;
            assert(configure_pins(protocol, TB_PROBE_LINK_SCLK_GPIO, 1000000) == TB_BUSY);
            if (protocol == TB_SPI)
                assert(configure_pins(protocol, 4, 1000000) == TB_BUSY);
            link_active = false;
            assert(tb_target_ota_status(protocol, out, &size) == TB_OK && out[8] == TB_TARGET_RECEIVING);
            assert(tb_target_ota_begin(protocol, target_manifest, sizeof target_manifest, out, &size) == TB_OK);
            hello[96] ^= 1;
            assert(tb_target_ota_status(protocol, out, &size) == TB_CONFLICT && !size);
            assert(tb_target_ota_abort(id, sizeof id, out, &size) == TB_CONFLICT);
            assert(tb_target_ota_busy() && persisted);
            hello[96] ^= 1;
            assert(tb_target_ota_abort(id, sizeof id, out, &size) == TB_OK && out[8] == TB_TARGET_ABORTED);
            assert(!tb_target_ota_busy() && !persisted);
        }
    }

    const uint8_t phases[] = {TB_TARGET_VERIFIED,  TB_TARGET_TRIAL,   TB_TARGET_FAILED,
                              TB_TARGET_CONFIRMED, TB_TARGET_ABORTED, TB_TARGET_ROLLED_BACK};
    for (size_t i = 0; i < sizeof phases; i++) {
        reset_mock();
        make_manifest(job_id, 32);
        assert(tb_target_ota_begin(TB_UART, target_manifest, sizeof target_manifest, out, &size) == TB_OK);
        target_status[8] = phases[i];
        if (phases[i] != TB_TARGET_FAILED && phases[i] != TB_TARGET_ABORTED) {
            tb_put32(target_status + 12, 32);
            tb_put32(target_status + 16, 32);
        }
        target_status[9] = phases[i] == TB_TARGET_TRIAL         ? TB_TARGET_BOOT_TRIAL_PENDING
                           : phases[i] == TB_TARGET_CONFIRMED   ? TB_TARGET_BOOT_CONFIRMED
                           : phases[i] == TB_TARGET_ROLLED_BACK ? TB_TARGET_BOOT_ROLLED_BACK
                                                                : TB_TARGET_BOOT_NONE;
        if (phases[i] == TB_TARGET_CONFIRMED)
            tb_put64(target_status + 24, 5);
        tb_io_release();
        assert(tb_target_ota_init() == TB_OK && tb_target_ota_busy());
        acquire_lease();
        assert(configure_pins(TB_UART, 4, 1000000) == TB_OK);
        assert(tb_target_ota_busy() && persisted);
        assert(configure_pins(TB_SPI, 4, 1000000) == TB_BUSY);
        assert(tb_target_ota_status(TB_UART, out, &size) == TB_OK && out[8] == phases[i]);
        bool terminal =
            phases[i] == TB_TARGET_CONFIRMED || phases[i] == TB_TARGET_ABORTED || phases[i] == TB_TARGET_ROLLED_BACK;
        assert(tb_target_ota_busy() == !terminal && persisted == !terminal);
    }

    for (unsigned fault = 0; fault < 2; fault++) {
        reset_mock();
        make_manifest(job_id, 32);
        fail_save = fault == 0;
        assert(tb_target_ota_begin(TB_UART, target_manifest, sizeof target_manifest, out, &size) ==
               (fault == 0 ? TB_IO : TB_OK));
        if (fault == 1) {
            durable[durable_size - 1] ^= 1;
            assert(tb_target_ota_init() == TB_INTEGRITY);
        }
        tb_io_release();
        acquire_lease();
        assert(tb_target_ota_busy() && !tb_target_ota_protocol());
        for (unsigned protocol = TB_SWD; protocol < TB_PROTOCOL_COUNT; protocol++)
            assert(configure_pins(protocol, 4, 1000000) == TB_BUSY);
        assert(tb_target_ota_busy());
    }
}

static void exercise_target_update(void)
{
    uint8_t out[TB_TARGET_HELLO_SIZE], chunk[983];
    size_t size = 0;
    const uint64_t job_id = 0x1122334455667788ULL;
    for (size_t i = 0; i < sizeof chunk; i++)
        chunk[i] = (uint8_t)(37 * i);

    reset_mock();
    assert(tb_target_ota_status(TB_UART, out, &size) == TB_OK && size == TB_TARGET_STATUS_SIZE);
    assert(out[8] == TB_TARGET_EMPTY);
    assert(tb_target_ota_status(0, out, &size) == TB_STATE && size == 0);
    make_manifest(job_id, 2000);
    memset(hello + 96, 0, 12);
    assert(tb_target_ota_begin(TB_UART, target_manifest, sizeof target_manifest, out, &size) == TB_INVALID);
    assert(!persisted && !tb_target_ota_busy());
    fill_hello();

    fail_save = true;
    unsigned calls = target_calls;
    assert(tb_target_ota_begin(TB_UART, target_manifest, sizeof target_manifest, out, &size) == TB_IO);
    assert(target_calls == calls + 1 && !persisted && tb_target_ota_busy());
    fail_save = false;
    assert(tb_target_ota_init() == TB_OK && !tb_target_ota_busy());

    reset_mock();
    make_manifest(job_id, 32);
    fail_target_begin = true;
    assert(tb_target_ota_begin(TB_UART, target_manifest, sizeof target_manifest, out, &size) == TB_IO);
    assert(persisted && tb_target_ota_busy() && !target_status[0]);
    fail_target_begin = false;
    assert(tb_target_ota_init() == TB_OK && tb_target_ota_busy());
    assert(tb_target_ota_begin(TB_UART, target_manifest, sizeof target_manifest, out, &size) == TB_OK);
    assert(out[8] == TB_TARGET_RECEIVING && persisted && tb_target_ota_busy());

    uint8_t saved_identity[12];
    memcpy(saved_identity, hello + 96, sizeof saved_identity);
    memset(hello + 96, 0x6b, sizeof saved_identity);
    assert(write_target_chunk(job_id, 0, chunk, 16, out, &size) == TB_CONFLICT);
    assert(tb_u32(target_status + 12) == 0 && persisted && tb_target_ota_busy());
    assert(tb_target_ota_status(TB_UART, out, &size) == TB_CONFLICT && size == 0 && tb_target_ota_busy());
    memcpy(hello + 96, saved_identity, sizeof saved_identity);
    assert(write_target_chunk(job_id, 0, chunk, 16, out, &size) == TB_OK);
    assert(tb_target_ota_abort((uint8_t *)&job_id, sizeof job_id, out, &size) == TB_OK);
    assert(out[8] == TB_TARGET_ABORTED && !tb_target_ota_busy());

    reset_mock();
    make_manifest(job_id, 2000);

    valid_manifest = false;
    calls = target_calls;
    assert(tb_target_ota_begin(TB_UART, target_manifest, sizeof target_manifest, out, &size) == TB_INTEGRITY);
    assert(!persisted && target_calls == calls);
    valid_manifest = true;

    tb_put32(hello + 4, 0);
    enum tb_status rejected = tb_target_ota_begin(TB_UART, target_manifest, sizeof target_manifest, out, &size);
    if (rejected != TB_UNSUPPORTED)
        fprintf(stderr, "unsupported capability returned %d\n", rejected);
    assert(rejected == TB_UNSUPPORTED);
    assert(!persisted);
    tb_put32(hello + 4, TB_TARGET_CAPABILITY_MASK);

    fail_commit = true;
    calls = target_calls;
    assert(tb_target_ota_begin(TB_UART, target_manifest, sizeof target_manifest, out, &size) == TB_IO);
    assert(target_calls == calls + 1 && !persisted && tb_target_ota_busy());
    fail_commit = false;
    assert(tb_target_ota_init() == TB_OK && !tb_target_ota_busy());

    assert(tb_target_ota_begin(TB_UART, target_manifest, sizeof target_manifest, out, &size) == TB_OK);
    assert(size == TB_TARGET_STATUS_SIZE && persisted && tb_target_ota_busy());
    assert(tb_target_ota_protocol() == TB_UART && out[8] == TB_TARGET_RECEIVING);
    assert(tb_target_ota_begin(TB_SPI, target_manifest, sizeof target_manifest, out, &size) == TB_BUSY);
    assert(tb_target_ota_init() == TB_OK && tb_target_ota_busy());

    assert(tb_target_ota_status(TB_SPI, out, &size) == TB_BUSY && size == 0 && tb_target_ota_busy());
    assert(tb_target_ota_status(TB_UART, out, &size) == TB_OK && size == TB_TARGET_STATUS_SIZE);
    assert(out[8] == TB_TARGET_RECEIVING);
    defer_checkpoint = true;
    assert(write_target_chunk(job_id, 0, chunk, 512, out, &size) == TB_OK && size == TB_TARGET_STATUS_SIZE);
    assert(tb_u32(out + 12) == 512 && tb_u32(out + 16) == 0);
    assert(write_target_chunk(job_id, 0, chunk, 512, out, &size) == TB_OK);
    assert(tb_u32(out + 12) == 512 && tb_u32(out + 16) == 512);
    assert(write_target_chunk(job_id, 512, chunk, 983, out, &size) == TB_OK);
    assert(write_target_chunk(job_id, 1495, chunk, 505, out, &size) == TB_OK);
    assert(!memcmp(target_image, chunk, 512));
    assert(!memcmp(target_image + 512, chunk, 983));
    assert(!memcmp(target_image + 1495, chunk, 505));
    assert(tb_target_ota_finish((uint8_t *)&job_id, sizeof job_id, out, &size) == TB_OK);
    assert(out[8] == TB_TARGET_VERIFIED);
    assert(tb_target_ota_activate((uint8_t *)&job_id, sizeof job_id, out, &size) == TB_OK);
    assert(out[8] == TB_TARGET_TRIAL && out[9] == TB_TARGET_BOOT_TRIAL_PENDING);
    assert(tb_target_ota_status(0, out, &size) == TB_OK && tb_target_ota_busy());

    target_status[8] = TB_TARGET_CONFIRMED;
    target_status[9] = TB_TARGET_BOOT_CONFIRMED;
    tb_put64(target_status + 24, 5);
    refresh_target_status();
    tb_put64(target_status + 24, 4);
    refresh_target_status();
    assert(tb_target_ota_status(TB_UART, out, &size) == TB_CONFLICT && size == 0 && tb_target_ota_busy());
    tb_put64(target_status + 24, 5);
    refresh_target_status();
    fail_commit = true;
    assert(tb_target_ota_status(TB_UART, out, &size) == TB_IO && tb_target_ota_busy() && persisted);
    fail_commit = false;
    fail_erase = true;
    assert(tb_target_ota_status(TB_UART, out, &size) == TB_IO && tb_target_ota_busy() && persisted);
    fail_erase = false;
    assert(tb_target_ota_status(TB_UART, out, &size) == TB_OK && size == TB_TARGET_STATUS_SIZE);
    assert(out[8] == TB_TARGET_CONFIRMED && !persisted && !tb_target_ota_busy());
    assert(tb_target_ota_status(TB_UART, out, &size) == TB_OK && size == TB_TARGET_STATUS_SIZE);
    assert(out[8] == TB_TARGET_CONFIRMED);

    reset_mock();
    make_manifest(job_id + 1, 32);
    assert(tb_target_ota_begin(TB_UART, target_manifest, sizeof target_manifest, out, &size) == TB_OK);
    fail_commit = true;
    assert(tb_target_ota_abort((uint8_t *)&(uint64_t){job_id + 1}, sizeof(uint64_t), out, &size) == TB_IO);
    assert(tb_target_ota_busy() && persisted);
    fail_commit = false;
    assert(tb_target_ota_abort((uint8_t *)&(uint64_t){job_id + 1}, sizeof(uint64_t), out, &size) == TB_OK);
    assert(size == TB_TARGET_STATUS_SIZE && out[8] == TB_TARGET_ABORTED);
    assert(!persisted && !tb_target_ota_busy());
}

static void test_band_requires_matching_association(void)
{
    reset_mock();
    tb_io_release();
    lease = (struct tb_lease){.id = 9, .deadline = 20000};
    uint8_t data[60] = {0};
    tb_put64(data, 7);
    data[8] = 40;
    data[9] = 6;
    for (unsigned i = 0; i < 4; ++i) {
        uint8_t *item = data + 12 + 12 * i;
        tb_put16(item, (uint16_t)(i < 2 ? -80 : -60));
        tb_put16(item + 6, 5);
    }
    struct tb_frame frame = {.op = TB_BAND_PREPARE, .lease = 9, .data = data, .size = sizeof data};
    wifi_ready = wifi_he20 = true;
    radio_channel = 11;
    wifi_channel = 6;
    assert(test_service_control(&frame, 98) == TB_INVALID);
    radio_channel = 6;
    wifi_ready = false;
    assert(test_service_control(&frame, 99) == TB_STATE);
    wifi_ready = true;
    wifi_channel = 11;
    assert(test_service_control(&frame, 100) == TB_STATE && band.stage == TB_BAND_IDLE);
    wifi_channel = 6;
    assert(test_service_control(&frame, 101) == TB_OK);
    assert(tb_band_commit(&band, 102, 7, 500) == TB_OK && tb_band_tick(&band, 602));
    frame.op = TB_BAND_CONFIRM;
    frame.size = 8;
    radio_channel = 40;
    assert(test_service_control(&frame, 603) == TB_STATE && band.stage == TB_BAND_SWITCHED);
    wifi_channel = 40;
    radio_channel = 6;
    assert(test_service_control(&frame, 604) == TB_STATE);
    radio_channel = 40;
    wifi_he20 = false;
    assert(test_service_control(&frame, 605) == TB_STATE);
    wifi_he20 = true;
    assert(test_service_control(&frame, 606) == TB_OK && band.stage == TB_BAND_CONFIRMED);

    frame.op = TB_BAND_FINALIZE;
    frame.size = 7;
    assert(test_service_control(&frame, 607) == TB_INVALID);
    frame.size = 8;
    wifi_channel = 6;
    assert(test_service_control(&frame, 607) == TB_STATE);
    wifi_channel = 40;
    radio_channel = 6;
    assert(test_service_control(&frame, 608) == TB_STATE);
    radio_channel = 40;
    wifi_ready = false;
    assert(test_service_control(&frame, 609) == TB_STATE);
    wifi_ready = true;
    wifi_he20 = false;
    assert(test_service_control(&frame, 610) == TB_STATE);
    wifi_he20 = true;
    wifi_rssi = -81;
    assert(test_service_control(&frame, 611) == TB_STATE);
    tb_put64(data, 8);
    assert(test_service_control(&frame, 612) == TB_INVALID);
    tb_put64(data, 7);
    assert(band.stage == TB_BAND_CONFIRMED && band.deadline == 15606 && band.last_switch == 606);
    struct tb_band expired = band;
    assert(tb_band_finalize(&expired, 15606, 7) == TB_STATE);
    assert(!tb_band_tick(&expired, 15606) && expired.stage == TB_BAND_RESTORING);

    wifi_rssi = -80;
    assert(test_service_control(&frame, 613) == TB_OK && band.stage == TB_BAND_IDLE);
    assert(band.last_switch == 606 && band.rollback_until == 15613);
    wifi_ready = false;
    assert(test_service_control(&frame, 15612) == TB_OK && band.rollback_until == 15613);
    assert(test_service_control(&frame, 15613) == TB_STATE);
}

static void test_band_rollback_continues_after_lease_release(void)
{
    band = (struct tb_band){.stage = TB_BAND_SWITCHED, .id = 7, .deadline = 15000, .channel = 40, .previous = 6};
    lease = (struct tb_lease){.id = 9, .deadline = 5000};
    struct tb_frame release = {.op = TB_RELEASE, .lease = 9};
    uint8_t transaction[8];
    tb_put64(transaction, 7);
    struct tb_frame cancel = {.op = TB_BAND_CANCEL, .lease = 9, .size = sizeof transaction, .data = transaction};

    assert(test_service_control(&release, 100) == TB_OK && !lease.id);
    assert(band.stage == TB_BAND_RESTORING);
    wifi_switch_status = TB_IO;
    update_band(100);
    update_band(1099);
    assert(wifi_switch_calls == 1 && wifi_requested_channel == 6 && band.stage == TB_BAND_RESTORING);

    wifi_switch_status = TB_OK;
    update_band(1100);
    assert(wifi_switch_calls == 2 && test_service_control(&cancel, 1101) == TB_LEASE);
    wifi_channel = 6;
    update_band(1101);
    assert(band.stage == TB_BAND_RESTORING);
    wifi_ready = true;
    wifi_channel = 40;
    update_band(1200);
    assert(band.stage == TB_BAND_RESTORING && wifi_switch_calls == 2);
    wifi_channel = 6;
    update_band(5100);
    assert(band.stage == TB_BAND_IDLE && !lease.id && wifi_switch_calls == 2);
}

static void test_band_rollback_releases_pins_on_lease_expiry(void)
{
    reset_mock();
    tb_io_release();
    lease = (struct tb_lease){.id = 9, .deadline = 5000};
    band = (struct tb_band){.stage = TB_BAND_CONFIRMED, .id = 7, .deadline = 15000, .channel = 40, .previous = 6};
    assert(tb_band_finalize(&band, 100, 7) == TB_OK);
    mock_time = 100000;
    assert(configure_pins(TB_SWD, 4, 1000000) == TB_OK);
    uint8_t transaction[8];
    tb_put64(transaction, 7);
    struct tb_frame cancel = {.op = TB_BAND_CANCEL, .lease = 9, .size = sizeof transaction, .data = transaction};
    assert(test_service_control(&cancel, 200) == TB_BUSY);
    update_band(200);
    previous_size = 1;
    reap(4999);
    assert(lease.id == 9 && test_pin_config[TB_SWD].count == 2 && previous_size == 1);
    reap(5000);
    assert(!lease.id && !test_pin_config[TB_SWD].count && !previous_size && band.stage == TB_BAND_RESTORING);

    mock_time = 5001000;
    uint8_t ttl[4];
    tb_put32(ttl, 60000);
    struct tb_frame acquire = {.op = TB_ACQUIRE, .data = ttl, .size = sizeof ttl};
    assert(test_service_control(&acquire, 5001) == TB_OK);
    assert(configure_pins(TB_SWD, 4, 1000000) == TB_STATE);
    wifi_channel = 6;
    wifi_ready = true;
    update_band(5100);
    assert(band.stage == TB_BAND_IDLE);
    assert(configure_pins(TB_SWD, 4, 1000000) == TB_OK);
}

int main(void)
{
    test_band_rollback_continues_after_lease_release();
    test_band_rollback_releases_pins_on_lease_expiry();
    test_band_requires_matching_association();
    uint8_t out[TB_TARGET_HELLO_SIZE];
    size_t size = 0;
    struct tb_target_hello decoded;
    reset_mock();
    assert(tb_target_ota_info(TB_UART, out, &size) == TB_OK && size == sizeof out);
    assert(tb_target_hello_decode(out, size, &decoded) == TB_OK && !strcmp(decoded.board_id, "test-mcu"));

    const struct
    {
        uint8_t target_status;
        enum tb_status rpc_status;
    } statuses[] = {{TB_TARGET_INVALID, TB_INVALID},         {TB_TARGET_BUSY, TB_BUSY},
                    {TB_TARGET_UNSUPPORTED, TB_UNSUPPORTED}, {TB_TARGET_IO, TB_IO},
                    {TB_TARGET_INTEGRITY, TB_INTEGRITY},     {TB_TARGET_STATE, TB_STATE},
                    {TB_TARGET_CONFLICT, TB_CONFLICT},       {TB_TARGET_TIMEOUT, TB_TIMEOUT}};
    for (size_t i = 0; i < sizeof statuses / sizeof statuses[0]; i++) {
        size = 123;
        mock_status = statuses[i].target_status;
        assert(tb_target_ota_info(TB_UART, out, &size) == statuses[i].rpc_status && size == 0);
    }
    mock_status = TB_TARGET_OK;
    mock_mode = 1;
    assert(tb_target_ota_info(TB_UART, out, &size) == TB_CONFLICT);
    mock_mode = 3;
    assert(tb_target_ota_info(TB_UART, out, &size) == TB_INVALID);
    mock_mode = 4;
    mock_status = TB_TARGET_BUSY;
    assert(tb_target_ota_info(TB_UART, out, &size) == TB_INVALID);
    assert(tb_target_ota_info(TB_SPI, out, &size) == TB_INVALID);
    mock_mode = 2;
    mock_status = TB_TARGET_OK;
    assert(tb_target_ota_info(TB_UART, out, &size) == TB_TIMEOUT);
    mock_mode = 5;
    assert(tb_target_ota_info(TB_UART, out, &size) == TB_TIMEOUT);

    reset_mock();
    busy_polls = 1;
    assert(tb_target_ota_info(TB_SPI, out, &size) == TB_OK && size == sizeof out);
    assert(tb_target_hello_decode(out, size, &decoded) == TB_OK && decoded.rollback_index == 4);
    busy_polls = 1000;
    assert(tb_target_ota_info(TB_SPI, out, &size) == TB_TIMEOUT);
    mock_mode = 5;
    assert(tb_target_ota_info(TB_SPI, out, &size) == TB_TIMEOUT);
    test_pin_config[TB_SPI].count = 0;
    assert(tb_target_ota_info(TB_SPI, out, &size) == TB_STATE);
    assert(tb_target_ota_info(TB_I2C, out, &size) == TB_INVALID);
    exercise_pin_recovery();
    exercise_target_update();
    puts("target link: UART framing, SPI polling, status mapping and deadlines passed");
}
