const Utils = require('../utils/utils.js')

const CANVAS_WIDTH = 320;
const CANVAS_HEIGHT = 80;
const CANVAS_BYTES = CANVAS_WIDTH * CANVAS_HEIGHT;
const BLE_UPPER_CMD_CANVAS_STREAM = 0x03;
const ACK_SIGN = 'CVAS';
const ACK_TIMEOUT_MS = 2000;
const DEFAULT_INTERVAL_MS = 1;
const DEFAULT_PACKET_FAILURES = 3;
const DEFAULT_WAIT_DELAY_MS = 20;
const DEFAULT_WAIT_LIMIT = 50;
const CANVAS_FLAG_SPI_LARGE_FRAME = 0x01;
const CANVAS_FLAG_STORAGE_SLOT_SHIFT = 1;
const CANVAS_FLAG_STORAGE_SLOT_MASK = 0x01 << CANVAS_FLAG_STORAGE_SLOT_SHIFT;
const CANVAS_FLAG_EVENT_PLAY_ENABLE = 0x01 << 2;
const CANVAS_FLAG_SAVE_ONLY = 0x01 << 3;
const CANVAS_PLAY_SECONDS_MAX = 60;
/*
 * 250字节物理包: 外层4字节 + canvas chunk头6字节 + 240字节画布数据。
 * 最后一包允许不足240字节，S32K314按外层长度字段解析真实payload长度。
 */
const CHUNK_DATA_BYTES = 240;
const ACK_STATUS_OK = 0;
const ACK_ACTION_CONTINUE = 1;
const ACK_ACTION_WAIT = 2;
const ACK_ACTION_RETRY = 3;

const SubCmd = {
  begin: 0x00,
  chunk: 0x01,
  commit: 0x02,
  abort: 0x03,
};

let nextSessionId = 1;

function nextSession() {
  nextSessionId = (nextSessionId + 1) & 0xFF;
  if (nextSessionId === 0) {
    nextSessionId = 1;
  }
  return nextSessionId;
}

function packet(payload) {
  const totalLen = payload.length + 4;
  return [0x5A, totalLen & 0xFF, 0x00, BLE_UPPER_CMD_CANVAS_STREAM, ...payload];
}

function u16(num) {
  return Utils.numTo2ByteArray(num & 0xFFFF);
}

function u32(num) {
  return Utils.numTo4ByteArray(num >>> 0);
}

function normalizeSlot(slot) {
  return Number(slot) === 0 ? 0 : 1;
}

function normalizeEventPlayEnable(enable) {
  return enable !== false;
}

function normalizePlaySeconds(seconds) {
  return Utils.clip(0, Number(seconds) || 0, CANVAS_PLAY_SECONDS_MAX);
}

function buildBegin(sessionId, meta) {
  const x = meta && Number.isFinite(meta.x) ? meta.x : 0;
  const y = meta && Number.isFinite(meta.y) ? meta.y : 0;
  const brightness = meta && Number.isFinite(meta.brightness) ? meta.brightness : 255;
  const targetSlot = normalizeSlot(meta && meta.targetSlot);
  const eventPlayEnable = normalizeEventPlayEnable(meta && meta.eventPlayEnable);
  const saveOnly = !!(meta && meta.saveOnly);
  const playSeconds = normalizePlaySeconds(meta && meta.playSeconds);
  const flags = ((meta && Number.isFinite(meta.flags) ? meta.flags : 0) | CANVAS_FLAG_SPI_LARGE_FRAME)
    & ~(CANVAS_FLAG_STORAGE_SLOT_MASK | CANVAS_FLAG_EVENT_PLAY_ENABLE | CANVAS_FLAG_SAVE_ONLY);
  const slotFlags = flags
    | ((targetSlot & 0x01) << CANVAS_FLAG_STORAGE_SLOT_SHIFT)
    | (eventPlayEnable ? CANVAS_FLAG_EVENT_PLAY_ENABLE : 0)
    | (saveOnly ? CANVAS_FLAG_SAVE_ONLY : 0);

  /*
   * BEGIN physical frame must stay 20 bytes for the ESP32/S32K314 SPI bridge.
   * Canvas height is 80, so the high byte of y is reserved and reused for
   * playSeconds. Old packets keep this byte as 0, which means loop playback.
   */
  return packet([
    SubCmd.begin,
    sessionId,
    ...u16(CANVAS_WIDTH),
    ...u16(CANVAS_HEIGHT),
    ...u32(CANVAS_BYTES),
    ...u16(x),
    playSeconds,
    y & 0xFF,
    Utils.clip(0, brightness, 255),
    slotFlags & 0xFF,
  ]);
}

