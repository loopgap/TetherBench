#include "DAP_config.h"
#include "DAP.h"
#include "probe_core.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

static unsigned expiry_calls, expiry_after;
static uint32_t ticks;
uint32_t tb_timestamp(void)
{
    return ++ticks;
}

bool tb_dap_expired(void)
{
    return expiry_after && ++expiry_calls >= expiry_after;
}

static void execute(const uint8_t *input, size_t size)
{
    uint8_t guarded[TB_DAP_PACKET + 32];
    memset(guarded, 0xa5, sizeof guarded);
    assert(tb_dap_validate(input, size, 4000000));
    uint32_t result = DAP_ExecuteCommand(input, guarded);
    assert((result >> 16) == size);
    assert((result & 0xffff) <= TB_DAP_PACKET);
    for (unsigned i = TB_DAP_PACKET; i < sizeof guarded; i++)
        assert(guarded[i] == 0xa5);
}
static void sequence_deadline(void)
{
    uint8_t response[TB_DAP_PACKET];
    const uint8_t read_sequence[] = {0x1d, 1, 0x80, 64};
    const uint8_t write_sequence[] = {0x1d, 1, 64, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff};
    expiry_calls = 0;
    expiry_after = 3;
    DAP_ExecuteCommand(read_sequence, response);
    assert(expiry_calls == 4); /* The segment ends on check 3, then the dispatcher stops before changing direction. */
    expiry_calls = 0;
    expiry_after = 3;
    DAP_ExecuteCommand(write_sequence, response);
    assert(expiry_calls == 4);
    expiry_calls = 0;
    expiry_after = 0;
}

static size_t transfer(uint8_t request, uint32_t *data, uint8_t *response)
{
    uint8_t input[8] = {0x05, 0, 1, request};
    size_t size = 4;
    if (!(request & DAP_TRANSFER_RnW)) {
        assert(data);
        input[4] = (uint8_t)*data;
        input[5] = (uint8_t)(*data >> 8);
        input[6] = (uint8_t)(*data >> 16);
        input[7] = (uint8_t)(*data >> 24);
        size = 8;
    }
    assert(tb_dap_validate(input, size, 4000000));
    return DAP_ExecuteCommand(input, response) & 0xffffu;
}

static void command_response(const uint8_t *input, size_t size, const uint8_t *expected, size_t length)
{
    uint8_t response[TB_DAP_PACKET];
    assert(tb_dap_validate(input, size, 4000000));
    uint32_t result = DAP_ExecuteCommand(input, response);
    assert((result >> 16) == size && (result & 0xffffu) == length);
    assert(!memcmp(response, expected, length));
}

