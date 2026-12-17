#include <assert.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>

#include "probe_core.h"
#include "probe_io.h"
#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "driver/spi_master.h"
#include "driver/uart.h"

enum event {
    EVENT_GPIO_RESET,
    EVENT_GPIO_DIRECTION,
    EVENT_GPIO_PULL,
    EVENT_GPIO_LEVEL,
    EVENT_GPIO_DRIVE,
    EVENT_UART_PARAM,
    EVENT_UART_SET_PIN,
    EVENT_UART_INSTALL,
    EVENT_UART_DELETE,
    EVENT_UART_WRITE,
    EVENT_UART_WAIT,
    EVENT_UART_READ,
    EVENT_SPI_BUS_INIT,
    EVENT_SPI_ADD_DEVICE,
    EVENT_SPI_REMOVE_DEVICE,
    EVENT_SPI_BUS_FREE,
    EVENT_SPI_TRANSMIT,
    EVENT_I2C_BUS_NEW,
    EVENT_I2C_BUS_DELETE,
    EVENT_I2C_ADD_DEVICE,
    EVENT_I2C_REMOVE_DEVICE,
    EVENT_I2C_TRANSMIT_RECEIVE,
    EVENT_I2C_TRANSMIT,
    EVENT_I2C_RECEIVE,
};

static enum event events[256];
static size_t event_count;
static esp_err_t uart_param_result, uart_set_pin_result, uart_install_result, uart_wait_result;
static esp_err_t spi_bus_init_result, spi_add_device_result, spi_transmit_result;
static esp_err_t i2c_bus_new_result, i2c_add_device_result, i2c_transfer_result;
static int uart_write_result, uart_read_result;
static int fake_spi_device, fake_i2c_bus, fake_i2c_device;
static unsigned uart_param_calls, uart_set_pin_calls, uart_install_calls, uart_delete_calls;
static unsigned uart_write_calls, uart_wait_calls, uart_read_calls;
static unsigned spi_bus_init_calls, spi_add_device_calls, spi_remove_device_calls, spi_bus_free_calls;
static unsigned spi_transmit_calls;
static unsigned i2c_bus_new_calls, i2c_bus_delete_calls, i2c_add_device_calls, i2c_remove_device_calls;
static unsigned i2c_transmit_receive_calls, i2c_transmit_calls, i2c_receive_calls;
static uint16_t last_i2c_address;

static void record_event(enum event value)
{
    assert(event_count < sizeof events / sizeof events[0]);
    events[event_count++] = value;
}

static unsigned count_event(enum event value)
{
    unsigned count = 0;
    for (size_t i = 0; i < event_count; i++)
        count += events[i] == value;
    return count;
}

static size_t find_event(enum event value, size_t start)
{
    for (size_t i = start; i < event_count; i++)
        if (events[i] == value)
            return i;
    return SIZE_MAX;
}

static void reset_observation(void)
{
    event_count = 0;
    uart_param_result = ESP_OK;
    uart_set_pin_result = ESP_OK;
    uart_install_result = ESP_OK;
    uart_wait_result = ESP_OK;
    spi_bus_init_result = ESP_OK;
    spi_add_device_result = ESP_OK;
    spi_transmit_result = ESP_OK;
    i2c_bus_new_result = ESP_OK;
    i2c_add_device_result = ESP_OK;
    i2c_transfer_result = ESP_OK;
    uart_write_result = INT_MIN;
    uart_read_result = INT_MIN;
    uart_param_calls = uart_set_pin_calls = uart_install_calls = uart_delete_calls = 0;
    uart_write_calls = uart_wait_calls = uart_read_calls = 0;
    spi_bus_init_calls = spi_add_device_calls = spi_remove_device_calls = spi_bus_free_calls = 0;
    spi_transmit_calls = 0;
    i2c_bus_new_calls = i2c_bus_delete_calls = i2c_add_device_calls = i2c_remove_device_calls = 0;
    i2c_transmit_receive_calls = i2c_transmit_calls = i2c_receive_calls = 0;
    last_i2c_address = 0;
}

static void begin_case(void)
{
    tb_io_release();
    reset_observation();
}

