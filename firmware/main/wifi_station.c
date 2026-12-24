#include "wifi_station.h"

#include <stdbool.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

#include "esp_event.h"                                 //ESP 事件循环
#include "esp_log.h"                                   //ESP32日志系统
#include "esp_netif.h"                                 //网络接口抽象层
#include "esp_wifi.h"                                  //网络接口抽象层
#include "freertos/FreeRTOS.h"                         
#include "nvs.h"                                       //非易失性存储库

#define WIFI_NVS_NAMESPACE "wifi_prov"                 //WiFi配置非易失性存储命名空间
#define WIFI_MAX_ATTEMPTS 3U                           //wifi最大连接尝试次数

//存储WIFI密码的结构体
typedef struct {
    char ssid[33];
    char password[65];
} wifi_credentials_t;


ESP_EVENT_DEFINE_BASE(WIFI_PROV_EVENT);                                     //自定义事件，用接收处理上层WIFI连接请求
enum { WIFI_PROV_EVENT_CONNECT = 1, WIFI_PROV_EVENT_RETRY_SAVED = 2 };
static const char *TAG = "WIFI_PROV";                  
static wifi_prov_status_cb_t status_callback;                               //WFI状态变化回调状态
static portMUX_TYPE status_lock = portMUX_INITIALIZER_UNLOCKED;             //保护锁   
static wifi_prov_status_t current_status = {.state = WIFI_PROV_IDLE};       //静态变量，当前WIFI状态
static wifi_credentials_t target;                                           //保存当前要存储的WIFI账号密码
static atomic_bool auto_scan;                                                //是否在执行自动扫描WIFI
static atomic_bool restarting;                                               //是否正在重启WIFI
static atomic_bool manual_active;                                            //是否上层手动激活
static uint8_t attempts;                                                    //连接尝试次数计数
static _Atomic(wifi_scan_cb_t) scan_callback;                               //非 NULL 表示有一次手机发起的扫描尚未完成
static atomic_uchar scan_request_id;                                         //本次扫描的请求号，结果回传时用于匹配手机请求
static atomic_bool wifi_started;                                             //按需启动后保持为 true
static atomic_bool wifi_starting;                                            //等待WIFI_EVENT_STA_START事件
static atomic_bool stop_requested;                                           //主动停止期间不执行断线重连

/*
 * 结束手机发起的扫描：先在锁内取走回调并清除“扫描中”标记，再在锁外通知上层。
 * 上层可能发送 BLE 通知甚至再次申请扫描，所以不能持有临界区锁执行回调。
 */
static void finish_scan(esp_err_t status, const wifi_scan_result_t *result)
{
    portENTER_CRITICAL(&status_lock);
    wifi_scan_cb_t callback = scan_callback;
    uint8_t request_id = scan_request_id;
    scan_callback = NULL;
    portEXIT_CRITICAL(&status_lock);
    if (callback) callback(request_id, status, result);
}


/*
 * 发布当前WiFi状态
 * 参数 state：当前WiFi连接状态
 * 参数 ip：当前IP地址，若为NULL则表示未获取到IP
 * 适用场景：内部调用，更新当前状态并通知上层回调函数
 */
static void publish_status(wifi_prov_state_t state, const esp_ip4_addr_t *ip)
{
    wifi_prov_status_t next = {.state = state};
    if (ip) {
        for (unsigned i = 0; i < sizeof(next.ip); ++i) {
            next.ip[i] = esp_ip4_addr_get_byte(ip, i);
        }
    }
    portENTER_CRITICAL(&status_lock);
    current_status = next;
    portEXIT_CRITICAL(&status_lock);
    ESP_LOGI(TAG, "state=%d IP=%u.%u.%u.%u", next.state, next.ip[0], next.ip[1], next.ip[2], next.ip[3]);
    if (status_callback) {
        status_callback(&next);
    }
}
/*
 * 获取当前WiFi状态快照
 * 返回wifi_prov_status_t结构体，包含WiFi连接状态和IP地址
 * 适用场景：不使用回调函数，上层主动轮询查询WiFi状态
 */
