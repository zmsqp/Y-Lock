/**
 ******************************************************************************
 * @file        spi_bridge.c
 * @brief       BLE 下行 SPI2(FSPI) 硬件透传模块实现
 *
 * @details     使用 ESP32-C3 SPI2 主机模式，将 BLE 接收到的字节流以标准 SPI
 *              Mode 1（CPOL=0, CPHA=1, MSB first, 8bit/字）从 FSPI 引脚输出。
 *              （314SPI配置方式定义不同，归根结底还是Mode1,这里做修改，Mode0测试轻微存在超时影响）
 *              一次 BLE 数据包对应一次 SPI 事务：CS 拉低期间连续发送整帧数据。
 *              发送任务通过 FreeRTOS 队列与 BLE 回调解耦，避免阻塞蓝牙协议栈。
 *
 * @company     洛阳大工领域科技发展有限公司
 * @author      张淼
 * @version     V1.0.0.1
 * @date        2026-05-26
 *
 * @copyright   Copyright (c) 2026 洛阳大工领域科技发展有限公司. All rights reserved.
 *
 * @note        IO6=CLK  IO7=MOSI  IO2=MISO  IO10=CS
 *
 ******************************************************************************
 */
#include "spi_bridge.h"

#include <stdbool.h>
#include <string.h>

#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#define SPI_HOST_ID           SPI2_HOST

#define PIN_CLK               GPIO_NUM_6
#define PIN_MOSI              GPIO_NUM_7
#define PIN_MISO              GPIO_NUM_2
#define PIN_CS                GPIO_NUM_10

/*
 * 数据帧使用较高时钟，ACK和配置应答轮询使用低速时钟以提高回读稳定性。
 * 应答等待使用微秒级短延时，避开FreeRTOS tick粒度对短等待的影响。
 */
#define SPI_CLOCK_HZ          (4 * 1000 * 1000)
#define SPI_ACK_CLOCK_HZ      (100 * 1000)

#define SPI_QUEUE_DEPTH       (16U)                         //TX 消息队列扩大至最大 16 条消息
#define SPI_TASK_STACK        (3072U)
#define SPI_TASK_PRIO         (5U)                          //TX 任务栈 3072 字节，优先级 5

#define SPI_RX_TASK_STACK     (3072U)
#define SPI_RX_TASK_PRIO      (SPI_TASK_PRIO + 1)           //RX 任务栈 3072 字节，优先级 6
#define SPI_RX_READ_CHUNK     (16U)

#define SPI_BRIDGE_MIN_FRAME_BYTES (20U)                    //SPI 帧最小长度，不足 20 字节补齐到 20 字节，适配从机帧解析迎宾模式，回家模式相关逻辑
#define SPI_BRIDGE_QUEUE_PAYLOAD_MAX (500U)                 //普通BLE帧内联存放；更大的同步帧仅为当前事务分配
#define SPI_FRAME_GAP_MS      (10U)                         //SPI 非ACK事务间隔，避免从机处理不及时导致的丢帧
#define SPI_ACK_POLL_COUNT    (50U)                         //最多50次ACK重读
#define SPI_SOTA_ACK_POLL_COUNT (500U)                       //314 BOOT同步写入分包后才装载ACK
#define SPI_CONFIG_POLL_COUNT (20U)                          //配置查询最多回读20次，等待314准备应答
#define SPI_ACK_READY_DELAY_MS (5U)                         //发送完等待5MS，等待从机准备好ACK
#define SPI_ACK_POLL_GAP_MS   (5U)                          //ACK尚未就绪时每5ms重试一次
#define SPI_POST_ACK_REARM_DELAY_US (3000U)                 //ACK 成功读取后，延时 3000us，释放总线，准备下一帧

#define SPI_LOG_TAG           "SPI_BRIDGE"
#define SPI_IRQ_PIN           GPIO_NUM_18                   //此处不变，仅对齐
#define SPI_BRIDGE_EVT_START  (1U << 0)                     //IRQ 触发，开始接收 SPI 上行数据
#define SPI_BRIDGE_EVT_STOP   (1U << 1)                     //IRQ 边沿，停止接收，上交完整帧给回调

#define SPI_CANVAS_SYNC       (0x5AU)                       //同步头 SYNC，用来识别画布业务帧
#define SPI_CANVAS_CMD        (0x03U)                       //CMD 指令
#define SPI_CANVAS_MIN_BYTES  (5U)                          //画布帧最小 5 字节，用来判断是否画布帧
#define SPI_BRIDGE_NO_OWNER   (-1)

_Static_assert((SPI_BRIDGE_RX_MAX_BYTES % SPI_RX_READ_CHUNK) == 0U,
               "SPI RX buffer must be an integer number of read chunks");

