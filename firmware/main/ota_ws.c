#include "ota_ws.h"

#include <stdlib.h>
#include <stdio.h>
#include <stdbool.h>
#include <string.h>
#include <unistd.h>

#include "cJSON.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "ota_service.h"
#include "power_manager.h"
#include "spi_bridge.h"

/* WebSocket 层只处理协议和连接生命周期，Flash 操作统一交给 ota_service。 */
#define OTA_WS_PORT 8080                       // STA 联网后监听的本地端口
#define OTA_TEXT_MAX 256U                      // JSON 控制帧的最大字节数
#define OTA_CHUNK_MAX 8192U                    // WebSocket 固件帧的数据上限
#define OTA_FRAME_MAX (OTA_CHUNK_MAX + 8U)     // 二进制头 8 字节 + 固件数据
#define S32K_OTA_LEGACY_FRAME_BYTES 250U
#define S32K_OTA_FRAME_BYTES 3092U
#define S32K_OTA_ACK_TIMEOUT_MS 6000U

static const char *TAG = "OTA_WS";
static httpd_handle_t server;                  // WiFi 断开时停止的唯一 HTTPD 实例
static char factory_reboot_marker;

/* 固件帧前 8 字节中的会话号和偏移均使用小端 uint32。 */
static uint32_t read_u32_le(const uint8_t *bytes)
{
    return (uint32_t)bytes[0] | ((uint32_t)bytes[1] << 8) |
           ((uint32_t)bytes[2] << 16) | ((uint32_t)bytes[3] << 24);
}

/* 统一将 JSON 控制应答封装为 WebSocket 文本帧。 */
static esp_err_t send_text(httpd_req_t *req, const char *text)
{
    httpd_ws_frame_t frame = {
        .type = HTTPD_WS_TYPE_TEXT,
        .payload = (uint8_t *)text,
        .len = strlen(text),
    };
    return httpd_ws_send_frame(req, &frame);
}

/* 错误码是 WebSocket 协议文本，不由 Flash/升级服务决定。 */
static const char *result_name(ota_result_t result)
{
    static const char *const names[] = {
        "OK", "WIFI", "AUTH", "BUSY", "SIZE", "STATE", "SESSION",
        "OFFSET", "IMAGE", "FLASH", "FACTORY"
    };
    return (unsigned)result < sizeof(names) / sizeof(names[0]) ? names[result] : "UNKNOWN";
}

/* 将 ota_service 的失败结果转换成 {"op":"ERROR","code":"..."}。 */
static esp_err_t send_error(httpd_req_t *req, ota_result_t result)
{
    char reply[96];
    snprintf(reply, sizeof(reply), "{\"op\":\"ERROR\",\"code\":\"%s\"}",
             result_name(result));
    return send_text(req, reply);
}

/* 从 JSON 中读取精确的非负 uint32，拒绝小数、越界值和错误类型。 */
static bool json_u32(const cJSON *json, const char *name, uint32_t *value)
{
    const cJSON *item = cJSON_GetObjectItemCaseSensitive(json, name);
    if (!cJSON_IsNumber(item) || item->valuedouble < 0 ||
        item->valuedouble > UINT32_MAX ||
        (double)(uint32_t)item->valuedouble != item->valuedouble) return false;
    *value = (uint32_t)item->valuedouble;
    return true;
}

/* COMPLETE 回包留出发送时间后重启，由 bootloader 选择新 APP。 */
static void reboot_after_reply(void *arg)
{
    /* 复位前立即让314锁存复位保护状态，避免无CAN时在重连过程中断电。 */
    if (PowerManager_ReportRestartPending() != ESP_OK) {
        ESP_LOGW(TAG, "restart protection report failed");
    }
    vTaskDelay(pdMS_TO_TICKS(800));
    ESP_LOGI("OTA_TEST", "%s", arg == &factory_reboot_marker
             ? "REBOOTING_TO_FACTORY" : "REBOOTING_TO_NEW_APP");
    esp_restart();
}

/*
 * 文本控制帧：INFO 查询；PREPARE 切 factory；BEGIN/END 传输。
 * 这里只负责协议字段与回包，不直接擦写 Flash；会话检查由 ota_service 执行。
 */
