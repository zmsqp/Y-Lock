#include "ota_service.h"

#include <stdbool.h>
#include <string.h>

#include "esp_app_desc.h"
#include "esp_app_format.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_partition.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "wifi_station.h"

/* 此文件只管理单次升级的状态与 Flash 操作，不依赖 WebSocket 帧格式。 */
#define TOKEN_LIFETIME_US (120LL * 1000000LL) // BLE 令牌有效期：2 分钟
#define SESSION_IDLE_US   (30LL * 1000000LL)  // 会话无数据超时：30 秒
/* ESP 镜像头与首段头之后紧接 APP 描述符。 */
#define APP_DESC_OFFSET (sizeof(esp_image_header_t) + sizeof(esp_image_segment_header_t))
/* 镜像头、首段头和 APP 描述符组成预检前缀；拿到它即可判断芯片/项目/版本。 */
#define IMAGE_PREFIX_SIZE (APP_DESC_OFFSET + sizeof(esp_app_desc_t))
/* 一个升级会话只绑定一个 WebSocket 连接，写入偏移始终连续递增。 */
typedef struct {
    bool active;
    bool writing;
    int socket_fd;
    uint32_t id;
    size_t image_size;
    size_t received;                    // 已写入的完整 BIN 字节数
    int64_t last_activity;
    esp_ota_handle_t handle;
    const esp_partition_t *target;
    char version[32];
} ota_session_t;

static const char *TAG = "OTA_SERVICE";
static ota_session_t session;                 // HTTPD 线程维护的唯一升级会话
static bool transition_busy;                  // 令牌已消费、会话或重启状态尚未提交
static bool reboot_pending;                   // 已选择启动槽后必须保持忙，直到设备重启
/* BLE 与 HTTPD 两侧都访问令牌，需使用临界区保护。 */
static portMUX_TYPE token_lock = portMUX_INITIALIZER_UNLOCKED;
static uint32_t pending_token;
static int64_t token_deadline;

/* 丢弃会话时只放弃未完成的目标槽写入，不改 otadata 的启动选择。 */
static void discard_session(void)
{
    if (session.active && session.received < session.image_size) {
        ESP_LOGW("OTA_TEST", "TRANSFER_ABORTED received=%u/%u; factory remains running, ota_0 may be incomplete",
                 (unsigned)session.received, (unsigned)session.image_size);
    }
    // 放弃未完成的 OTA 写入句柄，清零会话结构。
    if (session.writing) esp_ota_abort(session.handle);
    portENTER_CRITICAL(&token_lock);
    memset(&session, 0, sizeof(session));
    portEXIT_CRITICAL(&token_lock);
}

/* 当前 WiFi STA 已获得 IP 才允许签发令牌和继续接收固件。 */
static bool wifi_ready(void)
{
    return wifi_station_get_status().state == WIFI_PROV_CONNECTED;
}

/* factory 永不作为写入目标；这两个分区各占固定地址。 */
static const esp_partition_t *factory_partition(void)
{
    return esp_partition_find_first(ESP_PARTITION_TYPE_APP,
                                    ESP_PARTITION_SUBTYPE_APP_FACTORY, NULL);
}

static const esp_partition_t *update_partition(void)
{
    return esp_partition_find_first(ESP_PARTITION_TYPE_APP,
                                    ESP_PARTITION_SUBTYPE_APP_OTA_0, NULL);
}

/**
 * @brief 校验并一次性消费BLE签发的OTA令牌。
 * @return true令牌有效且已消费；false令牌无效、已过期或已被使用。
 */
static bool consume_token(uint32_t token)
{
    bool authorized;
    portENTER_CRITICAL(&token_lock);
    authorized = token != 0 && token == pending_token &&
                 esp_timer_get_time() <= token_deadline;
    if (authorized) {
        /* 消费令牌后立即保持忙，覆盖会话状态尚未写入的短暂窗口。 */
        pending_token = 0;
        transition_busy = true;
    }
    portEXIT_CRITICAL(&token_lock);
    return authorized;
}

/**
 * @brief 结束令牌消费后的状态切换窗口。
 * @param reboot true表示已经选择启动分区并等待重启；false表示切换失败。
 */
static void finish_transition(bool reboot)
{
    portENTER_CRITICAL(&token_lock);
    if (reboot) {
        reboot_pending = true;
    }
    transition_busy = false;
    portEXIT_CRITICAL(&token_lock);
}

/* BLE 命令入口调用；令牌与有效期由临界区保护，供稍后的 BEGIN 校验。 */
esp_err_t ota_service_issue_token(uint32_t *token)
{
    if (!token || !wifi_ready()) return ESP_ERR_INVALID_STATE;
    uint32_t value = esp_random();
    if (value == 0) value = 1;
    portENTER_CRITICAL(&token_lock);
    /* 已有升级会话或等待重启时不能覆盖当前生命周期状态。 */
    if (session.active || transition_busy || reboot_pending) {
        portEXIT_CRITICAL(&token_lock);
        return ESP_ERR_INVALID_STATE;
    }
    pending_token = value;
    token_deadline = esp_timer_get_time() + TOKEN_LIFETIME_US;
    portEXIT_CRITICAL(&token_lock);
    *token = value;
    return ESP_OK;
}