typedef struct {
    uint16_t len;
    uint8_t  inline_data[SPI_BRIDGE_QUEUE_PAYLOAD_MAX];
    uint8_t *large_data;
    spi_bridge_ack_type_t ack_type;
    uint32_t request_id;
    bool expect_response;                                   //发送后是否主动读取20字节应答
    uint8_t response_cmd;                                   //预期应答第1字节
    uint8_t response_slot;                                  //预期应答第2字节
} spi_bridge_msg_t;

typedef struct {
    uint32_t request_id;
    esp_err_t result;
    uint8_t ack[SPI_BRIDGE_ACK_BYTES];
} spi_bridge_response_t;

static spi_device_handle_t s_spi_dev;                               //SPI 设备句柄
static QueueHandle_t s_tx_queue;                                    //发送队列句柄
static QueueHandle_t s_response_queue;                              //可靠SPI事务应答队列
static TaskHandle_t s_tx_task;                                      //发送任务句柄
static TaskHandle_t s_rx_task;                                      //接收任务句柄
static SemaphoreHandle_t s_spi_lock;                                //SPI 锁，防止TX 任务、RX 任务同时调用
static SemaphoreHandle_t s_owner_lock;                              //保护SPI独占连接
static spi_bridge_rx_cb_t s_rx_callback;                            //接收回调函数指针，当 SPI 读到完整上行帧，调用这个回调，把数据抛给上层 BLE 模块
static uint8_t s_rx_buffer[SPI_BRIDGE_RX_MAX_BYTES];                //上行数据接收缓冲区，存放从 MISO 读到的从机数据
static uint8_t s_ack_buffer[SPI_BRIDGE_MIN_FRAME_BYTES];            //画布ACK与配置查询应答共用的20字节回读缓冲区
static uint8_t s_dummy_tx[SPI_BRIDGE_RX_MAX_BYTES];                 //虚拟发送缓冲区，SPI 主机读的时候，MOSI 必须持续输出 dummy 字节（0x00），才能产生 SCLK 时钟，从机才会在 MISO 输出数据。
static size_t s_rx_len;                                             //当前接收缓冲区已接收有效字节数
/* 主动轮询ACK或配置应答期间只允许发送任务访问SPI，普通GPIO接收暂时让出总线。 */
static volatile bool s_ack_polling;                                 //主动轮询期间暂停RX接收，防止同时操作CS导致总线冲突
static int32_t s_exclusive_owner = SPI_BRIDGE_NO_OWNER;
static uint32_t s_request_id;
static bool s_inited;

/*
 * 250字节SOTA兼容帧直接随队列项复制；3092字节SOTA帧按实际长度分配
 * DMA可用内存，避免16个队列槽都永久预留最大帧空间。
 */
static esp_err_t spi_bridge_store_msg_data(spi_bridge_msg_t *msg,
                                           const uint8_t *data, size_t len)
{
    if (len <= sizeof(msg->inline_data)) {
        memcpy(msg->inline_data, data, len);
        return ESP_OK;
    }

    msg->large_data = heap_caps_malloc(len, MALLOC_CAP_DMA);
    if (msg->large_data == NULL) {
        return ESP_ERR_NO_MEM;
    }
    memcpy(msg->large_data, data, len);
    return ESP_OK;
}

static void spi_bridge_release_msg_data(spi_bridge_msg_t *msg)
{
    if (msg->large_data != NULL) {
        heap_caps_free(msg->large_data);
        msg->large_data = NULL;
    }
}

/**
 * @brief 判断当前数据是否为远程画布SPI业务帧
 * @param data 待判断的数据缓冲区
 * @param len 数据长度，单位字节
 * @return true 是远程画布业务帧
 * @return false 不是远程画布业务帧
 */
static bool spi_bridge_is_canvas_frame(const uint8_t *data, size_t len)
{
    /* 这里只做路由判断，画布完整协议校验由从机负责。 */
    return (len >= SPI_CANVAS_MIN_BYTES)
           && (data[0] == SPI_CANVAS_SYNC)
           && (data[3] == SPI_CANVAS_CMD);
}

/**
 * @brief 判断当前数据是否为远程画布ACK帧
 * @param data 待判断的数据缓冲区
 * @return true 是有效ACK帧
 * @return false 不是有效ACK帧
 */
static bool spi_bridge_is_canvas_ack(const uint8_t *data)
{
    return (data[0] == 'C')
           && (data[1] == 'V')
           && (data[2] == 'A')
           && (data[3] == 'S');
}

static bool spi_bridge_is_sota_ack(const uint8_t *data)
{
    return (data[0] == 'S')
           && (data[1] == 'O')
           && (data[2] == 'T')
           && (data[3] == 'A');
}

/**
 * @brief 执行一次SPI发送事务
 * @param data 待发送数据缓冲区
 * @param len 待发送数据长度，单位字节
 * @return ESP_OK 发送成功
 * @return 其他值 发送失败
 */
