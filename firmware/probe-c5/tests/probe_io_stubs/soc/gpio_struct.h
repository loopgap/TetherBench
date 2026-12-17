#pragma once
#include <stdint.h>
typedef struct { uint32_t val; } gpio_output_reg_t;
typedef struct { uint32_t in_data_next; } gpio_input_reg_t;
typedef struct { uint32_t enable_w1ts; } gpio_enable_set_reg_t;
typedef struct { uint32_t enable_w1tc; } gpio_enable_clear_reg_t;
typedef struct {
    gpio_output_reg_t out_w1ts, out_w1tc;
    gpio_input_reg_t in;
    gpio_enable_set_reg_t enable_w1ts;
    gpio_enable_clear_reg_t enable_w1tc;
} gpio_dev_t;
extern gpio_dev_t GPIO;