static void dap_controls(void)
{
    uint8_t response[TB_DAP_PACKET];
    const uint8_t selectors[] = {1, 2, 3, 4, 5, 6, 7, 8, 9, 0xf0, 0xf1, 0xfb, 0xfc, 0xfd, 0xfe, 0xff, 0x80};
    for (size_t i = 0; i < sizeof selectors; i++) {
        const uint8_t info[] = {0, selectors[i]};
        assert(tb_dap_validate(info, sizeof info, 4000000));
        size_t length = DAP_ExecuteCommand(info, response) & 0xffffu;
        assert(response[0] == 0 && length == (size_t)response[1] + 2);
        switch (selectors[i]) {
        case 1:
            assert(response[1] == 12 && !memcmp(response + 2, "TetherBench", 12));
            break;
        case 2:
            assert(response[1] == 22 && !memcmp(response + 2, "C5 wireless CMSIS-DAP", 22));
            break;
        case 4:
            assert(response[1] == sizeof DAP_FW_VER && !memcmp(response + 2, DAP_FW_VER, sizeof DAP_FW_VER));
            break;
        case 0xf0:
            assert(response[1] == 2 && tb_u16(response + 2) == 0x31);
            break;
        case 0xf1:
            assert(response[1] == 4 && tb_u32(response + 2) == TIMESTAMP_CLOCK);
            break;
        case 0xfe:
            assert(response[1] == 1 && response[2] == 1);
            break;
        case 0xff:
            assert(response[1] == 2 && tb_u16(response + 2) == TB_DAP_PACKET);
            break;
        default:
            assert(response[1] == 0);
            break;
        }
    }

    for (uint8_t kind = 0; kind < 3; kind++) {
        const uint8_t host[] = {1, kind, 1}, expected[] = {1, kind < 2 ? 0 : 0xff};
        command_response(host, sizeof host, expected, sizeof expected);
    }
    const uint8_t disconnect[] = {3}, disconnected[] = {3, 0};
    command_response(disconnect, sizeof disconnect, disconnected, sizeof disconnected);
    assert(DAP_Data.debug_port == 0);
    const uint8_t auto_connect[] = {2, 0}, connected[] = {2, 1};
    command_response(auto_connect, sizeof auto_connect, connected, sizeof connected);
    assert(DAP_Data.debug_port == 1);

    const uint8_t configure[] = {4, 32, 0x34, 0x12, 0x78, 0x56}, configured[] = {4, 0};
    command_response(configure, sizeof configure, configured, sizeof configured);
    assert(DAP_Data.transfer.idle_cycles == 32 && DAP_Data.transfer.retry_count == 0x1234 &&
           DAP_Data.transfer.match_retry == 0x5678);
    const uint8_t abort[] = {8, 0, 0, 0, 0, 0}, aborted[] = {8, 0};
    command_response(abort, sizeof abort, aborted, sizeof aborted);
    for (uint16_t delay = 0; delay <= 10000; delay += 10000) {
        const uint8_t input[] = {9, (uint8_t)delay, (uint8_t)(delay >> 8)}, expected[] = {9, 0};
        command_response(input, sizeof input, expected, sizeof expected);
    }
    const uint8_t reset[] = {0x0a}, reset_stub[] = {0x0a, 0, 0};
    command_response(reset, sizeof reset, reset_stub, sizeof reset_stub);
    const uint8_t pins[] = {0x10, 0, 0, 0, 0, 0, 0}, pin_state[] = {0x10, 0xa3};
    command_response(pins, sizeof pins, pin_state, sizeof pin_state);
    const uint8_t pins_high[] = {0x10, 0x83, 0x83, 100, 0, 0, 0};
    ticks = 0;
    command_response(pins_high, sizeof pins_high, pin_state, sizeof pin_state);
    assert(ticks == 1);
    const uint8_t clock[] = {0x11, 0x40, 0x42, 0x0f, 0}, clocked[] = {0x11, 0};
    command_response(clock, sizeof clock, clocked, sizeof clocked);
    const uint8_t sequence[] = {0x12, 8, 0}, sequenced[] = {0x12, 0};
    command_response(sequence, sizeof sequence, sequenced, sizeof sequenced);
    const uint8_t swd_configured[] = {0x13, 0};
    for (uint8_t config = 0; config < 8; config++) {
        const uint8_t swd_configure[] = {0x13, config};
        command_response(swd_configure, sizeof swd_configure, swd_configured, sizeof swd_configured);
        assert(DAP_Data.swd_conf.turnaround == (config & 3) + 1);
        assert(DAP_Data.swd_conf.data_phase == (config >> 2));
    }
    tb_dap_model_reset();
    const uint8_t swd_output[] = {0x1d, 1, 8, 0xa5}, output_done[] = {0x1d, 0};
    command_response(swd_output, sizeof swd_output, output_done, sizeof output_done);
    tb_dap_model_reset();
    const uint8_t swd_input[] = {0x1d, 1, 0x88}, input_done[] = {0x1d, 0, 0xff};
    command_response(swd_input, sizeof swd_input, input_done, sizeof input_done);
    const uint8_t batch[] = {0x7f, 3, 0, 0xff, 1, 0, 1, 9, 0, 0};
    const uint8_t batched[] = {0x7f, 3, 0, 2, 0, 4, 1, 0, 9, 0};
    command_response(batch, sizeof batch, batched, sizeof batched);

    const uint8_t unsupported[] = {0x07, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b,
                                   0x1c, 0x1e, 0x1f, 0x20, 0x21, 0x22, 0x23, 0x7e, 0x80};
    for (size_t i = 0; i < sizeof unsupported; i++) {
        uint8_t padded[16] = {unsupported[i]};
        assert(!tb_dap_validate(padded, 1, 4000000));
        assert(!tb_dap_validate(padded, sizeof padded, 4000000));
    }
    const uint8_t jtag_connect[] = {2, 2}, long_delay[] = {9, 0x11, 0x27}, bad_swd[] = {0x13, 8};
    const uint8_t low_clock[] = {0x11, 0xe7, 3, 0, 0}, high_clock[] = {0x11, 1, 9, 0x3d, 0};
    assert(!tb_dap_validate(jtag_connect, sizeof jtag_connect, 4000000));
    assert(!tb_dap_validate(long_delay, sizeof long_delay, 4000000));
    assert(!tb_dap_validate(bad_swd, sizeof bad_swd, 4000000));
    assert(!tb_dap_validate(low_clock, sizeof low_clock, 4000000));
    assert(!tb_dap_validate(high_clock, sizeof high_clock, 4000000));
    const uint8_t min_clock[] = {0x11, 0xe8, 3, 0, 0}, max_clock[] = {0x11, 0, 9, 0x3d, 0};
    assert(tb_dap_validate(min_clock, sizeof min_clock, 4000000));
    assert(tb_dap_validate(max_clock, sizeof max_clock, 4000000));
    DAP_Setup();
    tb_dap_model_reset();
}

