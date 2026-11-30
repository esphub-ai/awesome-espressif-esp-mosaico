// SPDX-License-Identifier: MIT
#include <stdbool.h>
#include "driver/gpio.h"
#include "esp_rom_sys.h"

static bool boot_key_held(void)
{
    const gpio_config_t input = {
        .pin_bit_mask = 1ULL << GPIO_NUM_7,
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
    };
    if (gpio_config(&input) != ESP_OK) return false;
    esp_rom_delay_us(30);  // Let the input settle before sampling.
    bool held = gpio_get_level(GPIO_NUM_7) == 0;
    for (unsigned i = 0; held && i < 5; ++i) {
        esp_rom_delay_us(10000);
        held = gpio_get_level(GPIO_NUM_7) == 0;
    }
    gpio_reset_pin(GPIO_NUM_7);
    return held;
}

#include "eh_agent.h"
#include "esp_log.h"
#include "nvs_flash.h"

void __real_app_main(void);

// Run before the application starts its network, display, or peripheral drivers.
void __wrap_app_main(void)
{
    if (boot_key_held()) {
        esp_err_t err = nvs_flash_init();
        if (err == ESP_OK) err = eh_enter_bootloader();
        if (err != ESP_OK) ESP_LOGE("boot_key", "Recovery failed: %s", esp_err_to_name(err));
    }
    __real_app_main();
}
