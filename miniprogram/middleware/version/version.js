const EventBus = require('../event_bus/event_bus.js')

const VersionChangeEvent = "VersionChangeEvent"
const VersionDefault = "V0.0.0.0";

const VersionTypeEnum = {
  VER_WX_PROGRAM  : "VER_WX_PROGRAM",
  VER_DEV_SOFTWARE: "VER_DEV_SOFTWARE",
  VER_DEV_HARDWARE: "VER_DEV_HARDWARE",
};

const versionInfo = {
  [VersionTypeEnum.VER_WX_PROGRAM]: VersionDefault,
  [VersionTypeEnum.VER_DEV_SOFTWARE]: VersionDefault,
  [VersionTypeEnum.VER_DEV_HARDWARE]: VersionDefault,
};

/**
 * 设置版本信息。
 *
 * @param {VersionTypeEnum} type 要设置的版本类型
 * @param {Object} vers 版本信息字典，键为VersionTypeEnum类型，值为字符串类型
 * @returns {Boolean} 返回是否设置成功
 */
function setVersion(vers) {
  let cnt = 0;
  for (let key in vers) {
    if (key in VersionTypeEnum) {
      versionInfo[key] = vers[key];
      cnt += 1;
    }
  }

  if (cnt > 0) {
    emitVersionChange();
  }

  return cnt > 0; // 大于0时返回true，如果一次赋值都没有执行过，则返回false
}

/**
 * 获取版本信息
 * @param {VersionTypeEnum} type 要设置的版本类型
 * @returns {String} 获取成功时返回版本信息，失败是返回空字符串
 */
function getVersion(type) {
  if (!(type in VersionTypeEnum)) {
    return "";
  }

  return versionInfo[type];
}

/**
 * 清空设备相关版本信息，保留小程序版本
 */
function cleanDevVersion() {
  let vers = {};
  for (let type in VersionTypeEnum) {
    vers[type] = VersionDefault;
  }
  vers[VersionTypeEnum.VER_WX_PROGRAM] = versionInfo[VersionTypeEnum.VER_WX_PROGRAM];
  setVersion(vers);

  return true;
}

/**
 * 注册版本变化事件的回调函数
 * @param {Object} callback
 */
function onVersionChange(callback) {
  EventBus.on(VersionChangeEvent, callback);
}

function emitVersionChange() {
  EventBus.emit(VersionChangeEvent); // 无参数
}

/**
 * 卸载版本变化事件的回调函数
 * @param {Object} callback
 */
function offVersionChange(callback) {
  EventBus.off(VersionChangeEvent, callback);
}

module.exports = {
  // 版本类型
  VersionTypeEnum,
  // 控制函数
  setVersion,
  getVersion,
  cleanDevVersion,
  // 状态变化回调
  onVersionChange,
  offVersionChange,
}
