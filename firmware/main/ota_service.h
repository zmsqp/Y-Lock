#pragma once

#include <stddef.h>
#include <stdint.h>
#include <stdbool.h>

#include "esp_err.h"

/*
 * ESP32 自身 APP 升级服务：管理授权、进入 factory、镜像校验及 ota_0 写入。
 * 本层不解析 BLE/WebSocket 协议，也不负责重启；传输入口见 ota_ws 模块。
 * 升级会话由 HTTPD 请求串行驱动，BLE 任务只签发受锁保护的短时令牌。
 */

typedef enum {
    OTA_RESULT_OK = 0,                 // 操作成功
    OTA_RESULT_WIFI,                   // WiFi 未连接或传输中断网
    OTA_RESULT_AUTH,                   // BLE 令牌无效、过期或已使用
    OTA_RESULT_BUSY,                   // 已有升级会话正在进行
    OTA_RESULT_SIZE,                   // 镜像长度不合法或超出目标分区
    OTA_RESULT_STATE,                  // 当前 APP 状态不允许升级
    OTA_RESULT_SESSION,                // 会话号或所属连接不匹配
    OTA_RESULT_OFFSET,                 // 分块长度或连续偏移不合法
    OTA_RESULT_IMAGE,                  // 镜像头、项目或完整镜像校验失败
    OTA_RESULT_FLASH,                  // Flash 开始写入或写入失败
    OTA_RESULT_FACTORY,                // 当前运行 ota_0，必须先切到 factory
} ota_result_t;

typedef struct {
    const char *version;               // 当前运行 APP 的版本号
    const char *project;               // 当前运行 APP 的项目名
    const char *slot;                  // 当前运行分区名：factory 或 ota_0
    int image_state;                   // ESP-IDF esp_ota_img_states_t 的数值
    size_t max_image_size;             // ota_0 容量，单位字节
    bool factory_mode;                 // true：可以接收 BIN；false：需先切换 factory
} ota_device_info_t;

/*
 * 签发本次 OTA 的短时令牌。
 * 参数 token：输出 32 位令牌；调用方应仅响应已连接 BLE 用户的主动请求。
 * 返回值：ESP_OK 表示签发成功；未联网或输出指针无效时返回 ESP_ERR_INVALID_STATE。
 * 注意：令牌有效期 2 分钟，WebSocket BEGIN 成功后一次性消耗。
 */
esp_err_t ota_service_issue_token(uint32_t *token);

/**
 * @brief BLE令牌未成功送达手机时撤销本次签发。
 * @param token 本次尝试发送的令牌；已消费或已被替换时不处理。
 */
void ota_service_cancel_token(uint32_t token);

/* 消耗 BLE 令牌并选择固定 factory 启动；成功后调用者应在应答后重启。 */
ota_result_t ota_service_prepare_factory(uint32_t token);

/*
 * 获取当前运行镜像与可升级空间的快照，供 WebSocket INFO 响应使用。
 * 返回结构中的字符串指向 ESP-IDF 管理的描述符/分区，不由调用方释放。
 */
ota_device_info_t ota_service_info(void);

/*
 * 仅运行 factory 时建立升级会话；此时只检查令牌和分区容量，不擦写 Flash。
 * 参数 token：BLE 签发的令牌；image_size：完整 APP BIN 的字节数。
 * 参数 socket_fd：发起连接的套接字；session_id：输出后续分块使用的会话号。
 * 返回值：OTA_RESULT_OK 表示可开始传输，其他值表示拒绝原因。
 */
ota_result_t ota_service_begin(uint32_t token, size_t image_size, int socket_fd,
                               uint32_t *session_id);

/*
 * 按顺序处理一个完整 BIN 的传输分块；首块需包含镜像头。
 * 参数 offset：该块在传输文件中的起始位置；传输层限制每块最大长度。
 * 参数 next_offset：成功时输出已写入的 BIN 字节数，供客户端下一帧使用。
 * 返回值：OTA_RESULT_OK 表示该块已处理；失败时可能终止当前会话。
 */
ota_result_t ota_service_write(uint32_t session_id, int socket_fd, uint32_t offset,
                               const uint8_t *data, size_t len, uint32_t *next_offset);

/*
 * 收齐完整 BIN 后验证目标槽的镜像，
 * 再将目标槽设为下一次启动分区；本函数不负责重启。
 * 参数 version：至少 32 字节的输出缓冲区；slot：至少 17 字节的输出缓冲区。
 * 返回值：OTA_RESULT_OK 表示 bootloader 已准备切换，重启后还须首启自检确认。
 */
ota_result_t ota_service_finish(uint32_t session_id, int socket_fd,
                                char version[32], char slot[17]);

/* WebSocket 断开时取消该连接所属的未完成会话。 */
void ota_service_abort_socket(int socket_fd);
/* WiFi 服务停止时取消所有未完成写入；调用前应先停止 HTTPD。 */
void ota_service_abort_all(void);

/**
 * @brief 查询OTA是否存在不能被整板休眠打断的操作。
 * @return true 存在有效令牌、升级会话或等待重启状态。
 * @return false OTA完全空闲。
 */
bool ota_service_is_busy(void);
