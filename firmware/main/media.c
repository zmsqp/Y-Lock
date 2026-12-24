#include "media.h"
#include "control.h"
#include "gif_check.h"
#include "esp_partition.h"
#include "esp_crc.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "nvs.h"

#define BANK (256 * 1024)
typedef struct { uint32_t bank, size, crc; } entry_t;
typedef struct { entry_t file[3]; uint8_t active; } index_t;
static const esp_partition_t *part;
static const uint8_t *flash;
static esp_partition_mmap_handle_t mapping;
static SemaphoreHandle_t mutex;
static SemaphoreHandle_t io_mutex;
static nvs_handle_t store;
static index_t idx;
static int pinned = -1;
static uint8_t uploading;
static entry_t staged;
static size_t received;
extern const uint8_t orbit[] asm("_binary_orbit_gif_start"), orbit_end[] asm("_binary_orbit_gif_end");
extern const uint8_t tide[] asm("_binary_tide_gif_start"), tide_end[] asm("_binary_tide_gif_end");
extern const uint8_t pulse[] asm("_binary_pulse_gif_start"), pulse_end[] asm("_binary_pulse_gif_end");
static const uint8_t *const starts[] = {orbit, tide, pulse};
static const uint8_t *const ends[] = {orbit_end, tide_end, pulse_end};

static const uint8_t *bytes(entry_t e) { return flash + e.bank * BANK; }

static bool valid(entry_t e)
{
    return e.bank < 4 && e.size && e.size <= BANK &&
        esp_crc32_le(0, bytes(e), e.size) == e.crc && gif_valid(bytes(e), e.size);
}

void media_init(void)
{
    mutex = xSemaphoreCreateMutex();
    io_mutex = xSemaphoreCreateMutex();
    assert(mutex && io_mutex);
    part = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, 0x40, "animations");
    ESP_ERROR_CHECK(part ? ESP_OK : ESP_ERR_NOT_FOUND);
    ESP_ERROR_CHECK(esp_partition_mmap(part, 0, BANK*4, ESP_PARTITION_MMAP_DATA,
                                       (const void **)&flash, &mapping));
    ESP_ERROR_CHECK(nvs_open("gif", NVS_READWRITE, &store));
    size_t len = sizeof(idx);
    if (nvs_get_blob(store, "slots", &idx, &len) != ESP_OK || len != sizeof(idx))
        idx = (index_t){.active = 1};
    for (int i=0; i<3; ++i) if (!valid(idx.file[i])) idx.file[i].size = 0;
    if (idx.active > 3) idx.active = 0;
}

static media_t snapshot(bool pin)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    media_t m = { .slot = idx.active };
    m.mask = 7; // Each slot falls back to a built-in GIF until replaced.
    if (pin) pinned = -1;
    if (m.slot) {
        entry_t e = idx.file[m.slot-1];
        m.data = e.size ? bytes(e) : starts[m.slot-1];
        m.size = e.size ? e.size : ends[m.slot-1] - m.data;
        if (pin && e.size) pinned = e.bank;
    }
    xSemaphoreGive(mutex);
    return m;
}

media_t media_status(void) { return snapshot(false); }
media_t media_pin(void) { return snapshot(true); }

static int publish(index_t next)
{
    if (nvs_set_blob(store, "slots", &next, sizeof(next)) != ESP_OK ||
        nvs_commit(store) != ESP_OK) return HARDWARE;
    xSemaphoreTake(mutex, portMAX_DELAY);
    idx = next;
    xSemaphoreGive(mutex);
    ESP_LOGI("gif", "active slot %u", next.active);
    return SUCCESS;
}

// Write a spare bank first. A reset before the NVS commit preserves all live slots.
static int update(int op, uint8_t slot, uint32_t value, const uint8_t *data, size_t len)
{
    if (slot > 3) return INVALID;
    if (op == PLAY) {
        xSemaphoreTake(mutex, portMAX_DELAY);
        index_t next = idx;
        xSemaphoreGive(mutex);
        if (slot == next.active) return SUCCESS;
        next.active = slot;
        return publish(next);
    }
    if (!slot) return INVALID;
    if (op == BEGIN) {
        if (!value || value > BANK) return INVALID;
        xSemaphoreTake(mutex, portMAX_DELAY);
        unsigned used = pinned < 0 ? 0 : 1U << pinned;
        for (int i=0; i<3; ++i) if (idx.file[i].size) used |= 1U << idx.file[i].bank;
        if (used == 15) {
            xSemaphoreGive(mutex);
            return MEDIA_BUSY;
        }
        uploading = 0;
        staged = (entry_t){ .bank = __builtin_ctz(~used), .size = value };
        received = 0;
        xSemaphoreGive(mutex);
        // Erase and subsequent writes use a spare bank while readers keep using
        // the active index under the short metadata mutex above.
        if (esp_partition_erase_range(part, staged.bank*BANK, (value+4095)&~4095U) != ESP_OK)
            return HARDWARE;
        uploading = slot;
        return SUCCESS;
    }
    if (slot != uploading) return INVALID;
    if (op == CHUNK && value == received && len && received <= staged.size &&
        len <= staged.size - received) {
        if (esp_partition_write(part, staged.bank*BANK+received, data, len) != ESP_OK) return HARDWARE;
        received += len;
        return SUCCESS;
    }
    if (op != COMMIT || received != staged.size) return INVALID;
    uploading = 0;
    staged.crc = value;
    if (!valid(staged)) return BAD_GIF;
    xSemaphoreTake(mutex, portMAX_DELAY);
    index_t next = idx;
    xSemaphoreGive(mutex);
    next.file[slot-1] = staged;
    next.active = slot;
    return publish(next);
}

int media_apply(int op, uint8_t slot, uint32_t value, const uint8_t *data, size_t len)
{
    // Keep metadata readers responsive during Flash work. Reject overlapping
    // media operations instead of queueing them behind erase or validation.
    if (xSemaphoreTake(io_mutex, 0) != pdTRUE) return MEDIA_BUSY;
    int result = update(op, slot, value, data, len);
    xSemaphoreGive(io_mutex);
    return result;
}
