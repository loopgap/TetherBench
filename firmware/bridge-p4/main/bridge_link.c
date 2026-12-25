#include "bridge_link.h"

#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_attr.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include <string.h>

static spi_device_handle_t device;
static bool bus_initialized;
static bool started;
static SemaphoreHandle_t ready_signal;
static bool irq_handler_installed, isr_service_owned, ready_reserved;
static DMA_ATTR uint8_t tx_wire[TB_BRIDGE_LINK_TRANSACTION_BYTES];
static DMA_ATTR uint8_t rx_wire[TB_BRIDGE_LINK_TRANSACTION_BYTES];

static void IRAM_ATTR ready_interrupt(void *context)
{
    (void)context;
    BaseType_t awakened = pdFALSE;
    xSemaphoreGiveFromISR(ready_signal, &awakened);
    if (awakened) portYIELD_FROM_ISR();
}

static bool gpio_ok(esp_err_t err)
{
    return err == ESP_OK;
}

static void force_safe_pins(void)
{
    /* Set output latches before enabling output to avoid an active-low glitch. */
    (void)gpio_reset_pin(GPIO_NUM_19);
    (void)gpio_set_level(GPIO_NUM_19, 1);
    (void)gpio_set_direction(GPIO_NUM_19, GPIO_MODE_OUTPUT);

    (void)gpio_reset_pin(GPIO_NUM_20);
    (void)gpio_set_direction(GPIO_NUM_20, GPIO_MODE_INPUT);
    (void)gpio_set_pull_mode(GPIO_NUM_20, GPIO_PULLDOWN_ONLY);
    (void)gpio_reset_pin(GPIO_NUM_16);
    (void)gpio_reset_pin(GPIO_NUM_17);
    (void)gpio_reset_pin(GPIO_NUM_18);
}

static bool configure_safe_pins(void)
{
    bool ok = true;
    ok = gpio_ok(gpio_reset_pin(GPIO_NUM_16)) && ok;
    ok = gpio_ok(gpio_reset_pin(GPIO_NUM_17)) && ok;
    ok = gpio_ok(gpio_reset_pin(GPIO_NUM_18)) && ok;

    ok = gpio_ok(gpio_reset_pin(GPIO_NUM_19)) && ok;
    ok = gpio_ok(gpio_set_level(GPIO_NUM_19, 1)) && ok;
    ok = gpio_ok(gpio_set_direction(GPIO_NUM_19, GPIO_MODE_OUTPUT)) && ok;

    ok = gpio_ok(gpio_reset_pin(GPIO_NUM_20)) && ok;
    ok = gpio_ok(gpio_set_direction(GPIO_NUM_20, GPIO_MODE_INPUT)) && ok;
    /* Keep the active-high ready signal low when the C5 is disconnected. */
    ok = gpio_ok(gpio_set_pull_mode(GPIO_NUM_20, GPIO_PULLDOWN_ONLY)) && ok;
    return ok;
}

static void release_resources(void)
{
    started = false;
    ready_reserved = false;
    if (irq_handler_installed) {
        (void)gpio_isr_handler_remove(GPIO_NUM_20);
        irq_handler_installed = false;
    }
    if (isr_service_owned) {
        (void)gpio_uninstall_isr_service();
        isr_service_owned = false;
    }
    if (ready_signal) {
        vSemaphoreDelete(ready_signal);
        ready_signal = NULL;
    }
    if (device) {
        (void)spi_bus_remove_device(device);
        device = NULL;
    }
    if (bus_initialized) {
        (void)spi_bus_free(SPI2_HOST);
        bus_initialized = false;
    }
    force_safe_pins();
}