static esp_err_t handle_text(httpd_req_t *req, char *payload)
{
    cJSON *json = cJSON_Parse(payload);
    if (!json) return send_error(req, OTA_RESULT_IMAGE);
    const cJSON *op_item = cJSON_GetObjectItemCaseSensitive(json, "op");
    const char *op = cJSON_IsString(op_item) ? op_item->valuestring : NULL;
    int fd = httpd_req_to_sockfd(req);
    char reply[256];
    ota_result_t result = OTA_RESULT_STATE;
    bool reboot_factory = false;

    if (op && strcmp(op, "INFO") == 0) {
        /* mode 告知客户端是否需要先进入 factory；旧客户端可忽略新增字段。 */
        ota_device_info_t info = ota_service_info();
        snprintf(reply, sizeof(reply),
                 "{\"op\":\"INFO\",\"proto\":1,\"type\":\"ESP32_APP\","
                 "\"version\":\"%s\",\"project\":\"%s\","
                 "\"slot\":\"%s\",\"mode\":\"%s\",\"state\":%d,"
                 "\"maxSize\":%u,\"maxChunk\":%u}",
                 info.version, info.project, info.slot,
                 info.factory_mode ? "FACTORY" : "APP", info.image_state,
                 (unsigned)info.max_image_size, OTA_CHUNK_MAX);
        result = OTA_RESULT_OK;
    } else if (op && strcmp(op, "PREPARE") == 0) {
        uint32_t token, proto;
        if (json_u32(json, "proto", &proto) && proto == 1 &&
            json_u32(json, "token", &token)) {
            result = ota_service_prepare_factory(token);
            if (result == OTA_RESULT_OK) {
                reboot_factory = true;
                snprintf(reply, sizeof(reply),
                         "{\"op\":\"FACTORY_READY\",\"reboot\":true}");
            }
        } else {
            result = OTA_RESULT_IMAGE;
        }
    } else if (op && strcmp(op, "BEGIN") == 0) {
        /* 只接受完整 ESP32 APP BIN，其他 type 在建立写入会话前拒绝。 */
        uint32_t token, size, id, proto;
        const cJSON *type = cJSON_GetObjectItemCaseSensitive(json, "type");
        bool supported_type = cJSON_IsString(type) &&
            strcmp(type->valuestring, "ESP32_APP") == 0;
        if (json_u32(json, "proto", &proto) && proto == 1 && supported_type &&
            json_u32(json, "token", &token) && json_u32(json, "size", &size)) {
            result = ota_service_begin(token, size, fd, &id);
            if (result == OTA_RESULT_OK) {
                snprintf(reply, sizeof(reply),
                         "{\"op\":\"READY\",\"session\":%u,\"offset\":0,\"maxChunk\":%u}",
                         (unsigned)id, OTA_CHUNK_MAX);
            }
        } else {
            result = OTA_RESULT_IMAGE;
        }
    } else if (op && strcmp(op, "END") == 0) {
        uint32_t id;
        if (json_u32(json, "session", &id)) {
            char version[32], slot[17];
            result = ota_service_finish(id, fd, version, slot);
            if (result == OTA_RESULT_OK) {
                snprintf(reply, sizeof(reply),
                         "{\"op\":\"COMPLETE\",\"version\":\"%s\",\"slot\":\"%s\"}",
                         version, slot);
            }
        } else {
            result = OTA_RESULT_SESSION;
        }
    }
    const bool reboot = result == OTA_RESULT_OK &&
        (reboot_factory || (op && strcmp(op, "END") == 0));
    cJSON_Delete(json);
    if (result != OTA_RESULT_OK) return send_error(req, result);
    esp_err_t err = send_text(req, reply);
    if (reboot) {
        /* 启动选择已写入 otadata；即使回包丢失也需重启，客户端重连后查询实际版本。 */
        void *reboot_target = reboot_factory ? &factory_reboot_marker : NULL;
        if (xTaskCreate(reboot_after_reply, "ota_reboot", 2048, reboot_target, 5, NULL) != pdPASS) {
            ESP_LOGE(TAG, "reboot task creation failed");
            esp_restart();
        }
    }
    return err;
}

/*
 * 二进制帧格式：[session:uint32 小端][offset:uint32 小端][1～8192 字节数据]。
 * 数据只能是完整 BIN；offset 是该 BIN 的连续偏移。
 * ota_service 写入本块后才应答 ACK。
 */
static esp_err_t handle_binary(httpd_req_t *req, const uint8_t *payload, size_t len)
{
    if (len <= 8) return send_error(req, OTA_RESULT_SIZE);
    uint32_t id = read_u32_le(payload);
    uint32_t offset = read_u32_le(payload + 4);
    uint32_t next_offset = 0;
    ota_result_t result = ota_service_write(id, httpd_req_to_sockfd(req), offset,
                                            payload + 8, len - 8, &next_offset);
    if (result != OTA_RESULT_OK) return send_error(req, result);
    char reply[64];
    snprintf(reply, sizeof(reply), "{\"op\":\"ACK\",\"offset\":%u}",
             (unsigned)next_offset);
    return send_text(req, reply);
}

/*
 * ESP-IDF 的初始 GET 用于 WebSocket 握手；后续帧按类型分别交给文本/二进制处理器。
 * 帧超限、分片或接收失败时关闭连接，由 close 回调清理未完成会话。
 */