/**
 * @brief 撤销未成功送达手机的OTA令牌。
 * @param token 本次尝试签发的令牌；已消费或已被新令牌替换时不处理。
 */
void ota_service_cancel_token(uint32_t token)
{
    portENTER_CRITICAL(&token_lock);
    if ((token != 0U) && (pending_token == token)) {
        pending_token = 0U;
    }
    portEXIT_CRITICAL(&token_lock);
}

/* 升级必须由 factory 执行。选择 factory 不改写 ota_0，掉电后也会进入 factory。 */
ota_result_t ota_service_prepare_factory(uint32_t token)
{
    if (!wifi_ready()) return OTA_RESULT_WIFI;
    if (session.active) return OTA_RESULT_BUSY;
    const esp_partition_t *running = esp_ota_get_running_partition();
    const esp_partition_t *factory = factory_partition();
    const esp_partition_t *target = update_partition();
    if (!running || !factory || !target ||
        (running != factory && running != target)) return OTA_RESULT_STATE;
    if (!consume_token(token)) return OTA_RESULT_AUTH;
    /* 即使当前就在 factory，也显式固定下次启动分区并执行软件复位。 */
    esp_err_t err = esp_ota_set_boot_partition(factory);
    if (err != ESP_OK) {
        finish_transition(false);
        ESP_LOGE(TAG, "select factory failed: %s", esp_err_to_name(err));
        return OTA_RESULT_FLASH;
    }
    ESP_LOGI("OTA_TEST", "FACTORY_BOOT_SELECTED; ota_0 remains untouched");
    finish_transition(true);
    return OTA_RESULT_OK;
}

/* 查询当前 APP、运行槽、OTA 状态以及下一目标槽容量。 */
ota_device_info_t ota_service_info(void)
{
    const esp_partition_t *running = esp_ota_get_running_partition();
    const esp_partition_t *target = update_partition();
    const esp_app_desc_t *app = esp_app_get_description();
    esp_ota_img_states_t state = ESP_OTA_IMG_UNDEFINED;
    if (running) esp_ota_get_state_partition(running, &state);
    return (ota_device_info_t) {
        .version = app->version,
        .project = app->project_name,
        .slot = running ? running->label : "unknown",
        .image_state = (int)state,
        .max_image_size = target ? target->size : 0,
        .factory_mode = running && running->subtype == ESP_PARTITION_SUBTYPE_APP_FACTORY,
    };
}

/* BEGIN 只建立会话；第一块通过镜像预检后才真正调用 esp_ota_begin。 */
ota_result_t ota_service_begin(uint32_t token, size_t image_size, int socket_fd,
                               uint32_t *session_id)
{
    if (!session_id || !wifi_ready()) return OTA_RESULT_WIFI;
    if (session.active && esp_timer_get_time() - session.last_activity > SESSION_IDLE_US) {
        discard_session();
    }
    if (session.active) return OTA_RESULT_BUSY;
    const esp_partition_t *running = esp_ota_get_running_partition();
    const esp_partition_t *factory = factory_partition();
    const esp_partition_t *target = update_partition();
    if (!running || !factory || !target) return OTA_RESULT_STATE;
    if (running != factory) return OTA_RESULT_FACTORY;
    if (image_size <= IMAGE_PREFIX_SIZE || image_size > target->size) return OTA_RESULT_SIZE;

    /* BLE 回调与 HTTPD 请求并发，签发与消耗令牌均由同一把锁保护。 */
    if (!consume_token(token)) return OTA_RESULT_AUTH;

    /* 先在局部变量中完整构造会话，再一次性提交共享状态。 */
    uint32_t id = esp_random();
    ota_session_t next_session = {
        .active = true,
        .socket_fd = socket_fd,
        .id = id ? id : 1,
        .image_size = image_size,
        .last_activity = esp_timer_get_time(),
        .target = target,
    };
    portENTER_CRITICAL(&token_lock);
    session = next_session;
    transition_busy = false;
    portEXIT_CRITICAL(&token_lock);
    *session_id = session.id;
    ESP_LOGI("OTA_TEST", "TRANSFER_BEGIN target=%s address=0x%06lx size=%u",
             target->label,
             (unsigned long)target->address, (unsigned)image_size);
    return OTA_RESULT_OK;
}

/* 第一块预检芯片和项目；版本仅作显示，不限制具体格式和升降顺序。 */
static ota_result_t check_first_chunk(const uint8_t *data, size_t len)
{
    if (len < IMAGE_PREFIX_SIZE) return OTA_RESULT_IMAGE;
    esp_image_header_t header;
    esp_app_desc_t descriptor;
    memcpy(&header, data, sizeof(header));
    memcpy(&descriptor, data + APP_DESC_OFFSET, sizeof(descriptor));
    if (header.magic != ESP_IMAGE_HEADER_MAGIC || header.chip_id != ESP_CHIP_ID_ESP32C3 ||
        descriptor.magic_word != ESP_APP_DESC_MAGIC_WORD ||
        !memchr(descriptor.version, 0, sizeof(descriptor.version)) ||
        !memchr(descriptor.project_name, 0, sizeof(descriptor.project_name))) {
        return OTA_RESULT_IMAGE;
    }
    const esp_app_desc_t *factory = esp_app_get_description();
    if (strcmp(descriptor.project_name, factory->project_name) != 0) {
        return OTA_RESULT_IMAGE;
    }
    memcpy(session.version, descriptor.version, sizeof(session.version));
    ESP_LOGI("OTA_TEST", "IMAGE_ACCEPTED version=%s project=%s; version order unrestricted",
             descriptor.version, descriptor.project_name);
    return OTA_RESULT_OK;
}

