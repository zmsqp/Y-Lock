/**
 ******************************************************************************
 * @file        main.c
 * @brief       ESP32-C3 BLE NUS 从机主程序
 *
 * @details     基于 ESP-IDF Bluedroid 协议栈，实现 Nordic UART Service (NUS)
 *              从机广播与连接管理。手机经 GATT 写入的下行数据写入缓冲区后，
 *              调用 spi_bridge 模块经 SPI2 透传；上行数据通过 ble_send_to_phone()
 *              以 Notify 方式发送至已连接的手机 App。
 *              OTA 入口只负责 BLE 授权、WiFi 服务状态和新固件首启确认；
 *              WebSocket 协议及分区写入分别由 ota_ws、ota_service 处理。
 *
 * @company    洛阳大工领域科技发展有限公司
 * @author      zm
 * @version     V1.0.0.a
 * @date        2026-05-26
 *
 * @copyright   Copyright (c) 2026 洛阳大工领域科技发展有限公司. All rights reserved.
 *
 * @note        设备广播名：SMART-HD-L/R-XXXX；SPI 引脚定义见 spi_bridge.h
 ******************************************************************************
 */
#include <stdio.h>
#include <string.h>

#include "esp_log.h"
#include "esp_mac.h"
#include "nvs_flash.h"
#include "esp_bt.h"
#include "esp_gap_ble_api.h"
#include "esp_gatts_api.h"
#include "esp_bt_defs.h"
#include "esp_bt_main.h"
#include "esp_gatt_common_api.h"
#include "power_manager.h"
#include "spi_bridge.h"
#include "ble_wifi_provision.h"                 // WiFi 配置模块
#include "wifi_station.h"                       // WiFi STA 模块
#include "ota_service.h"                        // ESP32 APP OTA 状态机
#include "ota_ws.h"                             // WiFi 上的 WebSocket 入口
#include "esp_ota_ops.h"
#include "esp_app_desc.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#define APP_ID                      0           
#define BLE_UART_MAX_LEN            500         //手机单次最大可下发 500 字节。
#define GATTS_NUM_HANDLE            6           //预留attribute句柄数量
#define BLE_FAST_CONN_INTERVAL_MIN  6U          //最小间隔：6 ×1.25ms =7.5ms
#define BLE_FAST_CONN_INTERVAL_MAX  8U          //最大间隔：8 ×1.25ms =10ms
#define BLE_FAST_SUPERVISION_TIMEOUT 400U       //监督超时，单位 10ms：400 ×10ms =4s。
#define BLE_FAST_PACKET_DATA_LEN    251U        //扩展数据包长度，请求链路层单包最大 251 字节

/*
 * GATT 128bit UUID：字符串 16 字节整段逆序（ESP-IDF/Bluedroid 要求）。
 * 49535343-1E4D-4BD9-BA61-23C647249616（Write）
 * 49535343-8841-43F4-A8D4-ECBE34729BB3（Read Notify）
 * 55535343-FE7D-4AE5-8FA9-9FAFD205E455（Service）
 */
#define BLE_SVC_UUID128_BYTES \
    0x55, 0xe4, 0x05, 0xd2, 0xaf, 0x9f, 0xa9, 0x8f, \
    0xe5, 0x4a, 0x7d, 0xfe, 0x43, 0x53, 0x53, 0x55
#define BLE_WRITE_UUID128_BYTES \
    0x16, 0x96, 0x24, 0x47, 0xc6, 0x23, 0x61, 0xba, \
    0xd9, 0x4b, 0x4d, 0x1e, 0x43, 0x53, 0x53, 0x49
#define BLE_READ_UUID128_BYTES \
    0xb3, 0x9b, 0x72, 0x34, 0xbe, 0xec, 0xd4, 0xa8, \
    0xf4, 0x43, 0x41, 0x88, 0x43, 0x53, 0x53, 0x49

static const uint8_t ble_write_uuid128[16] = { BLE_WRITE_UUID128_BYTES };
static const uint8_t ble_read_uuid128[16]  = { BLE_READ_UUID128_BYTES };