static void transfer_timestamp_and_match(void)
{
    uint8_t response[TB_DAP_PACKET];
    DAP_Setup();
    tb_dap_model_reset();
    const uint8_t connect[] = {2, 1};
    DAP_ExecuteCommand(connect, response);
    assert(transfer(DAP_TRANSFER_RnW | DAP_TRANSFER_TIMESTAMP, NULL, response) == 11);
    assert(response[1] == 1 && response[2] == DAP_TRANSFER_OK && tb_u32(response + 3) != 0 &&
           tb_u32(response + 7) == 0x2ba01477u);
    uint32_t mask = UINT32_MAX;
    assert(transfer(DAP_TRANSFER_MATCH_MASK, &mask, response) == 3);
    assert(response[1] == 1 && response[2] == DAP_TRANSFER_OK && DAP_Data.transfer.match_mask == mask);
    uint8_t match[] = {5, 0, 1, DAP_TRANSFER_RnW | DAP_TRANSFER_MATCH_VALUE, 0x77, 0x14, 0xa0, 0x2b};
    const uint8_t matched[] = {5, 1, DAP_TRANSFER_OK};
    command_response(match, sizeof match, matched, sizeof matched);
    match[4] ^= 1;
    const uint8_t mismatched[] = {5, 0, DAP_TRANSFER_OK | DAP_TRANSFER_MISMATCH};
    command_response(match, sizeof match, mismatched, sizeof mismatched);
    tb_dap_model_set_ack(DAP_TRANSFER_FAULT, 1);
    const uint8_t fault[] = {5, 0, DAP_TRANSFER_FAULT};
    command_response(match, sizeof match, fault, sizeof fault);
}

static void interrupted_posted_read(void)
{
    const uint8_t followups[] = {0, DAP_TRANSFER_RnW | DAP_TRANSFER_MATCH_VALUE};
    for (size_t i = 0; i < sizeof followups; i++) {
        DAP_Setup();
        tb_dap_model_reset();
        const uint8_t connect[] = {2, 1}, connected[] = {2, 1};
        command_response(connect, sizeof connect, connected, sizeof connected);
        const uint8_t batch[] = {0x7f, 2, 5, 0, 2, 3, followups[i], 0, 0, 0, 0, 0, 0xff};
        const uint8_t expected[] = {0x7f, 2, 5, 1, DAP_TRANSFER_FAULT, 0, 2, 0, 4};
        tb_dap_model_fault_next_rdbuff();
        command_response(batch, sizeof batch, expected, sizeof expected);
    }
}

