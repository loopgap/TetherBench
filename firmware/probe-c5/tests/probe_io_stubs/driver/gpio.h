#pragma once
#include "esp_err.h"
typedef int gpio_num_t;
typedef enum { GPIO_MODE_INPUT, GPIO_MODE_INPUT_OUTPUT, GPIO_MODE_INPUT_OUTPUT_OD } gpio_mode_t;
typedef enum { GPIO_FLOATING } gpio_pull_mode_t;
typedef enum { GPIO_DRIVE_CAP_2 } gpio_drive_cap_t;
esp_err_t gpio_reset_pin(gpio_num_t pin);
esp_err_t gpio_set_direction(gpio_num_t pin, gpio_mode_t mode);
esp_err_t gpio_set_pull_mode(gpio_num_t pin, gpio_pull_mode_t mode);
esp_err_t gpio_set_level(gpio_num_t pin, unsigned level);
esp_err_t gpio_set_drive_capability(gpio_num_t pin, gpio_drive_cap_t capability);
