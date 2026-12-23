#pragma once

#include <stdbool.h>                                                            // 布尔类型定义
#include <stdint.h>                                                             // 标准整数类型定义   
#include "esp_err.h"                                                            // ESP-IDF 错误码定义
#include "wifi_station.h"                                                         

/*
函数指针类型定义：BLE发送回调
参数 data：待发给手机的二进制数据；len：数据字节长度
返回esp_err_t：发送成功返回ESP_OK，失败返回对应错误码
作用：本配网模块不直接操作BLE硬件，把发送数据的能力交给上层BLE代码，解耦
*/
typedef esp_err_t (*ble_wifi_send_cb_t)(const uint8_t *data, uint16_t len);

/*
初始化BLE-WiFi配网模块
参数 send_cb：上层传入BLE发送回调函数，用来向手机回传状态包
调用后自动重置分片接收缓冲区
*/
void ble_wifi_provision_init(ble_wifi_send_cb_t send_cb);

/*
重置配网接收状态：清空分片缓存、分片计数，准备接收新一轮配网数据
收到非法数据包、配网结束时都会调用这个函数复位
*/
void ble_wifi_provision_reset(void);

/*
处理BLE收到的数据帧，解析手机下发的配网指令
返回true：识别为配网协议帧（合法/非法配网包都算），上层不能转发给SPI
返回false：不是本配网协议的数据，上层可以继续转发SPI
*/
bool ble_wifi_provision_consume(const uint8_t *data, uint16_t len);
/*
上报WiFi连接状态给手机：把wifi_prov_status_t状态打包成BLE帧，调用send_cb发给手机
参数 status：WiFi状态结构体指针（状态+IP）
*/
void ble_wifi_provision_report(const wifi_prov_status_t *status);


