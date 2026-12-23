#include <string.h>
#include "link.h"
#include "control.h"
#include "media.h"
#include "wifi_station.h"

void protocol(const uint8_t *p, size_t n, bool secure_ble, uint8_t out[STATUS_SIZE])
{
    memset(out, 0, STATUS_SIZE);
    int rc = INVALID;
    if (n >= 8 && n <= CMD_MAX && p[0]=='Y' && (n == 8 || p[2] == CHUNK || (secure_ble && p[2] == SET_RELAY))) {
        uint32_t value;
        memcpy(&value, p+4, 4); // S3 is little endian
        uint8_t op = p[2], arg = p[3];
        out[1] = p[1];
        if (op == GET_KEY && secure_ble) {
            out[0] = 'K';
            memcpy(out+2, network_key(), 16);
            return;
        }
        if (op == SET_RELAY && secure_ble) rc = network_set_relay(value, arg, p+8, n-8);
        else if (op == QUERY) rc = SUCCESS;
        else if (op == PLAY || (op >= BEGIN && op <= COMMIT))
            rc = media_apply(op, arg, value, p+8, n-8);
        else rc = control_apply(op, arg, value);
    }
    state_t s = control_state();
    wifi_prov_status_t w = wifi_station_get_status();
    media_t m = media_status();
    out[0] = 'Y';
    out[2] = rc;
    out[3] = s.position;
    memcpy(out+4, &s.battery.mv, 2);
    out[6] = s.target;
    memcpy(out+7, &s.remaining, 4);
    out[11] = m.slot;
    out[12] = m.mask;
    out[13] = w.state;
    memcpy(out+14, w.ip, 4);
    out[18] = s.battery.status;
    out[19] = s.fault;
}
