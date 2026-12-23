#include "board.h"
#include "esp_check.h"
#include "driver/gpio.h"
#include "driver/ledc.h"
#include "esp_adc/adc_oneshot.h"
#include "esp_adc/adc_cali_scheme.h"
#include "esp_log.h"

static adc_oneshot_unit_handle_t adc;
static adc_cali_handle_t calibration;
static adc_channel_t channel;
static const char *TAG = "board";

static esp_err_t battery_init(void)
{
    adc_unit_t unit;
    ESP_RETURN_ON_ERROR(adc_oneshot_io_to_channel(PIN_ADC, &unit, &channel), TAG, "ADC pin");
    adc_oneshot_unit_init_cfg_t cfg = { .unit_id = unit };
    ESP_RETURN_ON_ERROR(adc_oneshot_new_unit(&cfg, &adc), TAG, "ADC unit");
    adc_oneshot_chan_cfg_t ch = { .atten = ADC_ATTEN_DB_12, .bitwidth = ADC_BITWIDTH_12 };
    ESP_RETURN_ON_ERROR(adc_oneshot_config_channel(adc, channel, &ch), TAG, "ADC channel");
    adc_cali_curve_fitting_config_t fit = {
        .unit_id = unit, .chan = channel, .atten = ch.atten, .bitwidth = ch.bitwidth
    };
    return adc_cali_create_scheme_curve_fitting(&fit, &calibration);
}

void board_init(void)
{
    gpio_config_t keys = {
        .pin_bit_mask = (1ULL << PIN_NEXT) | (1ULL << PIN_OK),
        .mode = GPIO_MODE_INPUT, .pull_up_en = GPIO_PULLUP_ENABLE
    };
    ESP_ERROR_CHECK(gpio_config(&keys));
    ledc_timer_config_t timer = {
        .speed_mode = LEDC_LOW_SPEED_MODE, .timer_num = LEDC_TIMER_0,
        .duty_resolution = LEDC_TIMER_14_BIT, .freq_hz = 50, .clk_cfg = LEDC_AUTO_CLK
    };
    ESP_ERROR_CHECK(ledc_timer_config(&timer));
    ledc_channel_config_t pwm = {
        .gpio_num = PIN_PWM, .channel = LEDC_CHANNEL_0, .speed_mode = LEDC_LOW_SPEED_MODE,
        .timer_sel = LEDC_TIMER_0, .duty = 0
    };
    ESP_ERROR_CHECK(ledc_channel_config(&pwm));
    ESP_ERROR_CHECK_WITHOUT_ABORT(battery_init());
    ESP_LOGI(TAG, "GPIO41/42 pull-up, GPIO5 ADC, GPIO1 PWM 50 Hz (idle)");
}

bool board_key_down(int pin)
{
    return !gpio_get_level(pin);
}

esp_err_t board_move(bool lock)
{
    int us = lock ? CONFIG_Y_LOCK_US : CONFIG_Y_UNLOCK_US;
    uint32_t duty = (us * 16384U + 10000) / 20000;
    ESP_LOGI(TAG, "command %d deg, pulse %d us", lock ? 90 : 0, us);
    return ledc_set_duty_and_update(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0, duty, 0);
}

battery_t board_read_battery(void)
{
    int total = 0, raw, mv;
    const battery_t invalid = { .status = BAT_ERROR };
    if (!calibration) return invalid;
    for (int i = 0; i < 32; i++) {
        if (adc_oneshot_read(adc, channel, &raw) != ESP_OK) return invalid;
        total += raw;
    }
    raw = (total + 16) / 32;
    if (adc_cali_raw_to_voltage(calibration, raw, &mv) != ESP_OK) return invalid;
    ESP_LOGD(TAG, "ADC raw %d, pin %d mV", raw, mv);
    if (raw >= 4080 || mv >= 3100) return (battery_t){ .status = BAT_HIGH };
    return (battery_t){ .mv = (mv * CONFIG_Y_DIVIDER + 500) / 1000, .status = BAT_OK };
}
