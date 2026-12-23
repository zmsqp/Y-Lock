#include "board.h"
#include "driver/spi_master.h"
#include "esp_check.h"
#include "esp_lcd_gc9a01.h"
#include "esp_lcd_panel_ops.h"
#include "esp_lvgl_port.h"

#define TAG "GC9A01"
#define PIXELS (240 * 14)

esp_err_t panel_init(void)
{
    spi_bus_config_t bus = GC9A01_PANEL_BUS_SPI_CONFIG(PIN_CLK, PIN_MOSI, PIXELS * 2);
    ESP_RETURN_ON_ERROR(spi_bus_initialize(SPI2_HOST, &bus, SPI_DMA_CH_AUTO), TAG, "SPI2");
    esp_lcd_panel_io_handle_t io;
    esp_lcd_panel_io_spi_config_t spi = GC9A01_PANEL_IO_SPI_CONFIG(PIN_CS, PIN_DC, NULL, NULL);
    spi.pclk_hz = 40000000;
    ESP_RETURN_ON_ERROR(esp_lcd_new_panel_io_spi(SPI2_HOST, &spi, &io), TAG, "SPI IO");
    esp_lcd_panel_handle_t panel;
    esp_lcd_panel_dev_config_t dev = {
        .reset_gpio_num = PIN_RST, .rgb_ele_order = LCD_RGB_ELEMENT_ORDER_BGR, .bits_per_pixel = 16
    };
    ESP_RETURN_ON_ERROR(esp_lcd_new_panel_gc9a01(io, &dev, &panel), TAG, "driver");
    ESP_RETURN_ON_ERROR(esp_lcd_panel_reset(panel), TAG, "reset");
    ESP_RETURN_ON_ERROR(esp_lcd_panel_init(panel), TAG, "panel init");
    ESP_RETURN_ON_ERROR(esp_lcd_panel_invert_color(panel, true), TAG, "inversion");
    ESP_RETURN_ON_ERROR(esp_lcd_panel_disp_on_off(panel, true), TAG, "display on");
    lvgl_port_cfg_t port = ESP_LVGL_PORT_INIT_CONFIG();
    port.task_stack = 6144;
    ESP_RETURN_ON_ERROR(lvgl_port_init(&port), TAG, "LVGL");
    lvgl_port_display_cfg_t screen = {
        .io_handle = io, .panel_handle = panel, .buffer_size = PIXELS, .double_buffer = true,
        .hres = 240, .vres = 240, .color_format = LV_COLOR_FORMAT_RGB565,
        .flags = { .buff_dma = true, .swap_bytes = true }
    };
    if (!lvgl_port_add_disp(&screen)) return ESP_ERR_NO_MEM;
    ESP_LOGI(TAG, "240x240 RGB565 40 MHz / LVGL %d.%d", LVGL_VERSION_MAJOR, LVGL_VERSION_MINOR);
    return ESP_OK;
}
