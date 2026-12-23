#include "control.h"
#include "media.h"
#include "ui.h"
#include "link.h"
#include "ble_wifi_provision.h"
#include "esp_log.h"
#include "esp_system.h"
#include "nvs_flash.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

void app_main(void)
{
    ESP_LOGI("Y-Lock", "ESP32-S3 boot");
    ESP_ERROR_CHECK(nvs_flash_init());
    board_init();
    control_init();
    media_init();
    ESP_ERROR_CHECK(panel_init());
    ui_init();
    ui_process();
    ble_wifi_provision_init(ble_send);
    ESP_ERROR_CHECK(wifi_station_init(ble_wifi_provision_report));
    ESP_ERROR_CHECK(wifi_station_start_on_demand());
    network_init();
    ble_init();
    ESP_LOGI("Y-Lock", "ready, heap %lu", (unsigned long)esp_get_free_heap_size());
    for (unsigned tick=0;;tick++) {
        control_tick();
        ui_process();
        if (tick && tick%6000 == 0 && wifi_station_get_status().state != WIFI_PROV_CONNECTED)
            (void)wifi_station_start_on_demand();
        vTaskDelay(pdMS_TO_TICKS(10));
    }
}
