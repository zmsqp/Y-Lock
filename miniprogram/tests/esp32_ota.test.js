const assert = require('node:assert/strict')
const {test} = require('node:test')
const WxBle = require('../middleware/wxble/wxble.js')
const WifiProvision = require('../middleware/wifi_provision/wifi_provision.js')
const {Esp32Ota, validateAppBin} = require('../middleware/esp32_ota/esp32_ota.js')

// 模拟固定 factory 接收完整 BIN，校验传输、重启后查询及错误处理。
function installMock({maxChunk = 8192, fileSize = 9000, maxSize = fileSize + 1024,
                     fileMagic = 0xE9, targetVersion = '1.0.1', rejectImage = false,
                     pendingPolls = 0, dropEndReply = false, holdPipelinedAcks = 0,
                     startInApp = false} = {}) {
  const previous = {
    isBLEConnected: WxBle.isBLEConnected,
    onBLEDataReceive: WxBle.onBLEDataReceive,
    offBLEDataReceive: WxBle.offBLEDataReceive,
    writeBLEData: WxBle.writeBLEData,
    queryStatusAndWait: WifiProvision.queryStatusAndWait,
  }
  const payload = new Uint8Array(fileSize).fill(0x5A)
  payload[0] = fileMagic
  const state = {binaryFrames: 0, frameLengths: [], upgraded: false, received: 0,
    urls: [], confirmQueries: 0, firstPipelinedAckAt: 0, beginRequests: 0,
    endRequests: 0, transferSocketClosed: false, prepareRequests: 0,
    infoRequests: 0, factoryPrepared: false}
  const pendingAcks = []
  let releasedPipelinedAcks = false
  let bleListener

  WxBle.isBLEConnected = () => true
  WxBle.onBLEDataReceive = (_, listener) => { bleListener = listener }
  WxBle.offBLEDataReceive = () => { bleListener = null }
  WxBle.writeBLEData = async () => {
    queueMicrotask(() => bleListener(Uint8Array.of(69, 79, 84, 65, 0x81, 1, 2, 3, 4).buffer))
    return true
  }
  WifiProvision.queryStatusAndWait = async () => ({state: 2, ip: '192.168.1.8'})

  global.wx = {
    connectSocket({url}) {
      state.urls.push(url)
      const listeners = {message: [], error: [], close: []}
      let beganTransfer = false
      const task = {
        onOpen(callback) { queueMicrotask(callback) },
        onMessage(callback) { listeners.message.push(callback) },
        onError(callback) { listeners.error.push(callback) },
        onClose(callback) { listeners.close.push(callback) },
        close() {
          if (beganTransfer) state.transferSocketClosed = true
          listeners.close.forEach(callback => callback())
        },
        send({data, success}) {
          success({})
          queueMicrotask(() => {
            let reply
            if (typeof data === 'string') {
              const request = JSON.parse(data)
              if (request.op === 'INFO') {
                state.infoRequests++
                if (state.upgraded) state.confirmQueries++
                const inApp = state.upgraded || (startInApp && !state.factoryPrepared)
                reply = {
                  op: 'INFO', proto: 1, type: 'ESP32_APP',
                  version: state.upgraded ? targetVersion : inApp ? '1.0.1' : '1.0.0',
                  project: 'Bluedroid_Connection',
                  slot: inApp ? 'ota_0' : 'factory',
                  mode: inApp ? 'APP' : 'FACTORY',
                  state: inApp
                    ? (state.upgraded && state.confirmQueries <= pendingPolls ? 1 : 2) : -1,
                  maxSize, maxChunk,
                }
              } else if (request.op === 'PREPARE') {
                state.prepareRequests++
                assert.equal(request.token, 0x04030201)
                state.factoryPrepared = true
                reply = {op: 'FACTORY_READY', reboot: true}
              } else if (request.op === 'BEGIN') {
                state.beginRequests++
                beganTransfer = true
                assert.equal(request.token, 0x04030201)
                assert.equal(request.proto, 1)
                assert.equal(request.type, 'ESP32_APP')
                assert.equal(request.size, payload.byteLength)
                reply = {op: 'READY', session: 99, offset: 0, maxChunk}
              } else if (request.op === 'END') {
                state.endRequests++
                assert.equal(state.received, payload.byteLength)
                state.upgraded = true
                if (dropEndReply) {
                  listeners.close.forEach(callback => callback())
                  return
                }
                reply = {op: 'COMPLETE', version: targetVersion, slot: 'ota_0'}
              }
            } else {
              const view = new DataView(data)
              assert.equal(view.getUint32(0, true), 99)
              assert.equal(view.getUint32(4, true), state.received)
              assert.deepEqual(new Uint8Array(data, 8), payload.subarray(state.received, state.received + data.byteLength - 8))
              state.binaryFrames++
              state.frameLengths.push(data.byteLength - 8)
              if (rejectImage) {
                reply = {op: 'ERROR', code: 'IMAGE'}
              } else {
                state.received += data.byteLength - 8
                reply = {op: 'ACK', offset: state.received}
              }
            }
            if (typeof data !== 'string' && holdPipelinedAcks &&
                state.binaryFrames > 1 && !releasedPipelinedAcks) {
              pendingAcks.push(reply)
              if (pendingAcks.length < holdPipelinedAcks) return
              releasedPipelinedAcks = true
              state.firstPipelinedAckAt = state.binaryFrames
              pendingAcks.forEach(ack => listeners.message.forEach(
                callback => callback({data: JSON.stringify(ack)})))
              return
            }
            listeners.message.forEach(callback => callback({data: JSON.stringify(reply)}))
          })
        },
      }
      return task
    },
    getFileSystemManager() {
      return {
        readFile({position, length, success}) {
          success({data: Uint8Array.from(payload.subarray(position, position + length)).buffer})
        },
      }
    },
  }
  return {
    state,
    restore() {
      WxBle.isBLEConnected = previous.isBLEConnected
      WxBle.onBLEDataReceive = previous.onBLEDataReceive
      WxBle.offBLEDataReceive = previous.offBLEDataReceive
      WxBle.writeBLEData = previous.writeBLEData
      WifiProvision.queryStatusAndWait = previous.queryStatusAndWait
      delete global.wx
    },
  }
}

