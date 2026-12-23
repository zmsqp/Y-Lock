'use strict'
const http = require('node:http')
const { WebSocketServer, WebSocket } = require('ws')

function createRelay(routes) {
  const devices = new Map()
  const pending = new Map()
  let counter = 0
  function identify(req) {
    const auth = req.headers.authorization || ''
    if (auth.startsWith('Bearer ') && routes.has(auth.slice(7))) return auth.slice(7)
  }
  const server = http.createServer((req, res) => {
    const key = identify(req)
    const end = status => { res.writeHead(status); res.end() }
    if (!key) return end(403)
    const device = devices.get(key)
    if (!device || device.readyState !== WebSocket.OPEN) return end(503)
    const query = req.method === 'GET' && req.url === '/nonce'
    if (!query && !(req.method === 'POST' && req.url === '/rpc')) return end(404)
    const parts = []
    let length = 0
    req.on('data', chunk => {
      length += chunk.length
      if (length <= 1080) parts.push(chunk)
    })
    req.on('end', () => {
      if (query ? length !== 0 : length < 56 || length > 1080) return end(400)
      if (pending.has(key)) return end(429)
      const id = counter = (counter + 1) >>> 0
      const tag = Buffer.alloc(4)
      tag.writeUInt32LE(id)
      const timer = setTimeout(() => { pending.delete(key); end(504) }, 8000)
      pending.set(key, {id, finish(data) {
        clearTimeout(timer)
        pending.delete(key)
        if (!data.length) return end(403)
        res.writeHead(200, {'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store'})
        res.end(data)
      }})
      device.send(Buffer.concat([tag, ...parts]))
    })
  })
  const wss = new WebSocketServer({noServer: true, maxPayload: 56})
  server.on('upgrade', (req, socket, head) => {
    const key = identify(req)
    if (!key || req.url !== '/device') return socket.destroy()
    wss.handleUpgrade(req, socket, head, ws => {
      const old = devices.get(key)
      if (old) old.terminate()
      devices.set(key, ws)
      ws.on('error', () => ws.terminate())
      ws.on('close', () => { if (devices.get(key) === ws) devices.delete(key) })
      ws.on('message', (data, binary) => {
        const job = pending.get(key)
        if (job && binary && devices.get(key) === ws && data.length >= 4 &&
            data.readUInt32LE() === job.id) job.finish(data.subarray(4))
      })
    })
  })
  return server
}

if (require.main === module) {
  const routes = (process.env.YLOCK_ROUTES || '').split(',')
  if (!routes.every(r => /^[a-f0-9]{64}$/.test(r))) throw Error('Set YLOCK_ROUTES')
  createRelay(new Set(routes)).listen(Number(process.env.PORT || 8787), '127.0.0.1')
}
module.exports = { createRelay }
