#pragma once
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "hal/wdt_hal.h"

// A CPU-only reset after ROM load-ram leaves the C5 in USB download mode.
static inline void tb_ram_return_to_flash(void)
{
    wdt_hal_context_t rtc = RWDT_HAL_CONTEXT_DEFAULT();
    wdt_hal_init(&rtc, WDT_RWDT, 0, false);
    wdt_hal_write_protect_disable(&rtc);
    wdt_hal_config_stage(&rtc, WDT_STAGE0, 2000, WDT_STAGE_ACTION_RESET_RTC);
    wdt_hal_enable(&rtc);
    wdt_hal_write_protect_enable(&rtc);
    vTaskDelay(pdMS_TO_TICKS(500));
}
