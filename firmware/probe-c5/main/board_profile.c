/*
 * Compiled-in board profile. The board is NOT identified, so this file holds
 * only sentinels. See board_profile.h for the rules; AGENTS.md forbids
 * inventing pins from the chip name.
 *
 * No ESP-IDF includes: this translation unit stays host-checkable
 * (clang -fsyntax-only -std=c11).
 */
#include "board_profile.h"

static const probe_board_profile_t s_profile = {
    .name = "",                       /* TODO(board): vendor + revision from the identified board */
    .identified = 0,                  /* TODO(board): 1 only when every pin below is real */
    .swdio_pin = PROBE_PIN_UNSET,     /* TODO(board) */
    .swclk_pin = PROBE_PIN_UNSET,     /* TODO(board) */
    .swo_pin = PROBE_PIN_UNSET,       /* TODO(board) */
    .reset_pin = PROBE_PIN_UNSET,     /* TODO(board) */
    .jtag_tck_pin = PROBE_PIN_UNSET,  /* TODO(board) */
    .jtag_tms_pin = PROBE_PIN_UNSET,  /* TODO(board) */
    .jtag_tdi_pin = PROBE_PIN_UNSET,  /* TODO(board) */
    .jtag_tdo_pin = PROBE_PIN_UNSET,  /* TODO(board) */
    .uart_tx_pin = PROBE_PIN_UNSET,   /* TODO(board) */
    .uart_rx_pin = PROBE_PIN_UNSET,   /* TODO(board) */
    .uart_num = -1,                   /* TODO(board) */
    .target_power_en_pin = PROBE_PIN_UNSET, /* TODO(board) */
};

const probe_board_profile_t *board_profile_get(void)
{
    return &s_profile;
}

bool board_profile_is_usable(void)
{
    return s_profile.identified &&
           s_profile.swdio_pin != PROBE_PIN_UNSET &&
           s_profile.swclk_pin != PROBE_PIN_UNSET &&
           s_profile.uart_tx_pin != PROBE_PIN_UNSET &&
           s_profile.uart_rx_pin != PROBE_PIN_UNSET &&
           s_profile.uart_num >= 0;
}
