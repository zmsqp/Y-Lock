const assert = require('node:assert/strict')
const {test} = require('node:test')
const Provision = require('../middleware/wifi_provision/wifi_provision.js')

test('配网帧不超过默认 BLE 载荷，并可还原中文 SSID', () => {
  const frames = Provision.buildCredentialFrames('门锁热点', '12345678')
  assert.ok(frames.length > 1)
  assert.ok(frames.every(frame => frame.length <= 20))
  const bytes = frames.flatMap(frame => frame.slice(8))
  assert.equal(bytes[0], 12)
  assert.equal(bytes[1], 8)
  assert.equal(Buffer.from(bytes.slice(2, 14)).toString('utf8'), '门锁热点')
  assert.equal(Buffer.from(bytes.slice(14)).toString('utf8'), '12345678')
  frames.forEach((frame, index) => {
    assert.deepEqual(frame.slice(0, 5), [87, 67, 80, 49, 1])
    assert.equal(frame[5], index)
    assert.equal(frame[6], frames.length)
    assert.equal(frame[7], frame.length - 8)
  })
})

test('拒绝超长名称和无效密码长度', () => {
  assert.throws(() => Provision.buildCredentialFrames('a'.repeat(33), '12345678'))
  assert.throws(() => Provision.buildCredentialFrames('WiFi', '1234567'))
  assert.equal(Provision.buildCredentialFrames('open', '').length, 1)
})

test('解码 ESP32 连接状态与 IP', () => {
  const data = Uint8Array.from([87, 67, 80, 49, 0x81, 2, 192, 168, 4, 2])
  assert.deepEqual(Provision.decodeStatus(data.buffer), {state: 2, ip: '192.168.4.2'})
  assert.equal(Provision.decodeStatus(Uint8Array.from([0]).buffer), null)
})
