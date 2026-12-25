#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "DAP_config.h"
#include "DAP.h"
#include "probe_core.h"
#include "probe_dap.h"
#include "probe_io.h"

static struct tb_pins pins;
static enum tb_status config_status = TB_OK;
static int64_t timer_now;
static int64_t timer_jump;
static unsigned timer_calls, timer_jump_on, swd_on_calls, swd_off_calls, swd_direction_calls;

int64_t esp_timer_get_time(void)
{
    timer_calls++;
    if (timer_calls == timer_jump_on && timer_jump >= 0)
        timer_now += timer_jump;
    return timer_now;
}

enum tb_status tb_io_get_config(unsigned protocol, struct tb_pins *out)
{
    if (protocol != TB_SWD || !out || config_status != TB_OK)
        return config_status == TB_OK ? TB_INVALID : config_status;
    *out = pins;
    return TB_OK;
}

void tb_swd_on(void)
{
    swd_on_calls++;
}
void tb_swd_off(void)
{
    swd_off_calls++;
}
uint32_t tb_gpio_read(unsigned role)
{
    (void)role;
    return 1;
}
void tb_gpio_write(unsigned role, uint32_t value)
{
    (void)role;
    (void)value;
}
void tb_swd_direction(bool enabled)
{
    (void)enabled;
    swd_direction_calls++;
}
void tb_dap_model_reset(void) {}
void tb_dap_model_set_ack(unsigned ack, unsigned count)
{
    (void)ack;
    (void)count;
}
uint32_t tb_dap_model_memory_read(uint32_t address)
{
    (void)address;
    return 0;
}

static void reset_case(void)
{
    pins = (struct tb_pins){.protocol = TB_SWD};
    config_status = TB_OK;
    timer_now = 1000;
    timer_jump = -1;
    timer_calls = 0;
    timer_jump_on = 2;
    swd_on_calls = 0;
    swd_off_calls = 0;
    swd_direction_calls = 0;
    DAP_Setup();
    DAP_TransferAbort = 1;
}

static enum tb_status execute(const uint8_t *request, size_t request_size, size_t *response_size)
{
    uint8_t response[TB_DAP_PACKET] = {0};
    return tb_dap_execute(request, request_size, response, response_size);
}

static void access_follows_swd_configuration(void)
{
    const uint8_t info[] = {0x00, 0xff};
    const uint8_t connect[] = {0x02, 0x01};
    const uint8_t disconnect[] = {0x03};
    size_t length = 999;

    reset_case();
    assert(execute(info, sizeof info, &length) == TB_OK);
    assert(length == 4 && timer_calls == 2);

    length = 999;
    assert(execute(connect, sizeof connect, &length) == TB_STATE);
    assert(length == 999 && timer_calls == 2 && swd_on_calls == 0);

    pins.count = 2;
    pins.hz = 1000000;
    pins.pin[0] = 4;
    pins.pin[1] = 5;
    length = 0;
    assert(execute(connect, sizeof connect, &length) == TB_OK);
    assert(length == 2 && swd_on_calls == 1);

    length = 0;
    assert(execute(disconnect, sizeof disconnect, &length) == TB_OK);
    assert(length == 2 && swd_off_calls == 1);
}

static void config_read_failure_stops_before_dap(void)
{
    const uint8_t info[] = {0x00, 0xff};
    size_t length = 999;

    reset_case();
    config_status = TB_IO;
    assert(execute(info, sizeof info, &length) == TB_IO);
    assert(length == 999 && timer_calls == 0);
}

static void exact_deadline_resets_dap_and_releases_swd(void)
{
    const uint8_t connect[] = {0x02, 0x01};
    const uint8_t configure[] = {0x04, 3, 0x34, 0x12, 0x78, 0x56};
    size_t length = 0;

    reset_case();
    pins.count = 2;
    pins.hz = 100000;
    tb_dap_configure(pins.hz);
    uint32_t configured_delay = DAP_Data.clock_delay;
    pins.pin[0] = 4;
    pins.pin[1] = 5;
    assert(execute(configure, sizeof configure, &length) == TB_OK);
    assert(DAP_Data.transfer.idle_cycles == 3);
    assert(DAP_Data.transfer.retry_count == 0x1234);
    assert(DAP_Data.transfer.match_retry == 0x5678);

    timer_calls = 0;
    timer_jump = 250000;
    length = 999;
    assert(execute(connect, sizeof connect, &length) == TB_TIMEOUT);
    assert(length == 0 && swd_on_calls == 1 && swd_off_calls == 1);
    assert(DAP_Data.debug_port == 0);
    assert(DAP_Data.clock_delay == configured_delay);
    assert(DAP_Data.transfer.idle_cycles == 0);
    assert(DAP_Data.transfer.retry_count == 100);
    assert(DAP_Data.transfer.match_retry == 0);
    assert(DAP_Data.transfer.match_mask == 0);
    assert(DAP_Data.swd_conf.turnaround == 1);
    assert(DAP_TransferAbort == 0);

    timer_calls = 0;
    timer_jump = -1;
    assert(execute(connect, sizeof connect, &length) == TB_OK);
    assert(length == 2 && swd_on_calls == 2);
    assert(DAP_Data.clock_delay == configured_delay);
}

static void timeout_stops_remaining_commands_and_sequences(void)
{
    const uint8_t batch[] = {0x7f, 2, 0x12, 16, 0xff, 0xff, 0x02, 1};
    const uint8_t sequences[] = {0x1d, 2, 0x88, 8, 0xff};
    size_t length = 999;

    reset_case();
    pins.count = 2;
    timer_jump_on = 3;
    timer_jump = 249999;
    assert(execute(batch, sizeof batch, &length) == TB_OK);
    assert(length == 6 && swd_on_calls == 1 && swd_off_calls == 0);

    reset_case();
    pins.count = 2;
    timer_jump_on = 3; /* Expire in SWJ_Sequence, before the following Connect. */
    timer_jump = 250000;
    assert(execute(batch, sizeof batch, &length) == TB_TIMEOUT);
    assert(length == 0 && swd_on_calls == 0 && swd_off_calls == 1);

    reset_case();
    pins.count = 2;
    timer_jump = 250000;
    assert(execute(sequences, sizeof sequences, &length) == TB_TIMEOUT);
    assert(length == 0 && swd_direction_calls == 1 && swd_off_calls == 1);
}

int main(void)
{
    access_follows_swd_configuration();
    config_read_failure_stops_before_dap();
    exact_deadline_resets_dap_and_releases_swd();
    timeout_stops_remaining_commands_and_sequences();
    puts("DAP production wrapper: pin gate, config failure, 250 ms timeout cleanup and recovery passed");
    return 0;
}
