const assert = require('node:assert/strict')
const { test } = require('node:test')

const CanvasRenderer = require('../middleware/canvas_stream/canvas_renderer.js')

function createContext() {
  return {
    font: '',
    fontKerning: 'auto',
    measureText(text) {
      return { width: text.length * 10 }
    },
  }
}

test('文字框以编辑坐标为中心点计算边界', () => {
  const ctx = createContext()
  const bounds = CanvasRenderer.getTextFrameBounds(ctx, {
    text: 'AB\nC',
    x: 160,
    y: 40,
    fontSize: 20,
    fontFamily: 'sans-serif',
  })

  assert.equal(bounds.centerX, 160)
  assert.equal(bounds.centerY, 40)
  assert.equal(bounds.width, 20)
  assert.equal(bounds.height, 48)
  assert.equal(bounds.left, 150)
  assert.equal(bounds.top, 16)
})