static void esp_gap_cb(esp_gap_ble_cb_event_t event, esp_ble_gap_cb_param_t *param);
static void gatts_event_handler(esp_gatts_cb_event_t event, esp_gatt_if_t gatts_if,
                                esp_ble_gatts_cb_param_t *param);
static void ble_gatts_write_response(esp_gatt_if_t gatts_if_param, esp_ble_gatts_cb_param_t *param);
static void ble_on_rx_from_phone(const uint8_t *data, uint16_t len);
static esp_err_t spi_bridge_on_rx(const uint8_t *data, uint16_t len);
static void ble_apply_fast_link(const uint8_t *bda);                                //链接建立后向手机请求更短的时间间隔
static bool uuid_equal_128(const esp_bt_uuid_t *u, const uint8_t ref[16]);

static const char *TAG = "BLE_UART";
/*
 * 完整名称固定为15个可见字符：SMART-HD-L/R-XXXX，末尾额外保留'\0'。
 * 侧别来自314拨码查询，XXXX来自ESP32 eFuse基础MAC的低16位；在获得
 * 两部分信息前不会启动BLE广播，因此缓冲区不需要设置临时设备名。
 */
static char device_name[16];

static esp_gatt_if_t gatts_if = ESP_GATT_IF_NONE;
static uint16_t svc_handle = 0;
static uint16_t rx_handle = 0;
static uint16_t tx_handle = 0;
static uint16_t cccd_handle = 0;
static uint16_t conn_id = 0xFFFF;
static bool ble_connected = false;
/* 仅新 APP 首启待验证时使用：BLE NUS RX 特征建立后通知自检任务。 */
static SemaphoreHandle_t ota_ble_ready;

/* 串口验收标记统一从实际运行镜像读取，避免编译时标签与当前槽位不一致。 */
static const char *ota_slot_mark(const esp_partition_t *running)
{
    if (!running) return "UNKNOWN";
    if (running->subtype == ESP_PARTITION_SUBTYPE_APP_FACTORY) return "FACTORY";
    if (running->subtype == ESP_PARTITION_SUBTYPE_APP_OTA_0) return "APP";
    return running->label;
}

/* 将 IDF 的 OTA 状态转换为可直接在串口核对的文字。 */
static const char *ota_state_mark(esp_ota_img_states_t state)
{
    switch (state) {
    case ESP_OTA_IMG_NEW: return "NEW";
    case ESP_OTA_IMG_PENDING_VERIFY: return "PENDING_VERIFY";
    case ESP_OTA_IMG_VALID: return "VALID";
    case ESP_OTA_IMG_INVALID: return "INVALID";
    case ESP_OTA_IMG_ABORTED: return "ABORTED";
    default: return "UNDEFINED";
    }
}

/* 每次从运行分区和镜像描述符读取实况，不以编译版本推断当前启动槽。 */
static void ota_log_running_image(const char *event)
{
    const esp_partition_t *running = esp_ota_get_running_partition();
    const esp_app_desc_t *app = esp_app_get_description();
    esp_ota_img_states_t state = ESP_OTA_IMG_UNDEFINED;
    if (running) esp_ota_get_state_partition(running, &state);
    ESP_LOGI("OTA_TEST", "%s [%s] version=%s slot=%s address=0x%06lx state=%s",
             event, ota_slot_mark(running), app->version,
             running ? running->label : "unknown",
             (unsigned long)(running ? running->address : 0), ota_state_mark(state));
}

static uint8_t rx_val_buf[BLE_UART_MAX_LEN];
static uint8_t tx_val_buf[2] = {0, 0};
static esp_attr_value_t rx_attr = {
    .attr_max_len = BLE_UART_MAX_LEN,
    .attr_len     = 0,
    .attr_value   = rx_val_buf,
};
static esp_attr_value_t tx_attr = {
    .attr_max_len = sizeof(tx_val_buf),
    .attr_len     = 0,
    .attr_value   = tx_val_buf,
};

