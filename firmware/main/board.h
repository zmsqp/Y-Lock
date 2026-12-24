#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"

enum {
    PIN_PWM = 1, PIN_CS = 4, PIN_ADC = 5, PIN_MOSI = 11, PIN_CLK = 12,
    PIN_DC = 13, PIN_RST = 14, PIN_NEXT = 41, PIN_OK = 42
};

typedef enum { BAT_OK, BAT_HIGH, BAT_ERROR } battery_status_t;
typedef struct { uint16_t mv; battery_status_t status; } battery_t;

void board_init(void);
bool board_key_down(int pin);
bool board_take_key_press(int pin);
esp_err_t board_move(bool lock);
battery_t board_read_battery(void);
esp_err_t panel_init(void);
esp_err_t panel_set_awake(bool awake);
