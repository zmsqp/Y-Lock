#pragma once
#include "board.h"
enum { OPEN, CLOSED, UNKNOWN };
enum { QUERY, MOVE, TIMER, CANCEL_TIMER, PLAY, GET_KEY, BEGIN, CHUNK, COMMIT, SET_RELAY };
enum { SUCCESS, INVALID, HARDWARE, MEDIA_BUSY, BAD_GIF };
typedef struct {
    uint8_t position, target;
    uint32_t remaining;
    battery_t battery;
    bool fault;
} state_t;
void control_init(void);
void control_tick(void);
void control_set_low_power(bool enabled);
state_t control_state(void);
int control_apply(int op, uint8_t target, uint32_t seconds);
