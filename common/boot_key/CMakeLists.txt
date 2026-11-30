idf_component_register(SRCS "boot_key.c" PRIV_REQUIRES eh_agent nvs_flash esp_driver_gpio)
target_link_options(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=app_main")