static esp_err_t spi_bridge_do_transmit(const uint8_t *data, size_t len)
{
    spi_transaction_t trans = {
        .length = len * 8U,
        .override_freq_hz = SPI_CLOCK_HZ,
        .tx_buffer = data,
        .rx_buffer = NULL,
    };

    xSemaphoreTake(s_spi_lock, portMAX_DELAY);

    esp_err_t ret = spi_device_polling_transmit(s_spi_dev, &trans);

    xSemaphoreGive(s_spi_lock);
    return ret;
}

/**
 * @brief 执行一次SPI接收事务
 * @param data 接收数据缓冲区
 * @param len 接收数据长度，单位字节
 * @param clock_hz 本次SPI事务时钟频率
 * @return ESP_OK 接收成功
 * @return 其他值 接收失败
 */
static esp_err_t spi_bridge_do_receive(uint8_t *data, size_t len, uint32_t clock_hz)
{
    spi_transaction_t trans = {
        .length = len * 8,
        .override_freq_hz = clock_hz,
        .tx_buffer = s_dummy_tx,
        .rx_buffer = data,
    };

    xSemaphoreTake(s_spi_lock, portMAX_DELAY);

    esp_err_t ret = spi_device_polling_transmit(s_spi_dev, &trans);

    xSemaphoreGive(s_spi_lock);
    return ret;
}

/**
 * @brief SPI上行接收任务
 * @param arg FreeRTOS任务参数，当前未使用
 * @retval None
 */
static void spi_bridge_rx_task(void *arg)
{
    (void)arg;
    uint32_t notify_value = 0;
    bool active = false;

    while (true)
    {
        if (!active)
        {
            (void)xTaskNotifyWait(0, UINT32_MAX, &notify_value, portMAX_DELAY);
            /*
             * 314复位时IRQ可能产生一个很短的低脉冲，START和STOP会在任务
             * 唤醒前合并到同一次通知。此时事务已经结束，不能只看到START
             * 就继续产生SPI时钟，否则会一直读到256字节缓冲区满。
             */
            if ((notify_value & SPI_BRIDGE_EVT_START) &&
                !(notify_value & SPI_BRIDGE_EVT_STOP) &&
                (gpio_get_level(SPI_IRQ_PIN) == 0) &&
                !s_ack_polling &&
                (s_exclusive_owner == SPI_BRIDGE_NO_OWNER))
            {
                active = true;
                s_rx_len = 0;
            }
            else
            {
                continue;
            }
        }

        /*
         * ACK轮询和普通从机回传共用一条SPI总线。
         * 轮询期间丢弃当前未完成的普通接收，避免两条事务抢同一个CS。
         */
        if (s_ack_polling || (s_exclusive_owner != SPI_BRIDGE_NO_OWNER))
        {
            active = false;
            s_rx_len = 0;
            continue;
        }

        if (xTaskNotifyWait(0, SPI_BRIDGE_EVT_STOP, &notify_value, 0) == pdTRUE)
        {
            if (notify_value & SPI_BRIDGE_EVT_STOP)
            {
                active = false;
                ESP_LOGI(SPI_LOG_TAG, "SPI RX stop, received %u bytes", (unsigned)s_rx_len);
                if (s_rx_len > 0 && s_rx_callback)
                {
                    esp_err_t cb_ret = s_rx_callback(s_rx_buffer, s_rx_len);
                    if (cb_ret != ESP_OK)
                    {
                        ESP_LOGW(SPI_LOG_TAG, "rx callback failed: %s", esp_err_to_name(cb_ret));
                    }
                }
                s_rx_len = 0;
                continue;
            }
        }

        if (s_rx_len >= SPI_BRIDGE_RX_MAX_BYTES)
        {
            active = false;
            /*
             * 正常314上行帧最大250字节，达到256字节说明没有收到STOP边沿。
             * 该数据不具备完整帧边界，禁止继续转发给BLE。
             */
            ESP_LOGW(SPI_LOG_TAG, "SPI RX incomplete (%u bytes), drop", (unsigned)s_rx_len);
            s_rx_len = 0;
            continue;
        }

        const size_t chunk = SPI_RX_READ_CHUNK;

        esp_err_t ret = spi_bridge_do_receive(&s_rx_buffer[s_rx_len], chunk, SPI_CLOCK_HZ);
        if (ret != ESP_OK)
        {
            ESP_LOGE(SPI_LOG_TAG, "SPI RX failed: %s", esp_err_to_name(ret));
            active = false;
            s_rx_len = 0;
            continue;
        }

        s_rx_len += chunk;

        if (s_rx_len == chunk)
        {
            ESP_LOGI(SPI_LOG_TAG, "SPI RX start");
        }
    }
}

/**
 * @brief SPI上行IRQ引脚中断回调
 * @param arg 中断回调参数，当前未使用
 * @retval None
 */
