const assert = require('node:assert/strict')
const {test} = require('node:test')
const Utils = require('../middleware/utils/utils.js')
const {S32K314Ota, validateApp1Bin} = require('../middleware/s32k314_ota/s32k314_ota.js')

function makeImage(size = 3500) {
  const image = new Uint8Array(size)
  for (let i = 0; i < image.length; i++) image[i] = i & 0xFF
  image.set([0xA5, 0x5A, 0xA5, 0x5A], 0)
  new DataView(image.buffer).setUint32(12, 0x00540800, true)
  return image
}

function installMock({crcErrorOnce = false, legacyInfoTimeoutOnce = false,
                      wholeBoardPowerCutAtDataFrame = 0,
                      staleBootSession = false} = {}) {
  const image = makeImage()
  const state = {
    mode: staleBootSession ? 'BOOT' : 'APP', slot: 2,
    bootState: staleBootSession ? 2 : 0,
    nextOffset: staleBootSession ? 3072 : 0,
    dataFrames: 0, crcRejected: false, beginCrc: 0, beginSize: 0,
    selectedFactory: false, urls: [], frameLengths: [], subcommands: [], dataLengths: [], readCalls: 0,
    legacyInfoTimedOut: false, powerCutDone: false,
  }

  function ackFor(frame) {
    const view = new DataView(frame)
    const sub = view.getUint8(4)
    const session = view.getUint32(6, false)
    const ack = new Uint8Array(20)
    const ackView = new DataView(ack.buffer)
    ack.set([0x53, 0x4F, 0x54, 0x41, 1, sub, 0, state.bootState], 0)
    ackView.setUint32(8, session, false)
    ackView.setUint32(12, state.nextOffset, false)

    if (sub === 0x00) {
      if (state.mode === 'APP') ackView.setUint16(16, state.slot, false)
      else ack[6] = 1
    } else if (sub === 0x01) {
      state.mode = 'BOOT'
      state.bootState = 0
      ack[18] = 3
    } else if (sub === 0x02) {
      state.beginSize = view.getUint32(10, false)
      state.beginCrc = view.getUint16(14, false)
      state.nextOffset = 0
      state.bootState = 1
      ack[7] = 1
      ack[18] = 1
    } else if (sub === 0x03) {
      state.dataFrames++
      const protocolLength = view.getUint16(1, true)
      const offset = view.getUint32(12, false)
      const dataLength = view.getUint16(16, false)
      const chunk = new Uint8Array(frame, 20, dataLength)
      state.dataLengths.push(dataLength)
      assert.equal(frame.byteLength, 3092)
      assert.equal(protocolLength, 20 + dataLength)
      assert.equal(view.getUint16(18, false), Utils.crc16Dnp(chunk))
      if (crcErrorOnce && !state.crcRejected) {
        state.crcRejected = true
        ack[6] = 3
      } else {
        assert.equal(offset, state.nextOffset)
        state.nextOffset += dataLength
        ackView.setUint32(12, state.nextOffset, false)
      }
    } else if (sub === 0x04) {
      state.bootState = 3
      ack[7] = 3
      ack[18] = 1
    } else if (sub === 0x05) {
      state.bootState = 0
      state.nextOffset = 0
      ack[7] = 0
    } else if (sub === 0x06) {
      state.selectedFactory = true
      state.slot = 1
      state.mode = 'APP'
      state.bootState = 0
      ack[18] = 3
    } else if (sub === 0x07) {
      if (state.bootState === 1) state.bootState = 2
      else if (state.bootState === 3) {
        state.bootState = 4
        state.mode = 'APP'
        state.slot = 2
      }
      ack[7] = state.bootState
      if (state.bootState === 4) ack[18] = 3
    }
    return ack.buffer
  }

  global.wx = {
    connectSocket({url}) {
      state.urls.push(url)
      const handlers = {open: [], message: [], error: [], close: []}
      const task = {
        onOpen(cb) { handlers.open.push(cb); queueMicrotask(cb) },
        onMessage(cb) { handlers.message.push(cb) },
        onError(cb) { handlers.error.push(cb) },
        onClose(cb) { handlers.close.push(cb) },
        send({data, success}) {
          const subcommand = new DataView(data).getUint8(4)
          state.frameLengths.push(data.byteLength)
          state.subcommands.push(subcommand)
          if (legacyInfoTimeoutOnce && subcommand === 0x00 &&
              !state.legacyInfoTimedOut) {
            state.legacyInfoTimedOut = true
            success({})
            return
          }
          if (state.mode === 'BOOT' && data.byteLength === 250 && subcommand === 0x00) {
            success({})
            return
          }
          if (wholeBoardPowerCutAtDataFrame && !state.powerCutDone &&
              subcommand === 0x03 &&
              state.dataFrames + 1 === wholeBoardPowerCutAtDataFrame) {
            state.dataFrames++
            state.powerCutDone = true
            state.mode = 'APP'
            state.slot = 1
            state.bootState = 0
            state.nextOffset = 0
            success({})
            queueMicrotask(() => handlers.close.forEach(cb => cb({reason: 'power off'})))
            return
          }
          const reply = ackFor(data)
          success({})
          queueMicrotask(() => handlers.message.forEach(cb => cb({data: reply})))
        },
        close() { handlers.close.forEach(cb => cb({})) },
      }
      return task
    },
    getFileSystemManager() {
      return {
        readFile({position, length, success}) {
          state.readCalls++
          success({data: image.slice(position, position + length).buffer})
        },
      }
    },
  }

  return {
    image, state,
    restore() { delete global.wx },
  }
}

