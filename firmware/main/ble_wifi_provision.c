#include "ble_wifi_provision.h"

#include <stdlib.h>
#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

// 宏：配网帧头部固定占8字节
#define FRAME_HEADER_LEN 8U
// 宏：每个分片包，最大有效负载12字节（单包最多传12字节WiFi凭证）
#define FRAME_PAYLOAD_LEN 12U
// 宏：凭证最大总长度 = 2字节长度头(ssid长度+密码长度)+SSID最多32字节 +密码最多64字节
#define CREDENTIAL_MAX_LEN (2U + 32U + 64U)
// 宏：计算最多需要多少分片。向上取整：总数据/分片大小。最多(2+32+64)/12 ≈9片
#define MAX_CHUNKS ((CREDENTIAL_MAX_LEN + FRAME_PAYLOAD_LEN - 1U) / FRAME_PAYLOAD_LEN)
/* 扫描结果按默认 BLE MTU(23) 设计：通知有效载荷最多 20 字节，
 * 扣除 WCP1/操作码/请求号/热点序号/分片序号/分片总数共 9 字节，SSID 每片最多 11 字节。
 */
#define SCAN_SSID_CHUNK_LEN 11U

/* WiFi 扫描回调结束后原结果即失效；复制一份交给 BLE 发送任务异步使用。 */
typedef struct {
    uint8_t request_id;
    wifi_scan_result_t result;
} scan_send_context_t;

// 静态常量，协议魔数，固定4字节"WCP1"。所有配网数据包必须以这4个字节开头，用来识别是不是我们自定义配网包
static const uint8_t magic[4] = {'W', 'C', 'P', '1'};
// 静态全局变量：保存BLE发送回调函数指针，用来把状态包发给手机
static ble_wifi_send_cb_t send_to_phone;
// 静态缓冲区：拼接手机分片传过来的WiFi账号密码完整数据
static uint8_t credentials[CREDENTIAL_MAX_LEN];
// 分片序号标记：下一个期待接收的分片编号，从0开始
static uint8_t next_chunk;
// 分片总数：手机告诉ESP32，本次配网一共会发送多少个分片包
static uint8_t chunk_count;
// 已经收到的凭证有效字节长度
static uint8_t credential_len;

/* 扫描结束帧：WCP1 | 0x83 | 请求号 | 结果码 | 已提交发送的完整热点数。
 * 结果码 0=成功、1=当前忙、2=扫描或发送失败；请求号供小程序丢弃上次扫描的迟到回包。
 */
static void send_scan_done(uint8_t request_id, uint8_t result_code, uint8_t count)
{
    if (!send_to_phone) return;
    uint8_t frame[8] = {'W', 'C', 'P', '1', 0x83, request_id, result_code, count};
    send_to_phone(frame, sizeof(frame));
}

/* 扫描结果在独立任务里分片发送，避免在 WiFi 事件回调里连续挤满 BLE Notify 队列。
 * 同一 SSID 可能在 UTF-8 字符中间切开；手机必须按序拼接原始字节后再解码。
 */
static void scan_send_task(void *arg)
{
    scan_send_context_t *context = arg;
    uint8_t sent_count = 0;
    uint8_t result_code = 0;
    for (uint8_t ap = 0; ap < context->result.count; ++ap) {
        uint8_t len = context->result.ssid_len[ap];
        /* 每个热点独立编号，长度按字节而不是汉字个数计算。 */
        uint8_t chunks = (len + SCAN_SSID_CHUNK_LEN - 1U) / SCAN_SSID_CHUNK_LEN;
        for (uint8_t chunk = 0; chunk < chunks; ++chunk) {
            uint8_t offset = chunk * SCAN_SSID_CHUNK_LEN;
            uint8_t payload_len = len - offset;
            if (payload_len > SCAN_SSID_CHUNK_LEN) payload_len = SCAN_SSID_CHUNK_LEN;
            /* 热点分片：WCP1 | 0x82 | 请求号 | 热点序号 | 分片序号 | 总片数 | SSID 原始字节。 */
            uint8_t frame[9 + SCAN_SSID_CHUNK_LEN] = {
                'W', 'C', 'P', '1', 0x82, context->request_id, ap, chunk, chunks
            };
            memcpy(frame + 9, context->result.ssid[ap] + offset, payload_len);
            /* 任一分片未能提交发送，就不能把该热点计入完成帧的数量。 */
            if (!send_to_phone || send_to_phone(frame, 9 + payload_len) != ESP_OK) {
                result_code = 2;
                goto done;
            }
            /* Notify 没有逐包 ACK，稍作间隔以免多个分片瞬间占满协议栈队列。 */
            vTaskDelay(pdMS_TO_TICKS(30));
        }
        sent_count++;
    }
done:
    /* 无论成功还是失败，只在这里释放扫描快照并结束任务。 */
    send_scan_done(context->request_id, result_code, sent_count);
    free(context);
    vTaskDelete(NULL);
}

