#pragma once

#include <stdbool.h>

/*
 * ESP32 APP OTA 的 WebSocket 传输入口。
 * 负责监听、解析 JSON/二进制帧和发送应答；镜像与 Flash 状态由 ota_service 管理。
 * 不接管原有 BLE 配网或 SPI 透传。
 */

/*
 * 随 WiFi STA 连接状态启停 WebSocket 服务。
 * 参数 connected：true 表示已有可用 IP，启动监听；false 表示断网，停止监听并中止会话。
 * 调用方：WiFi 状态回调；重复的已连接通知不会重复启动服务。
 */
void ota_ws_on_wifi_connected(bool connected);
