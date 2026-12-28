"""Execute the RAM COM frame loop without hardware.

PSA substitutes test call order and failure handling, not HMAC correctness.
"""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
STUBS = r'''
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#define pdMS_TO_TICKS(ms) (ms)
#define ESP_OK 0
typedef struct { size_t tx_buffer_size, rx_buffer_size; } usb_serial_jtag_driver_config_t;
int usb_serial_jtag_driver_install(const usb_serial_jtag_driver_config_t *);
int usb_serial_jtag_driver_uninstall(void);
int usb_serial_jtag_read_bytes(void *, size_t, unsigned);
int usb_serial_jtag_write_bytes(const void *, size_t, unsigned);
int usb_serial_jtag_wait_tx_done(unsigned);
int64_t esp_timer_get_time(void);
void vTaskDelay(unsigned);
typedef struct { int unused; } wdt_hal_context_t;
#define RWDT_HAL_CONTEXT_DEFAULT() ((wdt_hal_context_t){0})
enum { WDT_RWDT = 1, WDT_STAGE0, WDT_STAGE_ACTION_RESET_RTC };
void wdt_hal_init(wdt_hal_context_t *, int, int, bool);
void wdt_hal_write_protect_disable(wdt_hal_context_t *);
void wdt_hal_config_stage(wdt_hal_context_t *, int, unsigned, int);
void wdt_hal_enable(wdt_hal_context_t *);
void wdt_hal_write_protect_enable(wdt_hal_context_t *);
typedef int mbedtls_svc_key_id_t;
typedef struct { int unused; } psa_key_attributes_t;
#define PSA_KEY_ATTRIBUTES_INIT {0}
#define PSA_SUCCESS 0
#define PSA_ALG_SHA_256 1
#define PSA_ALG_HMAC(alg) (alg)
#define PSA_KEY_TYPE_HMAC 2
#define PSA_KEY_USAGE_SIGN_MESSAGE 4
#define PSA_KEY_USAGE_VERIFY_MESSAGE 8
int psa_crypto_init(void);
void psa_set_key_type(psa_key_attributes_t *, int);
void psa_set_key_usage_flags(psa_key_attributes_t *, int);
void psa_set_key_algorithm(psa_key_attributes_t *, int);
int psa_import_key(const psa_key_attributes_t *, const uint8_t *, size_t, mbedtls_svc_key_id_t *);
int psa_mac_verify(mbedtls_svc_key_id_t, int, const uint8_t *, size_t, const uint8_t *, size_t);
int psa_mac_compute(mbedtls_svc_key_id_t, int, const uint8_t *, size_t, uint8_t *, size_t, size_t *);
'''

