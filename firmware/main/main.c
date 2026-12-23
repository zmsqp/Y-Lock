#include "board.h"
#include "esp_log.h"
#include "nvs_flash.h"

void app_main(void)
{
    ESP_LOGI("Y-Lock", "ESP32-S3 boot");
    ESP_ERROR_CHECK(nvs_flash_init());
    board_init();
    ESP_ERROR_CHECK(panel_init());
}