esp_err_t gpio_reset_pin(gpio_num_t pin)
{
    (void)pin;
    record_event(EVENT_GPIO_RESET);
    return ESP_OK;
}

esp_err_t gpio_set_direction(gpio_num_t pin, gpio_mode_t mode)
{
    (void)pin;
    (void)mode;
    record_event(EVENT_GPIO_DIRECTION);
    return ESP_OK;
}

esp_err_t gpio_set_pull_mode(gpio_num_t pin, gpio_pull_mode_t mode)
{
    (void)pin;
    (void)mode;
    record_event(EVENT_GPIO_PULL);
    return ESP_OK;
}

esp_err_t gpio_set_level(gpio_num_t pin, unsigned level)
{
    (void)pin;
    (void)level;
    record_event(EVENT_GPIO_LEVEL);
    return ESP_OK;
}

esp_err_t gpio_set_drive_capability(gpio_num_t pin, gpio_drive_cap_t capability)
{
    (void)pin;
    (void)capability;
    record_event(EVENT_GPIO_DRIVE);
    return ESP_OK;
}

esp_err_t uart_param_config(uart_port_t port, const uart_config_t *config)
{
    assert(port == UART_NUM_1 && config);
    uart_param_calls++;
    record_event(EVENT_UART_PARAM);
    return uart_param_result;
}

esp_err_t uart_set_pin(uart_port_t port, int tx, int rx, int rts, int cts)
{
    assert(port == UART_NUM_1);
    (void)tx;
    (void)rx;
    (void)rts;
    (void)cts;
    uart_set_pin_calls++;
    record_event(EVENT_UART_SET_PIN);
    return uart_set_pin_result;
}

esp_err_t uart_driver_install(uart_port_t port, int rx_size, int tx_size, int queue_size, void *queue, int flags)
{
    assert(port == UART_NUM_1 && rx_size == 2048 && tx_size == 2048 && queue_size == 0 && !queue && flags == 0);
    uart_install_calls++;
    record_event(EVENT_UART_INSTALL);
    return uart_install_result;
}

esp_err_t uart_driver_delete(uart_port_t port)
{
    assert(port == UART_NUM_1);
    uart_delete_calls++;
    record_event(EVENT_UART_DELETE);
    return ESP_OK;
}

int uart_write_bytes(uart_port_t port, const void *data, size_t size)
{
    assert(port == UART_NUM_1 && data);
    uart_write_calls++;
    record_event(EVENT_UART_WRITE);
    return uart_write_result == INT_MIN ? (int)size : uart_write_result;
}

esp_err_t uart_wait_tx_done(uart_port_t port, TickType_t timeout)
{
    assert(port == UART_NUM_1 && timeout);
    uart_wait_calls++;
    record_event(EVENT_UART_WAIT);
    return uart_wait_result;
}

int uart_read_bytes(uart_port_t port, void *buffer, uint32_t size, TickType_t timeout)
{
    assert(port == UART_NUM_1 && buffer && size && timeout);
    uart_read_calls++;
    record_event(EVENT_UART_READ);
    if (uart_read_result != INT_MIN)
        return uart_read_result;
    memset(buffer, 0x5a, size);
    return (int)size;
}

esp_err_t spi_bus_initialize(spi_host_device_t host, const spi_bus_config_t *config, int dma_channel)
{
    assert(host == SPI2_HOST && config && dma_channel == SPI_DMA_CH_AUTO);
    spi_bus_init_calls++;
    record_event(EVENT_SPI_BUS_INIT);
    return spi_bus_init_result;
}

esp_err_t spi_bus_add_device(spi_host_device_t host, const spi_device_interface_config_t *config,
                             spi_device_handle_t *device)
{
    assert(host == SPI2_HOST && config && config->queue_size == 1 && device);
    spi_add_device_calls++;
    record_event(EVENT_SPI_ADD_DEVICE);
    *device = spi_add_device_result == ESP_OK ? &fake_spi_device : NULL;
    return spi_add_device_result;
}

esp_err_t spi_bus_remove_device(spi_device_handle_t device)
{
    assert(device == &fake_spi_device);
    spi_remove_device_calls++;
    record_event(EVENT_SPI_REMOVE_DEVICE);
    return ESP_OK;
}