static void IRAM_ATTR spi_bridge_gpio_isr(void *arg)
{
    (void)arg;
    if (s_ack_polling || (s_exclusive_owner != SPI_BRIDGE_NO_OWNER)) {
        return;
    }

    uint32_t level = gpio_get_level(SPI_IRQ_PIN);
    uint32_t event = (level == 0) ? SPI_BRIDGE_EVT_START : SPI_BRIDGE_EVT_STOP;
    BaseType_t yield = pdFALSE;

    xTaskNotifyFromISR(s_rx_task, event, eSetBits, &yield);
    portYIELD_FROM_ISR(yield);
}

/**
 * @brief 初始化SPI上行IRQ GPIO
 * @return ESP_OK 初始化成功
 * @return 其他值 初始化失败
 */
static esp_err_t spi_bridge_install_gpio(void)
{
    gpio_config_t io_conf = {
        .intr_type = GPIO_INTR_ANYEDGE,
        .mode = GPIO_MODE_INPUT,
        .pin_bit_mask = 1ULL << SPI_IRQ_PIN,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .pull_up_en = GPIO_PULLUP_ENABLE,
    };

    esp_err_t ret = gpio_config(&io_conf);
    if (ret != ESP_OK)
    {
        return ret;
    }

    ret = gpio_install_isr_service(0);
    if (ret != ESP_OK && ret != ESP_ERR_INVALID_STATE)
    {
        return ret;
    }

    return gpio_isr_handler_add(SPI_IRQ_PIN, spi_bridge_gpio_isr, NULL);
}

/**
 * @brief 轮询读取从机远程画布ACK
 * @return true 读取到有效ACK
 * @return false ACK读取超时或失败
 */
static bool spi_bridge_poll_ack(spi_bridge_ack_type_t ack_type, uint8_t *ack)
{
    /* 从机通过MISO预装ACK，这里主动读固定20字节，直到读到有效签名。 */
    const uint32_t poll_count = (ack_type == SPI_BRIDGE_ACK_SOTA) ?
        SPI_SOTA_ACK_POLL_COUNT : SPI_ACK_POLL_COUNT;
    esp_rom_delay_us(SPI_ACK_READY_DELAY_MS * 1000U);

    for (uint32_t attempt = 0U; attempt < poll_count; attempt++) {
        esp_err_t ret = spi_bridge_do_receive(s_ack_buffer, SPI_BRIDGE_MIN_FRAME_BYTES,
                                              SPI_ACK_CLOCK_HZ);
        if (ret != ESP_OK) {
            ESP_LOGW(SPI_LOG_TAG, "ACK poll %u failed: %s",
                     (unsigned)(attempt + 1U), esp_err_to_name(ret));
        } else if (((ack_type == SPI_BRIDGE_ACK_CVAS) &&
                    spi_bridge_is_canvas_ack(s_ack_buffer)) ||
                   ((ack_type == SPI_BRIDGE_ACK_SOTA) &&
                    spi_bridge_is_sota_ack(s_ack_buffer))) {
            if (ack != NULL) {
                memcpy(ack, s_ack_buffer, SPI_BRIDGE_ACK_BYTES);
            }
            if ((ack_type == SPI_BRIDGE_ACK_CVAS) && (s_rx_callback != NULL)) {
                esp_err_t cb_ret = s_rx_callback(s_ack_buffer, SPI_BRIDGE_MIN_FRAME_BYTES);
                if (cb_ret != ESP_OK) {
                    ESP_LOGW(SPI_LOG_TAG, "rx callback failed: %s", esp_err_to_name(cb_ret));
                }
            }
            return true;
        }

        esp_rom_delay_us(SPI_ACK_POLL_GAP_MS * 1000U);
    }

    ESP_LOGW(SPI_LOG_TAG, "ACK poll timeout");
    return false;
}

/**
 * @brief 轮询读取314预装在下一笔MISO事务中的配置查询应答
 * @param msg 已入队的查询消息，包含预期应答命令字和槽位
 * @return true 收到对应应答并交给BLE上行回调；false 回读超时
 */
static bool spi_bridge_poll_config_response(const spi_bridge_msg_t *msg)
{
    /* 先给314的命令处理任务留出准备应答的时间。 */
    esp_rom_delay_us(SPI_ACK_READY_DELAY_MS * 1000U);
    for (uint32_t attempt = 0U; attempt < SPI_CONFIG_POLL_COUNT; attempt++) { // 当前回读次数
        esp_err_t ret = spi_bridge_do_receive(s_ack_buffer, SPI_BRIDGE_MIN_FRAME_BYTES,
                                              SPI_ACK_CLOCK_HZ); // 本次SPI读取结果
        /* 版本应答的前两字节也可能是00 00，需排除总线空读。 */
        if (ret == ESP_OK && s_ack_buffer[0] == msg->response_cmd
            && s_ack_buffer[1] == msg->response_slot
            && (msg->response_cmd != 0x00U || s_ack_buffer[2] != 0U
                || s_ack_buffer[3] != 0U || s_ack_buffer[4] != 0U
                || s_ack_buffer[5] != 0U)) {
            /* 复用现有SPI上行回调，由上层通过BLE通知小程序。 */
            if (s_rx_callback != NULL) {
                (void)s_rx_callback(s_ack_buffer, SPI_BRIDGE_MIN_FRAME_BYTES);
            }
            return true;
        }
        esp_rom_delay_us(SPI_ACK_POLL_GAP_MS * 1000U);
    }
    return false;
}