wifi_prov_status_t wifi_station_get_status(void)
{
    portENTER_CRITICAL(&status_lock);
    wifi_prov_status_t result = current_status;
    portEXIT_CRITICAL(&status_lock);
    return result;
}

/**
 * @brief 判断WiFi是否正在执行不能被低功耗流程打断的动作。
 * @return true正在启动、扫描、配网或连接；false表示当前没有进行中的业务。
 */
bool wifi_station_is_busy(void)
{
    bool busy;

    portENTER_CRITICAL(&status_lock);
    busy = auto_scan || restarting || manual_active || (scan_callback != NULL)
           || wifi_starting
           || (current_status.state == WIFI_PROV_CONNECTING);
    portEXIT_CRITICAL(&status_lock);
    return busy;
}
/*
 * 从NVS加载WiFi凭据
 * 参数 out：指向wifi_credentials_t结构体的指针，用于存储加载的凭据
 * 返回值：true表示成功加载，false表示加载失败或凭据不存在
 */
static bool load_credentials(wifi_credentials_t *out)
{
    nvs_handle_t handle;
    if (nvs_open(WIFI_NVS_NAMESPACE, NVS_READONLY, &handle) != ESP_OK) {
        return false;
    }
    size_t ssid_size = sizeof(out->ssid);
    size_t password_size = sizeof(out->password);
    bool ok = nvs_get_str(handle, "ssid", out->ssid, &ssid_size) == ESP_OK &&
              nvs_get_str(handle, "password", out->password, &password_size) == ESP_OK &&
              ssid_size > 1 && ssid_size <= sizeof(out->ssid);
    nvs_close(handle);
    return ok;
}
/*
 * 保存WiFi凭据到NVS
 * 适用场景：内部调用，将当前WiFi凭据存储到非易失性存储器中
 */
static void save_credentials(void)
{
    nvs_handle_t handle;
    esp_err_t err = nvs_open(WIFI_NVS_NAMESPACE, NVS_READWRITE, &handle);
    if (err == ESP_OK) {
        err = nvs_set_str(handle, "ssid", target.ssid);                         //保存SSID到内存缓存
        if (err == ESP_OK) {
            err = nvs_set_str(handle, "password", target.password);
        }
        if (err == ESP_OK) {
            err = nvs_commit(handle);                                           //提交缓存到Flash
        }
        nvs_close(handle);                                                      //关闭NVS句柄
    }
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "WiFi credentials not saved: %s", esp_err_to_name(err));
    }
}
/*
 * 连接到目标WiFi
 * 适用场景：内部调用，使用当前目标WiFi凭据发起连接请求
 */
static void connect_target(void)
{
    wifi_config_t config = {0};
    memcpy(config.sta.ssid, target.ssid, strlen(target.ssid));
    memcpy(config.sta.password, target.password, strlen(target.password));
    esp_err_t err = esp_wifi_set_config(WIFI_IF_STA, &config);                  //设置STA模式的WiFi配置
    if (err == ESP_OK) {
        attempts = 1;
        err = esp_wifi_connect();                                               //发起WIFI链接
    }
    if (err == ESP_OK) {
        publish_status(WIFI_PROV_CONNECTING, NULL);                             //更新状态
    } else {
        manual_active = false;
        publish_status(WIFI_PROV_FAILED, NULL);
        ESP_LOGW(TAG, "WiFi connect start failed: %s", esp_err_to_name(err));
    }
}

/*
 * 处理WiFi事件
 * 参数 arg：用户自定义参数，未使用
 * 参数 base：事件基类型，区分不同的事件源
 * 参数 id：事件ID，区分不同的事件类型
 * 参数 data：指向事件数据的指针，根据事件类型不同而不同
 * 适用场景：内部调用，处理WiFi相关事件并更新状态或执行相应操作
 */
