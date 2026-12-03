#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "driver/gpio.h"
#include "driver/spi_slave.h"
#include "probe_link.h"

static spi_bus_config_t saved_bus;
static spi_slave_interface_config_t saved_slave;
static uint8_t mock_rx[TB_LINK_FRAME_BYTES];
static uint8_t captured_tx[TB_LINK_FRAME_BYTES];
static esp_err_t mock_init_error, mock_free_error, mock_transmit_error, mock_queue_error;
static size_t mock_trans_len;
static unsigned mock_init_calls, mock_free_calls, mock_transmit_calls;
static int mock_irq_level, mock_reset_pin;
static spi_slave_transaction_t *queued_transaction;
static spi_slave_transaction_t wrong_transaction;
static bool mock_wrong_result;

esp_err_t gpio_config(const gpio_config_t *config)
{
    assert(config);
    assert(config->pin_bit_mask == 1ULL << TB_PROBE_LINK_IRQ_GPIO);
    return ESP_OK;
}
esp_err_t gpio_set_level(int gpio_num, uint32_t level)
{
    assert(gpio_num == TB_PROBE_LINK_IRQ_GPIO);
    mock_irq_level = (int)level;
    return ESP_OK;
}
esp_err_t gpio_reset_pin(int gpio_num)
{
    mock_reset_pin = gpio_num;
    return ESP_OK;
}
esp_err_t spi_slave_initialize(spi_host_device_t host, const spi_bus_config_t *bus_config,
                               const spi_slave_interface_config_t *slave_config, spi_dma_chan_t dma_chan)
{
    assert(host == SPI2_HOST && dma_chan == SPI_DMA_CH_AUTO);
    saved_bus = *bus_config;
    saved_slave = *slave_config;
    assert(saved_slave.post_setup_cb && saved_slave.post_trans_cb);
    mock_init_calls++;
    return mock_init_error;
}
esp_err_t spi_slave_free(spi_host_device_t host)
{
    assert(host == SPI2_HOST);
    mock_free_calls++;
    assert(!queued_transaction);
    return mock_free_error;
}
esp_err_t spi_slave_queue_trans(spi_host_device_t host, const spi_slave_transaction_t *transaction,
                                uint32_t ticks_to_wait)
{
    assert(host == SPI2_HOST && transaction && transaction->length == TB_LINK_FRAME_BYTES * 8u && ticks_to_wait);
    assert(!queued_transaction && mock_irq_level == 0);
    mock_transmit_calls++;
    if (mock_queue_error != ESP_OK)
        return mock_queue_error;
    queued_transaction = (spi_slave_transaction_t *)transaction;
    memcpy(captured_tx, transaction->tx_buffer, sizeof captured_tx);
    saved_slave.post_setup_cb(queued_transaction);
    assert(mock_irq_level == 1);
    return ESP_OK;
}
esp_err_t spi_slave_get_trans_result(spi_host_device_t host, spi_slave_transaction_t **result, uint32_t ticks_to_wait)
{
    assert(host == SPI2_HOST && queued_transaction && ticks_to_wait && mock_irq_level == 1);
    if (mock_transmit_error != ESP_OK)
        return mock_transmit_error;
    if (mock_wrong_result) {
        *result = &wrong_transaction;
        return ESP_OK;
    }
    spi_slave_transaction_t *transaction = queued_transaction;
    assert(!memcmp(captured_tx, transaction->tx_buffer, sizeof captured_tx));
    memcpy(transaction->rx_buffer, mock_rx, sizeof mock_rx);
    transaction->trans_len = mock_trans_len;
    saved_slave.post_trans_cb(transaction);
    assert(mock_irq_level == 0);
    *result = transaction;
    queued_transaction = NULL;
    return ESP_OK;
}