/**
 * @brief SPI下行发送任务
 * @param arg FreeRTOS任务参数，当前未使用
 * @retval None
 */
static void spi_bridge_tx_task(void *arg)
{
    spi_bridge_msg_t msg;
    spi_bridge_response_t response;
    (void)arg;             // 消除编译器"未使用参数arg"警告

    while (true)
    {
        // 阻塞等待从发送队列取出一条待发送消息；portMAX_DELAY代表永久阻塞，队列空时任务休眠，不占用CPU
        (void)xQueueReceive(s_tx_queue, &msg, portMAX_DELAY);

        bool expect_ack = msg.ack_type != SPI_BRIDGE_ACK_NONE;
        const uint8_t *tx_data = (msg.large_data != NULL) ?
            msg.large_data : msg.inline_data;
        if (expect_ack || msg.expect_response)
        {
            s_ack_polling = true;
        }

        esp_err_t ret = spi_bridge_do_transmit(tx_data, msg.len);

        // ===== SPI发送失败处理分支 =====
        if (ret != ESP_OK)
        {
            // 发送失败时复位轮询标志，避免后续普通SPI上行一直被暂停。
            if (expect_ack || msg.expect_response)
            {
                s_ack_polling = false;
            }
            ESP_LOGE(SPI_LOG_TAG, "SPI TX %u bytes failed: %s",
                     (unsigned)msg.len, esp_err_to_name(ret));
        }
        else if (expect_ack)
        {
            uint8_t *ack = (msg.request_id != 0U) ? response.ack : NULL;
            if (spi_bridge_poll_ack(msg.ack_type, ack))
            {
                ret = ESP_OK;
                esp_rom_delay_us(SPI_POST_ACK_REARM_DELAY_US);
            }
            else
            {
                ret = ESP_ERR_TIMEOUT;
            }
            s_ack_polling = false;
        }
        else if (msg.expect_response)
        {
            // 查询应答由314在下一笔SPI事务输出，读取后交给BLE上行回调。
            (void)spi_bridge_poll_config_response(&msg);
            s_ack_polling = false;
        }
        else if (ret == ESP_OK)
        {
            // 不需要ACK的普通指令帧：使用FreeRTOS任务延时（任务让出CPU，非忙等），控制帧间隔，防止发送过快从机处理不过来
            vTaskDelay(pdMS_TO_TICKS(SPI_FRAME_GAP_MS));
        }

        if (msg.request_id != 0U)
        {
            response.request_id = msg.request_id;
            response.result = ret;
            if (xQueueSend(s_response_queue, &response, 0) != pdTRUE)
            {
                ESP_LOGW(SPI_LOG_TAG, "SOTA response queue full");
            }
        }

#ifdef DEBUG_LOG_DATA
        ESP_LOGI(SPI_LOG_TAG, "SPI TX %u bytes", (unsigned)msg.len);
        ESP_LOG_BUFFER_HEX(SPI_LOG_TAG, tx_data, msg.len);
#endif
        spi_bridge_release_msg_data(&msg);
    }
}


/**
 * @brief 初始化SPI桥接模块
 * @return ESP_OK 初始化成功
 * @return ESP_ERR_NO_MEM 内存或任务创建失败
 * @return 其他值 SPI/GPIO初始化失败
 */