static esp_gatt_srvc_id_t svc_id = {
    .is_primary = true,
    .id = {
        .inst_id = 0,
        .uuid = {
            .len = ESP_UUID_LEN_128,
            .uuid = { .uuid128 = { BLE_SVC_UUID128_BYTES } },
        },
    },
};

static esp_bt_uuid_t uuid_rx = {
    .len = ESP_UUID_LEN_128,
    .uuid = { .uuid128 = { BLE_WRITE_UUID128_BYTES } },
};

static esp_bt_uuid_t uuid_tx = {
    .len = ESP_UUID_LEN_128,
    .uuid = { .uuid128 = { BLE_READ_UUID128_BYTES } },
};

static esp_bt_uuid_t uuid_cccd = {
    .len = ESP_UUID_LEN_16,
    .uuid = { .uuid16 = ESP_GATT_UUID_CHAR_CLIENT_CONFIG },
};

static esp_ble_adv_params_t adv_params = {
    .adv_int_min       = 0x20,
    .adv_int_max       = 0x20,
    .adv_type          = ADV_TYPE_IND,
    .own_addr_type     = BLE_ADDR_TYPE_PUBLIC,
    .channel_map       = ADV_CHNL_ALL,
    .adv_filter_policy = ADV_FILTER_ALLOW_SCAN_ANY_CON_ANY,
};

/*
 * 原始广播数据布局：Flags(3字节) + Complete Local Name(17字节)
 * + TX Power(3字节)。名称字段共15字节，启动阶段生成device_name后一次性
 * 写入下方的零占位区，后续广播过程不再动态修改该缓冲区。
 */
static uint8_t adv_raw_data[] = {
    0x02, ESP_BLE_AD_TYPE_FLAG, 0x06,
    0x10, ESP_BLE_AD_TYPE_NAME_CMPL,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0x02, ESP_BLE_AD_TYPE_TX_PWR, 0x09,
};

static bool uuid_equal_128(const esp_bt_uuid_t *u, const uint8_t ref[16])
{
    return u && u->len == ESP_UUID_LEN_128 && memcmp(u->uuid.uuid128, ref, 16) == 0;
}

esp_err_t ble_send_to_phone(const uint8_t *data, uint16_t len)
{
    if (!ble_connected || gatts_if == ESP_GATT_IF_NONE || conn_id == 0xFFFF || tx_handle == 0) {
        return ESP_ERR_INVALID_STATE;
    }
    if (data == NULL || len == 0) {
        return ESP_ERR_INVALID_ARG;
    }
    if (len > BLE_UART_MAX_LEN) {
        len = BLE_UART_MAX_LEN;
    }
    return esp_ble_gatts_send_indicate(gatts_if, conn_id, tx_handle, len, (uint8_t *)data, false);
}

/**
 * @brief 根据当前WiFi状态生成ESP32 OTA授权结果并通过BLE回复手机。
 * @note BLE通知发送失败时立即撤销令牌，避免无效令牌阻止整板休眠。
 */
static void ota_send_token_response(bool wifi_connected)
{
    /* 手机已经断开时不再签发一个无法送达的授权令牌。 */
    if (!ble_connected) {
        return;
    }

    /* 未联网时直接返回失败，由用户先通过显式按钮连接默认WiFi。 */
    uint32_t token = 0;
    esp_err_t err = wifi_connected ? ota_service_issue_token(&token)
                                   : ESP_ERR_INVALID_STATE;
    uint8_t response[9] = {'E', 'O', 'T', 'A', err == ESP_OK ? 0x81 : 0xFF,
                           (uint8_t)token, (uint8_t)(token >> 8),
                           (uint8_t)(token >> 16), (uint8_t)(token >> 24)};
    /* 只有成功送达手机的令牌才保留其有效期。 */
    if ((ble_send_to_phone(response, sizeof(response)) != ESP_OK) && (err == ESP_OK)) {
        ota_service_cancel_token(token);
    }
}

