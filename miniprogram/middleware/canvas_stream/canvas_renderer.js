const CanvasStream = require('./canvas_stream.js')
const Utils = require('../utils/utils.js')

function splitLines(text) {
  return String(text || '').split(/\r?\n/);
}

function getTextFrameBounds(ctx, options) {
  const centerX = Utils.clip(0, Number(options.x) || 0, CanvasStream.CANVAS_WIDTH - 1);
  const centerY = Utils.clip(0, Number(options.y) || 0, CanvasStream.CANVAS_HEIGHT - 1);
  const fontSize = Utils.clip(8, Number(options.fontSize) || 20, 72);
  const fontFamily = options.fontFamily || 'sans-serif';
  const lineHeight = Math.max(fontSize + 2, Math.floor(fontSize * 1.2));
  const lines = splitLines(options.text);

  ctx.font = `${fontSize}px ${fontFamily}`;
  if ('fontKerning' in ctx) {
    ctx.fontKerning = 'none';
  }

  let width = 8;
  lines.forEach((line) => {
    width = Math.max(width, ctx.measureText(line).width);
  });
  const height = Math.max(lineHeight, lines.length * lineHeight);

  return {
    centerX,
    centerY,
    left: centerX - width / 2,
    top: centerY - height / 2,
    width,
    height,
    lineHeight,
    lines,
  };
}

function drawGuides(ctx, bounds) {
  const left = Math.max(0, bounds.left);
  const top = Math.max(0, bounds.top);
  const right = Math.min(CanvasStream.CANVAS_WIDTH, bounds.left + bounds.width);
  const bottom = Math.min(CanvasStream.CANVAS_HEIGHT, bounds.top + bounds.height);

  ctx.strokeStyle = 'rgb(0, 255, 255)';
  ctx.lineWidth = 1;
  ctx.strokeRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
  ctx.fillStyle = 'rgb(0, 255, 255)';
  ctx.fillRect(
    Math.max(0, bounds.centerX - 2),
    Math.max(0, bounds.centerY - 2),
    4,
    4
  );
}

function drawTextFrame(ctx, options, viewOptions = {}) {
  const brightnessValue = Number(options.brightness);
  const brightness = Utils.clip(0, Number.isFinite(brightnessValue) ? brightnessValue : 160, 255);
  const bounds = getTextFrameBounds(ctx, options);

  ctx.fillStyle = 'rgb(0, 0, 0)';
  ctx.fillRect(0, 0, CanvasStream.CANVAS_WIDTH, CanvasStream.CANVAS_HEIGHT);
  ctx.fillStyle = `rgb(${brightness}, ${brightness}, ${brightness})`;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'center';

  bounds.lines.forEach((line, index) => {
    const drawY = bounds.top + index * bounds.lineHeight;
    if (drawY < CanvasStream.CANVAS_HEIGHT) {
      ctx.fillText(line, bounds.centerX, drawY);
    }
  });

  if (viewOptions.showGuides) {
    drawGuides(ctx, bounds);
  }
}

function imageDataToBrightnessBytes(imageData) {
  const src = imageData.data;
  const out = new Uint8Array(CanvasStream.CANVAS_BYTES);

  for (let pixel = 0, i = 0; pixel < out.length; pixel++, i += 4) {
    const alpha = src[i + 3] / 255;
    const gray = Math.max(src[i], src[i + 1], src[i + 2]);
    out[pixel] = Utils.clip(0, Math.round(gray * alpha), 255);
  }

  return out;
}

module.exports = {
  drawTextFrame,
  getTextFrameBounds,
  imageDataToBrightnessBytes,
};