test('CRC16/DNP标准测试向量为0xEA82', () => {
  assert.equal(Utils.crc16Dnp(Buffer.from('123456789')), 0xEA82)
})

test('314 APP1 BIN校验marker和VTOR', async () => {
  const mock = installMock()
  try {
    await validateApp1Bin('/tmp/app1.bin', mock.image.length)
    mock.image[0] = 0xE9
    await assert.rejects(validateApp1Bin('/tmp/esp.bin', mock.image.length), /不是当前314 APP1/)
  } finally {
    mock.restore()
  }
})

test('小程序以250字节进入BOOT并以3092字节帧完成APP1升级', async () => {
  const mock = installMock({crcErrorOnce: true})
  try {
    const progress = []
    const result = await new S32K314Ota().start({
      ip: '192.168.1.8', filePath: '/tmp/app1.bin', fileSize: mock.image.length,
      onProgress: value => progress.push(value),
    })
    assert.equal(result.slot, 'APP1')
    assert.equal(mock.state.beginSize, mock.image.length)
    assert.equal(mock.state.beginCrc, Utils.crc16Dnp(mock.image))
    assert.equal(mock.state.nextOffset, mock.image.length)
    assert.equal(mock.state.dataFrames, 3)
    assert.deepEqual(mock.state.dataLengths, [3072, 3072, 428])
    assert.equal(mock.state.readCalls, 1)
    assert.equal(progress.at(-1), 100)
    assert.deepEqual(mock.state.frameLengths.slice(0, 2), [250, 250])
    assert.ok(mock.state.frameLengths.slice(2, -1).every(length => length === 3092))
    assert.equal(mock.state.frameLengths.at(-1), 250)
    assert.ok(mock.state.urls.every(url => url === 'ws://192.168.1.8:8080/s32k314/ota/v1'))
  } finally {
    mock.restore()
  }
})

test('314 APP接收Factory指令并由BOOT完成最终切换', async () => {
  const mock = installMock()
  try {
    const statuses = []
    const result = await new S32K314Ota().resetToFactory({
      ip: '192.168.1.8',
      onStatus: status => statuses.push(status),
    })
    assert.equal(result.slot, 'Factory')
    assert.equal(mock.state.selectedFactory, true)
    assert.equal(mock.state.slot, 1)
    assert.deepEqual(mock.state.subcommands, [0x06])
    assert.deepEqual(mock.state.frameLengths, [250])
    assert.deepEqual(statuses, [
      '正在向314发送Factory复位指令…',
      '314已接受Factory请求，正在复位…',
      '314已复位到Factory',
    ])
  } finally {
    mock.restore()
  }
})

test('Factory启动初期INFO丢失一次仍可重新进入BOOT', async () => {
  const mock = installMock({legacyInfoTimeoutOnce: true})
  const realSetTimeout = global.setTimeout
  global.setTimeout = (callback, _delay, ...args) => realSetTimeout(callback, 0, ...args)
  try {
    const result = await new S32K314Ota().start({
      ip: '192.168.1.8', filePath: '/tmp/app1.bin', fileSize: mock.image.length,
    })
    assert.equal(result.slot, 'APP1')
    assert.deepEqual(mock.state.subcommands.slice(0, 3), [0x00, 0x00, 0x01])
  } finally {
    global.setTimeout = realSetTimeout
    mock.restore()
  }
})

test('ESP32和314整板在DATA阶段断电后以新会话重新完整升级', async () => {
  const mock = installMock({wholeBoardPowerCutAtDataFrame: 2})
  const realSetTimeout = global.setTimeout
  global.setTimeout = (callback, _delay, ...args) => realSetTimeout(callback, 0, ...args)
  try {
    const ota = new S32K314Ota()
    await assert.rejects(ota.start({
      ip: '192.168.1.8', filePath: '/tmp/app1.bin', fileSize: mock.image.length,
    }), /设备断电或314通信中断/)
    assert.equal(mock.state.slot, 1)
    assert.equal(mock.state.subcommands.includes(0x05), false)

    const secondStart = mock.state.subcommands.length
    const result = await ota.start({
      ip: '192.168.1.8', filePath: '/tmp/app1.bin', fileSize: mock.image.length,
    })
    assert.equal(result.slot, 'APP1')
    assert.equal(mock.state.nextOffset, mock.image.length)
    assert.deepEqual(mock.state.subcommands.slice(secondStart, secondStart + 2), [0x00, 0x01])
  } finally {
    global.setTimeout = realSetTimeout
    mock.restore()
  }
})

test('上次BOOT会话停在RECEIVING时先ABORT再开始新升级', async () => {
  const mock = installMock({staleBootSession: true})
  const realSetTimeout = global.setTimeout
  global.setTimeout = (callback, _delay, ...args) => realSetTimeout(callback, 0, ...args)
  try {
    const result = await new S32K314Ota().start({
      ip: '192.168.1.8', filePath: '/tmp/app1.bin', fileSize: mock.image.length,
    })
    assert.equal(result.slot, 'APP1')
    const abortIndex = mock.state.subcommands.indexOf(0x05)
    const idleStatusIndex = mock.state.subcommands.indexOf(0x07, abortIndex + 1)
    const beginIndex = mock.state.subcommands.indexOf(0x02)
    assert.ok(abortIndex >= 0 && abortIndex < idleStatusIndex && idleStatusIndex < beginIndex)
  } finally {
    global.setTimeout = realSetTimeout
    mock.restore()
  }
})