bool tb_bridge_link_init(void)
{
    if (started) return true;
    if (!configure_safe_pins()) {
        release_resources();
        return false;
    }

    spi_bus_config_t bus = {
        .mosi_io_num = TB_BRIDGE_LINK_MOSI_GPIO,
        .miso_io_num = TB_BRIDGE_LINK_MISO_GPIO,
        .sclk_io_num = TB_BRIDGE_LINK_SCLK_GPIO,
        .quadwp_io_num = -1,
        .quadhd_io_num = -1,
        .max_transfer_sz = TB_BRIDGE_LINK_TRANSACTION_BYTES,
    };
    if (spi_bus_initialize(SPI2_HOST, &bus, SPI_DMA_CH_AUTO) != ESP_OK) {
        release_resources();
        return false;
    }
    bus_initialized = true;

    spi_device_interface_config_t config = {
        .mode = 0,
        .clock_speed_hz = TB_BRIDGE_LINK_SPI_HZ,
        .spics_io_num = TB_BRIDGE_LINK_CS_GPIO,
        .queue_size = 1,
    };
    if (spi_bus_add_device(SPI2_HOST, &config, &device) != ESP_OK || !device) {
        release_resources();
        return false;
    }
    if (gpio_set_level(GPIO_NUM_19, 1) != ESP_OK) {
        release_resources();
        return false;
    }
    if (gpio_get_level(GPIO_NUM_19) != 1) {
        release_resources();
        return false;
    }
    ready_signal = xSemaphoreCreateBinary();
    if (!ready_signal) {
        release_resources();
        return false;
    }
    esp_err_t isr_status = gpio_install_isr_service(0);
    if (isr_status != ESP_OK && isr_status != ESP_ERR_INVALID_STATE) {
        release_resources();
        return false;
    }
    isr_service_owned = isr_status == ESP_OK;
    if (gpio_set_intr_type(GPIO_NUM_20, GPIO_INTR_POSEDGE) != ESP_OK ||
        gpio_isr_handler_add(GPIO_NUM_20, ready_interrupt, NULL) != ESP_OK) {
        release_resources();
        return false;
    }
    irq_handler_installed = true;
    /* A C5 already waiting at startup has no new rising edge to deliver. */
    if (gpio_get_level(GPIO_NUM_20) == 1) (void)xSemaphoreGive(ready_signal);
    started = true;
    return true;
}

void tb_bridge_link_stop(void)
{
    release_resources();
}

bool tb_bridge_link_is_online(void)
{
    return started && device && gpio_get_level(GPIO_NUM_19) == 1 && gpio_get_level(GPIO_NUM_20) == 1;
}

bool tb_bridge_link_wait_ready(uint32_t timeout_ms)
{
    if (!started || !device || !ready_signal || !timeout_ms || timeout_ms > 10000u)
        return false;
    if (ready_reserved && gpio_get_level(GPIO_NUM_20) == 1)
        return gpio_get_level(GPIO_NUM_19) == 1;
    ready_reserved = false;
    const TickType_t deadline = xTaskGetTickCount() + pdMS_TO_TICKS(timeout_ms);
    for (;;) {
        TickType_t now = xTaskGetTickCount();
        if ((int32_t)(now - deadline) >= 0 ||
            xSemaphoreTake(ready_signal, deadline - now) != pdTRUE) return false;
        if (gpio_get_level(GPIO_NUM_20) == 1) {
            ready_reserved = true;
            return gpio_get_level(GPIO_NUM_19) == 1;
        }
    }
}

void tb_bridge_link_release_ready(void)
{
    /* Without SPI clocks the C5 keeps this transaction queued and IRQ high. */
    if (ready_reserved && gpio_get_level(GPIO_NUM_20) == 1) (void)xSemaphoreGive(ready_signal);
    ready_reserved = false;
}

bool tb_bridge_link_transfer(const uint8_t tx[TB_BRIDGE_LINK_TRANSACTION_BYTES],
                             uint8_t rx[TB_BRIDGE_LINK_TRANSACTION_BYTES])
{
    if (!tx || !rx || !started || !device || !ready_reserved) return false;
    ready_reserved = false;
    if (gpio_get_level(GPIO_NUM_19) != 1) {
        release_resources();
        return false;
    }
    if (gpio_get_level(GPIO_NUM_20) != 1) return false;

    memcpy(tx_wire, tx, sizeof tx_wire);
    memset(rx_wire, 0, sizeof rx_wire);
    spi_transaction_t transaction = {
        .length = TB_BRIDGE_LINK_TRANSACTION_BYTES * 8u,
        .rxlength = TB_BRIDGE_LINK_TRANSACTION_BYTES * 8u,
        .tx_buffer = tx_wire,
        .rx_buffer = rx_wire,
    };
    if (spi_device_polling_transmit(device, &transaction) != ESP_OK) {
        release_resources();
        return false;
    }
    /* Treat a stuck-low CS as a transaction failure and leave the link reset. */
    if (gpio_get_level(GPIO_NUM_19) != 1) {
        release_resources();
        return false;
    }
    memcpy(rx, rx_wire, sizeof rx_wire);
    return true;
}
