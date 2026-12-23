const Utils = require('../utils/utils.js')
const EventBus = require('../event_bus/event_bus.js')

const SMART_HD_DEVICE_NAME_RE = /^SMART-HD-([LR])-[0-9A-F]{4}$/i

function getDeviceSide(localName) {
  if (typeof localName !== 'string') return ''
  const match = SMART_HD_DEVICE_NAME_RE.exec(localName)
  if (!match) return ''
  return match[1].toUpperCase()
}

/*******************************************************************
 *                          蓝牙控制
 *******************************************************************/
/**
 * 蓝牙状态管理
 */
const bleState = {
  isDiscovering: false,
  isConnected: false,
  isManualDisconnect: false,
  deviceId: '',
  deviceLocalName: '',
  lastDevice: null, // ESP32 重启后仍保留设备标识，供 OTA 自动重连
  deviceList: [],
  serviceId: '55535343-FE7D-4AE5-8FA9-9FAFD205E455',
  writeCharacteristicId: '49535343-1E4D-4BD9-BA61-23C647249616',
  readCharacteristicId: '49535343-8841-43F4-A8D4-ECBE34729BB3',
  // 接收控制
  recvSignStrSet: new Set([]),
  waitSign: null,
  waitResolve: null,
  waitReject: null,
  waitTimer: null,
};
let reconnectTask = null;
const recvSignListeners = new Map();

async function requestBLEMTU(mtu = 256) {
  if (typeof wx.setBLEMTU !== 'function' || !bleState.deviceId) {
    console.warn('BLE MTU设置接口不可用，继续使用系统默认MTU');
    return false;
  }

  try {
    const res = await Utils.wxPromiseWrapper(wx.setBLEMTU, {
      deviceId: bleState.deviceId,
      mtu,
    });
    console.debug('BLE MTU设置成功', res);
    return true;
  } catch (err) {
    console.warn('BLE MTU设置失败，继续使用系统默认MTU', err);
    return false;
  }
}

/**
 * 监听蓝牙连接状态变化（断开检测核心）
 */
function listenBLEConnectState() {
  wx.onBLEConnectionStateChange((res) => {
    console.debug('蓝牙连接状态变化', res);

    // res.connected 为 false 表示断开
    if (res.connected) {
      // 此处不设置deviceId而是在执行连接后手动设置，以便正在连接还未连接成功时也可以更新组件样式
      bleState.isConnected = true;
      bleState.isManualDisconnect = false;
      emitBLEConnectChange();
      emitBLEStateChange();
    } else {
      // 重置蓝牙状态，清空已连接设备ID（自动恢复device-item默认样式）
      // 清空后，device-item的active样式自动移除
      bleState.isConnected = false;
      bleState.deviceId = '';
      emitBLEConnectChange();
      emitBLEStateChange();
      if (!bleState.isManualDisconnect) {
        wx.showToast({ title: '蓝牙设备已断开', icon: 'error' });
      }
    }
  });
}
/**
 * @brief 蓝牙搜索成功
 */
function listenBLEDeviceFound() {
  wx.onBluetoothDeviceFound((res) => {
    const newDevices = res.devices.filter(device => 
      // 过滤空名称/已存在的设备
      getDeviceSide(device.localName)
      && !bleState.deviceList.some(item => item.deviceId === device.deviceId)
    );

    if (newDevices.length > 0) {
      bleState.deviceList = [...bleState.deviceList, ...newDevices];
      emitBLEStateChange();
    }
  });
}
/**
 * @brief 监听数据接收
 */
function listenBLECharacteristicValueChange() {
  wx.onBLECharacteristicValueChange( (res) => {readBLEData(res);} );
}
/**
 * @brief 初始化蓝牙适配器
 */
async function initBLE() {
  try {
    const res = await Utils.wxPromiseWrapper(wx.openBluetoothAdapter);
    console.debug('蓝牙适配器初始化成功', res);
    listenBLEDeviceFound(); // 监听设备发现
    listenBLEConnectState(); // 监听设备连接状态变化
    listenBLECharacteristicValueChange(); // 监听数据接收
    startBLEDiscovery(); // 开始搜索设备
  } catch (err) {
    wx.showModal({ title: '蓝牙初始化失败', icon: 'error' });
    console.error('蓝牙初始化失败', err.errCode, err);
    // 若蓝牙未开启，提示开启
    if (err.errCode === 10001) {
      wx.showModal({ title: '提示', content: '请先开启手机蓝牙', showCancel: false });
    }
  }
}
/**
 * @brief 开始搜索蓝牙
 */
