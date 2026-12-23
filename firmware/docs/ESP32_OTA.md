# ESP32-C3 固定 factory + 单 APP 升级

本方案只远程升级 ESP32 自身 APP，不改动 314、动画或单画布传输。4 MB Flash 中，`factory` 位于 `0x20000`、`ota_0` 位于 `0x210000`，各为 `0x1F0000` 字节；NVS 与 `otadata` 仍位于 `0x9000`、`0xF000`。`factory` 是完整的出厂救援 APP，必须保留 BLE 配网、WiFi 和 WebSocket OTA 能力，不是 Bootloader。

## Bootloader、factory 与 ota_0 的关系

它们在**同一个 ESP-IDF 工程中构建，但不是同一个 BIN**。芯片上电先运行芯片内置 ROM，再运行 ESP-IDF 自动编译的二级 Bootloader（`build/bootloader/bootloader.bin`，地址 `0x0`）。Bootloader 读取 `0x8000` 的分区表和 `0xF000` 的 `otadata`，决定从 `factory` 还是 `ota_0` 加载 APP。Bootloader 只负责选镜像、校验和启动/回滚，**不接收小程序文件，也不执行固件写入**。

`factory` 和 `ota_0` 跑的是本工程 `main/` 的 APP 代码，均含 BLE、WiFi、WebSocket 与 OTA 服务；区别是烧录位置和承担的角色，不是两套独立源码。首次串口烧录时，`build/Bluedroid_Connection.bin` 被写到 `0x20000`，成为固定的 factory。以后同一工程另外编译出的 `Bluedroid_Connection.bin` 作为升级文件上传，由运行中的 factory 写入 `0x210000` 的 `ota_0`。文件名里的 `ota_0` 只是保存产物时给它起的名字，不影响 BIN 内容；真正的目标地址由分区表和 OTA 代码决定。

正常升级的启动顺序是：`ota_0` 运行 → 小程序发 `PREPARE` → APP 调用 `esp_ota_set_boot_partition(factory)` 并重启 → Bootloader 启动 factory → factory 校验、写入 `ota_0`，调用 `esp_ota_set_boot_partition(ota_0)` 并重启 → Bootloader 启动新 APP → APP 首启自检后标记 `VALID`。`otadata` 保存下次启动选择；断电重启也按该选择执行。代码入口分别见 `main/ota_ws.c`（协议/重启）、`main/ota_service.c`（选槽、校验和写入）、`main/main.c`（启动日志与首启确认）。

## 首次部署

这是分区布局变更，**不能靠现有 OTA 包远程迁移**。首次需用串口写入新 Bootloader、分区表、初始 `otadata` 与固定的 `factory` BIN，并核对串口 `BOOT [FACTORY] ... slot=factory address=0x020000`。先备份 NVS；不要整片擦除 Flash。当前 `idf.py flash` / VS Code 普通烧录会把构建的 APP 写到 `factory`，因此只能用于首次建立或明确重置出厂镜像。此后日常更新只构建新 BIN，由小程序上传到 `ota_0`，不要再点击普通 Flash。

允许同版本重装/降级的策略必须由 **factory 内的升级服务**执行。若设备仍烧着旧版 factory，仅远程更新 `ota_0` 不会改变旧策略；需先串口重烧新版 factory。

## 日后生成新的 APP 升级包

先改好目标版本的代码，在 VS Code 的 **ESP-IDF 终端**进入本工程目录。以生成 `1.0.3` 升级包为例，运行：

```powershell
idf.py -B "$env:TEMP\esp32_ota_v1_0_3" -D "PROJECT_VER=1.0.3" reconfigure build
if ($LASTEXITCODE -ne 0) { throw '编译失败，不能使用旧 BIN' }
Copy-Item "$env:TEMP\esp32_ota_v1_0_3\Bluedroid_Connection.bin" "$env:USERPROFILE\Desktop\ota_0_v1.0.3.bin" -ErrorAction Stop
```

构建输出要显示 `App "Bluedroid_Connection" version: 1.0.3`。独立构建目录仍共用工程的 `sdkconfig`，生成前确认目标为 ESP32-C3、Flash 为 4 MB、分区表为 `partitions_ota.csv`；若以后启用 `CONFIG_APP_PROJECT_VER_FROM_CONFIG`，配置中的版本号会覆盖命令里的 `PROJECT_VER`，应以构建输出为准。

