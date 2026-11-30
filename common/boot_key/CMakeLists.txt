idf_component_register(SRCS "boot_key.c" INCLUDE_DIRS "."
    PRIV_REQUIRES eh_agent nvs_flash esp_driver_gpio)