/* 使用 session_id、连接和连续偏移约束每一块，成功后返回下一块起点。 */
ota_result_t ota_service_write(uint32_t session_id, int socket_fd, uint32_t offset,
                               const uint8_t *data, size_t len, uint32_t *next_offset)
{
    if (!session.active || session.id != session_id || session.socket_fd != socket_fd) {
        return OTA_RESULT_SESSION;
    }
    if (!wifi_ready()) {
        // 断网时丢弃会话，避免半包占用 OTA 分区。
        discard_session();
        return OTA_RESULT_WIFI;
    }
    if (!data || !next_offset || len == 0 ||
        offset != session.received || len > session.image_size - session.received) {
        return OTA_RESULT_OFFSET;
    }
    if (!session.writing) {
        /* 此处才开始擦写：先确认收到的是本项目 ESP32-C3 APP。 */
        ota_result_t check = check_first_chunk(data, len);
        if (check != OTA_RESULT_OK) {
            discard_session();
            return check;
        }
        esp_err_t err = esp_ota_begin(session.target, OTA_WITH_SEQUENTIAL_WRITES,
                                      &session.handle);
        if (err != ESP_OK) {
            ESP_LOGE(TAG, "OTA begin failed: %s", esp_err_to_name(err));
            discard_session();
            return OTA_RESULT_FLASH;
        }
        session.writing = true;
    }
    esp_err_t err = esp_ota_write(session.handle, data, len);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "OTA write failed: %s", esp_err_to_name(err));
        discard_session();
        return OTA_RESULT_FLASH;
    }
    session.received += len;
    session.last_activity = esp_timer_get_time();
    *next_offset = (uint32_t)session.received;
    return OTA_RESULT_OK;
}

/* END 完成 IDF 镜像校验并选择下次启动槽；实际重启由传输层回包后执行。 */
ota_result_t ota_service_finish(uint32_t session_id, int socket_fd,
                                char version[32], char slot[17])
{
    if (!session.active || session.id != session_id || session.socket_fd != socket_fd) {
        return OTA_RESULT_SESSION;
    }
    if (session.received != session.image_size) return OTA_RESULT_SIZE;
    const esp_partition_t *target = session.target;
    /*
     * IDF 校验目标槽里的完整 ESP 镜像；只有校验成功才更新 otadata。
     * 运行中的 factory 不因 BIN 传完而改变。
     */
    esp_err_t err = esp_ota_end(session.handle);
    session.writing = false;
    //启动成功后，告诉客户端新版本已写入目标槽，重启后就能运行。
    if (err == ESP_OK) err = esp_ota_set_boot_partition(target);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "OTA verify/select failed: %s", esp_err_to_name(err));
        discard_session();
        return OTA_RESULT_IMAGE;
    }
    memcpy(version, session.version, sizeof(session.version));
    strncpy(slot, target->label, 16);
    slot[16] = '\0';
    ESP_LOGI("OTA_TEST", "IMAGE_VERIFIED version=%s target=%s address=0x%06lx",
             version, slot, (unsigned long)target->address);
    ESP_LOGI("OTA_TEST", "BOOT_TARGET_SELECTED; reboot will start %s", slot);
    /* 清理会话前先保持重启忙状态，避免出现可休眠的空档。 */
    portENTER_CRITICAL(&token_lock);
    reboot_pending = true;
    portEXIT_CRITICAL(&token_lock);
    discard_session();
    return OTA_RESULT_OK;
}

/* 套接字关闭时清理可能留下的半包会话。 */
void ota_service_abort_socket(int socket_fd)
{
    if (session.active && session.socket_fd == socket_fd) discard_session();
}

/* 停止 HTTPD 后兜底清理未完成的写入句柄。 */
void ota_service_abort_all(void)
{
    discard_session();
}

/**
 * @brief 查询OTA生命周期中是否存在不能被整板休眠打断的操作。
 * @return true存在有效令牌、状态切换、升级会话或等待重启；false表示完全空闲。
 */
bool ota_service_is_busy(void)
{
    bool busy;
    int64_t now = esp_timer_get_time();

    portENTER_CRITICAL(&token_lock);
    /* 查询时顺便回收过期令牌，避免无效授权持续阻止低功耗。 */
    if ((pending_token != 0U) && (now > token_deadline)) {
        pending_token = 0U;
    }
    busy = session.active || transition_busy || reboot_pending
           || (pending_token != 0U);
    portEXIT_CRITICAL(&token_lock);

    return busy;
}
