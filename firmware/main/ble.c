#include <stdatomic.h>
#include <string.h>
#include "esp_log.h"
#include "esp_random.h"
#include "esp_mac.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"
#include "host/ble_hs.h"
#include "host/util/util.h"
#include "services/gap/ble_svc_gap.h"
#include "services/gatt/ble_svc_gatt.h"
#include "ble_wifi_provision.h"
#include "link.h"
#include "power_manager.h"

static const ble_uuid128_t service = BLE_UUID128_INIT(
    0x55,0xe4,0x05,0xd2,0xaf,0x9f,0xa9,0x8f,0xe5,0x4a,0x7d,0xfe,0x43,0x53,0x53,0x55);
static const ble_uuid128_t rx = BLE_UUID128_INIT(
    0x16,0x96,0x24,0x47,0xc6,0x23,0x61,0xba,0xd9,0x4b,0x4d,0x1e,0x43,0x53,0x53,0x49);
static const ble_uuid128_t tx = BLE_UUID128_INIT(
    0xb3,0x9b,0x72,0x34,0xbe,0xec,0xd4,0xa8,0xf4,0x43,0x41,0x88,0x43,0x53,0x53,0x49);
static uint16_t tx_handle;
static atomic_int connection = -1, code = -1;
static char name[20];
static atomic_bool ready;
static uint8_t addr_type;

int ble_code(void) { return code; }

static bool secure(int id)
{
    struct ble_gap_conn_desc desc;
    return id >= 0 && !ble_gap_conn_find(id, &desc) &&
        desc.sec_state.encrypted && desc.sec_state.authenticated;
}

esp_err_t ble_send(const uint8_t *data, uint16_t len)
{
    int id = connection;
    if (!secure(id)) return ESP_ERR_INVALID_STATE;
    struct os_mbuf *msg = ble_hs_mbuf_from_flat(data, len);
    if (!msg) return ESP_ERR_NO_MEM;
    return ble_gatts_notify_custom(id, tx_handle, msg) ? ESP_FAIL : ESP_OK;
}

static int access_cb(uint16_t id, uint16_t handle, struct ble_gatt_access_ctxt *ctx, void *arg)
{
    uint8_t frame[244], reply[STATUS_SIZE];
    uint16_t n;
    if (!secure(id)) return BLE_ATT_ERR_INSUFFICIENT_AUTHEN;
    power_manager_note_activity();
    if (ctx->op != BLE_GATT_ACCESS_OP_WRITE_CHR ||
        ble_hs_mbuf_to_flat(ctx->om, frame, sizeof frame, &n)) return BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN;
    if (!ble_wifi_provision_consume(frame, n)) {
        protocol(frame, n, true, reply);
        if (ble_send(reply, sizeof reply) != ESP_OK) return BLE_ATT_ERR_UNLIKELY;
    }
    return 0;
}

static const struct ble_gatt_svc_def services[] = {
    { .type = BLE_GATT_SVC_TYPE_PRIMARY, .uuid = &service.u,
      .characteristics = (struct ble_gatt_chr_def[]) {
          { .uuid = &rx.u, .access_cb = access_cb,
            .flags = BLE_GATT_CHR_F_WRITE | BLE_GATT_CHR_F_WRITE_ENC | BLE_GATT_CHR_F_WRITE_AUTHEN },
          { .uuid = &tx.u, .access_cb = access_cb, .val_handle = &tx_handle, .flags = BLE_GATT_CHR_F_NOTIFY },
          {0}
      } },
    {0}
};

static int gap(struct ble_gap_event *e, void *arg)
{
    switch (e->type) {
    case BLE_GAP_EVENT_CONNECT:
        power_manager_note_activity();
        if (e->connect.status) { code = -1; break; }
        connection = e->connect.conn_handle;
        if (ble_gap_security_initiate(connection))
            ble_gap_terminate(connection, BLE_ERR_REM_USER_CONN_TERM);
        break;
    case BLE_GAP_EVENT_PASSKEY_ACTION: {
        power_manager_note_activity();
        struct ble_sm_io io = { .action = e->passkey.params.action, .passkey = esp_random()%1000000 };
        code = io.passkey;
        if (io.action != BLE_SM_IOACT_DISP || ble_sm_inject_io(e->passkey.conn_handle, &io))
            ble_gap_terminate(e->passkey.conn_handle, BLE_ERR_REM_USER_CONN_TERM);
        break;
    }
    case BLE_GAP_EVENT_ENC_CHANGE:
        power_manager_note_activity();
        code = -1;
        if (e->enc_change.status || !secure(connection))
            ble_gap_terminate(e->enc_change.conn_handle, BLE_ERR_REM_USER_CONN_TERM);
        else ESP_LOGI("ble", "authenticated");
        break;
    case BLE_GAP_EVENT_ADV_COMPLETE:
        if (connection < 0) code = -1;
        break;
    case BLE_GAP_EVENT_DISCONNECT:
        power_manager_note_activity();
        connection = code = -1;
        ble_wifi_provision_reset();
        ESP_LOGI("ble", "disconnected");
        break;
    }
    return 0;
}

bool ble_pair(void)
{
    if (!ready || connection >= 0) return false;
    struct ble_hs_adv_fields fields = {
        .flags = BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP,
        .name = (uint8_t *)name, .name_len = strlen(name), .name_is_complete = 1
    };
    struct ble_gap_adv_params params = {
        .conn_mode = BLE_GAP_CONN_MODE_UND, .disc_mode = BLE_GAP_DISC_MODE_GEN,
        .itvl_min = 1600, .itvl_max = 1600, .channel_map = 7
    };
    code = -2;
    if (ble_gap_adv_set_fields(&fields) || ble_gap_adv_start(addr_type, NULL, 60000, &params, gap, NULL)) {
        code = -1;
        return false;
    }
    ESP_LOGI("ble", "%s pairing window 60s", name);
    return true;
}

void ble_cancel(void)
{
    if (code == -2 && ble_gap_adv_stop() == 0) code = -1;
}

static void sync_host(void)
{
    ready = !ble_hs_util_ensure_addr(0) && !ble_hs_id_infer_auto(0, &addr_type);
}

static void run_host(void *arg)
{
    nimble_port_run();
    nimble_port_freertos_deinit();
}

void ble_init(void)
{
    ESP_ERROR_CHECK(nimble_port_init());
    ble_hs_cfg.sync_cb = sync_host;
    ble_hs_cfg.sm_io_cap = BLE_HS_IO_DISPLAY_ONLY;
    ble_hs_cfg.sm_mitm = 1;
    ble_hs_cfg.sm_sc = 1;
    ble_hs_cfg.sm_bonding = 0;
    ble_svc_gap_init();
    ble_svc_gatt_init();
    uint8_t mac[6];
    ESP_ERROR_CHECK(esp_read_mac(mac, ESP_MAC_BT));
    snprintf(name, sizeof name, "Y-Lock-%02X%02X", mac[4], mac[5]);
    ESP_ERROR_CHECK(ble_svc_gap_device_name_set(name));
    ESP_ERROR_CHECK(ble_gatts_count_cfg(services));
    ESP_ERROR_CHECK(ble_gatts_add_svcs(services));
    nimble_port_freertos_init(run_host);
}
