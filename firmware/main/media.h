#pragma once
#include <stdint.h>
#include <stddef.h>
typedef struct { uint8_t slot, mask; const uint8_t *data; uint32_t size; } media_t;
void media_init(void);
media_t media_status(void);
int media_apply(int op, uint8_t slot, uint32_t value, const uint8_t *data, size_t len);
// Call after the previous LVGL object has been destroyed.
media_t media_pin(void);