esp_err_t spi_bus_free(spi_host_device_t host)
{
    assert(host == SPI2_HOST);
    spi_bus_free_calls++;
    record_event(EVENT_SPI_BUS_FREE);
    return ESP_OK;
}

esp_err_t spi_device_transmit(spi_device_handle_t device, spi_transaction_t *transaction)
{
    assert(device == &fake_spi_device && transaction);
    spi_transmit_calls++;
    record_event(EVENT_SPI_TRANSMIT);
    if (transaction->rx_buffer && transaction->rxlength)
        memset(transaction->rx_buffer, 0xa5, transaction->rxlength / 8);
    return spi_transmit_result;
}

esp_err_t i2c_new_master_bus(const i2c_master_bus_config_t *config, i2c_master_bus_handle_t *bus)
{
    assert(config && bus);
    i2c_bus_new_calls++;
    record_event(EVENT_I2C_BUS_NEW);
    *bus = i2c_bus_new_result == ESP_OK ? &fake_i2c_bus : NULL;
    return i2c_bus_new_result;
}

esp_err_t i2c_del_master_bus(i2c_master_bus_handle_t bus)
{
    assert(bus == &fake_i2c_bus);
    i2c_bus_delete_calls++;
    record_event(EVENT_I2C_BUS_DELETE);
    return ESP_OK;
}

esp_err_t i2c_master_bus_add_device(i2c_master_bus_handle_t bus, const i2c_device_config_t *config,
                                    i2c_master_dev_handle_t *device)
{
    assert(bus == &fake_i2c_bus && config && device);
    i2c_add_device_calls++;
    last_i2c_address = config->device_address;
    record_event(EVENT_I2C_ADD_DEVICE);
    *device = i2c_add_device_result == ESP_OK ? &fake_i2c_device : NULL;
    return i2c_add_device_result;
}

esp_err_t i2c_master_bus_rm_device(i2c_master_dev_handle_t device)
{
    assert(device == &fake_i2c_device);
    i2c_remove_device_calls++;
    record_event(EVENT_I2C_REMOVE_DEVICE);
    return ESP_OK;
}

esp_err_t i2c_master_transmit_receive(i2c_master_dev_handle_t device, const uint8_t *tx, size_t tx_size,
                                      uint8_t *rx, size_t rx_size, int timeout_ms)
{
    assert(device == &fake_i2c_device && tx && tx_size && rx && rx_size && timeout_ms);
    i2c_transmit_receive_calls++;
    record_event(EVENT_I2C_TRANSMIT_RECEIVE);
    memset(rx, 0x3c, rx_size);
    return i2c_transfer_result;
}

esp_err_t i2c_master_transmit(i2c_master_dev_handle_t device, const uint8_t *tx, size_t tx_size, int timeout_ms)
{
    assert(device == &fake_i2c_device && tx && tx_size && timeout_ms);
    i2c_transmit_calls++;
    record_event(EVENT_I2C_TRANSMIT);
    return i2c_transfer_result;
}

esp_err_t i2c_master_receive(i2c_master_dev_handle_t device, uint8_t *rx, size_t rx_size, int timeout_ms)
{
    assert(device == &fake_i2c_device && rx && rx_size && timeout_ms);
    i2c_receive_calls++;
    record_event(EVENT_I2C_RECEIVE);
    memset(rx, 0xc3, rx_size);
    return i2c_transfer_result;
}

static struct tb_pins uart_config(void)
{
    return (struct tb_pins){.protocol = TB_UART, .count = 2, .pin = {4, 5, -1, -1}, .hz = 115200};
}

static struct tb_pins spi_config(void)
{
    return (struct tb_pins){.protocol = TB_SPI, .count = 4, .pin = {4, 5, 6, 7}, .hz = 1000000};
}

static struct tb_pins i2c_config(void)
{
    return (struct tb_pins){.protocol = TB_I2C, .count = 2, .pin = {8, 9, -1, -1}, .hz = 400000};
}