function buildChunk(sessionId, seq, offset, bytes) {
  return packet([
    SubCmd.chunk,
    sessionId,
    ...u16(seq),
    ...u16(offset),
    ...bytes,
  ]);
}

function buildCommit(sessionId) {
  return packet([SubCmd.commit, sessionId]);
}

function buildAbort(sessionId) {
  return packet([SubCmd.abort, sessionId]);
}

function buildCanvasStreamSession(canvasBytes, meta) {
  if (!canvasBytes || canvasBytes.length !== CANVAS_BYTES) {
    throw new Error(`canvas bytes length must be ${CANVAS_BYTES}`);
  }

  const sessionId = nextSession();
  const chunkPackets = [];

  for (let offset = 0, seq = 0; offset < CANVAS_BYTES; offset += CHUNK_DATA_BYTES, seq++) {
    const chunk = Array.from(canvasBytes.slice(offset, offset + CHUNK_DATA_BYTES));
    chunkPackets.push({
      seq,
      packet: buildChunk(sessionId, seq, offset, chunk),
    });
  }

  return {
    sessionId,
    beginPacket: buildBegin(sessionId, meta),
    chunkPackets,
    commitPacket: buildCommit(sessionId),
  };
}

function normalizeAckBytes(data) {
  if (!data) {
    return null;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    return Uint8Array.from(data);
  }
  return null;
}

function parseAck(data) {
  const bytes = normalizeAckBytes(data);
  if (!bytes || bytes.length < 20) {
    return null;
  }
  if (bytes[0] !== 0x43 || bytes[1] !== 0x56 || bytes[2] !== 0x41 || bytes[3] !== 0x53) {
    return null;
  }

  const status = bytes[5];
  const rawAction = bytes[19];
  let action = rawAction;
  if (![ACK_ACTION_CONTINUE, ACK_ACTION_WAIT, ACK_ACTION_RETRY].includes(action)) {
    action = status === ACK_STATUS_OK ? ACK_ACTION_CONTINUE : ACK_ACTION_RETRY;
  }
  if (status !== ACK_STATUS_OK && action === ACK_ACTION_CONTINUE) {
    action = ACK_ACTION_RETRY;
  }

  return {
    subcmd: bytes[4],
    status,
    sessionId: bytes[6],
    seq: Utils.array2ByteToNum([bytes[7], bytes[8]]),
    receivedLen: Utils.array4ByteToNum([bytes[9], bytes[10], bytes[11], bytes[12]]),
    expectedLen: Utils.array4ByteToNum([bytes[13], bytes[14], bytes[15], bytes[16]]),
    receiving: bytes[17] === 1,
    ready: bytes[18] === 1,
    action,
    hasMissingSeq: status !== ACK_STATUS_OK && rawAction === 1,
  };
}

function normalizeSendOptions(options) {
  if (typeof options === 'number') {
    return { intervalMs: options };
  }
  return options || {};
}

