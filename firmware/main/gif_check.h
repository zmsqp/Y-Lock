#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include <string.h>

static inline unsigned gif_u16(const uint8_t *p) { return p[0] | p[1] << 8; }

// Bound the logical canvas and every subframe before giving Flash data to LVGL.
static inline bool gif_valid(const uint8_t *p, size_t n)
{
    if (n < 14 || (memcmp(p, "GIF89a", 6) && memcmp(p, "GIF87a", 6))) return false;
    unsigned w = gif_u16(p+6), h = gif_u16(p+8);
    if (!w || !h || w > 96 || h > 96) return false;
    bool palette = p[10] & 128;
    size_t i = 13 + (palette ? 6U << (p[10] & 7) : 0);
    unsigned frames = 0;
    while (i < n) {
        int tag = p[i++];
        if (tag == 0x3b) return i == n && frames;
        if (tag == 0x21) {
            if (i >= n) return false;
            i++;
        } else if (tag == 0x2c) {
            if (i + 9 > n || ++frames > 256) return false;
            unsigned fw = gif_u16(p+i+4), fh = gif_u16(p+i+6);
            if (!fw || !fh || gif_u16(p+i)+fw > w || gif_u16(p+i+2)+fh > h) return false;
            int flags = p[i+8];
            if (!palette && !(flags & 128)) return false;
            i += 9 + ((flags & 128) ? 6U << (flags & 7) : 0);
            if (i+1 >= n || p[i] < 2 || p[i] > 8 || !p[i+1]) return false;
            i++;
        } else return false;
        while (i < n && p[i]) i += 1 + p[i];
        if (i >= n) return false;
        i++;
    }
    return false;
}
