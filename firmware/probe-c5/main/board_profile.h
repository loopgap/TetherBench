/*
 * Board profile surface for the ESP32-C5 probe.
 *
 * AGENTS.md rule: keep board pin assignments in an identified board profile;
 * do not invent pins from the chip name. The probe board is NOT identified,
 * so every pin here is the sentinel PROBE_PIN_UNSET (-1). Do not replace a
 * sentinel with a guessed number.
 *
 * PROBE_BOARD_PROFILE_REQUIRED=1 makes any build fail until a real profile is
 * filled in. To develop against the scaffold before hardware arrives, build
 * with -DPROBE_BOARD_PROFILE_REQUIRED=0; runtime guards then report
 * ESP_ERR_INVALID_STATE instead of compiling out.
 *
 * This header is deliberately free of ESP-IDF includes so it stays
 * host-checkable (clang -fsyntax-only -std=c11). Pin values are plain ints,
 * not gpio_num_t; cast at the driver call site once pins are real.
 */
#ifndef PROBE_BOARD_PROFILE_H
#define PROBE_BOARD_PROFILE_H

#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Sentinel: pin not assigned. -1 matches ESP-IDF GPIO_NUM_NC by value. */
#define PROBE_PIN_UNSET (-1)

#ifndef PROBE_BOARD_PROFILE_REQUIRED
#define PROBE_BOARD_PROFILE_REQUIRED 1
#endif

/*
 * TODO(board): identify the actual probe board (vendor, revision, schematic),
 * then fill every pin from that document. Flip identified to 1 ONLY after
 * every field below comes from the identified board, not from the chip
 * datasheet's default/strapping suggestions.
 */
#define PROBE_BOARD_IDENTIFIED 0

#if PROBE_BOARD_PROFILE_REQUIRED && !PROBE_BOARD_IDENTIFIED
#error "board profile not configured: identify the probe board and fill main/board_profile.c (see AGENTS.md), or build with -DPROBE_BOARD_PROFILE_REQUIRED=0 for host-side development"
#endif

typedef struct {
    const char *name;        /* human-readable board name; "" until identified */
    int identified;          /* 0 = not identified; must stay 0 while any pin is a sentinel */
    /* SWD (CMSIS-DAP v1 bit-bang) lines to the target. TODO(board) */
    int swdio_pin;
    int swclk_pin;
    /* Optional SWD lines. TODO(board) */
    int swo_pin;
    int reset_pin;
    /* JTAG lines, only if the identified board routes them. TODO(board) */
    int jtag_tck_pin;
    int jtag_tms_pin;
    int jtag_tdi_pin;
    int jtag_tdo_pin;
    /* Probe-side UART bridge to the target console. TODO(board) */
    int uart_tx_pin;
    int uart_rx_pin;
    int uart_num;            /* ESP-IDF UART controller index; -1 until chosen */
    /* Target power switching, if the identified board has it. TODO(board) */
    int target_power_en_pin;
} probe_board_profile_t;

/* Returns the static compiled-in profile. Never NULL. */
const probe_board_profile_t *board_profile_get(void);

/*
 * Runtime guard for -DPROBE_BOARD_PROFILE_REQUIRED=0 builds: true only when
 * the profile is identified and its mandatory pins are assigned. Callers
 * translate false into ESP_ERR_INVALID_STATE / an explicit refusal to start
 * debug or UART traffic.
 */
bool board_profile_is_usable(void);

#ifdef __cplusplus
}
#endif

#endif /* PROBE_BOARD_PROFILE_H */
