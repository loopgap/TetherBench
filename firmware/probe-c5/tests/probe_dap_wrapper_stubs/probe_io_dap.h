#pragma once

static inline void tb_delay_cycles(uint32_t count) { (void)count; }
void tb_swd_on(void);
void tb_swd_off(void);
