idf_component_register(SRCS "ota_ws.c" "ota_service.c" "main.c" "power_manager.c" "spi_bridge.c" "ble_wifi_provision.c" "wifi_station.c"
                    INCLUDE_DIRS "."
                    REQUIRES nvs_flash bt driver freertos esp_wifi esp_netif esp_event
                             app_update esp_http_server json esp_timer)
