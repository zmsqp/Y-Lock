# ESP32-C3 WiFi 配网（WCP1）

配网复用现有 NUS 写入/通知特征，不改变默认 BLE→SPI 透传。只有以 ASCII `WCP1` 开头的帧由 ESP32 本地处理；其他帧继续转发给 314。

| 方向 | 格式 | 说明 |
| --- | --- | --- |
| 手机→ESP32 | `WCP1 02` | 查询当前 WiFi 状态 |
| 手机→ESP32 | `WCP1 01 seq total size payload` | 配网分片；`seq` 从 0 开始，每片 `payload` 最多 12 字节，整帧不超过 20 字节 |
| ESP32→手机 | `WCP1 81 state ip0 ip1 ip2 ip3` | 状态通知；`state` 为 0 未连接、1 连接中、2 已连接、3 连接失败、4 参数错误 |

分片按顺序拼接后，内容为 `ssid_len password_len ssid_utf8 password_utf8`。SSID 最多 32 字节，密码为空或 8–64 字节。ESP32 收到新配网请求后优先连接新热点；只有获取 IP 后才把凭据保存到 NVS。下次上电先按已保存的 SSID 扫描，未发现则不发起连接。

本阶段只实现配网，不包含固件上传或 OTA。当前 NUS 特征尚未要求配对/加密，WiFi 密码会通过 BLE 明文传输；正式产品发布前必须补充设备所有权验证及 BLE 安全策略。