static void assert_protocol_cleared(unsigned protocol)
{
    struct tb_pins pins;
    assert(tb_io_get_config(protocol, &pins) == TB_OK);
    assert(pins.count == 0 && pins.hz == 0);
    for (unsigned i = 0; i < 4; i++)
        assert(pins.pin[i] == -1);
}

static size_t make_bus_request(uint8_t *request, unsigned protocol, unsigned address, unsigned tx_size,
                               unsigned rx_size, unsigned timeout_ms, const uint8_t *tx)
{
    assert(request && tx_size <= 1024 && rx_size <= 1024 && timeout_ms <= UINT16_MAX);
    memset(request, 0, 12 + tx_size);
    request[0] = (uint8_t)protocol;
    request[2] = (uint8_t)address;
    request[3] = (uint8_t)(address >> 8);
    request[4] = (uint8_t)tx_size;
    request[5] = (uint8_t)(tx_size >> 8);
    request[6] = (uint8_t)rx_size;
    request[7] = (uint8_t)(rx_size >> 8);
    request[8] = (uint8_t)timeout_ms;
    request[9] = (uint8_t)(timeout_ms >> 8);
    if (tx_size) {
        assert(tx);
        memcpy(request + 12, tx, tx_size);
    }
    return 12 + tx_size;
}

static void invalid_inputs_do_not_touch_drivers(void)
{
    begin_case();
    assert(tb_io_configure(NULL) == TB_INVALID);
    assert(tb_io_get_config(TB_UART, NULL) == TB_INVALID);
    struct tb_pins ignored;
    assert(tb_io_get_config(TB_PROTOCOL_COUNT, &ignored) == TB_INVALID);

    struct tb_pins invalid = uart_config();
    invalid.count = 1;
    assert(tb_io_configure(&invalid) == TB_INVALID);

    struct tb_pins pins = i2c_config();
    assert(tb_io_configure(&pins) == TB_OK);
    reset_observation();

    const uint8_t payload[] = {0x10};
    uint8_t request[16], output[4] = {0};
    size_t request_size = make_bus_request(request, TB_I2C, 0x30, 1, 0, 20, payload);
    size_t length = 77;
    assert(tb_io_bus(NULL, request_size, output, &length) == TB_INVALID);
    assert(length == 0 && event_count == 0);

    length = 77;
    assert(tb_io_bus(request, request_size, output, NULL) == TB_INVALID);
    assert(event_count == 0);

    request_size = make_bus_request(request, TB_I2C, 0x30, 0, 1, 20, NULL);
    length = 77;
    assert(tb_io_bus(request, request_size, NULL, &length) == TB_INVALID);
    assert(length == 0 && event_count == 0);

    length = 77;
    assert(tb_io_bus(request, 11, output, &length) == TB_INVALID);
    assert(length == 0 && event_count == 0);

    request_size = make_bus_request(request, TB_I2C, 0x30, 1, 0, 20, payload);
    length = 77;
    assert(tb_io_bus(request, request_size, NULL, &length) == TB_OK);
    assert(length == 0 && i2c_add_device_calls == 1 && i2c_transmit_calls == 1 && i2c_remove_device_calls == 1);
    size_t before_malformed = event_count;
    request[1] = 1;
    length = 77;
    assert(tb_io_bus(request, request_size, output, &length) == TB_INVALID);
    assert(length == 0 && event_count == before_malformed);
    tb_io_release();
    assert(i2c_bus_delete_calls == 1);
}

