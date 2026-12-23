
// 直接使用function实现，通过module.exports导出后使用更方便
// 如果使用eventBus={on(type, callback){...}, off...}方式模拟类实现
// 使用module.exports和require导出导入，调用时要多写一段，如`EventBus.eventBus.on()`
// 如果有其他更好的导出导入方式，可以用class管理callbacks变量和相关函数。

/**
 * 总线变量，用于同步蓝牙状态变更
 * 逐步重构。先使用事件总线，将分离后的bleState的状态变更，同步回index页面
 */
const callbacks = {};
/**
 * 添加事件监听
 * @param {string} type 事件类型
 * @param {function} callback 添加的事件的回调函数
 */
function on(type, callback) {
  if (!callbacks[type]) callbacks[type] = [];
  callbacks[type].push(callback);
}
/**
 * 移除事件监听
 * @param {string} type 事件类型
 * @param {function} callback 待移除的回调函数
 */
function off(type, callback) {
  if (!callbacks[type]) return;
  callbacks[type] = callbacks[type].filter(cb => cb !== callback);
}
/**
 * 触发事件
 * @param {string} type 事件类型
 * @param {*} data 事件数据
 */
function emit(type, data) {
  if (callbacks[type]) {
    callbacks[type].forEach(cb => cb(data));
  }
}

module.exports = {on, off, emit};
