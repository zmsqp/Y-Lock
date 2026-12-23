const assert = require('node:assert/strict')
const {test} = require('node:test')
const WxBle = require('../middleware/wxble/wxble.js')
const WifiProvision = require('../middleware/wifi_provision/wifi_provision.js')

let pageDefinition
global.Page = definition => { pageDefinition = definition }
require('../pages/update/update.js')
delete global.Page

function createPage() {
  return {
    ...pageDefinition,
    data: {...pageDefinition.data, wifiList: []},
    setData(changes) { Object.assign(this.data, changes) },
  }
}

test('蓝牙连接和显示升级页不会主动查询WiFi', () => {
  const page = createPage()
  const oldIsConnected = WxBle.isBLEConnected
  const oldOnConnect = WxBle.onBLEConnectChange
  const oldOnStatus = WifiProvision.onStatus
  const oldWrite = WxBle.writeBLEData
  let connectHandler
  let writeCount = 0
  WxBle.isBLEConnected = () => true
  WxBle.onBLEConnectChange = handler => { connectHandler = handler }
  WxBle.writeBLEData = async () => { writeCount++; return true }
  WifiProvision.onStatus = () => {}
  page.updateVersionInfo = () => {}
  global.wx = {hideTabBar: () => {}}
  try {
    page.onLoad()
    connectHandler()
    page.onShow()
    assert.equal(writeCount, 0)
    assert.equal(page.data.wifiStatus, '蓝牙已连接，可配置 WiFi')
    page.onUnload()
  } finally {
    WxBle.isBLEConnected = oldIsConnected
    WxBle.onBLEConnectChange = oldOnConnect
    WxBle.writeBLEData = oldWrite
    WifiProvision.onStatus = oldOnStatus
    delete global.wx
  }
})

test('只有连接默认WiFi按钮主动恢复已保存热点', async () => {
  const page = createPage()
  const oldIsConnected = WxBle.isBLEConnected
  const oldQueryStatusAndWait = WifiProvision.queryStatusAndWait
  let queryCount = 0
  let scanCount = 0
  WxBle.isBLEConnected = () => true
  WifiProvision.queryStatusAndWait = async () => {
    queryCount++
    return {state: 2, ip: '192.168.1.8'}
  }
  page.onScanWifiBtnClick = () => { scanCount++ }
  global.wx = {hideTabBar: () => {}, showToast: () => {}}
  try {
    page.onOpenWifiDialog()
    page.onOpenEspOta()
    page.onOpenS32kOta()
    assert.equal(scanCount, 1)
    assert.equal(queryCount, 0)
    await page.onConnectSavedWifi()
    assert.equal(queryCount, 1)
    assert.equal(page.data.wifiIp, '192.168.1.8')
  } finally {
    WxBle.isBLEConnected = oldIsConnected
    WifiProvision.queryStatusAndWait = oldQueryStatusAndWait
    delete global.wx
  }
})

test('点击扫描到的热点后自动填入名称', () => {
  const page = createPage()
  page.data.wifiDialogVisible = true
  page.data.wifiPassword = '旧密码'
  page.data.wifiList = [{SSID: '客厅 2.4G'}, {SSID: '手机热点'}]
  page.onSelectWifi({currentTarget: {dataset: {ssid: '手机热点'}}})
  assert.equal(page.data.selectedSsid, '手机热点')
  assert.equal(page.data.wifiPassword, '')
  page.onSelectWifi({currentTarget: {dataset: {ssid: '未扫描到的热点'}}})
  assert.equal(page.data.selectedSsid, '手机热点')
})