static void swd_target_model(void)
{
    uint8_t response[TB_DAP_PACKET];
    uint32_t data = 0;
    tb_dap_model_reset();

    size_t transfer_size = transfer(DAP_TRANSFER_RnW, NULL, response);
    if (transfer_size != 7)
        fprintf(stderr, "SWD IDCODE transfer len=%zu count=%u status=%u\n", transfer_size, response[1], response[2]);
    assert(transfer_size == 7);
    assert(response[0] == 0x05 && response[1] == 1 && response[2] == DAP_TRANSFER_OK);
    uint32_t idcode =
        (uint32_t)response[3] | (uint32_t)response[4] << 8 | (uint32_t)response[5] << 16 | (uint32_t)response[6] << 24;
    assert(idcode == 0x2ba01477u);

    const uint8_t configure[] = {0x04, 0, 2, 0, 0, 0};
    assert(tb_dap_validate(configure, sizeof configure, 4000000));
    DAP_ExecuteCommand(configure, response);
    tb_dap_model_set_ack(DAP_TRANSFER_WAIT, 2);
    assert(transfer(DAP_TRANSFER_RnW, NULL, response) == 7);
    assert(response[0] == 0x05 && response[1] == 1 && response[2] == DAP_TRANSFER_OK);

    tb_dap_model_set_ack(DAP_TRANSFER_WAIT, 3);
    assert(transfer(DAP_TRANSFER_RnW, NULL, response) == 3);
    assert(response[0] == 0x05 && response[1] == 0 && response[2] == DAP_TRANSFER_WAIT);

    tb_dap_model_set_ack(DAP_TRANSFER_FAULT, 1);
    assert(transfer(DAP_TRANSFER_RnW, NULL, response) == 3);
    assert(response[0] == 0x05 && response[1] == 0 && response[2] == DAP_TRANSFER_FAULT);

    expiry_calls = 0;
    expiry_after = 1;
    assert(transfer(DAP_TRANSFER_RnW, NULL, response) == 3);
    assert(expiry_calls == 1);
    assert(response[0] == 0x05 && response[1] == 0 && response[2] == DAP_TRANSFER_ERROR);
    expiry_calls = 0;
    expiry_after = 0;

    data = 0x23000052u;
    assert(transfer(DAP_TRANSFER_APnDP | 0x01u, &data, response) == 3);
    assert(response[0] == 0x05 && response[1] == 1 && response[2] == DAP_TRANSFER_OK);
    data = SWD_MEMORY_BASE;
    assert(transfer(DAP_TRANSFER_APnDP | 0x05u, &data, response) == 3);
    assert(response[0] == 0x05 && response[1] == 1 && response[2] == DAP_TRANSFER_OK);
    data = 0x11223344u;
    assert(transfer(DAP_TRANSFER_APnDP | 0x0du, &data, response) == 3);
    assert(response[0] == 0x05 && response[1] == 1 && response[2] == DAP_TRANSFER_OK);
    assert(tb_dap_model_memory_read(SWD_MEMORY_BASE) == data);

    uint8_t write_block[] = {0x06, 0, 2, 0, DAP_TRANSFER_APnDP | 0x0du, 0x88, 0x77, 0x66, 0x55, 0x00, 0xff, 0xee, 0xdd};
    assert(tb_dap_validate(write_block, sizeof write_block, 4000000));
    assert((DAP_ExecuteCommand(write_block, response) & 0xffffu) == 4);
    assert(response[0] == 0x06 && response[1] == 2 && response[2] == 0 && response[3] == DAP_TRANSFER_OK);
    assert(tb_dap_model_memory_read(SWD_MEMORY_BASE + 4) == 0x55667788u);
    assert(tb_dap_model_memory_read(SWD_MEMORY_BASE + 8) == 0xddeeff00u);

    data = SWD_MEMORY_BASE + 4;
    assert(transfer(DAP_TRANSFER_APnDP | 0x05u, &data, response) == 3);
    uint8_t read_block[] = {0x06, 0, 2, 0, DAP_TRANSFER_APnDP | DAP_TRANSFER_RnW | 0x0du};
    assert(tb_dap_validate(read_block, sizeof read_block, 4000000));
    assert((DAP_ExecuteCommand(read_block, response) & 0xffffu) == 12);
    assert(response[0] == 0x06 && response[1] == 2 && response[2] == 0 && response[3] == DAP_TRANSFER_OK);
    assert(response[4] == 0x88 && response[5] == 0x77 && response[6] == 0x66 && response[7] == 0x55);
    assert(response[8] == 0x00 && response[9] == 0xff && response[10] == 0xee && response[11] == 0xdd);

    data = SWD_MEMORY_BASE + SWD_MEMORY_WORDS * 4;
    assert(transfer(DAP_TRANSFER_APnDP | 0x05u, &data, response) == 3);
    assert(transfer(DAP_TRANSFER_APnDP | DAP_TRANSFER_RnW | 0x0du, NULL, response) == 3);
    assert(response[0] == 0x05 && response[1] == 0 && response[2] == DAP_TRANSFER_FAULT);
}