static void ble_gatts_write_response(esp_gatt_if_t gatts_if_param, esp_ble_gatts_cb_param_t *param)
{
    if (param->write.need_rsp) {
        esp_ble_gatts_send_response(gatts_if_param, param->write.conn_id, param->write.trans_id,
                                    ESP_GATT_OK, NULL);
    }
}

/**
 * @brief 处理手机通过BLE写入的业务数据。
 * @note 配网与ESP32 OTA命令在本机消费，其余数据继续沿用SPI透传路径。
 */
static void ble_on_rx_from_phone(const uint8_t *data, uint16_t len)
{
    if (data == NULL || len == 0) {
        return;
    }

    if (len <= BLE_UART_MAX_LEN) {
        memcpy(rx_val_buf, data, len);
        rx_attr.attr_len = len;
    }

    //如果数据是 WiFi 配置数据，则交给 ble_wifi_provision 模块处理
    if (ble_wifi_provision_consume(data, len)) {
        return;
    }

    /* EOTA 0x01 是 ESP32 OTA 的 BLE 授权请求，不属于发往 314 的 SPI 透传数据。
     * 返回 EOTA + 0x81/0xFF + 小端 32 位令牌；WebSocket BEGIN 再使用该令牌。
     */
    if (len >= 4 && memcmp(data, "EOTA", 4) == 0) {
        if (len == 5 && data[4] == 0x01) {
            wifi_prov_status_t status = wifi_station_get_status();
            ota_send_token_response(status.state == WIFI_PROV_CONNECTED);
        }
        return;
    }

    esp_err_t spi_ret = spi_bridge_send(data, len);
    if (spi_ret != ESP_OK) {
        ESP_LOGW(TAG, "SPI passthrough failed: %s", esp_err_to_name(spi_ret));
    }

#ifdef DEBUG_LOG_DATA
    // 数据量大时开启打印会导致无法及时响应
    ESP_LOGI(TAG, "BLE RX %u bytes", len);
    ESP_LOG_BUFFER_HEX(TAG, data, len);
#endif
}

/**
 * @brief 处理314通过SPI返回的数据。
 * @return ESP_OK数据已由低功耗模块消费或已提交BLE发送；其他值表示参数或发送失败。
 */
static esp_err_t spi_bridge_on_rx(const uint8_t *data, uint16_t len)
{
    if (data == NULL || len == 0)
    {
        return ESP_ERR_INVALID_ARG;
    }

#ifdef DEBUG_LOG_DATA
    // 数据量大时开启打印会导致无法及时响应
    ESP_LOGI(TAG, "SPI RX %u bytes", len);
    ESP_LOG_BUFFER_HEX(TAG, data, len);
#endif
    /* 低功耗响应由电源管理模块消费，普通业务帧继续原样发给手机。 */
    if (PowerManager_HandleSpiFrame(data, len)) {
        return ESP_OK;
    }
    return ble_send_to_phone(data, len);
}
/* 连接建立后请求更短的连接间隔和DLE，最终参数以协商回调为准。之前在主函数，现在封装成一个单独的函数 */
static void ble_apply_fast_link(const uint8_t *bda)
{
    if (bda == NULL) {
        return;
    }

    esp_ble_conn_update_params_t conn_params = {0};
    memcpy(conn_params.bda, bda, sizeof(esp_bd_addr_t));
    conn_params.min_int = BLE_FAST_CONN_INTERVAL_MIN; // 6 * 1.25ms = 7.5ms
    conn_params.max_int = BLE_FAST_CONN_INTERVAL_MAX; // 8 * 1.25ms = 10ms
    conn_params.latency = 0;
    conn_params.timeout = BLE_FAST_SUPERVISION_TIMEOUT; // 400 * 10ms = 4s

    esp_err_t ret = esp_ble_gap_update_conn_params(&conn_params);                   //发送连接参数更新请求给手机主机
    if (ret != ESP_OK) {
        ESP_LOGW(TAG, "conn params request failed: %s", esp_err_to_name(ret));
    }

    ret = esp_ble_gap_set_pkt_data_len((uint8_t *)bda, BLE_FAST_PACKET_DATA_LEN);   //数据包长度扩展
    if (ret != ESP_OK) {
        ESP_LOGW(TAG, "DLE request failed: %s", esp_err_to_name(ret));
    }

    ESP_LOGI(TAG, "fast link request: interval=%u-%u data_len=%u",
             (unsigned)BLE_FAST_CONN_INTERVAL_MIN,
             (unsigned)BLE_FAST_CONN_INTERVAL_MAX,
             (unsigned)BLE_FAST_PACKET_DATA_LEN);
}

