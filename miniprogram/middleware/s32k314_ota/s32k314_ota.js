const Utils = require('../utils/utils.js')

const PORT = 8080
const PATH = '/s32k314/ota/v1'
const LEGACY_FRAME_BYTES = 250
const FRAME_BYTES = 3092
const ACK_BYTES = 20
const DATA_MAX = 3072
const CONTROL_ACK_TIMEOUT_MS = 8000
const DATA_ACK_TIMEOUT_MS = 8000
const LEGACY_INFO_ATTEMPTS = 2
const APP1_MAX_SIZE = 0x294000
const APP1_VTOR = 0x00540800

const SUB_INFO = 0x00
const SUB_ENTER_BOOT = 0x01
const SUB_BEGIN = 0x02
const SUB_DATA = 0x03
const SUB_END = 0x04
const SUB_ABORT = 0x05
const SUB_SELECT_FACTORY = 0x06
const SUB_STATUS = 0x07

const STATUS_OK = 0
const STATUS_NOT_READY = 2
const STATUS_CRC_ERROR = 3
const STATUS_OFFSET_ERROR = 4
const ACTION_WAIT = 1
const ACTION_REBOOT = 3
const STATE_RECEIVING = 2
const STATE_COMPLETE = 4
const STATE_IDLE = 0
const SLOT_FACTORY = 1
const SLOT_APP1 = 2

const STATUS_TEXT = {
  1: '314拒绝了协议帧',
  2: '314尚未准备好',
  3: '314报告CRC校验失败',
  4: '314报告分包偏移错误',
  5: '314 Flash操作失败',
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function asArrayBuffer(data) {
  if (data instanceof ArrayBuffer) return data
  if (ArrayBuffer.isView(data)) {
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
  }
  return null
}

class RawSocket {
  constructor(task) {
    this.task = task
    this.queue = []
    this.waiter = null
    this.closed = false
    task.onMessage(event => {
      const data = asArrayBuffer(event.data)
      if (!data) return this.fail(new Error('ESP32返回了非二进制314应答'))
      if (this.waiter) {
        const waiter = this.waiter
        this.waiter = null
        clearTimeout(waiter.timer)
        waiter.resolve(data)
      } else {
        this.queue.push(data)
      }
    })
    task.onError(() => this.fail(new Error('314升级WebSocket连接失败')))
    task.onClose(() => this.fail(new Error('314升级WebSocket已断开')))
  }

  fail(error) {
    this.closed = true
    if (this.waiter) {
      const waiter = this.waiter
      this.waiter = null
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }

  receive(timeout = 3000) {
    if (this.queue.length) return Promise.resolve(this.queue.shift())
    if (this.closed) return Promise.reject(new Error('314升级WebSocket已断开'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null
        reject(new Error('等待314应答超时'))
      }, timeout)
      this.waiter = {resolve, reject, timer}
    })
  }

  send(data) {
    if (this.closed) return Promise.reject(new Error('314升级WebSocket已断开'))
    return new Promise((resolve, reject) => {
      this.task.send({data, success: resolve, fail: reject})
    })
  }

  close() {
    if (!this.closed) this.task.close({})
    this.fail(new Error('314升级WebSocket已关闭'))
  }
}

function connect(ip) {
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip || '')) {
    return Promise.reject(new Error('ESP32 IP地址无效，请重新查询配网状态'))
  }
  return new Promise((resolve, reject) => {
    const endpoint = `ws://${ip}:${PORT}${PATH}`
    let task
    let finished = false
    let timer
    const done = (error) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      if (error) {
        if (task) task.close({})
        reject(error)
      } else {
        resolve(new RawSocket(task))
      }
    }
    const connectionError = error => {
      const detail = error && (error.errMsg || error.message || error.code)
      if (/url not in domain list/i.test(String(detail || ''))) {
        return new Error(`微信未放行局域网地址${ip}:${PORT}`)
      }
      return new Error(`无法连接ESP32的314升级通道${detail ? `：${detail}` : ''}`)
    }
    try {
      task = wx.connectSocket({
        url: endpoint,
        timeout: 10000,
        fail: error => done(connectionError(error)),
      })
    } catch (error) {
      done(connectionError(error))
      return
    }
    if (!task) return done(connectionError({message: 'WebSocket未创建'}))
    timer = setTimeout(() => done(connectionError({message: '连接超时'})), 10000)
    task.onOpen(() => done())
    task.onError(error => done(connectionError(error)))
    task.onClose(error => done(connectionError(error || {message: '连接已关闭'})))
  })
}

