# ESP32 远程升级协议

> 依据 BLE_SPI `main/main.c`、`main/ota_ws.c`、`main/ota_service.c` 和小程序 `middleware/esp32_ota/esp32_ota.js` 的当前实现。

## 1. 升级的对象与通道

升级文件是本工程编译出的**完整 ESP32-C3 APP BIN**。BLE 只获取一次性令牌；BIN 经手机与设备互通的 WiFi、通过 WebSocket 发送给 ESP32，写入 `ota_0`；不通过 SPI 升级 314。

4 MB Flash 中，固定救援 APP `factory` 位于 `0x20000`、大小 `0x1F0000`；目标 `ota_0` 位于 `0x210000`、大小相同。只有运行 factory 时才允许写 `ota_0`。首次部署这套分区表和 factory 需串口烧录，旧分区布局不能靠此 OTA 迁移。

## 2. 固件文件本身

BIN 使用 ESP-IDF 原生格式：镜像头（首字节 `0xE9`）→ 段头与 APP 描述符（项目名、版本）→ 程序数据段 → IDF 校验尾部。**本协议不在 BIN 外另加包头或包尾**；客户端必须按原始文件长度发送全部字节。IDF 尾部含校验和，SHA-256/签名是否存在取决于镜像配置（见 [ESP-IDF 镜像格式](https://docs.espressif.com/projects/esp-idf/en/stable/esp32c3/api-reference/system/app_image_format.html)）。

小程序只预检 `0xE9`；ESP32 在收到第一块时核对 ESP32-C3 芯片 ID、描述符和项目名，收到全部字节后由 `esp_ota_end()` 验证完整镜像。版本用于显示，不限制同版本重装或降级。文件大小不得超过 `ota_0` 的 `0x1F0000` 字节。

## 3. 先经 BLE 取得授权令牌

小程序向 BLE 写特征发送 5 字节 `45 4F 54 41 01`（ASCII `EOTA` + `01`）。ESP32 已连 WiFi 时通过通知特征回复 9 字节：`45 4F 54 41 81 TT TT TT TT`，末 4 字节为**小端** `uint32 token`；无法签发则第 5 字节为 `FF`，末 4 字节为零。服务 UUID：`55535343-FE7D-4AE5-8FA9-9FAFD205E455`；写特征：`49535343-1E4D-4BD9-BA61-23C647249616`；通知特征：`49535343-8841-43F4-A8D4-ECBE34729BB3`。

令牌有效 **2 分钟、使用一次**。`PREPARE` 和 `BEGIN` 各消耗一个令牌；若先切换 factory，重启并重连 BLE 后必须再取一次。

## 4. WebSocket 收发协议

设备获得 WiFi IP 后开放 `ws://<ESP32_IP>:8080/ota/v1`。控制消息用 JSON **文本帧**；固件块用**二进制帧**。下面的数字仅为示例，实际要填写 BLE 返回的 token、`READY` 返回的 session 和 BIN 的真实大小。

| 顺序 | 客户端发送 | 设备回复与下一步 |
| --- | --- | --- |
| ① 查询 | `{"op":"INFO"}` | `{"op":"INFO","proto":1,"type":"ESP32_APP","version":"...","project":"...","slot":"ota_0","mode":"APP","state":2,"maxSize":2031616,"maxChunk":8192}`。看 `mode` 决定是否先切 factory。 |
| ② 切 factory（仅 `mode=APP`） | `{"op":"PREPARE","proto":1,"token":123}` | `{"op":"FACTORY_READY","reboot":true}`；约 800 ms 后重启。BLE/WebSocket 会断开，重连、重新查 IP 和取 token。 |
| ③ 建会话（`mode=FACTORY`） | `{"op":"BEGIN","proto":1,"type":"ESP32_APP","token":456,"size":1000000}` | `{"op":"READY","session":789,"offset":0,"maxChunk":8192}`；此时尚未擦写。 |
| ④ 发 BIN 块 | 二进制帧，格式见下文 | `{"op":"ACK","offset":8192}`；`offset` 表示**下一块起点**，该 ACK 对应的块已写入。 |
| ⑤ 完成 | 所有块获 ACK 后发 `{"op":"END","session":789}` | `{"op":"COMPLETE","version":"...","slot":"ota_0"}`；镜像校验通过并选定下次启动槽，约 800 ms 后重启。 |

`INFO.version/project` 是当前运行 APP 的版本/项目名，`slot/mode` 表示当前分区/是否可接收固件，`state` 是 OTA 状态，`maxSize/maxChunk` 是目标分区容量/单块上限。`mode=APP` 要先执行②；`mode=FACTORY` 可直接取 BLE 令牌并执行③。`BEGIN.size` 是完整 BIN 文件的字节数；`READY.session` 是本次连接的会话号，后续每个数据块和 `END` 都必须使用它。

二进制帧：`[0～3] session:u32小端 | [4～7] offset:u32小端 | [8起] BIN原始数据（1～8192字节）`。前 8 字节是**传输头**，不属于 BIN；没有自定义帧尾。首块应包含完整镜像头和 APP 描述符；每块 offset 必须紧接上一块的末尾。客户端先等首块 ACK，后续最多允许 4 块已发送未确认；每个 ACK 的 offset 都要与对应块的结束位置一致。

错误统一为 `{"op":"ERROR","code":"..."}`：`AUTH`=令牌无效/过期，`FACTORY`=需先切 factory，`SIZE`=文件大小不合规或未收齐，`OFFSET`=块偏移/长度错误，`IMAGE`=镜像预检或校验失败，`FLASH`=写入/选槽失败；另有 `WIFI/BUSY/STATE/SESSION`。连接断开会取消未完成会话，**不支持跨连接续传**，须重新取令牌并从文件开头传。未完成的 `ota_0` 不会被选为启动槽，设备仍可从 factory 再次升级。

## 5. 重启后怎样确认成功

`COMPLETE` 只说明准备切换启动槽，不是最终成功。新 APP 首启在 15 秒内检查 BLE 服务，正常则标记 `VALID`，失败则回退 factory。小程序重连 BLE/WiFi 再发 `INFO`，同时确认**目标 `version`、`slot=ota_0`、`state=2 (VALID)`**才报成功；即使 `COMPLETE` 回包在重启时丢失，也以重新查询的状态为准（见 [ESP-IDF OTA 指南](https://docs.espressif.com/projects/esp-idf/en/stable/esp32c3/api-reference/system/ota.html)）。

当前 `ws://` 为明文，短时令牌只做流程授权，不等于设备身份认证。构建和网络环境注意事项见 [ESP32_OTA.md](ESP32_OTA.md)。
