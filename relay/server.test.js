const {test} = require('node:test')
const assert = require('node:assert/strict')
const {once} = require('node:events')
const {randomBytes,createHmac} = require('node:crypto')
const {WebSocket} = require('ws')
const {createRelay} = require('./server')
const lock = require('../miniprogram/middleware/lock')

test('phone signs a lock command through a real relay socket and verifies the device reply', async t => {
  const key = Array.from(randomBytes(16))
  const hmac = data => createHmac('sha256',Buffer.from(key)).update(data).digest()
  const route = hmac('route').toString('hex')
  assert.equal(lock.route(key),route)
  const server = createRelay(new Set([route]))
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const base = '127.0.0.1:'+server.address().port
  const headers = {Authorization:'Bearer '+route}
  const request = async (path,body) => {
    const res = await fetch('http://'+base+path,{headers,method:body?'POST':'GET',body})
    assert.equal(res.status,200)
    return new Uint8Array(await res.arrayBuffer())
  }
  t.after(() => server.close())
  assert.equal((await fetch('http://'+base+'/nonce')).status,403)
  assert.equal((await fetch('http://'+base+'/nonce',{headers})).status,503)
  const device = new WebSocket('ws://'+base+'/device',{headers})
  t.after(() => device.terminate())
  await once(device,'open')
  const nonce = randomBytes(16)
  const cmd = lock.packet('move',1)
  device.on('message',msg => {
    const id = msg.subarray(0,4)
    if (msg.length===4) return device.send(Buffer.concat([id,nonce]))
    const tag = msg.subarray(-32)
    assert.deepEqual(tag,hmac(msg.subarray(4,-32)))
    assert.deepEqual(msg.subarray(4,20),nonce)
    assert.deepEqual(msg.subarray(20,-32),Buffer.from(cmd))
    const out = Buffer.from([89,cmd[1],0,1,72,11,2,0,0,0,0,1,7,2,192,168,0,8,0,0])
    device.send(Buffer.concat([id,out,hmac(Buffer.concat([tag,out]))]))
  })
  const result = await lock.signed(cmd,key,request)
  const status = lock.decode(result,cmd[1])
  assert.equal(status.position,'已闭锁')
  assert.equal(status.voltage,'2.888 V')
  assert.equal(status.ip,'192.168.0.8')
  await assert.rejects(lock.signed(cmd,key,async(path,body) => {
    const r = await request(path,body)
    if (body) r[3] ^= 1
    return r
  }), /签名/)
})