function makeFrame(subcommand, session, length, frameBytes = FRAME_BYTES) {
  const frame = new Uint8Array(frameBytes)
  const view = new DataView(frame.buffer)
  frame[0] = 0x5A
  view.setUint16(1, length, true)
  frame[3] = 0x04
  frame[4] = subcommand
  frame[5] = 0x01
  if (length >= 10) view.setUint32(6, session >>> 0, false)
  return frame
}

function makeBegin(session, size, crc) {
  const frame = makeFrame(SUB_BEGIN, session, 16)
  const view = new DataView(frame.buffer)
  view.setUint32(10, size >>> 0, false)
  view.setUint16(14, crc, false)
  return frame
}

function makeData(session, seq, offset, bytes) {
  const frame = makeFrame(SUB_DATA, session, 20 + bytes.length)
  const view = new DataView(frame.buffer)
  view.setUint16(10, seq, false)
  view.setUint32(12, offset >>> 0, false)
  view.setUint16(16, bytes.length, false)
  view.setUint16(18, Utils.crc16Dnp(bytes), false)
  frame.set(bytes, 20)
  return frame
}

function parseAck(buffer, subcommand) {
  const bytes = new Uint8Array(buffer)
  if (bytes.length !== ACK_BYTES || bytes[0] !== 0x53 || bytes[1] !== 0x4F ||
      bytes[2] !== 0x54 || bytes[3] !== 0x41 || bytes[4] !== 1 ||
      bytes[5] !== subcommand) {
    throw new Error('314返回了无效SOTA应答')
  }
  const view = new DataView(buffer)
  return {
    subcommand,
    status: bytes[6],
    state: bytes[7],
    session: view.getUint32(8, false),
    nextOffset: view.getUint32(12, false),
    detail: view.getUint16(16, false),
    action: bytes[18],
    error: bytes[19],
  }
}

async function exchange(socket, frame, subcommand, timeout = CONTROL_ACK_TIMEOUT_MS) {
  await socket.send(frame.buffer)
  return parseAck(await socket.receive(timeout), subcommand)
}

function requireOk(ack, operation) {
  if (ack.status !== STATUS_OK) {
    throw new Error(`${operation}失败：${STATUS_TEXT[ack.status] || `状态${ack.status}`}`)
  }
  return ack
}

function validateApp1Header(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 16) {
    throw new Error('314 APP1 BIN文件过短')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes[0] !== 0xA5 || bytes[1] !== 0x5A ||
      bytes[2] !== 0xA5 || bytes[3] !== 0x5A ||
      view.getUint32(12, true) !== APP1_VTOR) {
    throw new Error('不是当前314 APP1分区的有效BIN')
  }
  return true
}

async function validateApp1Bin(filePath, fileSize) {
  if (!fileSize || fileSize > APP1_MAX_SIZE) throw new Error('314 APP1 BIN大小不正确')
  const buffer = await Utils.readFileChunk(filePath, 0, 16)
  if (!(buffer instanceof ArrayBuffer)) throw new Error('314 APP1 BIN文件过短')
  return validateApp1Header(new Uint8Array(buffer))
}

