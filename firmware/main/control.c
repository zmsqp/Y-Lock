#include "control.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

static SemaphoreHandle_t mutex;
static state_t state = { .position = UNKNOWN, .target = UNKNOWN, .battery.status = BAT_ERROR };
static int64_t deadline, next_sample;
static int64_t sample_period = 2000000;

void control_init(void)
{
    mutex = xSemaphoreCreateMutex();
    assert(mutex);
}

void control_set_low_power(bool enabled)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    sample_period = enabled ? 30000000 : 2000000;
    next_sample = enabled ? esp_timer_get_time() + sample_period : 0;
    xSemaphoreGive(mutex);
}

static int move(uint8_t target)
{
    state.fault = board_move(target) != ESP_OK;
    state.position = state.fault ? UNKNOWN : target;
    return state.fault ? HARDWARE : SUCCESS;
}

int control_apply(int op, uint8_t target, uint32_t seconds)
{
    if ((op != MOVE && op != TIMER && op != CANCEL_TIMER) || target > CLOSED ||
        (op == TIMER ? (!seconds || seconds > 604800) : seconds != 0)) return INVALID;
    xSemaphoreTake(mutex, portMAX_DELAY);
    int result = SUCCESS;
    if (op == TIMER) {
        deadline = esp_timer_get_time() + seconds * 1000000LL;
        state.target = target;
        ESP_LOGI("timer", "%lu s -> %d", (unsigned long)seconds, target);
    } else {
        deadline = 0;
        state.target = UNKNOWN;
        if (op == MOVE) result = move(target);
        else ESP_LOGI("timer", "cancelled");
    }
    xSemaphoreGive(mutex);
    return result;
}

void control_tick(void)
{
    int64_t now = esp_timer_get_time();
    xSemaphoreTake(mutex, portMAX_DELAY);
    if (deadline && now >= deadline) {
        ESP_LOGI("timer", "expired");
        move(state.target);
        state.target = UNKNOWN;
        deadline = 0;
    }
    if (now >= next_sample) {
        state.battery = board_read_battery();
        next_sample = now + sample_period;
        ESP_LOGI("adc", "voltage=%u mV status=%d (0=ok 1=range 2=fault)",
                 state.battery.mv, state.battery.status);
    }
    xSemaphoreGive(mutex);
}

state_t control_state(void)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    state_t s = state;
    int64_t left = deadline - esp_timer_get_time();
    s.remaining = left > 0 ? (left + 999999) / 1000000 : 0;
    xSemaphoreGive(mutex);
    return s;
}
