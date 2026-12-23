const service = '55535343-FE7D-4AE5-8FA9-9FAFD205E455'
const rx = '49535343-1E4D-4BD9-BA61-23C647249616'
const tx = '49535343-8841-43F4-A8D4-ECBE34729BB3'
const listeners = new Map()
let deviceId = '', initialized = false, disconnected, pending

function call(name, args = {}) {
  return new Promise((resolve, reject) => wx[name]({...args, success: resolve, fail: reject}))
}

async function discover(onLost) {
  disconnected = onLost
  await call('openBluetoothAdapter')
  if (!initialized) {
    initialized = true
    wx.onBLEConnectionStateChange(e => {
      if (e.deviceId === deviceId && !e.connected) {
        deviceId = ''
        if (pending) pending.fail(Error('蓝牙已断开'))
        disconnected()
      }
    })
    wx.onBLECharacteristicValueChange(e => {
      if (e.deviceId !== deviceId || e.characteristicId.toUpperCase() !== tx) return
      const b = new Uint8Array(e.value)
      if ((b[0] === 89 || b[0] === 75) && b.length === 20 && pending && pending.id === b[1]) {
        pending.done(b)
      } else {
        const group = listeners.get(String.fromCharCode(...b.slice(0,4)))
        if (group) group.forEach(fn => fn(e.value))
      }
    })
  }
  const found = new Map()
  const receive = e => e.devices.forEach(d => {
    const name = d.localName || d.name || ''
    if (/^Y-Lock-[0-9A-F]{4}$/.test(name)) found.set(d.deviceId, {name, id:d.deviceId})
  })
  wx.onBluetoothDeviceFound(receive)
  try {
    await call('startBluetoothDevicesDiscovery')
    await new Promise(r => setTimeout(r, 3500))
    return Array.from(found.values())
  } finally {
    wx.offBluetoothDeviceFound(receive)
    wx.stopBluetoothDevicesDiscovery({})
  }
}

async function connect(id) {
  await call('createBLEConnection', {deviceId:id, timeout:12000})
  deviceId = id
  const {services} = await call('getBLEDeviceServices', {deviceId})
  if (!services.some(s => s.uuid.toUpperCase() === service)) throw Error('没有找到锁服务')
  await call('getBLEDeviceCharacteristics', {deviceId, serviceId:service})
  await call('notifyBLECharacteristicValueChange', {
    deviceId, serviceId:service, characteristicId:tx, state:true
  })
}

function close() {
  if (deviceId) wx.closeBLEConnection({deviceId})
}

async function writeBLEData(bytes) {
  if (!deviceId) return false
  await call('writeBLECharacteristicValue', {
    deviceId, serviceId:service, characteristicId:rx, value:new Uint8Array(bytes).buffer, writeType:'write'
  })
  return true
}

function exchange(frame) {
  return new Promise((resolve, reject) => {
    if (pending) return reject(Error('蓝牙忙'))
    const timer = setTimeout(() => job.fail(Error('等待设备超时')), 6000)
    function finish(fn, result) {
      if (pending !== job) return
      pending = null
      clearTimeout(timer)
      fn(result)
    }
    const job = pending = {
      id:frame[1], done:b => finish(resolve, b), fail:e => finish(reject,e)
    }
    writeBLEData(frame).then(ok => { if (!ok) job.fail(Error('请先连接蓝牙')) }).catch(job.fail)
  })
}

function onBLEDataReceive(group, fn) {
  if (!listeners.has(group)) listeners.set(group, new Set())
  listeners.get(group).add(fn)
}
function offBLEDataReceive(group, fn) {
  if (listeners.has(group)) listeners.get(group).delete(fn)
}

module.exports = {discover, connect, close, exchange, writeBLEData, onBLEDataReceive, offBLEDataReceive}
