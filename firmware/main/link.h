#pragma once
#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>
#include "esp_err.h"
#define CMD_MAX 1032
#define STATUS_SIZE 20
void ble_init(void);
bool ble_pair(void);
void ble_cancel(void);
int ble_code(void);
esp_err_t ble_send(const uint8_t *data, uint16_t len);
void network_init(void);
int network_set_relay(uint32_t offset, uint8_t total, const uint8_t *chunk, size_t n);
const uint8_t *network_key(void);
void protocol(const uint8_t *data, size_t len, bool secure_ble, uint8_t out[STATUS_SIZE]);