static void uart_configuration_replacement_and_release(void)
{
    begin_case();
    struct tb_pins pins = uart_config();
    assert(tb_io_configure(&pins) == TB_OK);
    assert(uart_param_calls == 1 && uart_set_pin_calls == 1 && uart_install_calls == 1);
    struct tb_pins actual;
    assert(tb_io_get_config(TB_UART, &actual) == TB_OK);
    assert(actual.protocol == pins.protocol && actual.count == pins.count && actual.hz == pins.hz);
    assert(memcmp(actual.pin, pins.pin, sizeof pins.pin) == 0);

    pins.pin[0] = 6;
    pins.pin[1] = 7;
    assert(tb_io_configure(&pins) == TB_OK);
    assert(uart_delete_calls == 1 && uart_install_calls == 2);
    size_t deleted = find_event(EVENT_UART_DELETE, 0);
    assert(deleted != SIZE_MAX);
    size_t replaced = find_event(EVENT_UART_PARAM, deleted + 1);
    assert(replaced != SIZE_MAX && deleted < replaced);

    tb_io_release();
    assert(uart_delete_calls == 2);
    assert_protocol_cleared(TB_UART);
    size_t removed = find_event(EVENT_UART_DELETE, replaced + 1);
    assert(removed != SIZE_MAX);
    size_t reset = find_event(EVENT_GPIO_RESET, removed + 1);
    assert(reset != SIZE_MAX && removed < reset);
    tb_io_release();
    assert(uart_delete_calls == 2);
}

static void uart_initialization_failures_roll_back_and_allow_retry(void)
{
    for (unsigned stage = 0; stage < 3; stage++) {
        begin_case();
        struct tb_pins pins = uart_config();
        if (stage == 0)
            uart_param_result = ESP_FAIL;
        else if (stage == 1)
            uart_set_pin_result = ESP_FAIL;
        else
            uart_install_result = ESP_FAIL;

        assert(tb_io_configure(&pins) == TB_IO);
        assert_protocol_cleared(TB_UART);
        assert(uart_delete_calls == 0);
        assert(uart_param_calls == 1);
        assert(uart_set_pin_calls == (stage == 0 ? 0u : 1u));
        assert(uart_install_calls == (stage == 2 ? 1u : 0u));

        uart_param_result = uart_set_pin_result = uart_install_result = ESP_OK;
        assert(tb_io_configure(&pins) == TB_OK);
        tb_io_release();
        assert(uart_delete_calls == 1);
    }
}

static void uart_tx_timeout_releases_driver_and_pins(void)
{
    begin_case();
    struct tb_pins pins = uart_config();
    assert(tb_io_configure(&pins) == TB_OK);

    const uint8_t payload[] = {0x42};
    uint8_t request[13], output[2];
    size_t request_size = make_bus_request(request, TB_UART, 0, 1, 0, 10, payload);
    size_t length = 99;
    uart_wait_result = ESP_ERR_TIMEOUT;
    assert(tb_io_bus(request, request_size, output, &length) == TB_TIMEOUT);
    assert(length == 0 && uart_write_calls == 1 && uart_wait_calls == 1 && uart_read_calls == 0);
    assert(uart_delete_calls == 1);
    assert_protocol_cleared(TB_UART);
    assert(count_event(EVENT_GPIO_RESET) == 2);
    assert(tb_io_bus(request, request_size, output, &length) == TB_STATE);
    assert(uart_write_calls == 1 && uart_delete_calls == 1);
}

static void spi_initialization_failure_releases_owned_resources(void)
{
    begin_case();
    struct tb_pins pins = spi_config();
    spi_bus_init_result = ESP_FAIL;
    assert(tb_io_configure(&pins) == TB_IO);
    assert(spi_bus_init_calls == 1 && spi_add_device_calls == 0);
    assert(spi_bus_free_calls == 0 && spi_remove_device_calls == 0);
    assert_protocol_cleared(TB_SPI);

    begin_case();
    spi_bus_init_result = ESP_OK;
    spi_add_device_result = ESP_FAIL;
    assert(tb_io_configure(&pins) == TB_IO);
    assert(spi_bus_init_calls == 1 && spi_add_device_calls == 1);
    assert(spi_bus_free_calls == 1 && spi_remove_device_calls == 0);
    assert_protocol_cleared(TB_SPI);
    assert(find_event(EVENT_SPI_ADD_DEVICE, 0) < find_event(EVENT_SPI_BUS_FREE, 0));
}