async function startBLEDiscovery() {
  if (bleState.isConnected)
    return;

  try {
    const res = await Utils.wxPromiseWrapper(
      wx.startBluetoothDevicesDiscovery, {
        services: [], // 可指定服务ID过滤设备，为空则搜索所有
        allowDuplicatesKey: true,
        powerLevel: 'high'
    });
    bleState.deviceList = [];
    bleState.isDiscovering = res.isDiscovering;
    emitBLEStateChange();
    console.debug('开始搜索蓝牙设备', res);
  } catch (err) {
    console.error('搜索设备失败', err);
  }
}
/**
 * @brief 清理状态并连接新设备
 */
async function closeAndConnectNewBLEDevice(e) {
  const device = e.currentTarget.dataset.device;

  if (!device || !device.deviceId)
    return;
  
  try {
    // 停止搜索
    const res = await Utils.wxPromiseWrapper(wx.stopBluetoothDevicesDiscovery);
    bleState.isDiscovering = res.isDiscovering;
    emitBLEStateChange();
    console.debug('停止搜索蓝牙设备', res);
  } catch (err) {
    return;
  }
  
  // 如果当前连接的有其他设备，先断开当前连接
  if (bleState.deviceId) {
    try {
      const res = await Utils.wxPromiseWrapper(wx.closeBLEConnection, {deviceId: bleState.deviceId});
      console.debug('断开蓝牙连接', res);
    } catch (err) {
      console.error('断开蓝牙失败', err);
      return;
    }
  }
  // 连接选中的设备
  connectBLEDevice(device);
}
/**
 * @brief 连接蓝牙设备
 */
async function connectBLEDevice(device, silent = false) {
  if (!device || !device.deviceId) return false;
  const failedSetup = async () => {
    bleState.isManualDisconnect = true;
    try {
      await Utils.wxPromiseWrapper(wx.closeBLEConnection, {deviceId: device.deviceId});
    } catch (_) {}
    bleState.isConnected = false;
    bleState.deviceId = '';
    emitBLEConnectChange(false);
    emitBLEStateChange();
  };
  // 先设置deviceId为目标设备，这样对应设备的显示组件可以立刻变为active状态
  // 若连接失败再将其值设为空
  bleState.deviceId = device.deviceId;
  bleState.deviceLocalName = device.localName;
  emitBLEStateChange();
  // 尝试链接设备
  try {
    var res = await Utils.wxPromiseWrapper(wx.createBLEConnection, {
      deviceId: bleState.deviceId,
      timeout: 2000, // 2s
    });
  } catch (err) {
    if (bleState.isConnected) {
      if (!silent) wx.showToast({ title: '设备已连接', icon: 'error' });
    } else {
      bleState.deviceId = '';
      emitBLEStateChange();
      console.error('蓝牙连接失败', err);
      if (silent) return false;
      if (err.errCode == 10012) {
        wx.showToast({ title: '蓝牙连接超时，请重新搜索检查设备是否在线', icon: 'error' });
      } else {
        let tipText = `蓝牙连接失败 ${err.errCode}`;
        wx.showToast({ title: tipText, icon: 'error' });
      }
    }
    return false;
  }

  await requestBLEMTU(256);

  // 获取服务和特征。iOS平台需要调用获取之后，才能成功发送数据
  try {
    await Utils.wxPromiseWrapper(wx.getBLEDeviceServices, {deviceId: bleState.deviceId});
    console.debug("获取服务成功");
  } catch (err) {
    console.error("获取服务失败");
    await failedSetup();
    return false;
  }
  try {
    await Utils.wxPromiseWrapper(wx.getBLEDeviceCharacteristics, {
      deviceId: bleState.deviceId,
      serviceId: bleState.serviceId,
    });
    console.debug("获取特征对象成功");
  } catch (err) {
    console.error("获取特征对象失败");
    await failedSetup();
    return false;
  }

  // 订阅接收特征，订阅之后每次有数据传入会触发
  // wx.onBLECharacteristicValueChange接口设置的回调函数
  try {
    const res = await Utils.wxPromiseWrapper(wx.notifyBLECharacteristicValueChange, {
      deviceId: bleState.deviceId,
      serviceId: bleState.serviceId,
      characteristicId: bleState.readCharacteristicId,
      state: true
    });
    console.debug("订阅接收特征成功", res);
  } catch (err) {
    console.error("订阅接收特征失败", err);
    await failedSetup();
    return false;
  }

  // 更新连接状态
  bleState.isConnected = true;
  bleState.isManualDisconnect = false;
  bleState.lastDevice = {deviceId: device.deviceId, localName: device.localName};
  emitBLEConnectChange(true);
  emitBLEStateChange();
  console.debug('连接设备成功', res);
  if (!silent) wx.showToast({ title: '蓝牙连接成功', icon: 'success', duration: 2000 });
  return true;
}