static void reset_mock(void)
{
    memset(&saved_bus, 0, sizeof saved_bus);
    memset(&saved_slave, 0, sizeof saved_slave);
    memset(mock_rx, 0, sizeof mock_rx);
    memset(captured_tx, 0, sizeof captured_tx);
    mock_init_error = ESP_OK;
    mock_free_error = ESP_OK;
    mock_transmit_error = ESP_OK;
    mock_queue_error = ESP_OK;
    mock_wrong_result = false;
    mock_trans_len = TB_LINK_FRAME_BYTES * 8u;
    mock_init_calls = mock_free_calls = mock_transmit_calls = 0;
    mock_irq_level = -1;
    mock_reset_pin = -1;
    queued_transaction = NULL;
}

static struct tb_link_frame make_frame(uint8_t op, uint32_t sequence, uint8_t value)
{
    return (struct tb_link_frame){.op = op, .sequence = sequence, .total = 4, .length = 4, .data = {value, 2, 3, 4}};
}

static void assert_link_reserved(void)
{
    assert(tb_probe_link_active() && tb_probe_link_get_profile() == TB_PROBE_LINK_PROFILE_WT_TINY_P4_C5_SPI_V1);
    assert(tb_probe_link_uses_gpio(TB_PROBE_LINK_SCLK_GPIO) && tb_probe_link_uses_gpio(TB_PROBE_LINK_MOSI_GPIO) &&
           tb_probe_link_uses_gpio(TB_PROBE_LINK_MISO_GPIO) && tb_probe_link_uses_gpio(TB_PROBE_LINK_CS_GPIO) &&
           tb_probe_link_uses_gpio(TB_PROBE_LINK_IRQ_GPIO));
}

static void test_recovery(const char *scenario)
{
    reset_mock();
    struct tb_probe_link_config enabled = {.enabled = true, .profile = TB_PROBE_LINK_PROFILE_WT_TINY_P4_C5_SPI_V1};
    assert(tb_probe_link_init(&enabled) == ESP_OK);
    struct tb_link_frame request = {.sequence = 1234};
    struct tb_link_frame response = make_frame(TB_LINK_READ, 8, 7);
    response.flags = TB_LINK_RESPONSE_FLAG;
    struct tb_link_frame next_request = make_frame(TB_LINK_LOCAL_WRITE, 9, 1);
    uint8_t valid_rx[TB_LINK_FRAME_BYTES], expected_tx[TB_LINK_FRAME_BYTES];
    assert(tb_link_encode(&next_request, valid_rx) && tb_link_encode(&response, expected_tx));
    memcpy(mock_rx, valid_rx, sizeof mock_rx);

    if (!strcmp(scenario, "short")) {
        mock_trans_len = 8;
        assert(tb_probe_link_xfer(&response, &request, 10) == TB_LINK_TIMEOUT);
        assert(request.sequence == 1234 && mock_irq_level == 0 && mock_free_calls == 0);
        assert_link_reserved();
        mock_trans_len = TB_LINK_FRAME_BYTES * 8u;
        assert(tb_probe_link_xfer(&response, &request, 10) == TB_LINK_OK);
        assert(!memcmp(captured_tx, expected_tx, sizeof captured_tx) && mock_transmit_calls == 2);
    } else if (!strcmp(scenario, "crc")) {
        mock_rx[20] ^= 1;
        for (unsigned i = 0; i < 3; ++i) {
            assert(tb_probe_link_xfer(&response, &request, 10) == TB_LINK_INVALID);
            assert(request.sequence == 1234 && mock_free_calls == 0);
            assert_link_reserved();
        }
        memcpy(mock_rx, valid_rx, sizeof mock_rx);
        assert(tb_probe_link_xfer(&response, &request, 10) == TB_LINK_OK && mock_transmit_calls == 4);
    } else if (!strcmp(scenario, "pending-stop") || !strcmp(scenario, "result-error") ||
               !strcmp(scenario, "wrong-result")) {
        mock_transmit_error = ESP_ERR_TIMEOUT;
        assert(tb_probe_link_xfer(&response, &request, 10) == TB_LINK_TIMEOUT);
        spi_slave_transaction_t *original = queued_transaction;
        uint8_t descriptor[sizeof *original];
        memcpy(descriptor, original, sizeof descriptor);
        memset(original->rx_buffer, 0xa5, TB_LINK_FRAME_BYTES);
        uint8_t pending_rx[TB_LINK_FRAME_BYTES];
        memcpy(pending_rx, original->rx_buffer, sizeof pending_rx);
        if (!strcmp(scenario, "pending-stop")) {
            assert(tb_probe_link_stop() == ESP_ERR_INVALID_STATE);
        } else {
            mock_transmit_error = !strcmp(scenario, "result-error") ? ESP_FAIL : ESP_OK;
            mock_wrong_result = !strcmp(scenario, "wrong-result");
            assert(tb_probe_link_xfer(NULL, &request, 10) == TB_LINK_IO);
        }
        assert_link_reserved();
        assert(queued_transaction == original && mock_free_calls == 0 && mock_transmit_calls == 1);
        assert(!memcmp(original, descriptor, sizeof descriptor));
        assert(!memcmp(original->tx_buffer, expected_tx, sizeof expected_tx));
        assert(!memcmp(original->rx_buffer, pending_rx, sizeof pending_rx));
        mock_transmit_error = ESP_OK;
        mock_wrong_result = false;
        assert(tb_probe_link_xfer(NULL, &request, 10) == TB_LINK_OK && mock_transmit_calls == 1);
    } else if (!strcmp(scenario, "queue-error")) {
        mock_queue_error = ESP_FAIL;
        assert(tb_probe_link_xfer(&response, &request, 10) == TB_LINK_IO);
        assert_link_reserved();
        assert(!queued_transaction && mock_free_calls == 0 && mock_irq_level == 0);
        mock_queue_error = ESP_OK;
        assert(tb_probe_link_xfer(&response, &request, 10) == TB_LINK_OK && mock_transmit_calls == 2);
    } else {
        assert(!strcmp(scenario, "stop-free-error"));
        assert(tb_probe_link_xfer(&response, &request, 10) == TB_LINK_OK);
        mock_free_error = ESP_FAIL;
        assert(tb_probe_link_stop() == ESP_FAIL);
        assert_link_reserved();
        assert(mock_reset_pin == -1);
        mock_free_error = ESP_OK;
    }
    assert(request.sequence == next_request.sequence);
    assert_link_reserved();
    assert(mock_init_calls == 1 && mock_free_calls == (!strcmp(scenario, "stop-free-error") ? 1u : 0u));
    assert(tb_probe_link_stop() == ESP_OK && !tb_probe_link_active());
    assert(!tb_probe_link_uses_gpio(TB_PROBE_LINK_SCLK_GPIO));
}