static void on_scan_complete(uint8_t request_id, esp_err_t status,
                             const wifi_scan_result_t *result)
{
    /* WiFi 事件任务只负责交付结果；分片发送交给低优先级任务，避免阻塞事件循环。 */
    if (status != ESP_OK || !result) {
        send_scan_done(request_id, 2, 0);
        return;
    }
    scan_send_context_t *context = malloc(sizeof(*context));
    if (!context) {
        send_scan_done(request_id, 2, 0);
        return;
    }
    /* 回调参数由 WiFi 层持有，不能直接把指针传给稍后运行的任务。 */
    context->request_id = request_id;
    context->result = *result;
    if (xTaskCreate(scan_send_task, "wifi_scan_ble", 3072, context, 4, NULL) != pdPASS) {
        free(context);
        send_scan_done(request_id, 2, 0);
    }
}


/**
 * 初始化BLE-WiFi配网模块
 * @param send_cb 上层传入的BLE发送回调函数
 */
void ble_wifi_provision_init(ble_wifi_send_cb_t send_cb)
{
    send_to_phone = send_cb;
    ble_wifi_provision_reset();
}
/**
 * 重置配网接收状态
 */
void ble_wifi_provision_reset(void)
{
    next_chunk = 0;
    chunk_count = 0;
    credential_len = 0;
    memset(credentials, 0, sizeof(credentials));
}
/**
 * 上报WiFi连接状态给手机
 * @param status WiFi状态结构体指针
 */
void ble_wifi_provision_report(const wifi_prov_status_t *status)
{
    if (!send_to_phone || !status) {
        return;
    }
    uint8_t frame[10] = {'W', 'C', 'P', '1', 0x81, (uint8_t)status->state,
                         status->ip[0], status->ip[1], status->ip[2], status->ip[3]};
    send_to_phone(frame, sizeof(frame));
}
/**
 * 报告无效的配网数据
 * @param status WiFi状态结构体指针
 */
static void report_invalid(void)
{
    const wifi_prov_status_t status = {.state = WIFI_PROV_INVALID};
    ble_wifi_provision_report(&status);
}
/**
 * 处理BLE收到的数据帧
 * @param data 收到的数据
 * @param len 数据长度
 * @return true 表示這是配网帧，false 表示不是配网帧
 */
bool ble_wifi_provision_consume(const uint8_t *data, uint16_t len)
{
    if (!data || len < sizeof(magic) || memcmp(data, magic, sizeof(magic)) != 0) {
        return false;
    }
    if (len == 5 && data[4] == 0x02) {
        /* 用户点击“连接默认WiFi”或OTA重启恢复时，连接NVS中保存的热点。 */
        (void)wifi_station_start_on_demand();
        wifi_prov_status_t status = wifi_station_get_status();
        ble_wifi_provision_report(&status);
        return true;
    }
    if (len == 6 && data[4] == 0x03) {
        /* 扫描请求只有 WCP1 | 0x03 | 请求号六字节；命令在此消费，不转发到 314。 */
        esp_err_t err = wifi_station_scan(data[5], on_scan_complete);
        if (err != ESP_OK) {
            send_scan_done(data[5], err == ESP_ERR_INVALID_STATE ? 1 : 2, 0);
        }
        return true;
    }
    if (len < FRAME_HEADER_LEN || data[4] != 0x01 || data[7] > FRAME_PAYLOAD_LEN ||
        len != FRAME_HEADER_LEN + data[7] || data[6] == 0 || data[6] > MAX_CHUNKS ||
        data[5] >= data[6]) {
        ble_wifi_provision_reset();
        report_invalid();
        return true;
    }

    if (data[5] == 0) {
        ble_wifi_provision_reset();
        chunk_count = data[6];
    }
    if (data[5] != next_chunk || data[6] != chunk_count ||
        credential_len + data[7] > sizeof(credentials)) {
        ble_wifi_provision_reset();
        report_invalid();
        return true;
    }
    memcpy(credentials + credential_len, data + FRAME_HEADER_LEN, data[7]);
    credential_len += data[7];
    next_chunk++;
    if (next_chunk != chunk_count) {
        return true;
    }

    const uint8_t ssid_len = credential_len >= 2 ? credentials[0] : 0;
    const uint8_t password_len = credential_len >= 2 ? credentials[1] : 0;
    if (credential_len < 2 || ssid_len == 0 || ssid_len > 32 || password_len > 64 ||
        credential_len != (uint8_t)(2 + ssid_len + password_len) ||
        memchr(credentials + 2, 0, ssid_len) ||
        memchr(credentials + 2 + ssid_len, 0, password_len)) {
        report_invalid();
    } else if (wifi_station_request(credentials + 2, ssid_len,
                                    credentials + 2 + ssid_len, password_len) != ESP_OK) {
        report_invalid();
    }
    ble_wifi_provision_reset();
    return true;
}