/* OTA 切换 factory 时设备会短暂断线；只重连此前用户主动选择过的设备。 */
function reconnectLastBLEDevice() {
  if (reconnectTask) return reconnectTask;
  if (bleState.isConnected) return Promise.resolve(true);
  if (!bleState.lastDevice) return Promise.resolve(false);
  reconnectTask = connectBLEDevice(bleState.lastDevice, true)
    .finally(() => { reconnectTask = null; });
  return reconnectTask;
}
/**
 * 断开蓝牙连接（可绑定到"断开车灯"按钮）
 */
async function disconnectBLEDevice() {
  if (!bleState.deviceId) return;

  emitBLEConnectChange(false);
  try {
    bleState.isManualDisconnect = true;
    emitBLEStateChange();
    const res = Utils.wxPromiseWrapper(wx.closeBLEConnection, {deviceId: bleState.deviceId});
    console.debug('断开蓝牙连接', res);
  } catch (err) {
    console.debug('断开蓝牙失败', err);
  }
}
/**
 * 蓝牙发送数据
 */
async function writeBLEData(data) {
  let stateRet = false;
  if (!bleState.isConnected) {
    wx.showToast({ title: '蓝牙未连接', icon: 'error' });
    return stateRet;
  }

  const buffer = Utils.arrayToBuffer(data, data.length);

  try {
    await Utils.wxPromiseWrapper(wx.writeBLECharacteristicValue, {
      deviceId: bleState.deviceId,
      serviceId: bleState.serviceId,
      characteristicId: bleState.writeCharacteristicId,
      value: buffer,
    });
    stateRet = true;
  } catch (err) {
    console.error("发送失败", err);
    wx.showToast({ title: `发送失败：${err.errCode}`, icon: 'error' });
  }
  return stateRet;
}
function isBLEConnected() {
  return bleState.isConnected;
}
function clearWaitState() {
  bleState.waitSign = null;
  bleState.waitResolve = null;
  bleState.waitReject = null;
  if (bleState.waitTimer) {
    clearTimeout(bleState.waitTimer);
  }
  bleState.waitTimer = null;
}
function notifyWaitData(data) {
  if (bleState.waitResolve) {
    bleState.waitResolve(data);
    clearWaitState();
  }
}
function notifyWaitTimeout() {
  if (bleState.waitReject) {
    bleState.waitReject('timeout');
    clearWaitState();
  }
}
/**
 * 等待特定蓝牙数据
 * @param {String} signStr 要匹配的数据头，字符串形式
 * @param {Number} timeout 超时时间
 * @details 
 *    - 若timeout时间内匹配到特征，则返回数据。否则触发超时错误
 *    - 若连续调用，仅最后一次有效
 *    - 等待的数据为writeBLEData的响应时，可能会由于响应过快，未完成设置导致数据接收不到。
 *      此时可以使用writeAndWaitBLEData接口
 */
async function waitBLEData(signStr, timeout = 0) {
  return new Promise(
    (resolve, reject) => {
      // 主要用于清空定时器，防止重复调用时，上一次的定时器继续运行
      clearWaitState();
      bleState.waitSign = signStr;
      if (timeout) {
        bleState.waitTimer = setTimeout(() => {notifyWaitTimeout();}, timeout);
      }
      bleState.waitResolve = resolve;
      bleState.waitReject = reject;
    }
  );
}
/**
 * 发送蓝牙数据并等待响应
 * @param {Uint8Array} writeArray 待发送的数据
 * @param {String} waitSignStr 等待的数据
 * @param {Number} retryTime 重试次数
 * @param {Number} retryInterval 重试间隔，单位ms
 * @returns {object} 蓝牙接收结果或null
 * @details
 *    - 用于单次发送和接收响应，解决writeBLEData和waitBLEData分开调用时，
 *      响应过快无法处理的问题   
 */