static esp_err_t ota_ws_handler(httpd_req_t *req)
{
    if (req->method == HTTP_GET) return ESP_OK;
    httpd_ws_frame_t frame = {0};
    esp_err_t err = httpd_ws_recv_frame(req, &frame, 0);
    if (err != ESP_OK) return err;
    // 超长/分片帧不继续解析，关闭连接并由 close 回调清理半包会话。
    if (frame.len == 0 || frame.len > OTA_FRAME_MAX || !frame.final ||
        (frame.type == HTTPD_WS_TYPE_TEXT && frame.len > OTA_TEXT_MAX)) return ESP_FAIL;
    uint8_t *payload = malloc(frame.len + 1);
    if (!payload) return ESP_ERR_NO_MEM;
    frame.payload = payload;
    err = httpd_ws_recv_frame(req, &frame, frame.len);
    if (err == ESP_OK) {
        payload[frame.len] = 0;
        if (frame.type == HTTPD_WS_TYPE_TEXT) {
            err = handle_text(req, (char *)payload);
        } else if (frame.type == HTTPD_WS_TYPE_BINARY) {
            err = handle_binary(req, payload, frame.len);
        } else {
            err = send_error(req, OTA_RESULT_STATE);
        }
    }
    free(payload);
    return err;
}

/*
 * 314升级路径只做物理透传：APP/Factory进入BOOT前保留250字节兼容帧，
 * BOOT内的升级帧使用3092字节。ESP32不解析SOTA业务字段，收到20字节ACK后原样回传。
 */
static esp_err_t s32k_ota_ws_handler(httpd_req_t *req)
{
    int fd = httpd_req_to_sockfd(req);
    if (req->method == HTTP_GET) {
        return spi_bridge_claim(fd);
    }

    httpd_ws_frame_t frame = {0};
    esp_err_t err = httpd_ws_recv_frame(req, &frame, 0);
    if ((err != ESP_OK) || !frame.final ||
        (frame.type != HTTPD_WS_TYPE_BINARY) ||
        ((frame.len != S32K_OTA_LEGACY_FRAME_BYTES) &&
         (frame.len != S32K_OTA_FRAME_BYTES))) {
        return ESP_FAIL;
    }

    uint8_t payload[S32K_OTA_FRAME_BYTES];
    uint8_t ack[SPI_BRIDGE_ACK_BYTES];
    frame.payload = payload;
    err = httpd_ws_recv_frame(req, &frame, sizeof(payload));
    if (err != ESP_OK) {
        return err;
    }

    err = spi_bridge_exchange(fd, payload, frame.len, SPI_BRIDGE_ACK_SOTA,
                              ack, S32K_OTA_ACK_TIMEOUT_MS);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "S32K OTA SPI exchange failed: %s", esp_err_to_name(err));
        /*
         * 314 resets between APP and BOOT. A frame sent in that window has no
         * reply, but this is not a WebSocket failure. Keep the OTA connection
         * alive so the mini program can issue its next STATUS retry.
         */
        if (err == ESP_ERR_TIMEOUT) {
            return ESP_OK;
        }
        return err;
    }

    httpd_ws_frame_t reply = {
        .type = HTTPD_WS_TYPE_BINARY,
        .payload = ack,
        .len = sizeof(ack),
    };
    return httpd_ws_send_frame(req, &reply);
}

/* 连接断开时只清理会话资源；WiFi生命周期由power_manager统一管理。 */
static void ota_socket_closed(httpd_handle_t handle, int socket_fd)
{
    (void)handle;
    ota_service_abort_socket(socket_fd);
    spi_bridge_release(socket_fd);
    close(socket_fd);
}

/* WiFi 获得 IP 后启动监听；断网时先停 HTTPD，再放弃未完成的固件写入。 */
void ota_ws_on_wifi_connected(bool connected)
{
    if (!connected) {
        if (server) {
            httpd_stop(server);
            server = NULL;
        }
        ota_service_abort_all();
        spi_bridge_release(-1);
        return;
    }
    if (server) return;
    httpd_config_t config = HTTPD_DEFAULT_CONFIG();
    config.server_port = OTA_WS_PORT;
    config.stack_size = 10240;
    config.recv_wait_timeout = 10;
    config.close_fn = ota_socket_closed;
    const httpd_uri_t esp_uri = {
        .uri = "/ota/v1",
        .method = HTTP_GET,
        .handler = ota_ws_handler,
        .is_websocket = true,
    };
    const httpd_uri_t s32k_uri = {
        .uri = "/s32k314/ota/v1",
        .method = HTTP_GET,
        .handler = s32k_ota_ws_handler,
        .is_websocket = true,
    };
    esp_err_t err = httpd_start(&server, &config);
    if (err == ESP_OK) err = httpd_register_uri_handler(server, &esp_uri);
    if (err == ESP_OK) err = httpd_register_uri_handler(server, &s32k_uri);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "WebSocket server start failed: %s", esp_err_to_name(err));
        if (server) httpd_stop(server);
        server = NULL;
    } else {
        ESP_LOGI(TAG, "WebSocket OTA listening on port %d: /ota/v1, /s32k314/ota/v1",
                 OTA_WS_PORT);
    }
}
