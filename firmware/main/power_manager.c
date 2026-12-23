#include "power_manager.h"

#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#include "ota_service.h"
#include "spi_bridge.h"
#include "wifi_station.h"

/* 板内低功耗握手继续复用现有SPI查询/20字节应答时序。 */
#define POWER_CMD             (0x7EU)       // 低功耗私有命令字
#define POWER_SUB_QUERY       (0x00U)       // ESP32查询314电源状态
#define POWER_SUB_READY       (0x01U)       // ESP32确认当前允许整板断电
#define POWER_STATE_PREPARE   (0x01U)       // 314已进入断电前等待状态
#define POWER_QUERY_PERIOD_MS (5000U)       // 低功耗状态轮询周期
#define WIFI_IDLE_TIMEOUT_MS  (120000U)     // WiFi联网后无业务自动关闭时间

/* 查询帧第6字节的忙原因位，314收到非零值后取消或重启关机倒计时。 */
#define POWER_BUSY_OTA        (1U << 0)      // ESP32 OTA令牌、传输或重启未完成
#define POWER_BUSY_WIFI       (1U << 1)      // WiFi正在扫描、配网或连接
#define POWER_BUSY_SPI        (1U << 2)      // SPI存在待发数据或被升级流程独占
#define POWER_BUSY_RESTART    (1U << 3)      // ESP32即将软件复位，314需延长断电保护
#define POWER_BUSY_BLE        (1U << 4)      // 手机仍保持BLE连接
#define POWER_REPORT_RUN      (0xF0U)        // 本地记录314当前处于正常运行状态

#define LOG_TAG "power_manager"             // 本模块日志标签

static bool s_ble_connected;                 // 当前是否存在手机BLE连接
static portMUX_TYPE s_state_lock = portMUX_INITIALIZER_UNLOCKED; // 保护BLE连接状态
static uint8_t s_last_report = 0xFFU;         // 最近一次已打印的状态，避免重复日志
static bool s_started;                        // 低功耗查询任务是否已经创建
static bool s_wifi_connected_seen;            // 是否已经开始统计本次WiFi空闲时间
static TickType_t s_wifi_idle_since;          // 本次WiFi连续空闲的起始时刻

/**
 * @brief 汇总当前不能进入整板休眠的原因。
 * @return 按POWER_BUSY_xxx组合的忙状态位图，返回0表示ESP32侧空闲。
 */
static uint8_t PowerManager_GetBusyReason(void)
{
    uint8_t reason = 0U;

    /* 各业务模块只上报自身生命周期状态，由本模块统一组合协议位图。 */
    if (ota_service_is_busy()) reason |= POWER_BUSY_OTA;
    if (wifi_station_is_busy()) reason |= POWER_BUSY_WIFI;
    if (spi_bridge_has_pending_tx()) reason |= POWER_BUSY_SPI;
    portENTER_CRITICAL(&s_state_lock);
    if (s_ble_connected) reason |= POWER_BUSY_BLE;
    portEXIT_CRITICAL(&s_state_lock);
    return reason;
}

/**
 * @brief 检查已联网WiFi是否连续空闲120秒，并在超时后关闭STA。
 * @note OTA、314升级透传或WiFi业务活跃期间会重新开始计算空闲时间。
 */
static void PowerManager_CheckWifiIdleTimeout(void)
{
    wifi_prov_status_t status = wifi_station_get_status();
    TickType_t now = xTaskGetTickCount();

    /* 未联网时不保留上一次连接的计时状态。 */
    if (status.state != WIFI_PROV_CONNECTED) {
        s_wifi_connected_seen = false;
        return;
    }

    /* 第一次观察到联网成功时，从当前时刻开始统计空闲时间。 */
    if (!s_wifi_connected_seen) {
        s_wifi_connected_seen = true;
        s_wifi_idle_since = now;
        return;
    }

    /* 扫描、配网、ESP32 OTA或314升级透传均属于有效业务。 */
    if (wifi_station_is_busy() || ota_service_is_busy()
        || spi_bridge_has_pending_tx()) {
        s_wifi_idle_since = now;
        return;
    }

    /* 只停止WiFi STA，不影响BLE和SPI继续工作。 */
    if ((now - s_wifi_idle_since) >= pdMS_TO_TICKS(WIFI_IDLE_TIMEOUT_MS)) {
        esp_err_t ret = wifi_station_stop_on_demand();
        if (ret == ESP_OK) {
            ESP_LOGI(LOG_TAG, "WiFi idle 120s, stop STA");
            s_wifi_connected_seen = false;
        } else {
            ESP_LOGW(LOG_TAG, "WiFi idle stop failed: %s", esp_err_to_name(ret));
        }
    }
}

/**
 * @brief 处理314状态响应；无法识别的帧由main继续交给原SPI上行路径。
 */