async function delay(intervalMs) {
  if (intervalMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function normalizeReliableOptions(opts) {
  return {
    maxPacketFailures: Number.isFinite(opts.maxPacketFailures)
      ? opts.maxPacketFailures
      : (Number.isFinite(opts.retryPasses) ? opts.retryPasses : DEFAULT_PACKET_FAILURES),
    waitDelayMs: Number.isFinite(opts.waitDelayMs) ? opts.waitDelayMs : DEFAULT_WAIT_DELAY_MS,
    waitLimit: Number.isFinite(opts.waitLimit) ? opts.waitLimit : DEFAULT_WAIT_LIMIT,
    isCancelled: typeof opts.isCancelled === 'function' ? opts.isCancelled : () => false,
  };
}

function throwIfCancelled(reliableOpts) {
  if (reliableOpts.isCancelled()) {
    const err = new Error('画布发送已取消');
    err.cancelled = true;
    throw err;
  }
}

function isExpectedAck(ack, expected) {
  if (!ack || ack.subcmd !== expected.subcmd || ack.sessionId !== expected.sessionId) {
    return false;
  }
  return expected.seq === undefined || ack.seq === expected.seq;
}

function isContinueAck(ack, expected) {
  return isExpectedAck(ack, expected)
    && ack.status === ACK_STATUS_OK
    && ack.action === ACK_ACTION_CONTINUE;
}

function isWaitAck(ack, expected) {
  return isExpectedAck(ack, expected) && ack.action === ACK_ACTION_WAIT;
}

function commError(info, ack) {
  const seqText = info.seq === undefined ? '' : ` seq=${info.seq}`;
  const rxText = ack ? ` ${ack.receivedLen}/${ack.expectedLen}` : '';
  return new Error(`画布通信异常 ${info.phase}${seqText}${rxText}`);
}

async function waitPacketAck(waitAckPacket, packet, info) {
  const ackData = await waitAckPacket(packet, ACK_SIGN, ACK_TIMEOUT_MS, info).catch(() => null);
  return parseAck(ackData);
}

async function sendPacketReliable(waitAckPacket, packet, intervalMs, info, expected, reliableOpts) {
  let failureCnt = 0;
  let waitCnt = 0;

  while (true) {
    throwIfCancelled(reliableOpts);
    const ack = await waitPacketAck(waitAckPacket, packet, info);

    if (isContinueAck(ack, expected)) {
      await delay(intervalMs);
      return ack;
    }

    if (isWaitAck(ack, expected) && waitCnt < reliableOpts.waitLimit) {
      waitCnt++;
      await delay(reliableOpts.waitDelayMs);
      continue;
    }

    failureCnt++;
    if (failureCnt >= reliableOpts.maxPacketFailures) {
      throw commError(info, ack);
    }
    await delay(intervalMs);
  }
}

async function sendChunkRangeReliable(waitAckPacket, chunkPackets, startSeq,
                                      intervalMs, progressInfo, reliableOpts) {
  const safeStartSeq = Utils.clip(0, startSeq, chunkPackets.length);
  for (let i = safeStartSeq; i < chunkPackets.length; i++) {
    const info = {
      phase: progressInfo.phase,
      sessionId: progressInfo.sessionId,
      seq: chunkPackets[i].seq,
      packetIndex: progressInfo.basePacketIndex + i,
      totalPackets: progressInfo.totalPackets,
    };
    await sendPacketReliable(waitAckPacket, chunkPackets[i].packet, intervalMs, info, {
      subcmd: SubCmd.chunk,
      sessionId: progressInfo.sessionId,
      seq: chunkPackets[i].seq,
    }, reliableOpts);
  }
}

async function sendCommitReliable(waitAckPacket, session, intervalMs, totalPackets, reliableOpts) {
  let failureCnt = 0;
  let waitCnt = 0;
  const info = {
    phase: 'commit',
    sessionId: session.sessionId,
    packetIndex: totalPackets - 1,
    totalPackets,
  };

  while (true) {
    throwIfCancelled(reliableOpts);
    const ack = await waitPacketAck(waitAckPacket, session.commitPacket, info);

    if (isContinueAck(ack, { subcmd: SubCmd.commit, sessionId: session.sessionId }) && ack.ready) {
      await delay(intervalMs);
      return ack;
    }

    if (isWaitAck(ack, { subcmd: SubCmd.commit, sessionId: session.sessionId })
        && waitCnt < reliableOpts.waitLimit) {
      waitCnt++;
      await delay(reliableOpts.waitDelayMs);
      continue;
    }

    failureCnt++;
    if (failureCnt >= reliableOpts.maxPacketFailures) {
      throw commError(info, ack);
    }

    if (ack && ack.subcmd === SubCmd.commit && ack.sessionId === session.sessionId
        && ack.action === ACK_ACTION_RETRY) {
      const retrySeq = ack.hasMissingSeq
        ? ack.seq
        : Math.floor((ack.receivedLen || 0) / CHUNK_DATA_BYTES);
      await sendChunkRangeReliable(waitAckPacket, session.chunkPackets, retrySeq, intervalMs, {
        phase: 'retry',
        sessionId: session.sessionId,
        basePacketIndex: 1,
        totalPackets,
      }, reliableOpts);
    } else {
      await delay(intervalMs);
    }
  }
}

async function sendCanvasStream(writePacket, canvasBytes, meta, options = DEFAULT_INTERVAL_MS) {
  const opts = normalizeSendOptions(options);
  const intervalMs = Number.isFinite(opts.intervalMs) ? opts.intervalMs : DEFAULT_INTERVAL_MS;
  const waitAckPacket = opts.waitAckPacket;
  const reliableOpts = normalizeReliableOptions(opts);
  const session = buildCanvasStreamSession(canvasBytes, meta);
  const totalPackets = session.chunkPackets.length + 2;

  try {
    await sendPacketReliable(waitAckPacket, session.beginPacket, intervalMs, {
      phase: 'begin',
      sessionId: session.sessionId,
      packetIndex: 0,
      totalPackets,
    }, { subcmd: SubCmd.begin, sessionId: session.sessionId }, reliableOpts);

    await sendChunkRangeReliable(waitAckPacket, session.chunkPackets, 0, intervalMs, {
      phase: 'chunk',
      sessionId: session.sessionId,
      basePacketIndex: 1,
      totalPackets,
    }, reliableOpts);

    return await sendCommitReliable(waitAckPacket, session, intervalMs, totalPackets, reliableOpts);
  } catch (err) {
    await writePacket(buildAbort(session.sessionId), {
      phase: 'abort',
      sessionId: session.sessionId,
      packetIndex: totalPackets,
      totalPackets: totalPackets + 1,
    }).catch(() => false);
    throw err;
  }
}

async function sendCanvasAbort(writePacket, options = {}) {
  const opts = normalizeSendOptions(options);
  const intervalMs = Number.isFinite(opts.intervalMs) ? opts.intervalMs : DEFAULT_INTERVAL_MS;
  const waitAckPacket = opts.waitAckPacket;
  const reliableOpts = normalizeReliableOptions(opts);
  const sessionId = Number.isFinite(opts.sessionId) ? (opts.sessionId & 0xFF) : 0;
  const abortPacket = buildAbort(sessionId);
  const info = {
    phase: 'abort',
    sessionId,
    packetIndex: 0,
    totalPackets: 1,
  };

  return sendPacketReliable(waitAckPacket, abortPacket, intervalMs, info, {
    subcmd: SubCmd.abort,
    sessionId,
  }, reliableOpts);
}

module.exports = {
  CANVAS_WIDTH,
  CANVAS_HEIGHT,
  CANVAS_BYTES,
  CHUNK_DATA_BYTES,
  CANVAS_PLAY_SECONDS_MAX,
  CANVAS_FLAG_SPI_LARGE_FRAME,
  CANVAS_FLAG_STORAGE_SLOT_MASK,
  CANVAS_FLAG_STORAGE_SLOT_SHIFT,
  CANVAS_FLAG_EVENT_PLAY_ENABLE,
  CANVAS_FLAG_SAVE_ONLY,
  SubCmd,
  ACK_SIGN,
  ACK_ACTION_CONTINUE,
  ACK_ACTION_WAIT,
  ACK_ACTION_RETRY,
  buildBegin,
  buildAbort,
  parseAck,
  sendCanvasAbort,
  sendCanvasStream,
};