/* 同一 WiFi 状态同时通知配网页面与 OTA 服务；断网时 OTA 服务会停止监听。 */
static void wifi_status_for_services(const wifi_prov_status_t *status)
{
    ble_wifi_provision_report(status);
    ota_ws_on_wifi_connected(status->state == WIFI_PROV_CONNECTED);
}

/* 仅 PENDING_VERIFY 的新 APP 执行首启自检。
 * 以本地 BLE NUS RX 特征建立为通过条件：移动场景未必有热点，不能据此回滚。
 * 15 秒内未建立则标记当前 APP 无效，由 bootloader 回退到 factory。
 */
static void ota_boot_check(void *arg)
{
    bool ble_ready = xSemaphoreTake(ota_ble_ready, pdMS_TO_TICKS(15000)) == pdTRUE;
    ESP_LOGI("OTA_TEST", "FIRST_BOOT_CHECK BLE=%s; %s",
             ble_ready ? "READY" : "TIMEOUT", ble_ready ? "confirming APP" : "rolling back");
    esp_err_t err = ble_ready ? esp_ota_mark_app_valid_cancel_rollback()
                              : esp_ota_mark_app_invalid_rollback_and_reboot();
    if (ble_ready && err == ESP_OK) {
        ota_log_running_image("FIRST_BOOT_CONFIRMED");
    } else {
        ESP_LOGE("OTA_TEST", "FIRST_BOOT_CHECK failed: %s", esp_err_to_name(err));
    }
    vSemaphoreDelete(ota_ble_ready);
    ota_ble_ready = NULL;
    vTaskDelete(NULL);
}