static void handle_wifi_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_PROV_EVENT && id == WIFI_PROV_EVENT_CONNECT) {
        /* 用户提交新热点时以连接请求为先；未完成的扫描按失效处理，不再回传旧列表。 */
        finish_scan(ESP_ERR_INVALID_STATE, NULL);
        const wifi_credentials_t *request = data;                               //把事件携带的数据强转为 WiFi 凭证结构体指针。
        target = *request;                                                      //将事件数据复制到全局变量 target
        manual_active = true;
        auto_scan = false;
        publish_status(WIFI_PROV_CONNECTING, NULL);                             //更新状态为正在连接
        restarting = true;
        esp_err_t err;
        /* 使用事件发生时的启动状态决定重启还是首次启动STA。 */
        portENTER_CRITICAL(&status_lock);
        bool started = wifi_started;
        portEXIT_CRITICAL(&status_lock);
        if (started) {
            err = esp_wifi_stop();                                              //清空当前WiFi连接状态，停止WiFi模块
            if (err == ESP_OK) {
                portENTER_CRITICAL(&status_lock);
                wifi_starting = true;
                portEXIT_CRITICAL(&status_lock);
                err = esp_wifi_start();
            }
        } else {
            err = wifi_station_start_on_demand();
        }
        if (err != ESP_OK) {
            portENTER_CRITICAL(&status_lock);
            wifi_started = false;
            wifi_starting = false;
            portEXIT_CRITICAL(&status_lock);
            restarting = false;
            manual_active = false;
            publish_status(WIFI_PROV_FAILED, NULL);
            ESP_LOGW(TAG, "WiFi restart failed: %s", esp_err_to_name(err));
        }
        return;
    }
    if (base == WIFI_PROV_EVENT && id == WIFI_PROV_EVENT_RETRY_SAVED) {
        /* Keep reconnect credential reads and the scan filter in the WiFi event task. */
        if (!wifi_started || manual_active || auto_scan || restarting || stop_requested ||
            wifi_station_get_status().state == WIFI_PROV_CONNECTED ||
            wifi_station_get_status().state == WIFI_PROV_CONNECTING) return;
        wifi_credentials_t saved;
        if (!load_credentials(&saved)) {
            publish_status(WIFI_PROV_IDLE, NULL);
            return;
        }
        target = saved;
        auto_scan = true;
        publish_status(WIFI_PROV_CONNECTING, NULL);
        wifi_scan_config_t scan = {.ssid = (uint8_t *)target.ssid, .show_hidden = true};
        esp_err_t err = esp_wifi_scan_start(&scan, false);
        if (err != ESP_OK) {
            auto_scan = false;
            publish_status(WIFI_PROV_FAILED, NULL);
            ESP_LOGW(TAG, "saved WiFi scan start failed: %s", esp_err_to_name(err));
        }
        return;
    }
    //WiFi STA 模式启动完成。
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        /* STA_START事件才代表驱动真正启动完成。 */
        portENTER_CRITICAL(&status_lock);
        wifi_started = true;
        wifi_starting = false;
        bool stop_after_start = stop_requested;
        portEXIT_CRITICAL(&status_lock);
        if (stop_after_start) {
            /* 启动过程中收到停止请求时，启动完成后立即执行延迟停止。 */
            restarting = false;
            (void)esp_wifi_stop();
            return;
        }
        if (restarting) {
            restarting = false;
            connect_target();
        } else if (scan_callback) {
            esp_err_t err = esp_wifi_scan_start(NULL, false);
            if (err != ESP_OK) finish_scan(err, NULL);
        }
        //如果没有手动连接请求，则尝试从NVS加载凭据并自动扫描WiFi
        else if (!manual_active && load_credentials(&target)) {
            wifi_scan_config_t scan = {.ssid = (uint8_t *)target.ssid, .show_hidden = true};
            auto_scan = esp_wifi_scan_start(&scan, false) == ESP_OK;
            if (!auto_scan) {
                publish_status(WIFI_PROV_IDLE, NULL);
            }
        } else {
            publish_status(WIFI_PROV_IDLE, NULL);
        }
    }
    else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_STOP) {
        if (!restarting) {
            /* 正常停止后统一清理启停和业务状态，允许后续再次按需启动。 */
            portENTER_CRITICAL(&status_lock);
            wifi_started = false;
            wifi_starting = false;
            stop_requested = false;
            portEXIT_CRITICAL(&status_lock);
            attempts = 0;
            manual_active = false;
            auto_scan = false;
            publish_status(WIFI_PROV_IDLE, NULL);
        }
    }
    //WiFi 扫描完成事件
    else if (base == WIFI_EVENT && id == WIFI_EVENT_SCAN_DONE) {
        if (scan_callback) {
            /* 有手机扫描请求时返回可见热点；否则继续走原有的“查找已保存热点”流程。 */
            wifi_scan_result_t result = {0};
            uint16_t found = 0;
            esp_err_t err = esp_wifi_scan_get_ap_num(&found);
            if (err == ESP_OK && found) {
                /* 只读取前 32 条扫描记录，再选出最多 12 个不重复的 SSID，控制内存和 BLE 发送量。 */
                uint16_t fetched = found > 32 ? 32 : found;
                wifi_ap_record_t *records = calloc(fetched, sizeof(*records));
                if (!records) {
                    err = ESP_ERR_NO_MEM;
                } else {
                    err = esp_wifi_scan_get_ap_records(&fetched, records);
                    if (err == ESP_OK) {
                        for (uint16_t i = 0; i < fetched && result.count < WIFI_SCAN_RESULT_LIMIT; ++i) {
                            /* SSID 最长 32 字节，不能假定它以 NUL 结尾；隐藏/空名称不供用户选择。 */
                            size_t len = strnlen((const char *)records[i].ssid, 32);
                            if (!len) continue;
                            /* 同一热点名可能对应多个 AP/BSSID；配网只需显示一次名称。 */
                            bool duplicate = false;
                            for (uint8_t j = 0; j < result.count; ++j) {
                                if (result.ssid_len[j] == len &&
                                    memcmp(result.ssid[j], records[i].ssid, len) == 0) {
                                    duplicate = true;
                                    break;
                                }
                            }
                            if (duplicate) continue;
                            result.ssid_len[result.count] = (uint8_t)len;
                            memcpy(result.ssid[result.count], records[i].ssid, len);
                            result.count++;
                        }
                    }
                    free(records);
                }
            }
            /* 未成功取出记录时清理驱动缓存；成功读取时记录已由取数接口交出。 */
            if (err != ESP_OK || !found) esp_wifi_clear_ap_list();
            /* result 是局部变量，上层若要在 BLE 任务中分片发送，必须在回调内复制。 */
            finish_scan(err, err == ESP_OK ? &result : NULL);
        } else if (auto_scan) {
            auto_scan = false;
            uint16_t count = 0;
            esp_err_t err = esp_wifi_scan_get_ap_num(&count);
            esp_wifi_clear_ap_list();
            if (err == ESP_OK && count > 0) {
                connect_target();
            } else {
                publish_status(WIFI_PROV_IDLE, NULL);
            }
        }
    }
    //WiFi STA 模式断开连接事件
    else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        if (restarting || stop_requested) {
            return;
        }
        if (attempts > 0 && attempts < WIFI_MAX_ATTEMPTS) {
            attempts++;
            if (esp_wifi_connect() == ESP_OK) {
                publish_status(WIFI_PROV_CONNECTING, NULL);
            } else {
                attempts = WIFI_MAX_ATTEMPTS;
                manual_active = false;
                publish_status(WIFI_PROV_FAILED, NULL);
            }
        } else if (attempts > 0) {
            manual_active = false;
            publish_status(WIFI_PROV_FAILED, NULL);
        }
    }
    //STA 成功拿到 IP 地址，WiFi 真正联网成功。
    else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        wifi_ap_record_t ap;
        if (restarting || attempts == 0 || esp_wifi_sta_get_ap_info(&ap) != ESP_OK ||
            strncmp((const char *)ap.ssid, target.ssid, 32) != 0) {
            return;
        }
        const ip_event_got_ip_t *event = data;
        attempts = 1;
        if (manual_active) {
            save_credentials();
            manual_active = false;
        }
        publish_status(WIFI_PROV_CONNECTED, &event->ip_info.ip);
    }
}

