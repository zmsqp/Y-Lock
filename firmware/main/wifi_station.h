#pragma once                                // 防止头文件被多次包含

#include <stdbool.h>                        // 包含bool类型定义
#include <stdint.h>                         // 包含标准整数类型定义
#include "esp_err.h"                        // 包含ESP-IDF错误处理定义

typedef enum {
    WIFI_PROV_IDLE = 0,                     // 空闲状态，未连接或未尝试连接
    WIFI_PROV_CONNECTING = 1,               // 正在尝试连接WiFi
    WIFI_PROV_CONNECTED = 2,                // 已连接WiFi
    WIFI_PROV_FAILED = 3,                   // 连接失败
    WIFI_PROV_INVALID = 4,                  // 无效状态，预留拓展
} wifi_prov_state_t;

typedef struct {
    wifi_prov_state_t state;                // 当前WiFi连接状态
    uint8_t ip[4];                          // 当前IP地址
} wifi_prov_status_t;

/*

 * WiFi Provisioning Service API
 *
 * 该服务通过BLE或SPI提供WiFi连接功能。它不管理BLE/SPI通道的建立和维护。
 * 该服务在STA模式下工作，使用NVS存储WiFi凭据。
 * 该服务在连接失败时会尝试重新连接，直到达到最大尝试次数。
 * 该服务在连接成功后会调用状态回调函数，传递当前状态和IP地址。
 *
 * 注意：该服务不处理AP模式；附近热点扫描由异步接口返回，不影响 BLE/SPI 通道。
 *
*/
typedef void (*wifi_prov_status_cb_t)(const wifi_prov_status_t *status);

/* 配网扫描只返回 ESP32-S3 实际能看到的热点，限制数量以控制后续 BLE 通知量。 */
#define WIFI_SCAN_RESULT_LIMIT 12U
typedef struct {
    uint8_t count;                             /* 有效热点数，只使用下标 [0, count)。 */
    uint8_t ssid_len[WIFI_SCAN_RESULT_LIMIT]; /* SSID 的字节数，不是字符数；中文名称也按字节分片。 */
    uint8_t ssid[WIFI_SCAN_RESULT_LIMIT][32]; /* 原始 SSID 字节，可能没有结尾的 '\0'。 */
} wifi_scan_result_t;
/* result 只在本次回调执行期间有效；需要异步发送时由调用方复制。失败时 result 为 NULL。 */
typedef void (*wifi_scan_cb_t)(uint8_t request_id, esp_err_t status,
                               const wifi_scan_result_t *result);

/* 
NVS 必须先初始化。此服务只管理 STA，不改变现有 BLE/SPI 通道。
NVS：ESP32 片上 Flash 一小块存储，掉电不丢，用来保存 WiFi 账号密码
STA 模式 = ESP32 作为客户端，去连路由器 WiFi
*/



/*
 * 初始化WiFi STA模块
 * 参数 status_cb：WiFi状态变化回调函数，状态改变自动通知上层，不需要回调可以填NULL
 * 返回值：ESP_OK 初始化成功；其他错误码代表初始化失败
 * 注意：调用此函数前NVS必须先初始化；模块只操作STA，不会修改BLE/SPI外设
 */
esp_err_t wifi_station_init(wifi_prov_status_cb_t status_cb);

/**
 * @brief 按需启动WiFi STA。
 * @return ESP_OK表示启动或重连请求已接受；ESP_ERR_INVALID_STATE表示已连接或已有连接请求进行中。
 */
esp_err_t wifi_station_start_on_demand(void);

/**
 * @brief 按需停止WiFi STA；未启动或已请求停止时重复调用直接返回成功。
 */
esp_err_t wifi_station_stop_on_demand(void);

/*
 * 手动发起WiFi连接请求
 * 参数 ssid：WiFi名称的字节指针；ssid_len：WiFi名称有效长度(1~32)
 * 参数 password：WiFi密码字节指针；password_len：密码长度，开放WiFi填0
 * 返回值：ESP_OK 代表请求提交成功（不代表已经连上WiFi）；ESP_ERR_INVALID_ARG 参数非法
 * 注意：本次手动连接成功后，WiFi账号密码会存入NVS，断电保存
 */
esp_err_t wifi_station_request(const uint8_t *ssid, uint8_t ssid_len,
                              const uint8_t *password, uint8_t password_len);

/*
 * 异步扫描附近热点：立即返回启动结果，扫描完成后在 WiFi 事件任务中调用 callback。
 * request_id 原样回传，供蓝牙侧匹配请求；已保存热点的自动扫描、连接和 WiFi 重启期间返回忙。
 * 启动失败只通过返回值报告，不会再调用 callback，避免上层重复发送失败通知。
 */
esp_err_t wifi_station_scan(uint8_t request_id, wifi_scan_cb_t callback);

/*
 * 获取当前WiFi状态快照
 * 返回wifi_prov_status_t结构体，包含WiFi连接状态和IP地址
 * 适用场景：不使用回调函数，上层主动轮询查询WiFi状态
 */
wifi_prov_status_t wifi_station_get_status(void);                               

/**
 * @brief 判断WiFi是否正在执行不能被休眠打断的动作。
 * @return true 正在扫描、配网、重连或等待扫描结果。
 * @return false WiFi未启动、已连接但空闲，或已停止。
 */
bool wifi_station_is_busy(void);

