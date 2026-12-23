// BLE 只授权；固定 factory 接收完整 APP BIN 并写入 ota_0。
const WxBle = require('../wxble/wxble.js')
const WifiProvision = require('../wifi_provision/wifi_provision.js')
const Utils = require('../utils/utils.js')

const PORT = 8080
const PATH = '/ota/v1'
const OTA_WINDOW_CHUNKS = 4 // 首块校验通过后，最多允许 4 块已发送但尚未确认
const BLE_MAGIC = [0x45, 0x4f, 0x54, 0x41] // EOTA
const ERROR_TEXT = {
  WIFI: 'ESP32 的 WiFi 已断开',
  AUTH: '升级授权已失效，请重新开始',
  BUSY: 'ESP32 正在处理另一项升级',
  SIZE: '固件长度不正确或超出 APP 分区',
  STATE: '当前固件尚未完成首启验证，暂不能再次升级',
  SESSION: '升级会话已失效',
  OFFSET: '固件分块偏移错误',
  IMAGE: '不是适用于此 ESP32 的有效 APP 固件',
  FLASH: 'ESP32 写入 Flash 失败',
  FACTORY: '请先切换到 ESP32 出厂升级模式',
}

function protocolError(message) {
  if (message && message.op === 'ERROR') {
    throw new Error(ERROR_TEXT[message.code] || `设备拒绝升级：${message.code}`)
  }
  return message
}

function requestToken() {
  if (!WxBle.isBLEConnected()) return Promise.reject(new Error('请先连接 ESP32 蓝牙'))
  return new Promise((resolve, reject) => {
    let finished = false
    let timer
    const finish = (error, value) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      WxBle.offBLEDataReceive('EOTA', listener)
      if (error) reject(error)
      else resolve(value)
    }
    const listener = (buffer) => {
      const bytes = new Uint8Array(buffer)
      if (bytes.length !== 9 || !BLE_MAGIC.every((item, i) => bytes[i] === item)) return
      if (bytes[4] !== 0x81) return finish(new Error('ESP32 未连接 WiFi，无法授权升级'))
      const token = new DataView(buffer).getUint32(5, true)
      finish(null, token)
    }
    WxBle.onBLEDataReceive('EOTA', listener)
    timer = setTimeout(() => finish(new Error('等待 ESP32 升级授权超时')), 5000)
    WxBle.writeBLEData([...BLE_MAGIC, 0x01]).then(ok => {
      if (!ok) finish(new Error('蓝牙发送升级授权失败'))
    }).catch(error => finish(error))
  })
}

class OtaSocket {
  constructor(task) {
    this.task = task
    this.queue = []
    this.waiter = null
    this.closed = false
    task.onMessage(event => {
      let message
      try {
        message = JSON.parse(event.data)
      } catch (_) {
        this.fail(new Error('ESP32 返回了无效协议数据'))
        return
      }
      if (this.waiter) {
        const waiter = this.waiter
        this.waiter = null
        clearTimeout(waiter.timer)
        waiter.resolve(message)
      } else {
        this.queue.push(message)
      }
    })
    task.onError(() => this.fail(new Error('WebSocket 连接失败')))
    task.onClose(() => this.fail(new Error('WebSocket 已断开')))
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

  receive(timeout = 15000) {
    if (this.queue.length) return Promise.resolve(protocolError(this.queue.shift()))
    if (this.closed) return Promise.reject(new Error('WebSocket 已断开'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null
        reject(new Error('等待 ESP32 响应超时'))
      }, timeout)
      this.waiter = {resolve: value => {
        try { resolve(protocolError(value)) } catch (error) { reject(error) }
      }, reject, timer}
    })
  }

  send(data) {
    if (this.closed) return Promise.reject(new Error('WebSocket 已断开'))
    return new Promise((resolve, reject) => {
      this.task.send({data, success: resolve, fail: reject})
    })
  }

  close() {
    this.fail(new Error('WebSocket 已关闭'))
    this.task.close({})
  }
}

function connect(ip) {
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip || '')) {
    return Promise.reject(new Error('ESP32 IP 地址无效，请重新查询配网状态'))
  }
  return new Promise((resolve, reject) => {
    // 只连接设备局域网地址，不经过云端。发布版能否使用 ws:// 需真机审核验证。
    const endpoint = `ws://${ip}:${PORT}${PATH}`
    const connectionError = (reason) => {
      const detail = reason && (reason.errMsg || reason.message || reason.code)
      if (/url not in domain list/i.test(String(detail || ''))) {
        return new Error(`微信未放行局域网地址 ${ip}:${PORT}（${detail}）；请确认手机与 ESP32 是否在同一 WiFi 网段`)
      }
      return new Error(`无法连接 ESP32 ${ip}:${PORT}${detail ? `：${detail}` : ''}`)
    }
    let task
    let finished = false
    let timer
    function done(error) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      if (error) {
        if (task) task.close({})
        reject(error)
      } else {
        resolve(new OtaSocket(task))
      }
    }
    try {
      task = wx.connectSocket({
        url: endpoint, timeout: 10000,
        fail: error => done(connectionError(error)),
      })
    } catch (error) {
      done(connectionError(error))
      return
    }
    if (finished) return
    if (!task) {
      done(connectionError({message: '微信未创建 WebSocket 连接'}))
      return
    }
    timer = setTimeout(() => done(connectionError({message: '连接超时'})), 10000)
    task.onOpen(() => done())
    task.onError(error => done(connectionError(error)))
    task.onClose(error => done(connectionError(error || {message: 'WebSocket 已关闭'})))
  })
}

