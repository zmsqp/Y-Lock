idf_component_register(SRC_DIRS "."
    INCLUDE_DIRS "."
    EMBED_FILES "../../assets/orbit.gif" "../../assets/tide.gif" "../../assets/pulse.gif"
    REQUIRES bt esp_wifi nvs_flash esp_http_server esp_timer esp_adc esp_lcd esp_pm esp_hw_support
             esp_driver_gpio esp_driver_ledc esp_driver_spi esp_partition mbedtls)