bool PowerManager_HandleSpiFrame(const uint8_t *data, uint16_t len)
{
    /* READY帧沿用原20字节SPI传输长度，其余未使用字节保持为0。 */
    static const uint8_t ready[20] = {
        0x5A, 0x02, 0x00, POWER_CMD, POWER_SUB_READY,
    };
    uint8_t reason;
    esp_err_t ret;

    /* 只消费低功耗查询响应，其他SPI数据仍由原有BLE透传路径处理。 */
    if ((data == NULL) || (len < 3U)
        || (data[0] != POWER_CMD) || (data[1] != POWER_SUB_QUERY)) {
        return false;
    }

    /* 314未准备断电时仅记录RUN状态，不发送额外响应。 */
    if (data[2] != POWER_STATE_PREPARE) {
        s_last_report = POWER_REPORT_RUN;
        return true;
    }

    /* 任一业务仍在执行时让314继续等待，由后续周期查询重新判断。 */
    reason = PowerManager_GetBusyReason();
    if (reason != 0U) {
        if (s_last_report != reason) {
            ESP_LOGI(LOG_TAG, "BUSY reason=0x%02x", (unsigned)reason);
            s_last_report = reason;
        }
        /* 314保持WAIT_ESP即可，忙状态无需再发送一条BUSY命令。 */
        return true;
    }

    /* 所有手机命令均依赖BLE连接；确认空闲后先停止可能仍开启的WiFi。 */
    ret = wifi_station_stop_on_demand();
    if (ret != ESP_OK) {
        ESP_LOGW(LOG_TAG, "stop WiFi failed: %s", esp_err_to_name(ret));
        return true;
    }

    if (s_last_report != 0U) {
        ESP_LOGI(LOG_TAG, "READY");
        s_last_report = 0U;
    }
    /* 通知314 ESP32侧已经空闲，可以继续执行整板断电。 */
    ret = spi_bridge_send(ready, sizeof(ready));
    if (ret != ESP_OK) {
        ESP_LOGW(LOG_TAG, "send READY failed: %s", esp_err_to_name(ret));
    }
    return true;
}

/**
 * @brief 周期查询314低功耗状态，并在查询帧中携带ESP32忙原因。
 * @param arg FreeRTOS任务参数，当前未使用。
 */
static void PowerManager_QueryTask(void *arg)
{
    /* 查询帧固定为20字节，第6字节在每次发送前更新为忙原因。 */
    uint8_t query[20] = {
        0x5A, 0x02, 0x00, POWER_CMD, POWER_SUB_QUERY,
    };
    (void)arg;

    while (true) {
        /* WiFi超时检查与电源查询共用5秒周期，不额外创建维护任务。 */
        PowerManager_CheckWifiIdleTimeout();
        /* 第6字节复用查询帧携带忙原因，314据此取消或重启关机倒计时。 */
        query[5] = PowerManager_GetBusyReason();
        esp_err_t ret = spi_bridge_send_with_response(
            query, sizeof(query), POWER_CMD, POWER_SUB_QUERY
        );
        /* 队列繁忙或SPI被升级独占属于可恢复状态，不重复打印告警。 */
        if ((ret != ESP_OK) && (ret != ESP_ERR_TIMEOUT)
            && (ret != ESP_ERR_INVALID_STATE)) {
            ESP_LOGW(LOG_TAG, "query failed: %s", esp_err_to_name(ret));
        }
        vTaskDelay(pdMS_TO_TICKS(POWER_QUERY_PERIOD_MS));
    }
}

/**
 * @brief 创建ESP32侧低功耗查询任务。
 * @return ESP_OK创建成功；ESP_ERR_INVALID_STATE表示已启动；ESP_ERR_NO_MEM表示创建失败。
 */
esp_err_t PowerManager_Start(void)
{
    if (s_started) {
        return ESP_ERR_INVALID_STATE;
    }

    if (xTaskCreate(PowerManager_QueryTask, "power_query", 2048,
                    NULL, 3, NULL) != pdPASS) {
        return ESP_ERR_NO_MEM;
    }

    s_started = true;
    return ESP_OK;
}

/**
 * @brief 更新手机BLE连接状态，供低功耗忙原因判断使用。
 * @param connected true表示手机已连接，false表示连接已断开。
 */
void PowerManager_SetBleConnected(bool connected)
{
    portENTER_CRITICAL(&s_state_lock);
    s_ble_connected = connected;
    portEXIT_CRITICAL(&s_state_lock);
}

/**
 * @brief 复用现有低功耗查询，在软件复位前立即上报复位保护状态。
 */
esp_err_t PowerManager_ReportRestartPending(void)
{
    uint8_t query[20] = {
        0x5A, 0x02, 0x00, POWER_CMD, POWER_SUB_QUERY,
    };

    query[5] = PowerManager_GetBusyReason() | POWER_BUSY_RESTART;
    return spi_bridge_send_with_response(query, sizeof(query),
                                         POWER_CMD, POWER_SUB_QUERY);
}