esp_err_t spi_bridge_init(void)
{
    if (s_inited) {
        return ESP_OK;
    }

    spi_bus_config_t bus_cfg = {
        .mosi_io_num = PIN_MOSI,
        .miso_io_num = PIN_MISO,
        .sclk_io_num = PIN_CLK,
        .quadwp_io_num = -1,
        .quadhd_io_num = -1,
        .max_transfer_sz = SPI_BRIDGE_PAYLOAD_MAX,
    };

    esp_err_t ret = spi_bus_initialize(SPI_HOST_ID, &bus_cfg, SPI_DMA_CH_AUTO);
    if (ret != ESP_OK) {
        ESP_LOGE(SPI_LOG_TAG, "spi_bus_initialize: %s", esp_err_to_name(ret));
        return ret;
    }

    spi_device_interface_config_t dev_cfg = {
        .clock_speed_hz  = SPI_CLOCK_HZ,
        .mode            = 1,
        .spics_io_num    = PIN_CS,
        .queue_size      = 4,
        .cs_ena_pretrans = 1,
        .cs_ena_posttrans = 1,
    };

    ret = spi_bus_add_device(SPI_HOST_ID, &dev_cfg, &s_spi_dev);
    if (ret != ESP_OK) {
        ESP_LOGE(SPI_LOG_TAG, "spi_bus_add_device: %s", esp_err_to_name(ret));
        goto fail;
    }

    s_tx_queue = xQueueCreate(SPI_QUEUE_DEPTH, sizeof(spi_bridge_msg_t));
    if (s_tx_queue == NULL) {
        ret = ESP_ERR_NO_MEM;
        goto fail;
    }

    s_response_queue = xQueueCreate(4U, sizeof(spi_bridge_response_t));
    if (s_response_queue == NULL) {
        ret = ESP_ERR_NO_MEM;
        goto fail;
    }

    s_spi_lock = xSemaphoreCreateMutex();
    if (s_spi_lock == NULL) {
        ret = ESP_ERR_NO_MEM;
        goto fail;
    }

    s_owner_lock = xSemaphoreCreateMutex();
    if (s_owner_lock == NULL) {
        ret = ESP_ERR_NO_MEM;
        goto fail;
    }

    if (xTaskCreate(spi_bridge_tx_task, "spi_tx", SPI_TASK_STACK, NULL, SPI_TASK_PRIO, &s_tx_task) != pdPASS)
    {
        ret = ESP_ERR_NO_MEM;
        goto fail;
    }

    if (xTaskCreate(spi_bridge_rx_task, "spi_rx", SPI_RX_TASK_STACK, NULL, SPI_RX_TASK_PRIO, &s_rx_task) != pdPASS)
    {
        ret = ESP_ERR_NO_MEM;
        goto fail;
    }

    ret = spi_bridge_install_gpio();
    if (ret != ESP_OK)
    {
        goto fail;
    }

    s_inited = true;
    ESP_LOGI(SPI_LOG_TAG,
             "SPI2 mode1 tx=%uHz ack=%uHz frame_gap=%ums ack_delay=%ums ack_gap=%ums post_ack_gap=%uus | CLK=IO%d MOSI=IO%d MISO=IO%d CS=IO%d IRQ=IO%u",
             (unsigned)SPI_CLOCK_HZ, (unsigned)SPI_ACK_CLOCK_HZ,
             (unsigned)SPI_FRAME_GAP_MS,
             (unsigned)SPI_ACK_READY_DELAY_MS,
             (unsigned)SPI_ACK_POLL_GAP_MS,
             (unsigned)SPI_POST_ACK_REARM_DELAY_US,
             PIN_CLK, PIN_MOSI, PIN_MISO, PIN_CS, SPI_IRQ_PIN);

    return ESP_OK;

fail:
    if (s_rx_task != NULL) {
        vTaskDelete(s_rx_task);
        s_rx_task = NULL;
    }
    if (s_tx_task != NULL) {
        vTaskDelete(s_tx_task);
        s_tx_task = NULL;
    }
    if (s_spi_lock != NULL) {
        vSemaphoreDelete(s_spi_lock);
        s_spi_lock = NULL;
    }
    if (s_owner_lock != NULL) {
        vSemaphoreDelete(s_owner_lock);
        s_owner_lock = NULL;
    }
    if (s_response_queue != NULL) {
        vQueueDelete(s_response_queue);
        s_response_queue = NULL;
    }
    if (s_tx_queue != NULL) {
        vQueueDelete(s_tx_queue);
        s_tx_queue = NULL;
    }
    if (s_spi_dev != NULL) {
        spi_bus_remove_device(s_spi_dev);
        s_spi_dev = NULL;
    }
    spi_bus_free(SPI_HOST_ID);
    return ret;
}

/**
 * @brief 将上层数据和可选应答条件封装为SPI发送队列项。
 * @param data 待发送数据缓冲区
 * @param len 待发送数据长度，单位字节
 * @param expect_response true表示发送后需要主动回读20字节应答
 * @param response_cmd 预期应答第1字节，仅expect_response为true时有效
 * @param response_slot 预期应答第2字节，仅expect_response为true时有效
 * @return ESP_OK 入队成功
 * @return ESP_ERR_INVALID_STATE 模块未初始化
 * @return ESP_ERR_INVALID_ARG 参数非法
 * @return ESP_ERR_TIMEOUT 发送队列满
 */
