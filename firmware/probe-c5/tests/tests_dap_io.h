#pragma once
#include "probe_core.h"
#include <stdbool.h>
#include <stdint.h>
#define SWD_MEMORY_BASE 0x20000000u
#define SWD_MEMORY_WORDS 64u
static inline void tb_delay_cycles(uint32_t count)
{
    (void)count;
}
#ifdef TB_HOST_EXPIRE_TEST
uint32_t tb_timestamp(void);
#else
static inline uint32_t tb_timestamp(void)
{
    static uint32_t tick;
    return ++tick;
}
#endif
uint32_t tb_gpio_read(unsigned role);
void tb_gpio_write(unsigned role, uint32_t value);
void tb_swd_direction(bool value);
void tb_swd_on(void);
void tb_swd_off(void);
void tb_dap_model_reset(void);
void tb_dap_model_set_ack(unsigned ack, unsigned count);
void tb_dap_model_fault_next_rdbuff(void);
uint32_t tb_dap_model_memory_read(uint32_t address);
#ifdef TB_HOST_EXPIRE_TEST
bool tb_dap_expired(void);
#else
static inline bool tb_dap_expired(void)
{
    return false;
}
#endif