test('仅接受完整 ESP32 APP BIN 文件头', async () => {
  for (const [magic, valid] of [[0xE9, true], [0x10, false]]) {
    const mock = installMock({fileMagic: magic})
    try {
      if (valid) await validateAppBin('/temp/update.bin')
      else await assert.rejects(validateAppBin('/temp/update.bin'), /不是有效的 ESP32 APP BIN/)
    } finally {
      mock.restore()
    }
  }
})

test('软件复位直接发送 PREPARE，重启后只查询一次 factory 状态', async () => {
  const mock = installMock({startInApp: true})
  try {
    const result = await new Esp32Ota().resetToFactory({ip: '192.168.1.8'})
    assert.equal(result.info.mode, 'FACTORY')
    assert.equal(mock.state.prepareRequests, 1)
    assert.equal(mock.state.infoRequests, 1)
    assert.equal(mock.state.urls.length, 2)
  } finally {
    mock.restore()
  }
})

test('完整 BIN 分块写入 ota_0，首启确认后才报成功', async () => {
  const mock = installMock()
  try {
    const progress = []
    const info = await new Esp32Ota().start({
      ip: '192.168.1.8', filePath: '/temp/app.bin', fileSize: 9000,
      onProgress: value => progress.push(value),
    })
    assert.equal(info.version, '1.0.1')
    assert.equal(info.slot, 'ota_0')
    assert.equal(mock.state.infoRequests, 2)
    assert.deepEqual(mock.state.frameLengths, [8192, 808])
    assert.deepEqual(progress, [91, 100])
    assert.ok(mock.state.urls.every(url => url === 'ws://192.168.1.8:8080/ota/v1'))
  } finally {
    mock.restore()
  }
})

