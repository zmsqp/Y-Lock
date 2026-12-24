# Y-Lock · Y 字智能定时锁

ESP32-S3 · GC9A01 圆屏 · LVGL 9.5 · 微信小程序

| 星轨 | 潮汐 | 脉冲 |
| --- | --- | --- |
| ![星轨](assets/orbit.gif) | ![潮汐](assets/tide.gif) | ![脉冲](assets/pulse.gif) |

## 烧录与调试

1. 按 [硬件接线](hardware/README.md) 连接。初次调试先拆下舵臂，确认电源和旋转方向。使用至少 4 MB Flash 的 S3，无需 PSRAM。
2. 在 ESP-IDF 5.5.4 终端打开英文路径下的 `firmware`。首次构建由组件管理器按 `dependencies.lock` 拉取 LVGL、乐鑫屏驱动、LVGL Port 和 WebSocket 客户端。Windows 下如 EIM 只使用离线组件库，可在当前终端执行 `Remove-Item Env:IDF_COMPONENT_LOCAL_STORAGE_URL -ErrorAction SilentlyContinue`。
3. 执行以下命令，替换实际串口名。工程已固定目标 esp32s3。

```powershell
cd firmware
$env:PYTHONUTF8 = '1'
idf.py build
idf.py -p COMx flash monitor
```

UART0 使用 115200 波特率，同时输出到 USB Serial/JTAG。关注 `board`、`GC9A01`、`adc`、`key`、`timer`、`ble`、`WIFI_PROV`、`gif` 和 `relay`。按 Ctrl+] 退出监视器。烧录时使用本项目的分区表，勿沿用老 C3 固件的布局。

## 使用

- 启动时不发舵机脉冲。屏幕先显示状态未知，默认循环播放星轨。未接锁舌反馈开关，开闭状态表示最后成功下发的 PWM 指令。
- 按任意键进入菜单。IO41 切换，IO42 确认。开闭锁和定时有二次确认，在确认页按 IO41 取消。菜单闲置 20 秒返回首页。
- 在锁上选择「蓝牙配对」，60 秒内使用微信开发者工具导入 `miniprogram` 后的真机版搜索 Y-Lock-XXXX。按手机系统提示输入圆屏六位码。项目沿用提供的小程序 AppID，使用对应开发者账号或替换成自己的 AppID。蓝牙连接断开后再次连接需要在锁上开启配对。
- 小程序「连接」页可由锁扫描热点或手动输入 2.4 GHz Wi-Fi。联网后自动记录设备 IP。可切换至同网段「局域网」连接。局域网使用微信真机局域网 IP 请求能力，需允许本地网络访问，不能隔离客户端。跨公网见 [中继部署](docs/relay.md)。
- 「定时」支持 1 到 10080 分钟倒计时或下一次指定时刻。指定时刻按手机本地时间折算成秒，存在通信延迟。锁上有 1 分钟至 24 小时的常用档位。一次只执行一个任务，新任务替换旧任务，立即开闭锁会取消定时。断网照常执行，断电或复位清除任务。
- 「动画」中点播放或更换 GIF。请把 GIF 作为文件发到微信聊天再选择。单个文件不超过 256 KiB、96×96 像素和 256 帧。建议使用不透明背景、80 ms 以上帧间隔。动画居中播放，外圈留给状态、倒计时和电压。蓝牙兼容 20 字节载荷，大文件优先用局域网。三个槽位出厂各有一段动画，替换成功后自动播放并保存选择。可用 Python 和 Pillow 运行 `assets/make_gifs.py` 重新生成样例。
- 主界面每 2.5 秒轮询设备状态。蓝牙、局域网和远程共用同一套[控制协议](docs/protocol.md)。
- 低功耗策略和上板注意事项见[低功耗说明](docs/power.md)。

## 测试

在仓库根目录执行，原生测试需要先拉取固件依赖，Windows 使用 MSVC x64 开发者终端。

```sh
npm ci --prefix relay
node --test miniprogram/tests/*.test.js relay/server.test.js
python tests/native.py
```

测试覆盖配网分片、锁控、定时、状态、动画分块与 CRC、LVGL 实际 GIF 解码，以及使用模拟设备的本地 HTTP/WebSocket 中继。真机仍需按 [上板检查](hardware/README.md) 核对。

中文字体为 Noto Sans SC 的 18px 子集，许可见 [OFL](assets/OFL.txt)。小程序内置 js-sha256 1.1.0，许可随源码附带。