test('通过蓝牙请求 ESP32 扫描，不调用手机 WiFi 扫描接口', async () => {
  const page = createPage()
  page.data.wifiDialogVisible = true
  page.data.selectedSsid = '上一次选择'
  page.data.wifiPassword = '旧密码'
  const oldScan = WifiProvision.scanNearby
  const oldIsConnected = WxBle.isBLEConnected
  WifiProvision.scanNearby = async () => [{SSID: '当前网络'}, {SSID: '附近热点'}]
  WxBle.isBLEConnected = () => true
  global.wx = {getWifiList: () => { throw new Error('不得调用手机 WiFi 扫描') }}
  try {
    await page.onScanWifiBtnClick()
    assert.deepEqual(page.data.wifiList.map(item => item.SSID), ['当前网络', '附近热点'])
    assert.equal(page.data.selectedSsid, '')
    assert.equal(page.data.wifiPassword, '')
    assert.equal(page.data.wifiScanning, false)
  } finally {
    WifiProvision.scanNearby = oldScan
    WxBle.isBLEConnected = oldIsConnected
    delete global.wx
  }
})

test('蓝牙扫描结果按序重组中文热点，忽略过期请求', async () => {
  const oldWrite = WxBle.writeBLEData
  const oldOn = WxBle.onBLEDataReceive
  const oldOff = WxBle.offBLEDataReceive
  let listener
  let removed = false
  WxBle.onBLEDataReceive = (sign, callback) => { assert.equal(sign, 'WCP1'); listener = callback }
  WxBle.offBLEDataReceive = (sign, callback) => { assert.equal(callback, listener); removed = true }
  WxBle.writeBLEData = async frame => {
    assert.deepEqual(frame.slice(0, 5), [0x57, 0x43, 0x50, 0x31, 0x03])
    const id = frame[5]
    const emit = bytes => listener(Uint8Array.from(bytes).buffer)
    const ssid = Array.from(new TextEncoder().encode('客厅热点 2.4G'))
    setImmediate(() => {
      emit([0x57, 0x43, 0x50, 0x31, 0x82, (id + 1) & 0xff, 0, 0, 1, 65])
      emit([0x57, 0x43, 0x50, 0x31, 0x82, id, 0, 0, 2, ...ssid.slice(0, 11)])
      emit([0x57, 0x43, 0x50, 0x31, 0x82, id, 0, 1, 2, ...ssid.slice(11)])
      emit([0x57, 0x43, 0x50, 0x31, 0x83, id, 0, 1])
    })
    return true
  }
  try {
    assert.deepEqual(await WifiProvision.scanNearby(1000), [{SSID: '客厅热点 2.4G'}])
    assert.equal(removed, true)
  } finally {
    WxBle.writeBLEData = oldWrite
    WxBle.onBLEDataReceive = oldOn
    WxBle.offBLEDataReceive = oldOff
  }
})

test('OTA查询等待WiFi最终状态，不把启动中状态当成失败', async () => {
  const oldWrite = WxBle.writeBLEData
  const oldOn = WxBle.onBLEDataReceive
  const oldOff = WxBle.offBLEDataReceive
  let listener
  WxBle.onBLEDataReceive = (_, callback) => { listener = callback }
  WxBle.offBLEDataReceive = () => { listener = null }
  WxBle.writeBLEData = async () => {
    const emit = state => listener(Uint8Array.of(0x57, 0x43, 0x50, 0x31, 0x81, state, 192, 168, 1, 9).buffer)
    queueMicrotask(() => emit(1))
    setImmediate(() => emit(2))
    return true
  }
  try {
    assert.deepEqual(await WifiProvision.queryStatusAndWait(1000), {state: 2, ip: '192.168.1.9'})
  } finally {
    WxBle.writeBLEData = oldWrite
    WxBle.onBLEDataReceive = oldOn
    WxBle.offBLEDataReceive = oldOff
  }
})

test('不能发送未出现在当前扫描列表中的热点名称', async () => {
  const page = createPage()
  page.data.wifiList = [{SSID: '当前扫描到的热点'}]
  page.data.selectedSsid = '其他热点'
  let toastTitle
  global.wx = {showToast: ({title}) => { toastTitle = title }}
  try {
    await page.onProvisionBtnClick()
    assert.equal(toastTitle, '请先从扫描结果中选择热点')
    assert.equal(page.data.wifiSending, false)
  } finally {
    delete global.wx
  }
})

