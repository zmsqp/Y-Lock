const assert = require('node:assert/strict')
const { test } = require('node:test')

const CanvasStream = require('../middleware/canvas_stream/canvas_stream.js')

test('BEGIN区分仅保存与保存后播放，且槽位和事件标志保持不变', () => {
  const savePacket = CanvasStream.buildBegin(7, {
    targetSlot: 0,
    eventPlayEnable: true,
    saveOnly: true,
  })
  const playPacket = CanvasStream.buildBegin(8, {
    targetSlot: 1,
    eventPlayEnable: true,
    saveOnly: false,
  })

  const saveFlags = savePacket[19]
  const playFlags = playPacket[19]

  assert.equal(saveFlags & CanvasStream.CANVAS_FLAG_SAVE_ONLY,
    CanvasStream.CANVAS_FLAG_SAVE_ONLY)
  assert.equal(playFlags & CanvasStream.CANVAS_FLAG_SAVE_ONLY, 0)
  assert.equal(saveFlags & CanvasStream.CANVAS_FLAG_STORAGE_SLOT_MASK, 0)
  assert.equal(playFlags & CanvasStream.CANVAS_FLAG_STORAGE_SLOT_MASK,
    1 << CanvasStream.CANVAS_FLAG_STORAGE_SLOT_SHIFT)
  assert.equal(saveFlags & CanvasStream.CANVAS_FLAG_EVENT_PLAY_ENABLE,
    CanvasStream.CANVAS_FLAG_EVENT_PLAY_ENABLE)
})

test('取消画布发送时抛出取消错误并补发当前会话ABORT', async () => {
  const writes = []
  const canvas = new Uint8Array(CanvasStream.CANVAS_BYTES)

  await assert.rejects(
    CanvasStream.sendCanvasStream(
      async (packet) => {
        writes.push(packet)
        return true
      },
      canvas,
      {},
      {
        isCancelled: () => true,
        waitAckPacket: async () => {
          assert.fail('取消后不应继续等待ACK')
        },
      }
    ),
    (err) => err && err.cancelled === true
  )

  assert.equal(writes.length, 1)
  assert.equal(writes[0][4], CanvasStream.SubCmd.abort)
  assert.notEqual(writes[0][5], 0)
})
