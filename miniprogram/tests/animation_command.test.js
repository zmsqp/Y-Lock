const test = require('node:test')
const assert = require('node:assert/strict')

global.wx = global.wx || {}

const DeviceCtrl = require('../middleware/device_ctrl/device_ctrl.js')
const WxBle = require('../middleware/wxble/wxble.js')

const bytesToBuffer = (bytes) => Uint8Array.from(bytes).buffer
const buildAnimationCommand = (cmdType, animationId, dataType, params = {}) => (
  DeviceCtrl.buildConfigCommand(
    cmdType,
    DeviceCtrl.AnimTypeEnum.FLASH,
    dataType,
    { ...params, animationId }
  )
)

test('动画保存按迎宾/回家槽位携带外部 Flash 动画 ID', () => {
  assert.deepEqual(
    buildAnimationCommand(DeviceCtrl.CmdTypeEnum.UNLOCK, 10, 'confirm'),
    [0x5A, 0x09, 0x00, 0x02, 0x04, 0x01, 0x05, 0x00, 0x08]
  )
  assert.deepEqual(
    buildAnimationCommand(DeviceCtrl.CmdTypeEnum.LOCK, 1, 'confirm'),
    [0x5A, 0x09, 0x00, 0x02, 0x04, 0x00, 0x05, 0x00, 0x00]
  )
})

test('动画播放直接发送外部 Flash 动画 ID', () => {
  assert.deepEqual(
    buildAnimationCommand(DeviceCtrl.CmdTypeEnum.UNLOCK, 9, 'play'),
    [0x5A, 0x09, 0x00, 0x02, 0x02, 0x05, 0x01, 0x09]
  )
  assert.deepEqual(
    buildAnimationCommand(DeviceCtrl.CmdTypeEnum.UNLOCK, 2, 'play'),
    [0x5A, 0x09, 0x00, 0x02, 0x02, 0x05, 0x01, 0x01]
  )
})

test('动画选项保存、播放与槽位回传使用同一组索引', () => {
  const flashIds = { 1: 0, 2: 1, 3: 2, 4: 3, 5: 4, 6: 5, 9: 9, 10: 8 }
  for (const [optionId, flashId] of Object.entries(flashIds)) {
    assert.equal(
      buildAnimationCommand(DeviceCtrl.CmdTypeEnum.UNLOCK, Number(optionId), 'play')[7],
      flashId
    )
    assert.equal(
      buildAnimationCommand(DeviceCtrl.CmdTypeEnum.LOCK, Number(optionId), 'confirm')[8],
      flashId
    )
    assert.equal(
      DeviceCtrl.parseLockUnlockConfig([0x05, 0x00, 0x05, 0x00, flashId]).animId,
      Number(optionId)
    )
  }
})

test('动画镜像和循环策略由小程序写入公共标志字节', () => {
  assert.equal(
    buildAnimationCommand(DeviceCtrl.CmdTypeEnum.UNLOCK, 1, 'play', {
      deviceSide: 'R',
    })[6],
    0x01
  )
  assert.equal(
    buildAnimationCommand(DeviceCtrl.CmdTypeEnum.UNLOCK, 2, 'play', {
      deviceSide: 'R',
    })[6],
    0x09
  )
  assert.equal(
    buildAnimationCommand(DeviceCtrl.CmdTypeEnum.UNLOCK, 6, 'play', {
      deviceSide: 'R',
    })[6],
    0x0D
  )
  assert.equal(
    buildAnimationCommand(DeviceCtrl.CmdTypeEnum.LOCK, 2, 'confirm', {
      deviceSide: 'R',
    })[7],
    0x08
  )
  assert.equal(
    buildAnimationCommand(DeviceCtrl.CmdTypeEnum.LOCK, 2, 'play', {
      deviceSide: 'L',
    })[6],
    0x01
  )
  assert.equal(
    buildAnimationCommand(DeviceCtrl.CmdTypeEnum.LOCK, 6, 'play', {
      deviceSide: 'R',
      loop: false,
      xMirror: false,
      yMirror: false,
    })[6],
    0x00
  )
})

test('光毯命令通过已有标志字节携带镜像和循环参数', () => {
  const left = DeviceCtrl.buildConfigCommand(
    DeviceCtrl.CmdTypeEnum.BLANK,
    DeviceCtrl.AnimTypeEnum.OPEN,
    'confirm',
    { deviceSide: 'L' }
  )
  const right = DeviceCtrl.buildConfigCommand(
    DeviceCtrl.CmdTypeEnum.BLANK,
    DeviceCtrl.AnimTypeEnum.OPEN,
    'confirm',
    { deviceSide: 'R' }
  )

  assert.equal(left[7], 0x09)
  assert.equal(right[7], 0x01)
})

test('解闭锁回传区分动画、灯语、关闭和无效响应', () => {
  assert.deepEqual(
    DeviceCtrl.parseLockUnlockConfig([0x05, 0x01, 0x05, 0x00, 0x09]),
    {
      animType: DeviceCtrl.AnimTypeEnum.FLASH,
      animId: 9,
      xMirror: false,
      yMirror: false,
      word: '',
    }
  )
  assert.equal(DeviceCtrl.parseLockUnlockConfig([0x05, 0x01, 0x05, 0x00, 0x00]).animId, 1)
  assert.equal(DeviceCtrl.parseLockUnlockConfig([0x05, 0x00, 0x05, 0x00, 0x08]).animId, 10)
  assert.equal(
    DeviceCtrl.parseLockUnlockConfig([0x05, 0x00, 0x09]).animType,
    DeviceCtrl.AnimTypeEnum.WORD
  )
  assert.equal(
    DeviceCtrl.parseLockUnlockConfig([0x05, 0x00, 0x00]).animType,
    DeviceCtrl.AnimTypeEnum.CLOSE
  )
  assert.equal(
    DeviceCtrl.parseLockUnlockConfig([]).animType,
    DeviceCtrl.AnimTypeEnum.INVALID
  )
})

test('主从板查询按314二进制回包特征读取解闭锁槽位', async () => {
  const originalWriteAndWait = WxBle.writeAndWaitBLEData
  const waitSigns = []

  WxBle.writeAndWaitBLEData = async (send, sign) => {
    waitSigns.push(sign)
    switch (send[5]) {
      case 0x00: return bytesToBuffer([0x00, 0x00, 0x00, 0x00, 0x00, 0x2D, 0x64, 0x65, 0x76])
      case 0x51: return bytesToBuffer([0x05, 0x01, 0x05, 0x00, 0x09])
      case 0x60: return bytesToBuffer([0x05, 0x10, 0x01, 0x00, 0x00])
      case 0x50: return bytesToBuffer([0x05, 0x00, 0x09, 0x01, 0x00])
      default: return null
    }
  }

  try {
    const configs = await DeviceCtrl.askAllConfigs()
    assert.deepEqual(waitSigns, ['\x00\x00', '\x05\x01', '\x05\x10', '\x05\x00'])
    assert.equal(configs.version, 'MV0.0.0-dev')
    assert.equal(configs.unlockCfg.animType, DeviceCtrl.AnimTypeEnum.FLASH)
    assert.equal(configs.unlockCfg.animId, 9)
    assert.equal(configs.lockCfg.animType, DeviceCtrl.AnimTypeEnum.WORD)
  } finally {
    WxBle.writeAndWaitBLEData = originalWriteAndWait
  }
})