test('配网弹窗按需打开、关闭并触发 ESP32 扫描', () => {
  const page = createPage()
  const calls = []
  const oldIsConnected = WxBle.isBLEConnected
  WxBle.isBLEConnected = () => true
  global.wx = {
    hideTabBar: () => calls.push('hide'),
    showTabBar: () => calls.push('show'),
  }
  page.onScanWifiBtnClick = () => calls.push('scan')

  page.onOpenWifiDialog()
  assert.equal(page.data.wifiDialogVisible, true)
  assert.deepEqual(calls, ['hide', 'scan'])

  page.onCloseWifiDialog()
  assert.equal(page.data.wifiDialogVisible, false)
  assert.deepEqual(calls, ['hide', 'scan', 'show'])
  WxBle.isBLEConnected = oldIsConnected
  delete global.wx
})

test('ESP32 软件复位必须二次确认，确认后只调用 factory 切换流程', async () => {
  const page = createPage()
  page.data.wifiIp = '192.168.1.8'
  let confirmed = false
  let resetCount = 0
  const oldIsConnected = WxBle.isBLEConnected
  WxBle.isBLEConnected = () => true
  page._espOta = {
    resetToFactory: async () => {
      resetCount++
      return {info: {version: '1.0.0'}}
    },
  }
  global.wx = {
    showModal: ({success}) => success({confirm: confirmed}),
    showToast: () => {},
  }
  try {
    await page.onResetEspToFactory()
    assert.equal(resetCount, 0)
    assert.equal(page.data.espOtaBusy, false)

    confirmed = true
    await page.onResetEspToFactory()
    assert.equal(resetCount, 1)
    assert.equal(page.data.espVersion, '1.0.0')
    assert.match(page.data.espOtaStatus, /已重启并进入 factory/)
    assert.equal(page.data.espOtaBusy, false)
  } finally {
    WxBle.isBLEConnected = oldIsConnected
    delete global.wx
  }
})

test('314复位到Factory必须二次确认并调用BOOT切换流程', async () => {
  const page = createPage()
  page.data.wifiIp = '192.168.1.8'
  let confirmed = false
  let resetCount = 0
  let resetIp
  const oldIsConnected = WxBle.isBLEConnected
  WxBle.isBLEConnected = () => true
  page._s32kOta = {
    resetToFactory: async ({ip, onStatus}) => {
      resetCount++
      resetIp = ip
      onStatus('314已启动Factory')
      return {slot: 'Factory'}
    },
  }
  global.wx = {
    showModal: ({confirmText, success}) => {
      assert.ok(Array.from(confirmText).length <= 4)
      success({confirm: confirmed})
    },
    showToast: () => {},
  }
  try {
    await page.onResetS32kToFactory()
    assert.equal(resetCount, 0)
    assert.equal(page.data.s32kOtaStatus, '已取消314复位到Factory')
    assert.equal(page.data.s32kOtaBusy, false)

    confirmed = true
    await page.onResetS32kToFactory()
    assert.equal(resetCount, 1)
    assert.equal(resetIp, '192.168.1.8')
    assert.equal(page.data.s32kOtaStatus, '314已启动Factory')
    assert.equal(page.data.s32kOtaBusy, false)
    assert.equal(page.data.s32kOtaResetting, false)
  } finally {
    WxBle.isBLEConnected = oldIsConnected
    delete global.wx
  }
})

test('314升级使用用户已确认的默认WiFi地址', async () => {
  const page = createPage()
  page.data.wifiIp = '192.168.1.9'
  page.data.s32kOtaFile = {path: '/tmp/app1.bin', size: 374044}
  let startIp
  const oldIsConnected = WxBle.isBLEConnected
  WxBle.isBLEConnected = () => true
  page._s32kOta = {
    start: async ({ip}) => { startIp = ip },
  }
  global.wx = {showToast: () => {}}
  try {
    await page.onStartS32kOta()
    assert.equal(startIp, '192.168.1.9')
    assert.equal(page.data.wifiIp, '192.168.1.9')
    assert.equal(page.data.s32kOtaBusy, false)
  } finally {
    WxBle.isBLEConnected = oldIsConnected
    delete global.wx
  }
})