async function readApp1Image(filePath, fileSize, checkCancelled) {
  if (!fileSize || fileSize > APP1_MAX_SIZE) throw new Error('314 APP1 BIN大小不正确')
  if (checkCancelled()) throw new Error('已取消314升级')
  const buffer = await Utils.readFileChunk(filePath, 0, fileSize)
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength !== fileSize) {
    throw new Error('读取314 BIN文件失败')
  }
  const bytes = new Uint8Array(buffer)
  validateApp1Header(bytes)
  if (checkCancelled()) throw new Error('已取消314升级')
  return bytes
}

function calculateImageCrc(bytes, checkCancelled) {
  let crc = 0
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    if (checkCancelled()) throw new Error('已取消314升级')
    crc = Utils.crc16DnpUpdate(crc, bytes.subarray(offset, offset + 32768))
  }
  return (~crc) & 0xFFFF
}

async function waitForBoot(socket, session, checkCancelled) {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (checkCancelled()) throw new Error('已取消314升级')
    try {
      const ack = await exchange(socket, makeFrame(SUB_STATUS, session, 10), SUB_STATUS)
      if (ack.status === STATUS_OK) return ack
    } catch (error) {
      if (socket.closed) throw error
      // 314复位窗口内SPI可能暂时无应答，继续查询。
    }
    await delay(250)
  }
  throw new Error('314未进入BOOT，请检查BOOT和SPI日志')
}

async function enterBoot(socket, session, checkCancelled) {
  /* 运行中的APP/Factory仍使用250字节；进入新版BOOT后再切换3092字节。 */
  let info = null
  for (let attempt = 0; attempt < LEGACY_INFO_ATTEMPTS && !info; attempt++) {
    if (checkCancelled()) throw new Error('已取消314升级')
    try {
      info = await exchange(socket,
        makeFrame(SUB_INFO, session, 10, LEGACY_FRAME_BYTES), SUB_INFO)
    } catch (error) {
      if (socket.closed || error.message !== '等待314应答超时') throw error
      if (attempt + 1 < LEGACY_INFO_ATTEMPTS) await delay(300)
    }
  }

  /* 两次兼容INFO均无应答时，才按“314可能已在BOOT”使用大帧STATUS确认。 */
  if (!info) return waitForBoot(socket, session, checkCancelled)

  requireOk(info, '查询314运行镜像')
  requireOk(await exchange(socket,
                           makeFrame(SUB_ENTER_BOOT, session, 10, LEGACY_FRAME_BYTES),
                           SUB_ENTER_BOOT), '请求314进入BOOT')
  /* 等314完成APP复位、BOOT初始化并重新挂接LPSPI接收，避免首个STATUS落在复位窗口。 */
  await delay(2000)
  return waitForBoot(socket, session, checkCancelled)
}

async function waitForReceiving(socket, session, checkCancelled) {
  const deadline = Date.now() + 120000
  while (Date.now() < deadline) {
    if (checkCancelled()) throw new Error('已取消314升级')
    let ack
    try {
      ack = await exchange(socket, makeFrame(SUB_STATUS, session, 10), SUB_STATUS)
    } catch (error) {
      if (socket.closed) throw error
      // 同Bank擦除期间可能错过一次SPI STATUS，下一轮继续查询。
      await delay(200)
      continue
    }
    requireOk(ack, '等待314擦除')
    if (ack.state === STATE_RECEIVING) return ack
    await delay(200)
  }
  throw new Error('等待314擦除APP1超时')
}

async function waitForComplete(socket, session, checkCancelled) {
  for (let attempt = 0; attempt < 600; attempt++) {
    if (checkCancelled()) throw new Error('已取消314升级')
    let ack
    try {
      ack = await exchange(socket, makeFrame(SUB_STATUS, session, 10), SUB_STATUS)
    } catch (error) {
      if (socket.closed || error.message !== '等待314应答超时') throw error
      await delay(200)
      continue
    }
    requireOk(ack, '等待314整包校验')
    if ((ack.state === STATE_COMPLETE) && (ack.action === ACTION_REBOOT)) return ack
    await delay(200)
  }
  throw new Error('等待314整包校验超时')
}