/**
 * @brief 发起一次手机请求的WiFi扫描。
 * @param request_id 手机侧请求号，用于匹配异步扫描结果
 * @param callback 扫描完成回调
 * @return ESP_OK扫描已启动或已安排；其他值表示当前忙或启动失败。
 */
esp_err_t wifi_station_scan(uint8_t request_id, wifi_scan_cb_t callback)
{
    if (!callback) return ESP_ERR_INVALID_ARG;
    /* 不抢占开机时的已保存热点扫描，也不打断正在连接或重启的 STA。 */
    if (auto_scan || restarting || wifi_station_get_status().state == WIFI_PROV_CONNECTING) {
        return ESP_ERR_INVALID_STATE;
    }
    portENTER_CRITICAL(&status_lock);
    /* 一次只保留一个手机扫描请求，避免结果与请求号交叉。 */
    if (scan_callback) {
        portEXIT_CRITICAL(&status_lock);
        return ESP_ERR_INVALID_STATE;
    }
    scan_callback = callback;
    scan_request_id = request_id;
    bool started = wifi_started;
    portEXIT_CRITICAL(&status_lock);

    /* WiFi 尚未启动时由 STA_START 事件接续扫描，避免开机常驻射频。 */
    esp_err_t err = started ? esp_wifi_scan_start(NULL, false) : wifi_station_start_on_demand();
    if (err != ESP_OK) {
        /* 启动失败由调用者根据返回值同步处理；清除占用状态，避免再异步通知一次。 */
        portENTER_CRITICAL(&status_lock);
        scan_callback = NULL;
        portEXIT_CRITICAL(&status_lock);
    }
    return err;
}

