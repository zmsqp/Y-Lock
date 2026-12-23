#ifndef POWER_MANAGER_H
#define POWER_MANAGER_H

#include <stdbool.h>
#include <stdint.h>

#include "esp_err.h"

/**
 * @brief 启动ESP32侧低功耗握手管理。
 * @return ESP_OK 启动成功；其他值表示任务创建失败。
 */
esp_err_t PowerManager_Start(void);

/**
 * @brief 同步BLE连接状态；连接期间取消314关机倒计时。
 * @param connected true表示手机已连接，false表示连接已断开。
 */
void PowerManager_SetBleConnected(bool connected);

/**
 * @brief ESP32复位前立即向314上报复位保护状态。
 * @return ESP_OK 已进入SPI发送队列；其他值表示发送失败。
 */
esp_err_t PowerManager_ReportRestartPending(void);

/**
 * @brief 尝试处理314返回的低功耗查询响应。
 * @param data SPI上行数据
 * @param len SPI上行数据长度
 * @return true 当前帧属于低功耗协议并已处理；false 应继续走原SPI上行路径。
 */
bool PowerManager_HandleSpiFrame(const uint8_t *data, uint16_t len);

#endif /* POWER_MANAGER_H */
