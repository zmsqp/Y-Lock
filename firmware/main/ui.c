#include "ui.h"
#include <stdio.h>
#include <string.h>
#include "control.h"
#include "media.h"
#include "link.h"
#include "wifi_station.h"
#include "power_manager.h"
#include "esp_timer.h"
#include "esp_lvgl_port.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_heap_caps.h"

LV_FONT_DECLARE(y_font);
#define MINT 0x51edc4
#define AMBER 0xffc06d
#define WHITE 0xecf3f7
#define MUTED 0x94b4c3
static lv_obj_t *title, *main_text, *detail, *hint, *gif, *ring;
static lv_image_dsc_t source;
static media_t playing;
static const char *actions[] = {"开锁", "闭锁", "定时开锁", "定时闭锁", "取消定时", "动画", "蓝牙配对", "返回"};
static const int minutes[] = {1, 5, 10, 15, 30, 60, 120, 240, 480, 720, 1440};
static enum { HOME, MENU, DELAY, SLOT, CONFIRM } page;
static unsigned item, choice;
static int64_t timeout, next_draw;
static bool failed;
static bool sleeping;

static lv_obj_t *label(int y, const lv_font_t *font, int color)
{
    lv_obj_t *obj = lv_label_create(lv_screen_active());
    lv_obj_set_style_text_font(obj, font, 0);
    lv_obj_set_style_text_color(obj, lv_color_hex(color), 0);
    lv_obj_align(obj, LV_ALIGN_CENTER, 0, y);
    lv_label_set_text(obj, "");
    return obj;
}

void ui_init(void)
{
    lvgl_port_lock(0);
    lv_obj_t *root = lv_screen_active();
    lv_obj_set_style_bg_color(root, lv_color_hex(0x091923), 0);
    ring = lv_arc_create(root);
    lv_obj_set_size(ring, 228, 228);
    lv_obj_center(ring);
    lv_arc_set_bg_angles(ring, 130, 410);
    lv_obj_remove_style(ring, NULL, LV_PART_KNOB);
    lv_obj_set_style_arc_width(ring, 4, LV_PART_MAIN);
    lv_obj_set_style_arc_width(ring, 4, LV_PART_INDICATOR);
    lv_obj_set_style_arc_color(ring, lv_color_hex(0x1f3845), LV_PART_MAIN);
    lv_obj_remove_flag(ring, LV_OBJ_FLAG_CLICKABLE);
    title = label(-79, &y_font, MINT);
    main_text = label(-13, &y_font, WHITE);
    detail = label(51, &y_font, WHITE);
    hint = label(79, &y_font, MUTED);
    lvgl_port_unlock();
}

static void animation(bool visible)
{
    media_t wanted = media_status();
    if (wanted.data != playing.data || wanted.size != playing.size) {
        if (gif) lv_obj_delete(gif);
        gif = NULL;
        playing = media_pin();
        if (playing.data) {
            source.header.magic = LV_IMAGE_HEADER_MAGIC;
            source.header.cf = LV_COLOR_FORMAT_RAW;
            source.data = playing.data;
            source.data_size = playing.size;
            if (heap_caps_get_largest_free_block(MALLOC_CAP_8BIT) > 30000 &&
                esp_get_free_heap_size() > 55000) {
                gif = lv_gif_create(lv_screen_active());
                if (gif) {
                    lv_gif_set_color_format(gif, LV_COLOR_FORMAT_RGB565);
                    lv_gif_set_src(gif, &source);
                    if (lv_gif_is_loaded(gif)) {
                        lv_gif_set_loop_count(gif, 0);
                        lv_obj_align(gif, LV_ALIGN_CENTER, 0, -13);
                    } else {
                        lv_obj_delete(gif);
                        gif = NULL;
                    }
                }
            }
            if (!gif) ESP_LOGE("gif", "cannot display slot %u, heap %lu", playing.slot,
                               (unsigned long)esp_get_free_heap_size());
        }
    }
    if (gif) {
        if (visible) lv_obj_remove_flag(gif, LV_OBJ_FLAG_HIDDEN);
        else lv_obj_add_flag(gif, LV_OBJ_FLAG_HIDDEN);
    }
}

static void show(lv_obj_t *obj, const char *s)
{
    if (strcmp(lv_label_get_text(obj), s)) lv_label_set_text(obj, s);
}

