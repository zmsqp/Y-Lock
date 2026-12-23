const {test} = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ble = require('../middleware/wxble/wxble')
const lock = require('../middleware/lock')

test('timer packet, telemetry and bounds match the firmware', () => {
  const p = lock.packet('timer',1,60)
  assert.deepEqual([...p],[89,p[1],2,1,60,0,0,0])
  assert.throws(() => lock.packet('timer',1,0))
  assert.throws(() => lock.packet('timer',0,604801))
  const out = new Uint8Array([89,p[1],0,2,72,11,1,60,0,0,0,1,7,2,192,168,0,8,0,0])
  const state = lock.decode(out,p[1])
  assert.equal(state.seconds,60)
  assert.equal(state.target,'闭锁')
  assert.equal(state.position,'状态未知')
  out[18] = 1
  assert.equal(lock.decode(out,p[1]).voltage,'超量程')
  assert.throws(() => lock.decode(out,123))
})

test('BLE file transfer offsets and checksums, relay provisioning', async t => {
  assert.equal(lock.crc32(Buffer.from('123456789')),0xcbf43926)
  const gif = fs.readFileSync(path.join(__dirname,'../../assets/pulse.gif'))
  const bytes = [], host = []
  let committed = false
  t.mock.method(ble,'exchange', async p => {
    assert.ok(p.length<=20)
    const arg = new DataView(p.buffer).getUint32(4,true)
    if (p[2]===6) assert.equal(arg,gif.length)
    if (p[2]===7) {
      assert.equal(arg,bytes.length)
      bytes.push(...p.slice(8))
    }
    if (p[2]===8) {
      assert.equal(arg,lock.crc32(gif))
      committed = true
    }
    if (p[2]===9) {
      assert.equal(arg,host.length)
      host.push(...p.slice(8))
    }
    const out = new Uint8Array(20)
    out.set([89,p[1]])
    return out
  })
  await lock.upload({mode:0},1,Uint8Array.from(gif).buffer,()=>{})
  assert.ok(committed)
  assert.deepEqual(Buffer.from(bytes),gif)
  await lock.setRelay('https://lock.example.net')
  assert.equal(Buffer.from(host).toString(),'lock.example.net')
  await assert.rejects(lock.setRelay('http://wrong'))
})
