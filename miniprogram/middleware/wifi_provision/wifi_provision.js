const WxBle = require('../wxble/wxble.js')

const MAGIC = [0x57, 0x43, 0x50, 0x31] // WCP1
const CHUNK_BYTES = 12 // 每帧最多 20 字节，兼容未协商大 MTU 的 BLE 连接
const SCAN_CHUNK_BYTES = 11 // 扫描结果帧头占 9 字节
const SCAN_RESULT_LIMIT = 12
const listeners = new Map()
let scanRequestId = 0

function toUtf8Bytes(text) {
  const encoded = encodeURIComponent(text)
  const bytes = []
  for (let i = 0; i < encoded.length; i++) {
    if (encoded[i] === '%') {
      bytes.push(parseInt(encoded.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      bytes.push(encoded.charCodeAt(i))
    }
  }
  return bytes
}

function buildCredentialFrames(ssid, password) {
  const ssidBytes = toUtf8Bytes(ssid)
  const passwordBytes = toUtf8Bytes(password)
  if (!ssidBytes.length || ssidBytes.length > 32 || passwordBytes.length > 64 ||
      (passwordBytes.length > 0 && passwordBytes.length < 8)) {
    throw new Error('WiFi 名称最多 32 字节；密码需为空或 8–64 字节')
  }
  const payload = [ssidBytes.length, passwordBytes.length, ...ssidBytes, ...passwordBytes]
  const count = Math.ceil(payload.length / CHUNK_BYTES)
  const frames = []
  for (let seq = 0; seq < count; seq++) {
    const chunk = payload.slice(seq * CHUNK_BYTES, (seq + 1) * CHUNK_BYTES)
    frames.push([...MAGIC, 0x01, seq, count, chunk.length, ...chunk])
  }
  return frames
}

async function sendCredentials(ssid, password) {
  const frames = buildCredentialFrames(ssid, password)
  for (const frame of frames) {
    if (!await WxBle.writeBLEData(frame)) {
      throw new Error('蓝牙发送失败，请确认车灯仍已连接')
    }
  }
}

async function queryStatus() {
  return WxBle.writeBLEData([...MAGIC, 0x02])
}

// 扫描由 ESP32 执行；不调用手机的 getWifiList，避免 iPhone 跳入系统设置。
function scanNearby(timeout = 15000) {
  const requestId = scanRequestId = (scanRequestId + 1) & 0xff
  return new Promise((resolve, reject) => {
    const chunks = new Map()
    let finished = false
    let timer
    const finish = (error, wifiList) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      WxBle.offBLEDataReceive('WCP1', onFrame)
      if (error) reject(error)
      else resolve(wifiList)
    }
    const onFrame = buffer => {
      const bytes = new Uint8Array(buffer)
      if (bytes.length < 6 || !MAGIC.every((value, i) => bytes[i] === value) || bytes[5] !== requestId) return
      if (bytes[4] === 0x82) {
        if (bytes.length < 10 || bytes.length > 20 || bytes[6] >= SCAN_RESULT_LIMIT ||
            bytes[8] < 1 || bytes[8] > 3 || bytes[7] >= bytes[8] ||
            bytes.length - 9 > SCAN_CHUNK_BYTES) return
        const index = bytes[6]
        const total = bytes[8]
        let entry = chunks.get(index)
        if (!entry) {
          entry = {total, parts: new Array(total)}
          chunks.set(index, entry)
        }
        if (entry.total === total) entry.parts[bytes[7]] = Array.from(bytes.slice(9))
      } else if (bytes[4] === 0x83 && bytes.length === 8) {
        if (bytes[6] !== 0) {
          finish(new Error(bytes[6] === 1 ? 'ESP32 正在连接 WiFi，请稍后重试' : 'ESP32 扫描热点失败，请重试'))
          return
        }
        const count = bytes[7]
        if (count > SCAN_RESULT_LIMIT) {
          finish(new Error('热点列表数据异常，请重新扫描'))
          return
        }
        try {
          const names = []
          for (let index = 0; index < count; index++) {
            const entry = chunks.get(index)
            if (!entry || entry.parts.filter(Boolean).length !== entry.total) throw new Error('热点列表数据不完整，请重新扫描')
            const raw = [].concat(...entry.parts)
            if (!raw.length || raw.length > 32) throw new Error('热点名称长度异常，请重新扫描')
            const name = decodeURIComponent(raw.map(value => `%${('0' + value.toString(16)).slice(-2)}`).join(''))
            if (!names.includes(name)) names.push(name)
          }
          finish(null, names.map(SSID => ({SSID})))
        } catch (error) {
          finish(error)
        }
      }
    }
    WxBle.onBLEDataReceive('WCP1', onFrame)
    timer = setTimeout(() => finish(new Error('ESP32 扫描超时，请确认蓝牙连接后重试')), timeout)
    Promise.resolve().then(() => WxBle.writeBLEData([...MAGIC, 0x03, requestId])).then(ok => {
      if (!ok) finish(new Error('蓝牙发送扫描请求失败，请重新连接车灯'))
    }).catch(error => finish(error))
  })
}

// OTA 重启后等待实际的联网结果；忽略启动和扫描阶段的中间状态。
function queryStatusAndWait(timeout = 15000) {
  return new Promise(resolve => {
    let timer
    const finish = status => {
      clearTimeout(timer)
      offStatus(listener)
      resolve(status)
    }
    const listener = status => {
      if (status.state === 1) return
      finish(status)
    }
    onStatus(listener)
    timer = setTimeout(() => finish(null), timeout)
    queryStatus().then(ok => {
      if (!ok) finish(null)
    }).catch(() => finish(null))
  })
}

function decodeStatus(buffer) {
  const bytes = new Uint8Array(buffer)
  if (bytes.length !== 10 || !MAGIC.every((value, i) => bytes[i] === value) || bytes[4] !== 0x81) {
    return null
  }
  return {
    state: bytes[5],
    ip: `${bytes[6]}.${bytes[7]}.${bytes[8]}.${bytes[9]}`,
  }
}

function onStatus(callback) {
  const listener = (buffer) => {
    const status = decodeStatus(buffer)
    if (status) callback(status)
  }
  listeners.set(callback, listener)
  WxBle.onBLEDataReceive('WCP1', listener)
}

function offStatus(callback) {
  const listener = listeners.get(callback)
  if (listener) {
    WxBle.offBLEDataReceive('WCP1', listener)
    listeners.delete(callback)
  }
}

module.exports = { buildCredentialFrames, sendCredentials, queryStatusAndWait, scanNearby, decodeStatus, onStatus, offStatus }