static void draw(void)
{
    state_t s = control_state();
    int pin = ble_code();
    bool home = page == HOME && pin == -1;
    animation(home);
    char a[48] = "", b[64] = "", c[64] = "", d[48] = "";
    uint32_t color = s.position == CLOSED ? AMBER : MINT;
    lv_arc_set_value(ring, home ? 100 : (item+1)*100/8);
    lv_obj_set_style_arc_color(ring, lv_color_hex(color), LV_PART_INDICATOR);
    if (pin != -1) {
        strcpy(a, "蓝牙配对");
        if (pin >= 0) snprintf(b, sizeof b, "%06d", pin);
        else strcpy(b, "等待连接");
        strcpy(c, pin >= 0 ? "配对码" : "按键取消");
    } else if (home) {
        const char *status = s.fault ? "故障" : s.position == CLOSED ? "已闭锁" :
                             s.position == OPEN ? "已开锁" : "状态未知";
        snprintf(a, sizeof a, "%s  %s", status, wifi_station_get_status().state == WIFI_PROV_CONNECTED ? "WiFi" : "");
        if (!gif) strcpy(b, playing.slot ? "动画错误" : "Y-LOCK");
        if (s.target != UNKNOWN) {
            unsigned t = s.remaining;
            snprintf(c, sizeof c, "%02u:%02u:%02u %s", t/3600, t/60%60, t%60, actions[s.target]);
        } else strcpy(c, failed ? "操作失败" : "按键  菜单");
        if (s.battery.status == BAT_OK)
            snprintf(d, sizeof d, "%u.%03u V", s.battery.mv/1000, s.battery.mv%1000);
        else strcpy(d, s.battery.status == BAT_HIGH ? "电压超量程" : "电压异常");
    } else {
        snprintf(a, sizeof a, "菜单  %u/8", item+1);
        strcpy(b, actions[item]);
        if (page == DELAY) snprintf(c, sizeof c, "%d 分钟", minutes[choice]);
        if (page == SLOT) {
            if (choice) snprintf(c, sizeof c, "槽位 %u", choice);
            else strcpy(c, "停止播放");
        }
        if (page == CONFIRM) {
            if (item == 2 || item == 3) snprintf(c, sizeof c, "%d 分钟后执行", minutes[choice]);
            else strcpy(c, "确认执行?");
        }
        strcpy(d, page == CONFIRM ? "取消 / 确认" : "切换 / 确认");
    }
    const lv_font_t *font = (pin >= 0 || (home && !playing.slot)) ? &lv_font_montserrat_28 : &y_font;
    if (lv_obj_get_style_text_font(main_text, 0) != font)
        lv_obj_set_style_text_font(main_text, font, 0);
    show(title,a); show(main_text,b); show(detail,c); show(hint,d);
}

static void press(bool ok, int64_t now)
{
    ESP_LOGI("key", "IO%d page=%d", ok ? PIN_OK : PIN_NEXT, page);
    timeout = now + 20000000;
    failed = false;
    if (page == HOME) { item = 0; page = MENU; return; }
    if (!ok) {
        if (page == MENU) item = (item+1)%8;
        else if (page == DELAY) choice = (choice+1) % (sizeof minutes / sizeof *minutes);
        else if (page == SLOT) {
            int mask = media_status().mask;
            do { choice = (choice+1)%4; } while (choice && !(mask & (1 << (choice-1))));
        } else page = HOME;
        return;
    }
    if (page == MENU) {
        choice = 0;
        if (item == 7) page = HOME;
        else if (item == 6) { failed = !ble_pair(); page = HOME; }
        else if (item == 5) page = SLOT;
        else if (item == 2 || item == 3) page = DELAY;
        else page = CONFIRM;
    } else if (page == DELAY) page = CONFIRM;
    else {
        int rc;
        if (page == SLOT) rc = media_apply(PLAY, choice, 0, NULL, 0);
        else if (item == 4) rc = control_apply(CANCEL_TIMER, 0, 0);
        else if (item < 2) rc = control_apply(MOVE, item, 0);
        else rc = control_apply(TIMER, item-2, minutes[choice]*60);
        failed = rc != SUCCESS;
        page = HOME;
    }
}

void ui_process(void)
{
    static unsigned history[2];
    static bool down[2];
    static int64_t debounce_until[2];
    int64_t now = esp_timer_get_time();
    for (int i=0; i<2; ++i) {
        int pin = i ? PIN_OK : PIN_NEXT;
        history[i] = ((history[i]<<1) | board_key_down(pin)) & 7;
        bool press_edge = board_take_key_press(pin);
        if ((press_edge || history[i] == 7) && !down[i] && now >= debounce_until[i]) {
            down[i] = true;
            debounce_until[i] = now + 250000;
            power_manager_note_activity();
            if (ble_code() == -1) press(i, now);
            else if (ble_code() == -2) ble_cancel();
            next_draw = 0;
        }
        if (!history[i] && down[i] && now >= debounce_until[i]) down[i] = false;
    }
    if (now >= timeout) page = HOME;
    if (!sleeping && now >= next_draw && lvgl_port_lock(5)) {
        draw();
        lvgl_port_unlock();
        next_draw = now + 150000;
    }
}

bool ui_set_sleep(bool sleep)
{
    if (sleep == sleeping) return true;
    if (!lvgl_port_lock(1000)) return false;

    if (sleep) {
        if (lvgl_port_stop() != ESP_OK) {
            lvgl_port_unlock();
            return false;
        }
        if (panel_set_awake(false) != ESP_OK) {
            (void)lvgl_port_resume();
            lvgl_port_unlock();
            return false;
        }
        sleeping = true;
    } else {
        if (panel_set_awake(true) != ESP_OK) {
            lvgl_port_unlock();
            return false;
        }
        if (lvgl_port_resume() != ESP_OK) {
            (void)panel_set_awake(false);
            lvgl_port_unlock();
            return false;
        }
        sleeping = false;
        next_draw = 0;
        lv_obj_invalidate(lv_screen_active());
    }

    lvgl_port_unlock();
    if (!sleep) (void)lvgl_port_task_wake(LVGL_PORT_EVENT_DISPLAY, NULL);
    return true;
}