static esp_err_t spi_bridge_enqueue(const uint8_t *data, size_t len,
                                    bool expect_response,
                                    uint8_t response_cmd,
                                    uint8_t response_slot)
{
    if (!s_inited) {
        return ESP_ERR_INVALID_STATE;
    }
    if (data == NULL || len == 0 || len > SPI_BRIDGE_QUEUE_PAYLOAD_MAX) {
        return ESP_ERR_INVALID_ARG;
    }
    /* 314升级独占SPI期间不插入普通业务，避免破坏连续升级事务。 */
    if (s_exclusive_owner != SPI_BRIDGE_NO_OWNER) {
        return ESP_ERR_INVALID_STATE;
    }

    /*
     * ESP32只处理物理事务，不解析BEGIN/CHUNK/COMMIT的业务内容。
     * 画布包等待ACK；版本与槽位查询在下一笔SPI事务读取应答。
     * 这里只补齐物理SPI事务长度，协议头中的真实长度保持不变。
     */
    size_t spi_len = (len < SPI_BRIDGE_MIN_FRAME_BYTES) ? SPI_BRIDGE_MIN_FRAME_BYTES : len;
    bool is_canvas = spi_bridge_is_canvas_frame(data, len);

    spi_bridge_msg_t msg;
    memset(&msg, 0, sizeof(msg));
    msg.len = (uint16_t)spi_len;
    msg.ack_type = is_canvas ? SPI_BRIDGE_ACK_CVAS : SPI_BRIDGE_ACK_NONE;
    /* 应答匹配条件由业务调用方提供，桥接层只负责传输和回读时序。 */
    msg.expect_response = expect_response;
    msg.response_cmd = response_cmd;
    msg.response_slot = response_slot;
    /* 兼容原有版本/配置查询；显式指定应答头时桥接层不再解析业务帧。 */
    if (!expect_response && len >= 6U
        && data[0] == SPI_CANVAS_SYNC && data[3] == 0x01U) {
        if (data[5] == 0x00U) {
            msg.expect_response = true;
            msg.response_cmd = 0x00U;
            msg.response_slot = (len >= 7U) ? data[6] : 0x00U; // 未带版本类型时查询基础版本
        } else if (data[5] == 0x50U || data[5] == 0x51U || data[5] == 0x60U) {
            msg.expect_response = true;
            msg.response_cmd = 0x05U;
            msg.response_slot = (data[5] == 0x60U) ? 0x10U : (data[5] & 0x01U);
            // 0x50/0x51分别对应闭锁/解锁槽，0x60对应光毯槽。
        }
    }
    memcpy(msg.inline_data, data, len);

    if (xQueueSend(s_tx_queue, &msg, pdMS_TO_TICKS(50)) != pdTRUE) {
        ESP_LOGW(SPI_LOG_TAG, "tx queue full, drop %u bytes", (unsigned)len);
        return ESP_ERR_TIMEOUT;
    }

    return ESP_OK;
}

/**
 * @brief 异步发送普通SPI数据，不主动等待业务应答。
 * @return ESP_OK入队成功；其他值表示状态、参数或队列异常。
 */
esp_err_t spi_bridge_send(const uint8_t *data, size_t len)
{
    return spi_bridge_enqueue(data, len, false, 0U, 0U);
}

/**
 * @brief 异步发送SPI请求，并按指定应答头执行现有20字节回读时序。
 * @param response_cmd 预期应答第1字节
 * @param response_slot 预期应答第2字节
 * @return ESP_OK入队成功；其他值表示状态、参数或队列异常。
 */
esp_err_t spi_bridge_send_with_response(const uint8_t *data, size_t len,
                                        uint8_t response_cmd,
                                        uint8_t response_slot)
{
    return spi_bridge_enqueue(data, len, true, response_cmd, response_slot);
}

/**
 * @brief 判断SPI是否存在尚未完成的普通发送或独占升级事务。
 * @return true当前SPI忙；false模块未初始化或当前空闲。
 */
bool spi_bridge_has_pending_tx(void)
{
    return s_inited
           && ((s_exclusive_owner != SPI_BRIDGE_NO_OWNER)
               || ((s_tx_queue != NULL)
                   && (uxQueueMessagesWaiting(s_tx_queue) != 0U)));
}

/**
 * @brief 启动阶段执行同步SPI请求/响应交换
 * @note 本函数只处理SPI传输时序和空帧判断，不识别任何上层业务协议。
 */
