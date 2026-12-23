// Exercise the production controller and binary protocol with a simulated clock and PWM.
#include <stdio.h>
#include <assert.h>
#include <string.h>
#include "control.h"
#include "wifi_station.h"
#include "media.h"
#include "link.h"
#include "gif_check.h"

static int64_t mock_time;
static int moves;
static bool last;
static int driver_error;
#define SemaphoreHandle_t int
#define xSemaphoreCreateMutex() 1
#define xSemaphoreTake(...) ((void)0)
#define xSemaphoreGive(...) ((void)0)
#define ESP_LOGI(...) ((void)0)
#define esp_timer_get_time() mock_time
esp_err_t board_move(bool locked) { last = locked; moves++; return driver_error; }
battery_t board_read_battery(void) { return (battery_t){ .mv = 2888, .status = BAT_OK }; }
wifi_prov_status_t wifi_station_get_status(void) { return (wifi_prov_status_t){2,{192,168,0,8}}; }
media_t media_status(void) { return (media_t){ .slot=1, .mask=7 }; }
int media_apply(int op, uint8_t slot, uint32_t value, const uint8_t *data, size_t len) { return INVALID; }
int network_set_relay(uint32_t offset, uint8_t total, const uint8_t *data, size_t n) { return SUCCESS; }
const uint8_t *network_key(void) { static const uint8_t test[16]={1}; return test; }
#include "control.c"
#include "protocol.c"

int main(void)
{
    control_init();
    control_tick();
    assert(control_state().position == UNKNOWN && !moves);
    uint8_t cmd[8] = {'Y', 17, TIMER, CLOSED, 60};
    uint8_t out[20];
    protocol(cmd,8,false,out);
    assert(!memcmp(out,(uint8_t[]){'Y',17,0,2,72,11,1,60,0,0,0,1,7,2,192,168,0,8,0,0},20));
    mock_time = 59999999;
    control_tick();
    assert(!moves && control_state().remaining == 1);
    mock_time++;
    control_tick();
    control_tick();
    assert(moves == 1 && last && control_state().target == UNKNOWN);
    assert(control_apply(TIMER,OPEN,0) == INVALID);
    assert(control_apply(TIMER,OPEN,604801) == INVALID);
    assert(!control_apply(TIMER,OPEN,604800));
    assert(!control_apply(CANCEL_TIMER,0,0));
    mock_time += 604800000000LL;
    control_tick();
    assert(moves == 1);
    assert(!control_apply(TIMER,OPEN,3));
    assert(!control_apply(MOVE,CLOSED,0));
    assert(control_state().target == UNKNOWN);
    assert(!control_apply(TIMER,OPEN,1));
    mock_time += 1000000;
    control_tick();
    assert(!last && moves == 3);
    driver_error = 1;
    assert(control_apply(MOVE,CLOSED,0) == HARDWARE && control_state().position == UNKNOWN);
    cmd[2] = GET_KEY;
    protocol(cmd,8,false,out);
    assert(out[2] == INVALID);
    protocol(cmd,8,true,out);
    assert(out[0]=='K' && out[2]==1);
    protocol(cmd,7,true,out);
    assert(out[2]==INVALID);
    puts("Controller, deadlines, cancellation, state frame, BLE-only key: OK");
    return 0;
}