async function writeAndWaitBLEData(writeArray, waitSignStr, retryTime = 3, retryInterval = 100) {
  let retryCnt = 0;
  let recvData = null;
  const recvCbk = (data) => {recvData = data;};

  // 收发命令
  onBLEDataReceive(waitSignStr, recvCbk);
  while (!recvData && retryCnt < retryTime) {
    writeBLEData(writeArray);
    await new Promise((resolve, reject) => setTimeout(resolve, retryInterval));
    retryCnt ++;
  }
  offBLEDataReceive(waitSignStr, recvCbk);

  return recvData; 
}
/**
 * 蓝牙接收数据。
 * 对数据进行匹配，如果匹配到recvSignStrSet中的特征，则触发对应特征的接收事件
 * 接收数据会包含在事件中的参数中，直接以原始的ArrayBuffer传输。
 */
function readBLEData(res) {
  // 比较时将数据转为String，便于使用localeCompare直接比较
  // 返回仍然返回原始的ArrayBuffer
  let findSignedData = false;
  const dataStr = Utils.bufferToStr(res.value);
  if (bleState.waitSign && dataStr.startsWith(bleState.waitSign)) {
    notifyWaitData(res.value);
    findSignedData = true;
  } else {
    for (let sign of bleState.recvSignStrSet) {
      if (dataStr.startsWith(sign)) {
        // 将数据按空格切分为数组，携带到触发事件的数据中
        emitBLEDataReceive(sign, res.value);
        findSignedData = true;
        break;
      }
    }
  }

  if (!findSignedData) {
    console.warn("read unknown ble data = ", res.value);
  }
}

/*******************************************************************
 *                       注册蓝牙到事件总线
 *******************************************************************/

/**
 * 设置总线事件
 */
const eventType = {
  bleConnectChange: 'bleConnectChange',
  bleStateChange: 'bleStateChange',
}
function onBLEConnectChange(callback) {
  EventBus.on(eventType.bleConnectChange, callback);
}
function offBLEConnectChange(callback) {
  EventBus.off(eventType.bleConnectChange, callback);
}
/**
 * 触发蓝牙设备连接状态变化事件
 * @param {boolean} isConnect 为true表示连接成功，为false表示断开连接
*/
function emitBLEConnectChange(isConnect) {
  EventBus.emit(eventType.bleConnectChange, isConnect); // 不携带数据
}
/**
 * 注册蓝牙状态变更回调
*/
function onBLEStateChange(callback) {
  EventBus.on(eventType.bleStateChange, callback);
}
/**
 * 清除蓝牙状态变更回调
*/
function offBLEStateChange(callback) {
  EventBus.off(eventType.bleStateChange, callback);
}
/**
 * 触发蓝牙状态变更事件
*/
function emitBLEStateChange() {
  EventBus.emit(eventType.bleStateChange, {...bleState}); // 使用{...}传递新副本
}

/**
 * 注册特定数据的处理回调函数
 * @param {*} callback 
 * @param {String} dataSign 
*/
function onBLEDataReceive(signStr, callback) {
  let listeners = recvSignListeners.get(signStr);
  if (!listeners) {
    listeners = new Set();
    recvSignListeners.set(signStr, listeners);
  }
  if (listeners.has(callback)) return;
  listeners.add(callback);
  bleState.recvSignStrSet.add(signStr);
  const newEventType = "_recv_" + signStr;
  EventBus.on(newEventType, callback);
}
function offBLEDataReceive(signStr, callback) {
  const listeners = recvSignListeners.get(signStr);
  if (!listeners || !listeners.delete(callback)) return;
  if (listeners.size === 0) {
    recvSignListeners.delete(signStr);
    bleState.recvSignStrSet.delete(signStr);
  }
  const newEventType = "_recv_" + signStr;
  EventBus.off(newEventType, callback);
}
/**
 * 触发蓝牙设备连接状态变化事件
 * @param {boolean} isConnect 为true表示连接成功，为false表示断开连接
 */
function emitBLEDataReceive(signStr, data) {
  const newEventType = "_recv_" + signStr;
  EventBus.emit(newEventType, data); // 数据为数组，使用[]返回
}

/**
 * 导出函数
 */
module.exports = {
  // 蓝牙控制
  initBLE,
  startBLEDiscovery,
  closeAndConnectNewBLEDevice,
  disconnectBLEDevice,
  writeBLEData,
  isBLEConnected,
  reconnectLastBLEDevice,
  getDeviceSide,
  waitBLEData,
  writeAndWaitBLEData,
  // 事件订阅
  onBLEConnectChange,
  offBLEConnectChange,
  onBLEStateChange,
  offBLEStateChange,
  onBLEDataReceive,
  offBLEDataReceive,
};