static void spi_transfer_error_preserves_configuration_until_release(void)
{
    begin_case();
    struct tb_pins pins = spi_config();
    assert(tb_io_configure(&pins) == TB_OK);

    const uint8_t payload[] = {0x9a};
    uint8_t request[13], output[1];
    size_t request_size = make_bus_request(request, TB_SPI, 0, 1, 1, 100, payload);
    size_t length = 7;
    spi_transmit_result = ESP_FAIL;
    assert(tb_io_bus(request, request_size, output, &length) == TB_IO);
    assert(length == 0 && spi_transmit_calls == 1);
    struct tb_pins actual;
    assert(tb_io_get_config(TB_SPI, &actual) == TB_OK && actual.count == 4);

    tb_io_release();
    assert(spi_remove_device_calls == 1 && spi_bus_free_calls == 1);
    size_t removed = find_event(EVENT_SPI_REMOVE_DEVICE, 0);
    assert(removed != SIZE_MAX);
    size_t freed = find_event(EVENT_SPI_BUS_FREE, removed + 1);
    assert(freed != SIZE_MAX && removed < freed);
    assert_protocol_cleared(TB_SPI);
}

static void i2c_transactions_pair_temporary_devices_on_every_path(void)
{
    begin_case();
    struct tb_pins pins = i2c_config();
    assert(tb_io_configure(&pins) == TB_OK);
    assert(i2c_bus_new_calls == 1);

    const uint8_t payload[] = {0x11, 0x22};
    uint8_t request[14], output[3] = {0};
    size_t length = 99;

    size_t request_size = make_bus_request(request, TB_I2C, 0x3c, 2, 3, 20, payload);
    assert(tb_io_bus(request, request_size, output, &length) == TB_OK);
    assert(length == 3 && output[0] == 0x3c && i2c_transmit_receive_calls == 1);
    assert(last_i2c_address == 0x3c && i2c_add_device_calls == 1 && i2c_remove_device_calls == 1);

    request_size = make_bus_request(request, TB_I2C, 0x20, 2, 0, 20, payload);
    assert(tb_io_bus(request, request_size, output, &length) == TB_OK);
    assert(length == 0 && i2c_transmit_calls == 1);
    assert(i2c_add_device_calls == 2 && i2c_remove_device_calls == 2);

    request_size = make_bus_request(request, TB_I2C, 0x48, 0, 2, 20, NULL);
    assert(tb_io_bus(request, request_size, output, &length) == TB_OK);
    assert(length == 2 && output[0] == 0xc3 && i2c_receive_calls == 1);
    assert(i2c_add_device_calls == 3 && i2c_remove_device_calls == 3);

    i2c_transfer_result = ESP_ERR_TIMEOUT;
    request_size = make_bus_request(request, TB_I2C, 0x48, 0, 2, 20, NULL);
    size_t timeout_start = event_count;
    assert(tb_io_bus(request, request_size, output, &length) == TB_TIMEOUT);
    assert(i2c_add_device_calls == 4 && i2c_remove_device_calls == 4);
    size_t timeout_transfer = find_event(EVENT_I2C_RECEIVE, timeout_start);
    assert(timeout_transfer != SIZE_MAX);
    size_t timeout_remove = find_event(EVENT_I2C_REMOVE_DEVICE, timeout_transfer + 1);
    assert(timeout_remove != SIZE_MAX && timeout_transfer < timeout_remove);

    i2c_transfer_result = ESP_OK;
    i2c_add_device_result = ESP_FAIL;
    request_size = make_bus_request(request, TB_I2C, 0x48, 0, 2, 20, NULL);
    assert(tb_io_bus(request, request_size, output, &length) == TB_IO);
    assert(i2c_add_device_calls == 5 && i2c_remove_device_calls == 4);

    tb_io_release();
    assert(i2c_bus_delete_calls == 1);
    assert_protocol_cleared(TB_I2C);
    tb_io_release();
    assert(i2c_bus_delete_calls == 1);
}

int main(void)
{
    invalid_inputs_do_not_touch_drivers();
    uart_configuration_replacement_and_release();
    uart_initialization_failures_roll_back_and_allow_retry();
    uart_tx_timeout_releases_driver_and_pins();
    spi_initialization_failure_releases_owned_resources();
    spi_transfer_error_preserves_configuration_until_release();
    i2c_transactions_pair_temporary_devices_on_every_path();
    puts("probe_io production host harness: config rollback, UART timeout, SPI cleanup and I2C device pairing passed");
    return 0;
}
