const sha = require('./vendor/sha256')
const ble = require('./wxble/wxble')
const OPS = {query:0, move:1, timer:2, cancel:3, play:4, key:5, begin:6, chunk:7, commit:8, relay:9}
let seq = 0

function packet(op, arg=0, value=0, payload=[]) {
  if (!Number.isInteger(OPS[op]) || !Number.isInteger(value) || value < 0 || value > 0xffffffff ||
      (op === 'timer' && (!value || value > 604800))) throw Error('参数超出范围')
  const data = new Uint8Array(8+payload.length)
  data.set([89, ++seq & 255, OPS[op], arg])
  new DataView(data.buffer).setUint32(4, value, true)
  data.set(payload,8)
  return data
}

function decode(data, id) {
  if (data.length !== 20 || data[0] !== 89 || data[1] !== id) throw Error('设备响应不匹配')
  if (data[2]) throw Error(['','参数无效或槽位为空','硬件操作失败','设备忙','GIF 校验失败'][data[2]] || '指令失败')
  const view = new DataView(data.buffer, data.byteOffset, data.length)
  const voltage = data[18] ? (data[18] === 1 ? '超量程' : '采集异常') : (view.getUint16(4,true)/1000).toFixed(3)+' V'
  return {
    position:data[19] ? '驱动故障' : ['已开锁','已闭锁','状态未知'][data[3]],
    voltage, target:['开锁','闭锁',''][data[6]], seconds:view.getUint32(7,true),
    active:data[11], mask:data[12], wifi:['未联网','连接中','已联网','连接失败','配网异常'][data[13]],
    ip:data[13] === 2 ? Array.from(data.slice(14,18)).join('.') : ''
  }
}

function join(a,b) {
  const out = new Uint8Array(a.length+b.length)
  out.set(a)
  out.set(b,a.length)
  return out
}
function route(key) { return sha.hmac(key,'route') }

async function signed(frame,key,request) {
  const nonce = await request('/nonce')
  if (nonce.length !== 16) throw Error('无效的设备响应')
  const msg = join(nonce, frame)
  const tag = sha.hmac.array(key, msg)
  const reply = await request('/rpc',join(msg,tag))
  const result = reply.slice(0,20)
  const expected = sha.hmac.array(key,join(tag,result))
  if (reply.length !== 52 || !expected.every((v,i) => v === reply[20+i])) throw Error('设备签名错误')
  return result
}

function network(frame, cfg) {
  if (!cfg.key || cfg.key.length !== 16) throw Error('请先通过蓝牙配对')
  const cloud = cfg.mode === 2
  if (cloud && !/^https:\/\/[a-zA-Z0-9.-]+$/.test(cfg.host)) throw Error('请填写 HTTPS 中继域名')
  if (!cloud && !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(cfg.ip)) throw Error('请填写局域网 IP')
  if (!cloud && (cfg.ip.split('.').length !== 4 || cfg.ip.split('.').some(v => !/^\d{1,3}$/.test(v) || +v>255))) throw Error('IP 格式不正确')
  const base = cloud ? cfg.host : 'http://'+cfg.ip
  const header = {'content-type':'application/octet-stream'}
  if (cloud) header.Authorization = 'Bearer '+route(cfg.key)
  return signed(frame, cfg.key, (path, bytes) => new Promise((resolve,reject) => {
    wx.request({url:base+path, method:bytes ? 'POST' : 'GET', header,
      data:bytes && bytes.buffer, responseType:'arraybuffer', timeout:10000,
      success:r => r.statusCode === 200 ? resolve(new Uint8Array(r.data)) :
        reject(Error(r.statusCode === 403 ? '授权失败，请检查绑定' : '设备离线或中继异常 '+r.statusCode)),
      fail:reject
    })
  }))
}

async function command(cfg, ...args) {
  const p = packet(...args)
  const data = await (cfg.mode ? network(p, cfg) : ble.exchange(p))
  return decode(data, p[1])
}

async function setRelay(host) {
  if (!host) return command({mode:0},'relay')
  if (!/^https:\/\/([a-z0-9-]+\.)+[a-z0-9-]+$/.test(host) || host.length>128)
    throw Error('请填写 HTTPS 域名，不要包含路径')
  const bytes = Array.from(host.slice(8), c => c.charCodeAt(0))
  for (let i=0; i<bytes.length; i+=12)
    await command({mode:0},'relay',bytes.length,i,bytes.slice(i,i+12))
}

async function pair() {
  for (let i=0; i<40; i++) {
    const frame = packet('key')
    try {
      const b = await ble.exchange(frame)
      if (b[0] === 75 && b[1] === frame[1]) return Array.from(b.slice(2,18))
    } catch (e) {
      if (i===39 || e.message === '请先连接蓝牙') throw e
    }
    await new Promise(r => setTimeout(r,750))
  }
  throw Error('配对未完成')
}

function crc32(data) {
  let crc = -1
  for (const b of data) {
    crc ^= b
    for (let j=0; j<8; j++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (~crc) >>> 0
}

async function upload(cfg,slot,buf,progress) {
  const gif = new Uint8Array(buf)
  const view = new DataView(buf)
  if (gif.length < 14 || gif.length > 262144 || !/^GIF8[79]a$/.test(String.fromCharCode(...gif.slice(0,6))) ||
      view.getUint16(6,true)>96 || view.getUint16(8,true)>96) throw Error('请选择 96×96 以内、最大 256 KB 的 GIF')
  const step = cfg.mode ? 1024 : 12
  await command(cfg,'begin',slot,gif.length)
  for (let i=0;i<gif.length;i+=step) {
    await command(cfg,'chunk',slot,i,gif.subarray(i,i+step))
    progress(Math.min(99,Math.floor((i+step)*100/gif.length)))
  }
  return command(cfg,'commit',slot,crc32(gif))
}
module.exports = {packet, decode, command, pair, setRelay, signed, route, crc32, upload}