function expectOp(message, op) {
  if (!message || message.op !== op) throw new Error(`ESP32 协议响应异常：期望 ${op}`)
  return message
}

async function queryInfo(ip) {
  const socket = await connect(ip)
  try {
    await socket.send(JSON.stringify({op: 'INFO'}))
    return expectOp(await socket.receive(), 'INFO')
  } finally {
    socket.close()
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function encodeChunk(session, offset, bytes) {
  const payload = new Uint8Array(8 + bytes.byteLength)
  const view = new DataView(payload.buffer)
  view.setUint32(0, session, true)
  view.setUint32(4, offset, true)
  payload.set(new Uint8Array(bytes), 8)
  return payload.buffer
}

// 扩展名不能证明文件内容；先检查 ESP 镜像魔数，芯片和项目仍由设备预检。
async function validateAppBin(filePath) {
  const bytes = await Utils.readFileChunk(filePath, 0, 1)
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength < 1) {
    throw new Error('升级文件太短或无法读取')
  }
  if (new Uint8Array(bytes)[0] !== 0xE9) throw new Error('不是有效的 ESP32 APP BIN')
}

class Esp32Ota {
  constructor() {
    this.cancelled = false
    this.socket = null
  }

  cancel() {
    this.cancelled = true
    if (this.socket) {
      // 关闭连接会让 ESP32 的 close 回调立即中止未完成的写入。
      this.socket.close()
    }
  }

  async refreshConnection(getIp, fallbackIp) {
    // 两次重启都会断开 BLE；重连原设备后查询新 IP，避免只依赖旧 DHCP 地址。
    if (!WxBle.isBLEConnected()) {
      try { await WxBle.reconnectLastBLEDevice() } catch (_) { /* 下轮继续尝试 */ }
    }
    if (WxBle.isBLEConnected()) {
      const status = await WifiProvision.queryStatusAndWait()
      if (status && status.state === 2) return status.ip
    }
    return getIp() || fallbackIp
  }

  async enterFactory(ip, getIp, onStatus) {
    const token = await requestToken()
    const socket = this.socket = await connect(ip)
    let prepareSent = false
    try {
      await socket.send(JSON.stringify({op: 'PREPARE', proto: 1, token}))
      prepareSent = true
      const ready = expectOp(await socket.receive(), 'FACTORY_READY')
      if (ready.reboot !== true) throw new Error('ESP32 出厂模式响应无效')
    } catch (error) {
      // 分区选择已经写入 otadata 时，重启可能抢在 PREPARE 回包前断开连接。
      if (!prepareSent || !/WebSocket|等待 ESP32 响应超时/.test(error.message || '')) throw error
    } finally {
      socket.close()
      this.socket = null
    }

    onStatus('正在切换出厂升级模式；蓝牙会短暂断开，正在自动重连…')
    // ESP32 在回包约 800 ms 后重启；先避开这段窗口，防止仍在 factory 时提前判成功。
    await delay(1500)
    const deadline = Date.now() + 90000
    while (Date.now() < deadline) {
      if (this.cancelled) throw new Error('已取消升级')
      const currentIp = await this.refreshConnection(getIp, ip)
      try {
        const info = await queryInfo(currentIp)
        if (info.mode === 'FACTORY' && WxBle.isBLEConnected()) {
          return {ip: currentIp, info}
        }
      } catch (_) {
        // 重启与 WiFi 重新获取地址期间不可达，继续尝试。
      }
      await delay(2000)
    }
    throw new Error('ESP32 未进入出厂升级模式；请检查蓝牙、WiFi 和串口日志')
  }

  // 手动复位只切换启动分区，不接收或写入升级包；沿用 OTA 的 BLE 授权与重连链路。
  async resetToFactory({ip, getIp = () => ip, onStatus = () => {}}) {
    this.cancelled = false
    return this.enterFactory(ip, getIp, onStatus)
  }

  async start({ip, filePath, fileSize, getIp = () => ip,
               onStatus = () => {},
               onProgress = () => {}, onDeviceInfo = () => {}}) {
    if (!filePath || !Number.isSafeInteger(fileSize) || fileSize <= 0) {
      throw new Error('请先选择有效的 ESP32 BIN 文件')
    }
    this.cancelled = false
    onStatus('正在查询 ESP32 当前启动分区…')
    const initialInfo = await queryInfo(ip)
    if (initialInfo.proto !== 1 || initialInfo.type !== 'ESP32_APP' ||
        (initialInfo.mode !== 'FACTORY' && initialInfo.mode !== 'APP')) {
      throw new Error('ESP32 未使用 factory + ota_0 分区协议；需先串口烧录新分区表和出厂 APP')
    }
    if (fileSize > initialInfo.maxSize) throw new Error('升级包大小超过 ESP32 APP 分区')
    onDeviceInfo(initialInfo)
    let activeIp = ip
    let factoryInfo = initialInfo
    if (initialInfo.mode === 'APP') {
      const prepared = await this.enterFactory(ip, getIp, onStatus)
      activeIp = prepared.ip
      factoryInfo = prepared.info
      onDeviceInfo(factoryInfo)
    }
    if (this.cancelled) throw new Error('已取消升级')
    const token = await requestToken()
    onStatus('正在连接 ESP32…')
    const socket = this.socket = await connect(activeIp)
    let complete
    let endRequested = false
    try {
      if (this.cancelled) throw new Error('已取消升级')
      await socket.send(JSON.stringify({
        op: 'BEGIN', proto: 1, type: 'ESP32_APP', token, size: fileSize,
      }))
      const ready = expectOp(await socket.receive(), 'READY')
      const session = ready.session
      if (!Number.isInteger(session) || !Number.isInteger(ready.maxChunk) ||
          ready.maxChunk < 288 || ready.maxChunk > 8192) throw new Error('ESP32 分块参数无效')
      onStatus(`factory ${factoryInfo.version} 正在写入 ota_0…`)
      const responseTimeout = 30000
      let sentOffset = 0
      let confirmedOffset = 0
      const inFlight = []
      while (confirmedOffset < fileSize) {
        if (this.cancelled) throw new Error('已取消升级')
        // 首块需先让设备确认镜像和版本；此后填满小窗口，不逐块等待 ACK。
        const windowSize = confirmedOffset === 0 ? 1 : OTA_WINDOW_CHUNKS
        while (sentOffset < fileSize && inFlight.length < windowSize) {
          const length = Math.min(ready.maxChunk, fileSize - sentOffset)
          const bytes = await Utils.readFileChunk(filePath, sentOffset, length)
          if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== length) {
            throw new Error('读取 BIN 文件分块失败')
          }
          await socket.send(encodeChunk(session, sentOffset, bytes))
          sentOffset += length
          inFlight.push(sentOffset)
        }
        if (this.cancelled) throw new Error('已取消升级')
        const ack = expectOp(await socket.receive(responseTimeout), 'ACK')
        const expectedOffset = inFlight.shift()
        if (ack.offset !== expectedOffset) throw new Error('ESP32 确认偏移与发送长度不一致')
        confirmedOffset = expectedOffset
        // ACK 表示设备已写入该块；进度到 100% 仍须等待校验和重启确认。
        onProgress(Math.floor(confirmedOffset * 100 / fileSize))
      }
      onStatus('传输完成，ESP32 正在校验并重启；蓝牙会再次短暂断开…')
      endRequested = true
      await socket.send(JSON.stringify({
        op: 'END', session,
      }))
      complete = expectOp(await socket.receive(responseTimeout), 'COMPLETE')
    } catch (error) {
      if (this.cancelled) throw new Error('已取消升级')
      if (!endRequested || !/WebSocket|等待 ESP32 响应超时/.test(error.message || '')) throw error
      // END 的回包可能在设备切换启动分区后丢失，需以重连后的运行状态判定。
      complete = null
      onStatus('设备重启期间连接中断，正在核实实际运行版本…')
    } finally {
      socket.close()
      this.socket = null
    }

    // 传输 100% 不等于升级成功；必须重新连接并确认实际运行版本。
    const deadline = Date.now() + 90000
    while (Date.now() < deadline) {
      if (this.cancelled) throw new Error('已取消升级')
      await delay(2000)
      try {
        const currentIp = await this.refreshConnection(getIp, activeIp)
        const info = await queryInfo(currentIp)
        if (this.cancelled) throw new Error('已取消升级')
        // ESP_OTA_IMG_VALID=2。PENDING_VERIFY 时尚可能回滚，不能提前报成功。
        const targetMatches = complete
          ? info.version === complete.version && info.slot === complete.slot
          : info.slot === 'ota_0'
        if (targetMatches && info.state === 2) {
          onStatus(`ESP32 已运行目标版本 ${info.version}`)
          return info
        }
      } catch (_) {
        // 设备重启与重新连接热点期间不可达，继续等待。
      }
    }
    throw new Error('未确认目标固件在 ota_0 运行；设备可能已回退到 factory，请检查串口日志')
  }
}

module.exports = {Esp32Ota, validateAppBin}