int main(int argc, char **argv)
{
    if (argc == 2) {
        test_recovery(argv[1]);
        return 0;
    }
    assert(argc == 1);
    struct tb_probe_link_config disabled = {.enabled = false, .profile = TB_PROBE_LINK_PROFILE_DISABLED};
    struct tb_link_frame request = {0};
    reset_mock();
    assert(tb_probe_link_init(&disabled) == ESP_OK);
    assert(!tb_probe_link_active() && tb_probe_link_get_profile() == TB_PROBE_LINK_PROFILE_DISABLED);
    assert(tb_probe_link_xfer(NULL, &request, 1) == TB_LINK_OFFLINE);
    assert(mock_init_calls == 0);
    assert(tb_probe_link_init(NULL) == ESP_ERR_INVALID_ARG);

    struct tb_probe_link_config invalid = {.enabled = true, .profile = TB_PROBE_LINK_PROFILE_DISABLED};
    assert(tb_probe_link_init(&invalid) == ESP_OK);
    struct tb_probe_link_config enabled = {.enabled = true, .profile = TB_PROBE_LINK_PROFILE_WT_TINY_P4_C5_SPI_V1};
    assert(tb_probe_link_init(&enabled) == ESP_OK);
    assert(tb_probe_link_active() && tb_probe_link_get_profile() == TB_PROBE_LINK_PROFILE_WT_TINY_P4_C5_SPI_V1 &&
           tb_probe_link_uses_gpio(TB_PROBE_LINK_SCLK_GPIO) && tb_probe_link_uses_gpio(TB_PROBE_LINK_IRQ_GPIO) &&
           !tb_probe_link_uses_gpio(10));
    assert(mock_init_calls == 1 && saved_bus.sclk_io_num == 0 && saved_bus.mosi_io_num == 1 &&
           saved_bus.miso_io_num == 8 && saved_bus.max_transfer_sz == TB_LINK_FRAME_BYTES &&
           saved_slave.spics_io_num == 9 && saved_slave.queue_size == 1 && saved_slave.mode == 0 &&
           mock_irq_level == 0);
    assert(tb_probe_link_init(&enabled) == ESP_ERR_INVALID_STATE);

    uint8_t request_wire[TB_LINK_FRAME_BYTES];
    request = make_frame(TB_LINK_PEER_WRITE, 9, 1);
    assert(tb_link_encode(&request, request_wire));
    memcpy(mock_rx, request_wire, sizeof mock_rx);
    struct tb_link_frame response = make_frame(TB_LINK_PEER_WRITE, 8, 9);
    response.flags = TB_LINK_RESPONSE_FLAG | TB_LINK_OK;
    assert(tb_probe_link_xfer(&response, &request, 10) == TB_LINK_OK);
    assert(mock_transmit_calls == 1 && mock_irq_level == 0 && request.op == TB_LINK_PEER_WRITE &&
           request.sequence == 9 && request.length == 4 && request.data[0] == 1);
    struct tb_link_frame decoded_response = {0};
    assert(tb_link_decode(captured_tx, &decoded_response));
    assert(decoded_response.op == TB_LINK_PEER_WRITE && decoded_response.sequence == 8 &&
           decoded_response.length == 4 && decoded_response.data[0] == 9 &&
           decoded_response.flags == (TB_LINK_RESPONSE_FLAG | TB_LINK_OK));

    memset(mock_rx, 0, sizeof mock_rx);
    response = make_frame(TB_LINK_READ, 8, 7);
    response.flags = TB_LINK_RESPONSE_FLAG | TB_LINK_OK;
    assert(tb_probe_link_xfer(&response, &request, 10) == TB_LINK_INVALID);
    assert(tb_probe_link_active() && mock_free_calls == 0 && mock_irq_level == 0);
    assert(tb_link_decode(captured_tx, &decoded_response) && decoded_response.op == TB_LINK_READ &&
           decoded_response.sequence == 8 && decoded_response.data[0] == 7);

    assert(tb_probe_link_xfer(NULL, &request, 0) == TB_LINK_INVALID);
    mock_transmit_error = ESP_ERR_TIMEOUT;
    assert(tb_probe_link_xfer(&response, &request, 10) == TB_LINK_TIMEOUT && mock_irq_level == 1 &&
           tb_probe_link_active() && mock_free_calls == 0);
    unsigned queued_before = mock_transmit_calls;
    assert(tb_probe_link_xfer(NULL, &request, 10) == TB_LINK_TIMEOUT && tb_probe_link_active());
    assert(mock_transmit_calls == queued_before && mock_irq_level == 1);
    assert(tb_link_decode(captured_tx, &decoded_response) && decoded_response.data[0] == 7);
    mock_transmit_error = ESP_OK;
    assert(tb_probe_link_xfer(NULL, &request, 10) == TB_LINK_INVALID && mock_transmit_calls == queued_before &&
           mock_irq_level == 0 && tb_probe_link_active());
    assert(tb_probe_link_stop() == ESP_OK && mock_free_calls == 1 && mock_reset_pin == TB_PROBE_LINK_IRQ_GPIO);
    assert(tb_probe_link_stop() == ESP_OK && mock_free_calls == 1);
    const char *scenarios[] = {"short",        "crc",         "pending-stop",   "result-error",
                               "wrong-result", "queue-error", "stop-free-error"};
    for (unsigned i = 0; i < sizeof scenarios / sizeof scenarios[0]; ++i)
        test_recovery(scenarios[i]);
    puts("probe link: fixed-size framing, DMA ownership, reserved pins and recovery without reset passed");
    return 0;
}
