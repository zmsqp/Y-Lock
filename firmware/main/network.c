#include <stdio.h>
#include <string.h>
#include <time.h>
#include "esp_crt_bundle.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "esp_sntp.h"
#include "esp_websocket_client.h"
#include "mbedtls/constant_time.h"
#include "mbedtls/md.h"
#include "nvs.h"
#include "link.h"
#include "control.h"
#include "wifi_station.h"

#define WIRE_MAX (16 + CMD_MAX + 32)
#define REPLY_LEN (STATUS_SIZE + 32)
static uint8_t secret[16];
static SemaphoreHandle_t lock;
static struct { uint8_t nonce[16]; int64_t expires; } challenges[8];
static unsigned cursor;
static esp_websocket_client_handle_t ws;

const uint8_t *network_key(void) { return secret; }

static int mac(const void *p, size_t n, uint8_t out[32])
{
    return mbedtls_md_hmac(mbedtls_md_info_from_type(MBEDTLS_MD_SHA256),
                           secret, sizeof secret, p, n, out);
}

// Empty request issues a single-use nonce. The response MAC binds the request MAC and result.
static int rpc(const uint8_t *p, size_t n, uint8_t *reply)
{
    int64_t now = esp_timer_get_time();
    if (!n) {
        xSemaphoreTake(lock, portMAX_DELAY);
        unsigned i = cursor++ % 8;
        esp_fill_random(reply, 16);
        memcpy(challenges[i].nonce, reply, 16);
        challenges[i].expires = now + 15000000;
        xSemaphoreGive(lock);
        return 16;
    }
    uint8_t signed_reply[32+STATUS_SIZE];
    if (n < 56 || n > WIRE_MAX || mac(p, n-32, signed_reply) ||
        mbedtls_ct_memcmp(signed_reply, p+n-32, 32)) return 0;
    bool accepted = false;
    xSemaphoreTake(lock, portMAX_DELAY);
    for (int i=0; i<8; i++) {
        if (challenges[i].expires > now && !memcmp(challenges[i].nonce, p, 16)) {
            challenges[i].expires = 0;
            accepted = true;
            break;
        }
    }
    xSemaphoreGive(lock);
    if (!accepted) return 0;
    protocol(p+16, n-48, false, signed_reply+32);
    memcpy(reply, signed_reply+32, STATUS_SIZE);
    return mac(signed_reply, sizeof signed_reply, reply+STATUS_SIZE) ? 0 : REPLY_LEN;
}

static esp_err_t local(httpd_req_t *r)
{
    uint8_t body[WIRE_MAX], reply[REPLY_LEN];
    size_t len = r->content_len;
    if (len > sizeof body || (r->method == HTTP_POST) != (len > 0))
        return httpd_resp_send_err(r, HTTPD_400_BAD_REQUEST, "size");
    for (size_t i=0; i<len;) {
        int n = httpd_req_recv(r, (char *)body+i, len-i);
        if (n <= 0) return ESP_FAIL;
        i += n;
    }
    int bytes = rpc(body, len, reply);
    if (!bytes) return httpd_resp_send_err(r, HTTPD_403_FORBIDDEN, "auth");
    httpd_resp_set_type(r, "application/octet-stream");
    httpd_resp_set_hdr(r, "Cache-Control", "no-store");
    return httpd_resp_send(r, (char *)reply, bytes);
}

static void remote(void *arg, esp_event_base_t event, int32_t id, void *data)
{
    esp_websocket_event_data_t *e = data;
    if (id == WEBSOCKET_EVENT_CONNECTED) ESP_LOGI("relay", "online");
    if (id != WEBSOCKET_EVENT_DATA || e->op_code != 2 || e->data_len < 4 ||
        e->payload_len != e->data_len || e->data_len > 4+WIRE_MAX) return;
    uint8_t out[4+REPLY_LEN];
    memcpy(out, e->data_ptr, 4);
    int n = rpc((uint8_t *)e->data_ptr+4, e->data_len-4, out+4);
    esp_websocket_client_send_bin(ws, (char *)out, n+4, pdMS_TO_TICKS(2000));
}

static char relay_url[144];