test('从 APP 切换 factory 后继续上传完整 BIN', async () => {
  const mock = installMock({startInApp: true})
  try {
    const info = await new Esp32Ota().start({
      ip: '192.168.1.8', filePath: '/temp/app.bin', fileSize: 9000,
    })
    assert.equal(mock.state.prepareRequests, 1)
    assert.equal(mock.state.beginRequests, 1)
    assert.equal(mock.state.infoRequests, 3)
    assert.equal(info.mode, 'APP')
    assert.equal(info.slot, 'ota_0')
  } finally {
    mock.restore()
  }
})

test('设备协商 4096 字节时仍按协商分块发送', async () => {
  const mock = installMock({maxChunk: 4096})
  try {
    await new Esp32Ota().start({ip: '192.168.1.8', filePath: '/temp/app.bin', fileSize: 9000})
    assert.deepEqual(mock.state.frameLengths, [4096, 4096, 808])
  } finally {
    mock.restore()
  }
})

test('固件超过 ota_0 容量时不开始写入', async () => {
  const mock = installMock({maxSize: 8192})
  try {
    await assert.rejects(new Esp32Ota().start({
      ip: '192.168.1.8', filePath: '/temp/app.bin', fileSize: 9000,
    }), /超过 ESP32 APP 分区/)
    assert.equal(mock.state.beginRequests, 0)
  } finally {
    mock.restore()
  }
})

test('首块确认后使用四块窗口发送，进度只按 ACK 更新', async () => {
  const fileSize = 6 * 4096 + 500
  const mock = installMock({maxChunk: 4096, fileSize, holdPipelinedAcks: 4})
  try {
    const progress = []
    await new Esp32Ota().start({
      ip: '192.168.1.8', filePath: '/temp/app.bin', fileSize,
      onProgress: value => progress.push(value),
    })
    assert.equal(mock.state.firstPipelinedAckAt, 5)
    assert.equal(mock.state.binaryFrames, 7)
    assert.equal(progress.at(-1), 100)
    assert.ok(progress.every((value, index) => index === 0 || value >= progress[index - 1]))
  } finally {
    mock.restore()
  }
})

test('设备拒绝无效镜像时不发送 END', async () => {
  const mock = installMock({rejectImage: true})
  try {
    await assert.rejects(new Esp32Ota().start({
      ip: '192.168.1.8', filePath: '/temp/app.bin', fileSize: 9000,
    }), /不是适用于此 ESP32 的有效 APP 固件/)
    assert.equal(mock.state.binaryFrames, 1)
    assert.equal(mock.state.endRequests, 0)
  } finally {
    mock.restore()
  }
})

test('同版本完整 BIN 也可手动重装', async () => {
  const mock = installMock({targetVersion: '1.0.0'})
  try {
    const info = await new Esp32Ota().start({
      ip: '192.168.1.8', filePath: '/temp/app.bin', fileSize: 9000,
    })
    assert.equal(info.version, '1.0.0')
    assert.equal(info.slot, 'ota_0')
  } finally {
    mock.restore()
  }
})

test('用户取消传输会关闭 WebSocket，且不发送 END', async () => {
  const mock = installMock({maxChunk: 4096})
  try {
    const ota = new Esp32Ota()
    let closedAtCancellation = false
    await assert.rejects(ota.start({
      ip: '192.168.1.8', filePath: '/temp/app.bin', fileSize: 9000,
      onProgress: () => {
        ota.cancel()
        closedAtCancellation = mock.state.transferSocketClosed
      },
    }), /已取消升级/)
    assert.equal(closedAtCancellation, true)
    assert.equal(mock.state.binaryFrames, 1)
    assert.equal(mock.state.endRequests, 0)
    assert.equal(mock.state.upgraded, false)
  } finally {
    mock.restore()
  }
})

test('END 回包丢失后仍以新 APP 的 VALID 状态确认结果', async () => {
  const mock = installMock({pendingPolls: 1, dropEndReply: true})
  try {
    const info = await new Esp32Ota().start({
      ip: '192.168.1.8', filePath: '/temp/app.bin', fileSize: 9000,
    })
    assert.equal(info.state, 2)
    assert.equal(mock.state.confirmQueries, 2)
  } finally {
    mock.restore()
  }
})
