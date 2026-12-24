#pragma once

#include <stdbool.h>

void power_manager_init(void);
void power_manager_note_activity(void);
void power_manager_poll(void);
bool power_manager_is_low_power(void);