// Only the authenticated local GATT connection can set the destination.
int network_set_relay(uint32_t offset, uint8_t total, const uint8_t *chunk, size_t n)
{
    static char host[121];
    static size_t used;
    if (!offset) used = 0;
    if (total > 120 || offset != used || used+n > total || (!n && total)) return INVALID;
    for (size_t i = 0; i < n; i++) {
        char c = chunk[i];
        if (!(c >= 'a' && c <= 'z') && !(c >= '0' && c <= '9') && c != '.' && c != '-')
            return INVALID;
    }
    memcpy(host+used, chunk, n);
    used += n;
    if (used < total) return SUCCESS;
    host[used] = 0;
    used = 0;
    if (total && !strchr(host, '.')) return INVALID;
    nvs_handle_t storage;
    if (nvs_open("ylock", NVS_READWRITE, &storage) != ESP_OK) return HARDWARE;
    char url[144] = {0};
    if (total) snprintf(url, sizeof url, "wss://%s/device", host);
    esp_err_t err = nvs_set_str(storage, "relay", url);
    if (!err) err = nvs_commit(storage);
    nvs_close(storage);
    return err ? HARDWARE : SUCCESS;
}

static void start_relay(void *arg)
{
    esp_sntp_setoperatingmode(SNTP_OPMODE_POLL);
    esp_sntp_setservername(0, "ntp.aliyun.com");
    esp_sntp_init();
    while (wifi_station_get_status().state != WIFI_PROV_CONNECTED || time(NULL) < 1735689600)
        vTaskDelay(pdMS_TO_TICKS(1000));
    static char header[100] = "Authorization: Bearer ";
    uint8_t route[32];
    if (mac("route", 5, route)) {
        ESP_LOGE("relay", "route authentication setup failed");
        vTaskDelete(NULL);
        return;
    }
    for (int i=0; i<32; i++) sprintf(header+22+i*2, "%02x", route[i]);
    strcat(header, "\r\n");
    esp_websocket_client_config_t cfg = {
        .uri = relay_url, .headers = header, .crt_bundle_attach = esp_crt_bundle_attach,
        .task_stack = 7168, .buffer_size = 1500, .reconnect_timeout_ms = 10000,
        .network_timeout_ms = 10000
    };
    uint32_t retry_ms = 1000;
    for (;;) {
        ws = esp_websocket_client_init(&cfg);
        esp_err_t err = ws ? esp_websocket_register_events(ws, WEBSOCKET_EVENT_ANY, remote, NULL)
                           : ESP_ERR_NO_MEM;
        if (err == ESP_OK) err = esp_websocket_client_start(ws);
        if (err == ESP_OK) {
            ESP_LOGI("relay", "client started");
            vTaskDelete(NULL); // The WebSocket client owns reconnects after startup.
            return;
        }
        ESP_LOGW("relay", "client start failed: %s; retry in %lu ms",
                 esp_err_to_name(err), (unsigned long)retry_ms);
        if (ws) {
            esp_websocket_client_destroy(ws);
            ws = NULL;
        }
        vTaskDelay(pdMS_TO_TICKS(retry_ms));
        if (retry_ms < 30000) retry_ms = retry_ms > 15000 ? 30000 : retry_ms * 2;
    }
}

void network_init(void)
{
    lock = xSemaphoreCreateMutex();
    assert(lock);
    nvs_handle_t nvs;
    ESP_ERROR_CHECK(nvs_open("ylock", NVS_READWRITE, &nvs));
    size_t len = sizeof secret;
    esp_err_t err = nvs_get_blob(nvs, "key", secret, &len);
    if (err == ESP_ERR_NVS_NOT_FOUND) {
        esp_fill_random(secret, sizeof secret);
        ESP_ERROR_CHECK(nvs_set_blob(nvs, "key", secret, sizeof secret));
        ESP_ERROR_CHECK(nvs_commit(nvs));
    } else ESP_ERROR_CHECK(err == ESP_OK && len == sizeof secret ? ESP_OK : ESP_FAIL);
    len = sizeof relay_url;
    if (nvs_get_str(nvs, "relay", relay_url, &len) != ESP_OK)
        strlcpy(relay_url, CONFIG_Y_RELAY, sizeof relay_url);
    nvs_close(nvs);
    httpd_config_t config = HTTPD_DEFAULT_CONFIG();
    config.stack_size = 6144;
    config.max_open_sockets = 3;
    config.lru_purge_enable = true;
    httpd_handle_t server;
    ESP_ERROR_CHECK(httpd_start(&server, &config));
    httpd_uri_t get = { .uri = "/nonce", .method = HTTP_GET, .handler = local };
    httpd_uri_t post = { .uri = "/rpc", .method = HTTP_POST, .handler = local };
    ESP_ERROR_CHECK(httpd_register_uri_handler(server, &get));
    ESP_ERROR_CHECK(httpd_register_uri_handler(server, &post));
    const char *url = relay_url;
    if (!strncmp(url, "wss://", 6)) {
        if (xTaskCreate(start_relay, "relay", 4096, NULL, 4, NULL) != pdPASS)
            ESP_LOGE("relay", "task failed");
    } else if (*url) ESP_LOGE("relay", "requires wss://");
}