#ifdef ESP_PLATFORM
#include "ram_return.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
void app_main(void)
#else
int main(void)
#endif
{
#ifdef ESP_PLATFORM
    /* Give the serial monitor time to reopen after the ROM RAM loader exits. */
    vTaskDelay(pdMS_TO_TICKS(3000));
    puts("C5 DAP RAM self-test starting with simulated SWD");
#endif
    DAP_Setup();
    tb_dap_model_reset();
    interrupted_posted_read();
    dap_controls();
    transfer_timestamp_and_match();
    puts("DAP controls: INFO, host status, connect/disconnect, timing, sequences, abort, batch, timestamp and match "
         "passed");
    DAP_Setup();
    tb_dap_model_reset();
    const uint8_t connect[] = {2, 1};
    execute(connect, sizeof connect);
    swd_target_model();
    const uint8_t batch[] = {0x7f, 5, 0, 0xf0, 0, 0xff, 4, 0, 2, 0, 2, 0, 0x13, 0, 5, 0, 1, 2};
    execute(batch, sizeof batch);
    const uint8_t read_block[] = {6, 0, 128, 0, 2};
    execute(read_block, sizeof read_block);
    const uint8_t max_block_read[] = {6, 0, 255, 0, 2};
    execute(max_block_read, sizeof max_block_read);
    uint8_t max_block_write[5 + 4 * 254] = {6, 0, 254, 0, 0};
    execute(max_block_write, sizeof max_block_write);
    uint8_t max_transfer_read[3 + 255] = {5, 0, 255};
    memset(max_transfer_read + 3, 2, 255);
    execute(max_transfer_read, sizeof max_transfer_read);
    uint8_t max_transfer_write[3 + 5 * 204] = {5, 0, 204};
    execute(max_transfer_write, sizeof max_transfer_write);
    const uint8_t swd_sequence[] = {0x1d, 2, 0x80, 8, 0xa5};
    execute(swd_sequence, sizeof swd_sequence);
    sequence_deadline();
    uint8_t response[1024];
    const uint8_t info[] = {0, 0xff};
    assert((DAP_ExecuteCommand(info, response) & 0xffff) == 4);
    assert(tb_u16(response + 2) == TB_DAP_PACKET);
    const uint8_t capabilities[] = {0, 0xf0};
    DAP_ExecuteCommand(capabilities, response);
    assert((response[2] & 1) == 1 && (response[2] & 2) == 0);
    uint32_t random = 749;
    uint8_t input[1024];
    unsigned accepted = 0;
    const uint8_t *seeds[] = {batch, read_block, swd_sequence, connect};
    const size_t sizes[] = {sizeof batch, sizeof read_block, sizeof swd_sequence, sizeof connect};
    for (unsigned trial = 0; trial < 10000; trial++) {
        size_t size = sizes[trial % 4];
        memcpy(input, seeds[trial % 4], size);
        random = random * 1664525u + 1013904223u;
        input[(random >> 16) % size] ^= (uint8_t)(random >> 24);
        if (tb_dap_validate(input, size, 4000000)) {
            execute(input, size);
            accepted++;
        }
    }
    for (unsigned trial = 0; trial < 40000; trial++) {
        random = random * 1664525u + 1013904223u;
        size_t size = (random >> 16) % sizeof input;
        for (size_t k = 0; k < size; k++) {
            random = random * 1664525u + 1013904223u;
            input[k] = (uint8_t)(random >> 24);
        }
        if (tb_dap_validate(input, size, 4000000)) {
            execute(input, size);
            accepted++;
        }
    }
    printf("DAP: pinned Arm parser, bounded responses and %u accepted fuzz inputs passed\n", accepted);
#ifdef ESP_PLATFORM
    puts("C5 DAP RAM self-test passed with simulated SWD");
    fflush(stdout);
    vTaskDelay(pdMS_TO_TICKS(100));
    tb_ram_return_to_flash();
#endif
}