async function queryRunningSlot(ip, expectedSlot, checkCancelled) {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (checkCancelled()) throw new Error('已取消314操作')
    let socket
    try {
      socket = await connect(ip)
      /* 复位后的APP1/Factory恢复使用250字节SPI事务，查询运行槽位必须走兼容帧。 */
      const ack = await exchange(socket,
        makeFrame(SUB_INFO, 1, 10, LEGACY_FRAME_BYTES), SUB_INFO)
      if ((ack.status === STATUS_OK) && (ack.detail === expectedSlot)) return ack
    } catch (_) {
      // 314复位期间允许SPI暂时无应答。
    } finally {
      if (socket) socket.close()
    }
    await delay(300)
  }
  throw new Error(expectedSlot === SLOT_APP1 ? '314未启动APP1' : '314未启动Factory')
}

class S32K314Ota {
  constructor() {
    this.cancelled = false
    this.socket = null
    this.session = 0
  }

  cancel() {
    this.cancelled = true
  }

  async start({ip, filePath, fileSize, onStatus = () => {}, onProgress = () => {}}) {
    this.cancelled = false
    onStatus('正在预读314 APP1固件…')
    const imageBytes = await readApp1Image(filePath, fileSize, () => this.cancelled)
    onStatus('正在计算314 APP1整包CRC…')
    const imageCrc = calculateImageCrc(imageBytes, () => this.cancelled)
    this.session = ((Date.now() ^ Math.floor(Math.random() * 0xFFFFFFFF)) >>> 0) || 1
    let completed = false

    try {
      this.socket = await connect(ip)
      onStatus('正在请求314进入BOOT…')
      const bootStatus = await enterBoot(this.socket, this.session, () => this.cancelled)
      /*
       * 断电或旧WebSocket中断后，314可能仍保持上一次BOOT RAM会话。
       * 新BEGIN不继承旧偏移；确认BOOT可应答后，只对非IDLE状态发ABORT清理。
       */
      if (bootStatus.state !== STATE_IDLE) {
        onStatus('正在清理314上次未完成会话…')
        const aborted = requireOk(await exchange(
          this.socket, makeFrame(SUB_ABORT, this.session, 10), SUB_ABORT),
        '清理314旧升级会话')
        if (aborted.state !== STATE_IDLE) throw new Error('314旧升级会话未清理')
        /*
         * ABORT ACK只证明协议上下文已清零。再完成一次STATUS事务，
         * 确认BOOT已重新挂载3092字节接收，避免新BEGIN紧跟ABORT ACK被拒绝。
         */
        await delay(20)
        const idleStatus = requireOk(await exchange(
          this.socket, makeFrame(SUB_STATUS, this.session, 10), SUB_STATUS),
        '确认314旧会话清理')
        if (idleStatus.state !== STATE_IDLE) throw new Error('314旧升级会话未清理')
        await delay(20)
      }

      onStatus('314正在擦除APP1分区…')
      const begin = await exchange(this.socket,
        makeBegin(this.session, fileSize, imageCrc), SUB_BEGIN)
      requireOk(begin, '314开始升级')
      if (begin.action === ACTION_WAIT || begin.state !== STATE_RECEIVING) {
        await waitForReceiving(this.socket, this.session, () => this.cancelled)
      }

      onStatus('正在向314传输APP1…')
      let offset = 0
      while (offset < fileSize) {
        if (this.cancelled) throw new Error('已取消314升级')
        const length = Math.min(DATA_MAX, fileSize - offset)
        const bytes = imageBytes.subarray(offset, offset + length)
        const frame = makeData(this.session, Math.floor(offset / DATA_MAX) & 0xFFFF,
                               offset, bytes)
        let accepted = false
        for (let attempt = 0; attempt < 3 && !accepted; attempt++) {
          let ack
          try {
            ack = await exchange(this.socket, frame, SUB_DATA, DATA_ACK_TIMEOUT_MS)
          } catch (error) {
            if (!this.socket.closed && error.message === '等待314应答超时' && attempt < 2) {
              continue
            }
            throw error
          }
          if (ack.status === STATUS_OK) {
            if (ack.nextOffset <= offset || ack.nextOffset > fileSize) {
              throw new Error('314返回的写入偏移无效')
            }
            offset = ack.nextOffset
            accepted = true
          } else if (ack.status === STATUS_OFFSET_ERROR) {
            if (ack.nextOffset > fileSize) throw new Error('314返回的期望偏移无效')
            offset = ack.nextOffset
            accepted = true
          } else if ((ack.status === STATUS_NOT_READY) ||
                     (ack.status === STATUS_CRC_ERROR)) {
            await delay(100)
          } else {
            requireOk(ack, '314写入APP1')
          }
        }
        if (!accepted) throw new Error('314 DATA分包重试失败')
        onProgress(Math.floor(offset * 100 / fileSize))
      }

      onStatus('传输完成，314正在校验整包CRC…')
      requireOk(await exchange(this.socket, makeFrame(SUB_END, this.session, 10),
                               SUB_END), '结束314传输')
      await waitForComplete(this.socket, this.session, () => this.cancelled)
      completed = true
      this.socket.close()
      this.socket = null

      onStatus('314正在复位并启动APP1…')
      await delay(800)
      await queryRunningSlot(ip, SLOT_APP1, () => this.cancelled)
      onProgress(100)
      onStatus(`314 APP1升级成功，CRC 0x${imageCrc.toString(16).toUpperCase().padStart(4, '0')}`)
      return {slot: 'APP1', imageCrc, fileSize}
    } catch (error) {
      const transportInterrupted = error && /WebSocket.*(断开|连接失败)|等待314应答超时/.test(
        error.message || '')
      /*
       * SPI应答超时通常表示314已经掉电或复位到Factory。此时不能再发送3092字节
       * BOOT ABORT帧，否则Factory无法接收，并延迟ESP32释放本次独占SPI会话。
       */
      if (!transportInterrupted && !completed && this.socket &&
          !this.socket.closed && this.session) {
        try {
          await exchange(this.socket, makeFrame(SUB_ABORT, this.session, 10), SUB_ABORT, 1000)
        } catch (_) {}
      }
      if (transportInterrupted) {
        throw new Error('设备断电或314通信中断，请恢复供电后重新开始升级')
      }
      throw error
    } finally {
      if (this.socket) this.socket.close()
      this.socket = null
      this.session = 0
    }
  }

  async resetToFactory({ip, onStatus = () => {}}) {
    this.cancelled = false
    this.session = ((Date.now() ^ 0x314FAC7) >>> 0) || 1
    try {
      this.socket = await connect(ip)
      onStatus('正在向314发送Factory复位指令…')
      /* 新版APP直接接收0x06，并把Factory请求通过保留SRAM交给BOOT。 */
      const ack = await exchange(this.socket,
        makeFrame(SUB_SELECT_FACTORY, this.session, 10, LEGACY_FRAME_BYTES),
        SUB_SELECT_FACTORY)
      requireOk(ack, '切换314到Factory')
      if (ack.action !== ACTION_REBOOT) throw new Error('314未接受Factory复位请求')
      onStatus('314已接受Factory请求，正在复位…')
      this.socket.close()
      this.socket = null
      /* APP在复位前已确认请求；不再等待Factory启动后通过INFO二次回查。 */
      onStatus('314已复位到Factory')
      return {slot: 'Factory'}
    } finally {
      if (this.socket) this.socket.close()
      this.socket = null
      this.session = 0
    }
  }
}

module.exports = {
  S32K314Ota,
  validateApp1Bin,
  makeFrame,
  makeBegin,
  makeData,
  parseAck,
}