HARNESS = r'''
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "main.c"

const uint8_t test_key[32] __asm__("_binary_com_key_start") = {0};
enum fault { NONE, AUTH, READ_ERROR, SHORT_WRITE, TX_DONE, SIGN, TAG_LENGTH,
             REPLY_LENGTH, CRYPTO_INIT, KEY_IMPORT, DRIVER_INSTALL, DENY_REBOOT };
static enum fault fault;
static uint8_t input[3 * sizeof request], output[3 * sizeof response];
static size_t input_size, cursor, output_size, fragment, first_size;
static uint64_t clock_ms, second_at, lease_deadline, final_at;
static unsigned reads, verifies, dispatches, signs, writes, waits, releases, installs, uninstalls;
static unsigned imports, returned, watchdog, cases;
static bool active, reaped_partial, split_timing;

int64_t esp_timer_get_time(void) { return (int64_t)clock_ms * 1000; }
void com_release(void) { ++releases; active = false; }
void com_reap(uint64_t now)
{
    assert(now == clock_ms);
    if (active && now >= lease_deadline) {
        active = false;
        reaped_partial = cursor > first_size;
    }
}
size_t com_reply(const struct tb_frame *frame, uint8_t *out, uint64_t now)
{
    assert(verifies == dispatches + 1 && now == clock_ms);
    ++dispatches;
    if (frame->op == TB_ACQUIRE) { active = true; lease_deadline = now + 5000; }
    if (fault == REPLY_LENGTH) return sizeof response;
    enum tb_status status = fault == DENY_REBOOT && dispatches == 1 ? TB_LEASE : TB_OK;
    if (frame->size) memcpy(out + TB_HEADER_SIZE, frame->data, frame->size);
    return tb_encode(out, frame, status, status == TB_OK ? frame->size : 0);
}
int usb_serial_jtag_driver_install(const usb_serial_jtag_driver_config_t *cfg)
{
    assert(cfg->tx_buffer_size == 4096 && cfg->rx_buffer_size == 2048 && imports == 1);
    ++installs;
    return fault == DRIVER_INSTALL ? -1 : ESP_OK;
}
int usb_serial_jtag_driver_uninstall(void)
{
    assert(releases == 2 && !active && !returned);
    ++uninstalls;
    return ESP_OK;
}
int usb_serial_jtag_read_bytes(void *data, size_t size, unsigned timeout)
{
    assert(++reads < 20000 && timeout == 20 && size && size <= sizeof request);
    assert((uint8_t *)data >= request && (uint8_t *)data + size <= request + sizeof request);
    if (fault == READ_ERROR && cursor >= TB_HEADER_SIZE) return -1;
    uint64_t ready = cursor >= first_size && first_size ? second_at : 0;
    if (split_timing) ready = !cursor ? 0 : cursor < TB_HEADER_SIZE ? 900 : 1100;
    if (final_at) ready = !cursor ? 0 : cursor < TB_HEADER_SIZE ? 905 : final_at;
    if (clock_ms < ready) {
        clock_ms += ready - clock_ms < timeout ? ready - clock_ms : timeout;
        if (clock_ms < ready) return 0;
    }
    if (cursor == input_size) { clock_ms += timeout; return 0; }
    size_t n = input_size - cursor;
    if (n > size) n = size;
    if (n > fragment) n = fragment;
    memcpy(data, input + cursor, n);
    cursor += n;
    return (int)n;
}
int usb_serial_jtag_write_bytes(const void *data, size_t size, unsigned timeout)
{
    assert(timeout == 250 && signs == writes + 1 && output_size + size <= sizeof output);
    ++writes;
    size_t n = fault == SHORT_WRITE ? size - 1 : size;
    memcpy(output + output_size, data, n);
    output_size += n;
    return (int)n;
}
int usb_serial_jtag_wait_tx_done(unsigned timeout)
{
    assert(timeout == 250 && writes == waits + 1);
    ++waits;
    return fault == TX_DONE ? -1 : ESP_OK;
}
int psa_crypto_init(void) { return fault == CRYPTO_INIT ? -1 : PSA_SUCCESS; }
void psa_set_key_type(psa_key_attributes_t *a, int type) { assert(a && type == PSA_KEY_TYPE_HMAC); }
void psa_set_key_usage_flags(psa_key_attributes_t *a, int flags)
{ assert(a && flags == (PSA_KEY_USAGE_SIGN_MESSAGE | PSA_KEY_USAGE_VERIFY_MESSAGE)); }
void psa_set_key_algorithm(psa_key_attributes_t *a, int alg) { assert(a && alg == MAC_ALG); }
int psa_import_key(const psa_key_attributes_t *a, const uint8_t *data, size_t size, mbedtls_svc_key_id_t *id)
{
    assert(a && data == com_key && size == 32);
    ++imports;
    *id = 1;
    return fault == KEY_IMPORT ? -1 : PSA_SUCCESS;
}
int psa_mac_verify(mbedtls_svc_key_id_t id, int alg, const uint8_t *data, size_t size,
                   const uint8_t *tag, size_t tag_size)
{
    assert(id == 1 && alg == MAC_ALG && data == request && size == TB_HEADER_SIZE + tb_u32(data + 12));
    assert(tag == data + size && tag_size == 32 && verifies == dispatches);
    ++verifies;
    return fault == AUTH ? -1 : PSA_SUCCESS;
}
int psa_mac_compute(mbedtls_svc_key_id_t id, int alg, const uint8_t *data, size_t size,
                    uint8_t *tag, size_t capacity, size_t *written)
{
    assert(id == 1 && alg == MAC_ALG && data == response && size == TB_HEADER_SIZE + tb_u32(data + 12));
    assert(tag == data + size && capacity == 32 && dispatches == signs + 1);
    ++signs;
    memset(tag, 0x5a, capacity);
    *written = fault == TAG_LENGTH ? 31 : 32;
    return fault == SIGN ? -1 : PSA_SUCCESS;
}
void wdt_hal_init(wdt_hal_context_t *c, int wdt, int id, bool enabled)
{ assert(c && wdt == WDT_RWDT && id == 0 && !enabled); }
void wdt_hal_write_protect_disable(wdt_hal_context_t *c) { assert(c); }
void wdt_hal_config_stage(wdt_hal_context_t *c, int stage, unsigned ticks, int action)
{ assert(c && stage == WDT_STAGE0 && ticks == 2000 && action == WDT_STAGE_ACTION_RESET_RTC); }
void wdt_hal_enable(wdt_hal_context_t *c) { assert(c && !active); ++watchdog; }
void wdt_hal_write_protect_enable(wdt_hal_context_t *c) { assert(c && watchdog == 1); }
void vTaskDelay(unsigned ticks)
{
    assert(ticks == 500 && watchdog == 1 && releases == (installs && fault != DRIVER_INSTALL ? 2u : 1u));
    assert(uninstalls == (installs && fault != DRIVER_INSTALL ? 1u : 0u));
    ++returned;
}
static void reset(enum fault error, size_t chunk)
{
    fault = error;
    fragment = chunk;
    input_size = cursor = output_size = first_size = 0;
    clock_ms = second_at = lease_deadline = final_at = 0;
    reads = verifies = dispatches = signs = writes = waits = releases = installs = uninstalls = 0;
    imports = returned = watchdog = 0;
    active = reaped_partial = split_timing = false;
    memset(input, 0, sizeof input);
}
static void append(uint8_t op, size_t size)
{
    assert(input_size + TB_HEADER_SIZE + size + 32 <= sizeof input);
    uint8_t *p = input + input_size;
    memcpy(p, "TBC5", 4); p[4] = 1; p[5] = op;
    tb_put32(p + 8, (uint32_t)input_size + 1);
    tb_put32(p + 12, (uint32_t)size);
    memset(p + TB_HEADER_SIZE, 0xa7, size + 32);
    input_size += TB_HEADER_SIZE + size + 32;
}
static void run(unsigned expected_dispatches, unsigned expected_verifies)
{
    app_main();
    assert(dispatches == expected_dispatches && verifies == expected_verifies);
    assert(returned == 1 && watchdog == 1 && !active);
    ++cases;
}
int main(void)
{
    const size_t chunks[] = {1, 7, sizeof request}, sizes[] = {0, 2, TB_DAP_PACKET};
    for (unsigned i = 0; i < 3; ++i) for (unsigned j = 0; j < 3; ++j) {
        reset(NONE, chunks[i]); append(TB_DAP, sizes[j]); append(TB_REBOOT, 0); run(2, 2);
        size_t first_reply = TB_HEADER_SIZE + sizes[j] + 32;
        assert(output_size == first_reply + TB_HEADER_SIZE + 32 && writes == 2 && waits == 2);
        assert(output[5] == TB_DAP && tb_u32(output + 12) == sizes[j] && output[first_reply + 5] == TB_REBOOT);
        assert(tb_u16(output + 6) == 0x8000 && tb_u32(output + 8) == 1);
        for (size_t k = TB_HEADER_SIZE; k < TB_HEADER_SIZE + sizes[j]; ++k) assert(output[k] == 0xa7);
        for (size_t k = TB_HEADER_SIZE + sizes[j]; k < first_reply; ++k) assert(output[k] == 0x5a);
    }
    const size_t truncated[] = {0, 11, TB_HEADER_SIZE + 31};
    for (unsigned i = 0; i < 3; ++i) {
        reset(NONE, 7); append(TB_INFO, 0); input_size = truncated[i]; run(0, 0);
        assert(!writes && clock_ms >= (i ? 1000u : 300000u));
    }
    reset(NONE, sizeof request); append(TB_INFO, 0); split_timing = true; run(0, 0);
    assert(clock_ms >= 1000 && clock_ms <= 1020);
    reset(NONE, 7); append(TB_INFO, 0); tb_put32(input + 12, TB_DAP_PACKET + 1); run(0, 0);
    assert(cursor == TB_HEADER_SIZE && !writes);
    reset(NONE, 7); append(TB_INFO, 0); input[0] ^= 1; run(0, 1); assert(!signs && !writes);
    reset(AUTH, 7); append(TB_INFO, 0); run(0, 1); assert(!signs && !writes);
    reset(READ_ERROR, 7); append(TB_INFO, 0); run(0, 0); assert(!writes);
    const enum fault failures[] = {SHORT_WRITE, TX_DONE, SIGN, TAG_LENGTH, REPLY_LENGTH};
    for (unsigned i = 0; i < sizeof failures / sizeof failures[0]; ++i) {
        reset(failures[i], 7); append(TB_INFO, 0); first_size = input_size; append(TB_REBOOT, 0); run(1, 1);
        assert(cursor == first_size && signs == (fault == REPLY_LENGTH ? 0u : 1u));
        assert(writes == (fault == SHORT_WRITE || fault == TX_DONE ? 1u : 0u));
        assert(waits == (fault == TX_DONE ? 1u : 0u));
    }
    const enum fault setup[] = {CRYPTO_INIT, KEY_IMPORT, DRIVER_INSTALL};
    for (unsigned i = 0; i < 3; ++i) {
        reset(setup[i], 7); run(0, 0); assert(!reads && releases == 1 && !uninstalls);
    }
    reset(NONE, 7); append(TB_ACQUIRE, 4); first_size = input_size; append(TB_INFO, 0);
    input_size = first_size + 12; second_at = 4500; run(1, 1);
    assert(reaped_partial && clock_ms >= 5500 && clock_ms <= 5520);
    reset(DENY_REBOOT, 7); append(TB_REBOOT, 0); append(TB_REBOOT, 0); run(2, 2);
    assert(output[6] == TB_LEASE && output[TB_HEADER_SIZE + 32 + 6] == TB_OK);
    for (unsigned arrival = 999; arrival <= 1001; ++arrival) {
        reset(NONE, sizeof request); append(TB_REBOOT, 0); final_at = arrival;
        fprintf(stderr, "header_ms=905 final_tag_ms=%u deadline_ms=1000\n", arrival);
        run(arrival < 1000 ? 1 : 0, arrival < 1000 ? 1 : 0);
        assert(cursor == input_size && clock_ms == arrival);
        assert(writes == (arrival < 1000 ? 1u : 0u) && waits == writes);
    }
    printf("DAP COM framing: %u USB/time/PSA-substitute scenarios passed\n", cases);
    return 0;
}
'''