void app_main(void)
{
    esp_err_t ret = nvs_flash_init();
    if (ret == ESP_ERR_NVS_NO_FREE_PAGES || ret == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        ret = nvs_flash_init();
    }
    ESP_ERROR_CHECK(ret);

    /* 上电打印真实启动槽；首启确认后再打印一次，避免周期测试日志刷屏。 */
    ota_log_running_image("BOOT");

    /* 只有 OTA 新 APP 首启才创建同步量；普通启动不参与回滚判定。 */
    const esp_partition_t *running = esp_ota_get_running_partition();
    esp_ota_img_states_t ota_state;
    bool pending_verify = running &&
        esp_ota_get_state_partition(running, &ota_state) == ESP_OK &&
        ota_state == ESP_OTA_IMG_PENDING_VERIFY;
    if (pending_verify) ota_ble_ready = xSemaphoreCreateBinary();
    // 初始化 SPI 透传模块、BLE UART 模块和 WiFi STA 模块
    ESP_ERROR_CHECK(spi_bridge_init());

    /*
     * 设备身份查询帧固定为20字节。有效字段为：
     * [0]=0x5A帧头，[3]=0x01主板命令，[5]=0x70身份查询；其余字节补零。
     * 桥接层只负责完成SPI请求和响应回读，不理解0x70命令及响应内容。
     */
    static const uint8_t identity_request[20] = {
        0x5A, 0x03, 0x00, 0x01, 0x00, 0x70,
    };
    uint8_t identity_response[20];
    uint8_t base_mac[6];
    char device_side;

    /*
     * ESP32与314可能同时上电，但314完成板级初始化并启动BLE SPI任务的时间
     * 更晚。因此这里按100ms间隔重复查询，直到收到完整且可识别的身份响应。
     */
    while (true) {
        /* 响应格式：[0..3]="HDID"，[4]=协议版本1，[5]='L'或'R'。 */
        if ((spi_bridge_request_response(identity_request, sizeof(identity_request),
                                         identity_response, sizeof(identity_response)) == ESP_OK)
            && (memcmp(identity_response, "HDID", 4U) == 0)
            && (identity_response[4] == 1U)
            && ((identity_response[5] == 'L') || (identity_response[5] == 'R'))) {
            device_side = (char)identity_response[5];
            break;
        }
        vTaskDelay(pdMS_TO_TICKS(100U));
    }

    /*
     * eFuse基础MAC在芯片生命周期内保持不变，取最后两个字节并按大写十六进制
     * 写入名称末尾。例如侧别为R、MAC末两字节为12 AB时生成SMART-HD-R-12AB。
     */
    ESP_ERROR_CHECK(esp_efuse_mac_get_default(base_mac));
    (void)snprintf(device_name, sizeof(device_name), "SMART-HD-%c-%02X%02X",
                   device_side, base_mac[4], base_mac[5]);
    /* 广播数据中Complete Local Name的内容从偏移5开始，不包含字符串结束符。 */
    memcpy(&adv_raw_data[5], device_name, sizeof(device_name) - 1U);

    ble_wifi_provision_init(ble_send_to_phone);
    esp_err_t wifi_ret = wifi_station_init(wifi_status_for_services);
    if (wifi_ret != ESP_OK) {
        ESP_LOGW(TAG, "WiFi provisioning unavailable: %s", esp_err_to_name(wifi_ret));
    }

    ESP_ERROR_CHECK(esp_bt_controller_mem_release(ESP_BT_MODE_CLASSIC_BT));
    esp_bt_controller_config_t bt_cfg = BT_CONTROLLER_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_bt_controller_init(&bt_cfg));
    ESP_ERROR_CHECK(esp_bt_controller_enable(ESP_BT_MODE_BLE));
    ESP_ERROR_CHECK(esp_bluedroid_init());
    ESP_ERROR_CHECK(esp_bluedroid_enable());

    ESP_ERROR_CHECK(esp_ble_gap_register_callback(esp_gap_cb));
    ESP_ERROR_CHECK(esp_ble_gatts_register_callback(gatts_event_handler));
    ESP_ERROR_CHECK(esp_ble_gatts_app_register(APP_ID));
    ESP_ERROR_CHECK(esp_ble_gatt_set_local_mtu(BLE_UART_MAX_LEN));
    ESP_ERROR_CHECK(esp_ble_gap_set_device_name(device_name));
    ESP_ERROR_CHECK(esp_ble_gap_config_adv_data_raw(adv_raw_data, sizeof(adv_raw_data)));

    /* SPI上行回调就绪后再启动周期查询，保证314响应始终有接收路径。 */
    ESP_ERROR_CHECK(spi_bridge_register_rx_callback(spi_bridge_on_rx));
    ESP_ERROR_CHECK(PowerManager_Start());

    /* 核心服务启动后再进行首启确认，避免仅因能进入 app_main 就误判成功。 */
    if (pending_verify) {
        if (wifi_ret != ESP_OK || !ota_ble_ready ||
            xTaskCreate(ota_boot_check, "ota_boot_check", 3072, NULL, 5, NULL) != pdPASS) {
            ESP_LOGE("OTA_TEST", "FIRST_BOOT_CHECK services unavailable; rolling back");
            esp_ota_mark_app_invalid_rollback_and_reboot();
        }
    }

    ESP_LOGI(TAG, "BLE UART ready, name=%s", device_name);
}

static void esp_gap_cb(esp_gap_ble_cb_event_t event, esp_ble_gap_cb_param_t *param)
{
    switch (event) {
    case ESP_GAP_BLE_ADV_DATA_RAW_SET_COMPLETE_EVT:
        esp_ble_gap_start_advertising(&adv_params);
        break;
    case ESP_GAP_BLE_ADV_START_COMPLETE_EVT:
        if (param->adv_start_cmpl.status == ESP_BT_STATUS_SUCCESS) {
            ESP_LOGI(TAG, "advertising name=%s", device_name);
        }
        break;
    case ESP_GAP_BLE_UPDATE_CONN_PARAMS_EVT:
        ESP_LOGI(TAG, "conn params updated: interval=%.2fms latency=%d timeout=%d",
                 param->update_conn_params.conn_int * 1.25f, param->update_conn_params.latency,
                 param->update_conn_params.timeout);
        break;
    default:
        break;
    }
}