/**
 * @brief 按需启动WiFi STA，实际完成状态由WIFI_EVENT_STA_START确认。
 * @return ESP_OK已开始或正在启动；ESP_ERR_INVALID_STATE表示已经启动；其他值为驱动错误。
 */
esp_err_t wifi_station_start_on_demand(void)
{
    portENTER_CRITICAL(&status_lock);
    bool connect_saved = (scan_callback == NULL) && !manual_active;
    /* 驱动已启动但未联网时，显式连接请求重新使用NVS中的热点。 */
    if (wifi_started) {
        bool reconnect = connect_saved && !auto_scan && !restarting && !stop_requested
                         && (current_status.state != WIFI_PROV_CONNECTED)
                         && (current_status.state != WIFI_PROV_CONNECTING);
        portEXIT_CRITICAL(&status_lock);
        if (reconnect)
            return esp_event_post(WIFI_PROV_EVENT, WIFI_PROV_EVENT_RETRY_SAVED, NULL, 0, 0);
        return ESP_ERR_INVALID_STATE;
    }
    if (wifi_starting) {
        portEXIT_CRITICAL(&status_lock);
        return ESP_OK;
    }
    wifi_starting = true;
    portEXIT_CRITICAL(&status_lock);

    if (connect_saved) publish_status(WIFI_PROV_CONNECTING, NULL);
    esp_err_t err = esp_wifi_start();
    if (err != ESP_OK) {
        /* 同步启动失败时回滚占位，允许下一次请求重试。 */
        portENTER_CRITICAL(&status_lock);
        wifi_starting = false;
        portEXIT_CRITICAL(&status_lock);
    }
    return err;
}

/**
 * @brief 按需停止WiFi STA，并兼容“正在启动”阶段收到停止请求。
 * @return ESP_OK已停止、无需停止或已登记延迟停止；其他值为驱动错误。
 */
