#include "power_manager.h"

#include "board.h"
#include "control.h"
#include "esp_check.h"
#include "esp_log.h"
#include "esp_pm.h"
#include "esp_timer.h"
#include "link.h"
#include "sdkconfig.h"
#include "ui.h"
#include "wifi_station.h"
#include "freertos/FreeRTOS.h"

static const char *TAG = "power";
static portMUX_TYPE activity_lock = portMUX_INITIALIZER_UNLOCKED;
static int64_t last_activity_us;
static bool low_power;

void power_manager_init(void)
{
    esp_pm_config_t config = {
        .max_freq_mhz = CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ,
        .min_freq_mhz = 10,
        .light_sleep_enable = true,
    };
    ESP_ERROR_CHECK(esp_pm_configure(&config));
    last_activity_us = esp_timer_get_time();
    ESP_LOGI(TAG, "DFS %d-%d MHz, automatic light sleep enabled",
             config.min_freq_mhz, config.max_freq_mhz);
}

void power_manager_note_activity(void)
{
    int64_t now = esp_timer_get_time();
    portENTER_CRITICAL(&activity_lock);
    last_activity_us = now;
    portEXIT_CRITICAL(&activity_lock);
}

void power_manager_poll(void)
{
    int64_t now = esp_timer_get_time();
    portENTER_CRITICAL(&activity_lock);
    int64_t idle_us = now - last_activity_us;
    portEXIT_CRITICAL(&activity_lock);

    bool pairing = ble_code() == -2;
    if (low_power) {
        if (idle_us < 1000000 || pairing) {
            if (!ui_set_sleep(false)) return;
            low_power = false;
            control_set_low_power(false);
            ESP_LOGI(TAG, "awake after activity");
        }
        return;
    }

    if (pairing || wifi_station_is_busy() || board_key_down(PIN_NEXT) || board_key_down(PIN_OK) ||
        idle_us < (int64_t)CONFIG_Y_DISPLAY_SLEEP_SECONDS * 1000000) {
        return;
    }

    if (ui_set_sleep(true)) {
        low_power = true;
        control_set_low_power(true);
        ESP_LOGI(TAG, "display asleep after %u s idle", CONFIG_Y_DISPLAY_SLEEP_SECONDS);
    }
}

bool power_manager_is_low_power(void)
{
    return low_power;
}