static void gatts_event_handler(esp_gatts_cb_event_t event, esp_gatt_if_t gatts_if_param,
                                esp_ble_gatts_cb_param_t *param)
{
    switch (event) {
    case ESP_GATTS_REG_EVT:
        if (param->reg.status == ESP_GATT_OK) {
            gatts_if = gatts_if_param;
            esp_ble_gatts_create_service(gatts_if, &svc_id, GATTS_NUM_HANDLE);
        }
        break;

    case ESP_GATTS_CREATE_EVT:
        if (param->create.status == ESP_GATT_OK) {
            svc_handle = param->create.service_handle;
            esp_ble_gatts_start_service(svc_handle);
            esp_ble_gatts_add_char(
                svc_handle, &uuid_tx,
                ESP_GATT_PERM_READ,
                ESP_GATT_CHAR_PROP_BIT_READ | ESP_GATT_CHAR_PROP_BIT_NOTIFY,
                &tx_attr, NULL);
        }
        break;

    case ESP_GATTS_ADD_CHAR_EVT:
        if (param->add_char.status != ESP_GATT_OK) {
            break;
        }
        if (uuid_equal_128(&param->add_char.char_uuid, ble_read_uuid128)) {
            tx_handle = param->add_char.attr_handle;
            esp_ble_gatts_add_char_descr(
                svc_handle, &uuid_cccd,
                ESP_GATT_PERM_READ | ESP_GATT_PERM_WRITE,
                NULL, NULL);
        } else if (uuid_equal_128(&param->add_char.char_uuid, ble_write_uuid128)) {
            rx_handle = param->add_char.attr_handle;
            ESP_LOGI(TAG, "NUS ready");
            /* 此时 BLE RX 特征已经真正建好，唤醒待验证新 APP 的自检任务。 */
            if (ota_ble_ready) xSemaphoreGive(ota_ble_ready);
        }
        break;

    case ESP_GATTS_ADD_CHAR_DESCR_EVT:
        if (param->add_char_descr.status == ESP_GATT_OK) {
            cccd_handle = param->add_char_descr.attr_handle;
            esp_ble_gatts_add_char(
                svc_handle, &uuid_rx,
                ESP_GATT_PERM_WRITE,
                ESP_GATT_CHAR_PROP_BIT_WRITE | ESP_GATT_CHAR_PROP_BIT_WRITE_NR,
                &rx_attr, NULL);
        }
        break;

    case ESP_GATTS_CONNECT_EVT:
        conn_id = param->connect.conn_id;
        ble_connected = true;
        /* BLE连接期间所有手机操作都可能发生，因此同步为低功耗忙状态。 */
        PowerManager_SetBleConnected(true);
        ESP_LOGI(TAG, "connected id=%u", conn_id);
        ble_apply_fast_link(param->connect.remote_bda);
        break;

    case ESP_GATTS_DISCONNECT_EVT:
        ble_connected = false;
        PowerManager_SetBleConnected(false);
        conn_id = 0xFFFF;
        ble_wifi_provision_reset();//断开连接后重置 WiFi 配置状态   
        ESP_LOGI(TAG, "disconnected reason=0x%02x", param->disconnect.reason);
        esp_ble_gap_start_advertising(&adv_params);
        break;

    case ESP_GATTS_WRITE_EVT:
        if (param->write.is_prep) {
            break;
        }
        ble_gatts_write_response(gatts_if_param, param);

        if (param->write.handle == cccd_handle) {
            break;
        }

        if (param->write.handle == rx_handle) {
            ble_on_rx_from_phone(param->write.value, param->write.len);
        }
        break;

    default:
        break;
    }
}
