const test = require('node:test')
const assert = require('node:assert/strict')

const WxBle = require('../middleware/wxble/wxble.js')

test('从 SMART-HD-L/R-XXXX 蓝牙名称提取左右侧', () => {
  assert.equal(WxBle.getDeviceSide('SMART-HD-L-12AB'), 'L')
  assert.equal(WxBle.getDeviceSide('smart-hd-r-00f1'), 'R')
  assert.equal(WxBle.getDeviceSide('SMART-HD-U-12AB'), '')
  assert.equal(WxBle.getDeviceSide('SMART-HD-L-123'), '')
  assert.equal(WxBle.getDeviceSide('WM-HDLamp'), '')
  assert.equal(WxBle.getDeviceSide('invalid'), '')
})
