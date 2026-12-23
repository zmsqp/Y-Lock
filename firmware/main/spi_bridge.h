/**
 ******************************************************************************
 * @file        spi_bridge.h
 * @brief       BLE 下行 SPI2(FSPI) 硬件透传模块接口
 *
 * @details     对外提供 SPI 初始化与发送接口，供 main.c 在 BLE 下行回调中调用。
 *              同步 S32K OTA 事务覆盖 3092 字节载荷；普通 BLE 透传上限为 500 字节。
 *
 * @company    洛阳大工领域科技发展有限公司
 * @author      zm
 * @version     V1.0.0.a
 * @date        2026-05-26
 *
 * @copyright   Copyright (c) 2026洛阳大工领域科技发展有限公司. All rights reserved.
 *
 * @note        IO6=CLK  IO7=MOSI  IO2=MISO  IO10=CS
 ******************************************************************************
 */
#ifndef SPI_BRIDGE_H
#define SPI_BRIDGE_H

#include <stddef.h>
#include <stdbool.h>
#include <stdint.h>

#include "esp_err.h"

#define SPI_BRIDGE_PAYLOAD_MAX  (3092U)
#define SPI_BRIDGE_RX_MAX_BYTES (256U)
#define SPI_BRIDGE_ACK_BYTES    (20U)

typedef enum {
    SPI_BRIDGE_ACK_NONE = 0,
    SPI_BRIDGE_ACK_CVAS,
    SPI_BRIDGE_ACK_SOTA,
} spi_bridge_ack_type_t;

typedef esp_err_t (*spi_bridge_rx_cb_t)(const uint8_t *data, uint16_t len);

esp_err_t spi_bridge_init(void);
esp_err_t spi_bridge_send(const uint8_t *data, size_t len);

/**
 * @brief 异步发送请求，并按调用方给出的响应头复用现有20字节低速回读时序。
 * @param data 待发送数据
 * @param len 待发送数据长度
 * @param response_cmd 预期应答第1字节
 * @param response_slot 预期应答第2字节
 */
esp_err_t spi_bridge_send_with_response(const uint8_t *data, size_t len,
                                        uint8_t response_cmd,
                                        uint8_t response_slot);

esp_err_t spi_bridge_register_rx_callback(spi_bridge_rx_cb_t cb);
esp_err_t spi_bridge_claim(int32_t owner_id);
void spi_bridge_release(int32_t owner_id);
esp_err_t spi_bridge_exchange(int32_t owner_id, const uint8_t *data, size_t len,
                              spi_bridge_ack_type_t ack_type, uint8_t *ack,
                              uint32_t timeout_ms);

/**
 * @brief 查询发送队列中是否还有尚未处理的数据。
 * @return true 存在待发数据；false 队列为空或模块尚未初始化。
 */
bool spi_bridge_has_pending_tx(void);

/**
 * @brief 启动阶段执行一次SPI请求/响应交换
 *
 * @details 先发送request，再以低速SPI产生时钟并轮询从机响应。函数只判断
 *          是否收到非全零数据，不解析命令字、响应签名或业务字段；具体协议
 *          由调用层负责。该接口应在BLE业务数据进入发送队列前使用。
 *
 * @param request      请求数据缓冲区
 * @param request_len  请求长度，不能超过SPI_BRIDGE_PAYLOAD_MAX
 * @param response     响应数据输出缓冲区
 * @param response_len 期望回读长度，不能超过SPI_BRIDGE_RX_MAX_BYTES
 * @return ESP_OK 收到非空响应
 * @return ESP_ERR_TIMEOUT 轮询期间未收到非空响应
 * @return ESP_ERR_INVALID_STATE SPI桥接模块尚未初始化
 * @return ESP_ERR_INVALID_ARG 参数为空、长度为零或超过桥接缓冲区上限
 * @return 其他值 SPI底层收发错误
 */
esp_err_t spi_bridge_request_response(const uint8_t *request, size_t request_len,
                                      uint8_t *response, size_t response_len);

#endif /* SPI_BRIDGE_H */