esp_err_t spi_bridge_request_response(const uint8_t *request, size_t request_len,
                                      uint8_t *response, size_t response_len)
{
    /* SPI设备句柄由spi_bridge_init创建，未初始化时不能访问总线。 */
    if (!s_inited) {
        return ESP_ERR_INVALID_STATE;
    }
    /* 长度上限分别对应桥接层现有的下行消息和上行接收缓冲区容量。 */
    if ((request == NULL) || (response == NULL)
        || (request_len == 0U) || (request_len > SPI_BRIDGE_PAYLOAD_MAX)
        || (response_len == 0U) || (response_len > SPI_BRIDGE_RX_MAX_BYTES)) {
        return ESP_ERR_INVALID_ARG;
    }

    /*
     * 请求响应期间暂停GPIO触发的普通上行接收，避免RX任务与主动轮询同时
     * 操作同一个CS。该接口仅在业务队列启用前调用，不与正常TX消息并发。
     */
    s_ack_polling = true;
    esp_err_t ret = spi_bridge_do_transmit(request, request_len);
    if (ret == ESP_OK) {
        /* 314收到请求后需要由任务解析并把响应预装到下一笔MISO事务。 */
        esp_rom_delay_us(SPI_ACK_READY_DELAY_MS * 1000U);
        for (uint32_t poll = 0U; poll < 5U; poll++) {
            bool received = false;

            /* 主机发送全零dummy数据产生SCLK，并回读从机预装的响应。 */
            ret = spi_bridge_do_receive(response, response_len, SPI_ACK_CLOCK_HZ);
            if (ret != ESP_OK) {
                break;
            }

            /*
             * 全零是从机尚未准备好时的空闲帧；首个非全零响应直接交给调用层，
             * 由调用层继续校验签名、版本及业务字段。
             */
            for (size_t i = 0U; i < response_len; i++) {
                if (response[i] != 0U) {
                    received = true;
                    break;
                }
            }
            if (received) {
                break;
            }
            ret = ESP_ERR_TIMEOUT;
            esp_rom_delay_us(SPI_ACK_POLL_GAP_MS * 1000U);
        }
    }

    /* 无论成功、超时还是底层错误，都恢复普通GPIO上行接收路径。 */
    s_ack_polling = false;
    return ret;
}

/**
 * @brief 注册SPI上行数据回调函数
 * @param cb 上行数据回调函数指针
 * @return ESP_OK 注册成功
 * @return ESP_ERR_INVALID_STATE 模块未初始化
 */
esp_err_t spi_bridge_register_rx_callback(spi_bridge_rx_cb_t cb)
{
    if (!s_inited)
    {
        return ESP_ERR_INVALID_STATE;
    }
    s_rx_callback = cb;
    return ESP_OK;
}

esp_err_t spi_bridge_claim(int32_t owner_id)
{
    if (!s_inited || (owner_id < 0)) {
        return ESP_ERR_INVALID_STATE;
    }
    xSemaphoreTake(s_owner_lock, portMAX_DELAY);
    esp_err_t result = ESP_OK;
    if ((s_exclusive_owner != SPI_BRIDGE_NO_OWNER) &&
        (s_exclusive_owner != owner_id)) {
        result = ESP_ERR_INVALID_STATE;
    } else {
        s_exclusive_owner = owner_id;
    }
    xSemaphoreGive(s_owner_lock);
    return result;
}

void spi_bridge_release(int32_t owner_id)
{
    xSemaphoreTake(s_owner_lock, portMAX_DELAY);
    if ((owner_id < 0) || (s_exclusive_owner == owner_id)) {
        s_exclusive_owner = SPI_BRIDGE_NO_OWNER;
    }
    xSemaphoreGive(s_owner_lock);
}

esp_err_t spi_bridge_exchange(int32_t owner_id, const uint8_t *data, size_t len,
                              spi_bridge_ack_type_t ack_type, uint8_t *ack,
                              uint32_t timeout_ms)
{
    if (!s_inited || (data == NULL) || (ack == NULL) ||
        (len == 0U) || (len > SPI_BRIDGE_PAYLOAD_MAX) ||
        (ack_type == SPI_BRIDGE_ACK_NONE) ||
        (s_exclusive_owner != owner_id)) {
        return ESP_ERR_INVALID_ARG;
    }
    TickType_t timeout = pdMS_TO_TICKS(timeout_ms);

    spi_bridge_msg_t msg;
    memset(&msg, 0, sizeof(msg));
    msg.len = (uint16_t)len;
    msg.ack_type = ack_type;
    msg.request_id = ++s_request_id;

    esp_err_t result = ESP_ERR_TIMEOUT;
    esp_err_t store_result = spi_bridge_store_msg_data(&msg, data, len);
    if (store_result != ESP_OK) {
        return store_result;
    }
    if (xQueueSend(s_tx_queue, &msg, timeout) == pdTRUE) {
        TickType_t start = xTaskGetTickCount();
        spi_bridge_response_t response;
        while (xQueueReceive(s_response_queue, &response, timeout) == pdTRUE) {
            if (response.request_id == msg.request_id) {
                result = response.result;
                if (result == ESP_OK) {
                    memcpy(ack, response.ack, SPI_BRIDGE_ACK_BYTES);
                }
                break;
            }
            TickType_t elapsed = xTaskGetTickCount() - start;
            if (elapsed >= timeout) {
                break;
            }
            timeout -= elapsed;
            start = xTaskGetTickCount();
        }
    } else {
        spi_bridge_release_msg_data(&msg);
    }
    return result;
}
