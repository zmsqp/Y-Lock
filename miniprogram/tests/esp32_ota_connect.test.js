const assert = require('node:assert/strict')
const {test} = require('node:test')
const {Esp32Ota} = require('../middleware/esp32_ota/esp32_ota.js')

test('连接失败时保留 ESP32 地址和微信底层错误', async () => {
  global.wx = {
    connectSocket() {
      return {
        onOpen() {},
        onError(callback) {
          queueMicrotask(() => callback({errMsg: 'connectSocket:fail network unreachable'}))
        },
        onClose() {},
        close() {},
      }
    },
  }
  try {
    await assert.rejects(
      new Esp32Ota().start({ip: '192.168.43.2', filePath: '/temp/app.bin', fileSize: 9000}),
      /192\.168\.43\.2:8080：connectSocket:fail network unreachable/,
    )
  } finally {
    delete global.wx
  }
})

test('微信拒绝局域网地址时提示核对两端网段', async () => {
  global.wx = {
    connectSocket() {
      return {
        onOpen() {},
        onError(callback) {
          queueMicrotask(() => callback({errMsg: 'fail:url not in domain list'}))
        },
        onClose() {},
        close() {},
      }
    },
  }
  try {
    await assert.rejects(
      new Esp32Ota().start({ip: '192.168.23.24', filePath: '/temp/app.bin', fileSize: 9000}),
      /微信未放行局域网地址 192\.168\.23\.24:8080.*确认手机与 ESP32 是否在同一 WiFi 网段/,
    )
  } finally {
    delete global.wx
  }
})