class ComFramingTests(unittest.TestCase):
    def test_ram_entry_and_frame_failure_cleanup(self):
        compiler = os.environ.get("CC") or shutil.which("gcc") or shutil.which("clang")
        self.assertIsNotNone(compiler, "A host C compiler is required for COM framing checks")
        with tempfile.TemporaryDirectory(prefix="tetherbench-com-") as folder:
            path = Path(folder)
            (path / "test_stubs.h").write_text(STUBS, encoding="utf-8")
            for name in ("freertos/FreeRTOS.h", "freertos/task.h", "esp_timer.h",
                         "driver/usb_serial_jtag.h", "hal/wdt_hal.h", "psa/crypto.h"):
                header = path / name
                header.parent.mkdir(parents=True, exist_ok=True)
                header.write_text('#include "test_stubs.h"\n', encoding="utf-8")
            harness = path / "framing.c"
            harness.write_text(HARNESS, encoding="utf-8")
            executable = path / ("framing.exe" if os.name == "nt" else "framing")
            subprocess.run([
                compiler, "-std=gnu11", "-Wall", "-Wextra", "-Werror", "-O2",
                "-I", str(path), "-I", str(ROOT / "dap_com/main"),
                "-I", str(ROOT / "components/probe_core/include"),
                str(harness), str(ROOT / "components/probe_core/probe_core.c"), "-o", str(executable),
            ], check=True, timeout=30)
            result = subprocess.run([str(executable)], capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn("DAP COM framing: 30 USB/time/PSA-substitute scenarios passed", result.stdout)


if __name__ == "__main__":
    unittest.main()