esp_err_t wifi_station_stop_on_demand(void)
{
    portENTER_CRITICAL(&status_lock);
    /* 重复停止直接成功，保证上层清理流程可安全重复调用。 */
    if (stop_requested) {
        portEXIT_CRITICAL(&status_lock);
        return ESP_OK;
    }
    if (!wifi_started) {
        if (wifi_starting) {
            /* 等待STA_START事件到达后立即停止，避免启停事件交叉。 */
            stop_requested = true;
        }
        portEXIT_CRITICAL(&status_lock);
        return ESP_OK;
    }
    stop_requested = true;
    portEXIT_CRITICAL(&status_lock);

    esp_err_t err = esp_wifi_stop();
    if (err != ESP_OK) {
        /* 同步停止失败时撤销请求，保留后续重试机会。 */
        portENTER_CRITICAL(&status_lock);
        stop_requested = false;
        portEXIT_CRITICAL(&status_lock);
    }
    return err;
}
/*
 * 请求WiFi连接
 * 参数 ssid：WiFi网络名称
 * 参数 ssid_len：WiFi网络名称长度
 * 参数 password：WiFi密码
 * 参数 password_len：WiFi密码长度
 * 返回值：ESP_OK表示成功，其他值表示失败
 */
esp_err_t wifi_station_request(const uint8_t *ssid, uint8_t ssid_len,
                               const uint8_t *password, uint8_t password_len)
{
    bool was_active;

    if (!ssid || ssid_len == 0 || ssid_len > 32 || password_len > 64 ||
        (password_len != 0 && password_len < 8) || (password_len && !password)) {
        return ESP_ERR_INVALID_ARG;
    }
    wifi_credentials_t request = {0};
    memcpy(request.ssid, ssid, ssid_len);
    if (password_len) {
        memcpy(request.password, password, password_len);
    }

    /* 事件真正执行前先沿用现有状态占位，避免异步投递窗口被判为空闲。 */
    portENTER_CRITICAL(&status_lock);
    was_active = manual_active;
    manual_active = true;
    portEXIT_CRITICAL(&status_lock);
    esp_err_t err = esp_event_post(WIFI_PROV_EVENT, WIFI_PROV_EVENT_CONNECT,
                                   &request, sizeof(request), 0);
    if (err != ESP_OK) {
        portENTER_CRITICAL(&status_lock);
        manual_active = was_active;
        portEXIT_CRITICAL(&status_lock);
    }
    memset(&request, 0, sizeof(request));
    return err;
}
/*
 * 初始化WiFi STA模块
 * 参数 status_cb：WiFi状态变化回调函数，状态改变自动通知上层，不需要回调可以填NULL
 * 返回值：ESP_OK 初始化成功；其他错误码代表初始化失败
 * 注意：调用此函数前NVS必须先初始化；模块只操作STA，不会修改BLE/SPI外设
 */
esp_err_t wifi_station_init(wifi_prov_status_cb_t status_cb)
{
    status_callback = status_cb;                                                //保存上层传入的回调函数指针
    esp_err_t err = esp_netif_init();
    if (err != ESP_OK) return err;
    err = esp_event_loop_create_default();
    if (err != ESP_OK) return err;
    if (!esp_netif_create_default_wifi_sta()) return ESP_FAIL;

    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    err = esp_wifi_init(&init);
    if (err != ESP_OK) return err;
    err = esp_wifi_set_storage(WIFI_STORAGE_RAM);
    if (err != ESP_OK) return err;
    err = esp_wifi_set_mode(WIFI_MODE_STA);
    if (err != ESP_OK) return err;
    err = esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, handle_wifi_event, NULL);
    if (err != ESP_OK) return err;
    err = esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, handle_wifi_event, NULL);
    if (err != ESP_OK) return err;
    err = esp_event_handler_register(WIFI_PROV_EVENT, ESP_EVENT_ANY_ID, handle_wifi_event, NULL);
    if (err != ESP_OK) return err;
    /* 这里只完成驱动初始化；配网扫描、状态查询或 OTA 请求到来后再启动 STA。 */
    return ESP_OK;
}