将桌面的 `ota_0_v1.0.3.bin` 发到微信文件传输助手，在小程序中选择它升级。下次改版本时，同时替换命令里的版本号和构建目录名。**只 Build，不点 Flash**；Flash 会把 APP 写到固定 factory。`PROJECT_VER` 只设置版本标签，不会代替你修改代码。

## 升级流程

1. 小程序手动选择完整 ESP32-C3 APP `.bin`。允许同版本重装或降级，但必须确认与 314 的通信协议兼容。手机和设备须接入同一可互访 WiFi。
2. 若正在运行 `ota_0`，小程序先经 BLE 取令牌，WebSocket 发 `PREPARE`。ESP32 校验固定 `factory`，设置它为下次启动目标，回包后重启。**此时 BLE/WebSocket 会断开**；小程序重连原设备、重新查询 IP 并重新取令牌。
3. 运行中的 `factory` 接收完整 BIN，预检芯片和项目，**不比较新旧版本大小**，再顺序写入 `ota_0` 并校验。成功后设置 `ota_0` 为下次启动目标，再重启；中途断电或传输失败则仍留在 `factory`。
4. 新 APP 首启自检通过后标为 `VALID`；自检失败则回退到 `factory`，允许修复后重传同版本。小程序重新查询到目标版本、`slot=ota_0` 且 `state=VALID` 才显示升级成功。第二次重启也会短暂断开 BLE。

串口关键日志：`FACTORY_BOOT_SELECTED` → `REBOOTING_TO_FACTORY` → `BOOT [FACTORY]` → `TRANSFER_BEGIN target=ota_0` → `IMAGE_VERIFIED` → `REBOOTING_TO_NEW_APP` → `BOOT [APP]` → `FIRST_BOOT_CONFIRMED ... state=VALID`。

## 手机热点下的小程序局域网拦截（2026-10-21）

已复现：小米手机同时连接室内 WiFi、开启自身热点并运行微信小程序。手机 WiFi 本机 IP 为 `192.168.31.90`；热点给 ESP32 分配 `192.168.23.24/24`，网关为 `192.168.23.115`。ESP32 串口打印 `WebSocket OTA listening on port 8080`；同一手机的系统浏览器访问 `http://192.168.23.24:8080/` 得到服务器的 404 文本 `Nothing matches the given URI`，证明手机到 ESP32 的路由和端口可达。当时小程序的 `wx.request` HTTP 探测、`wx.connectSocket` OTA/软件复位都报 `fail:url not in domain list`，请求被微信拦在建立连接之前；排障用的 HTTP 探测界面现已移除。

`192.168.23.24` **并非被固定封禁的地址**；它是热点 DHCP 本次分配的客户端地址。结合本机 IP 与报错，推测微信按手机当前 WiFi 接口判断局域网范围，没有把手机自己创建的另一热点网段视为可直连局域网；微信内部的具体判定逻辑尚未证实。以前曾成功升级，但缺少当时的本机 IP、ESP32 IP、网络拓扑及微信调试状态日志，不能断言是 DHCP 恰好分到了“可访问的 IP”。

给 ESP32 手工指定 `192.168.31.x` **不能修复**：它仍实际关联在 `192.168.23.x` 热点上，地址跨越热点子网，可能连正常路由都失去。手机热点的子网由手机系统管理，也不应通过强行改 DHCP 网段来规避小程序校验。已确认 HTTP 和 WebSocket 均被拦，所以单纯把 WebSocket OTA 改成 HTTP 也无效。现有可靠测试条件是手机与 ESP32 同连一个可互访 WiFi；“手机自己开热点供 ESP32 连接”暂不作为量产保证路径。后续若做 ESP32 临时 SoftAP 或 BLE 升级，必须先在 Android/iOS 真机、合法域名校验开启时分别验证，再整合进升级流程。关闭域名校验只能用于开发调试。

## 边界

`factory` 必须在出厂时验证其升级能力，此后不得被远程覆盖。当前首启自检只检查 BLE 服务就绪，**尚未验证与 314 的协议兼容性**，故“314 与 ESP32 一起回到相容版本”还需要 314 侧的救援协议和联合回退设计。BLE 短时令牌也不是量产级签名/加密鉴权。
