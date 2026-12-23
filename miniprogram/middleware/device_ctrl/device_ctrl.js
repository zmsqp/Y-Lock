const Utils = require('../utils/utils.js');
const WxBle = require('../wxble/wxble.js');

/*******************************************************************
 *                      设备类型与协议适配
 *******************************************************************/
/** 设备类型枚举 */
const DevTypeEnum = {
  TYPE_UNKNOWN      : 'TYPE_UNKNOWN',
  TYPE_MASTER_SLAVE : 'TYPE_MASTER_SLAVE',  // masterVersion: "MVERX.X.X.X"
  TYPE_GENERAL      : 'TYPE_GENERAL',       // masterVersion: "MVERGX.X.X.X"
};

/*******************************************************************
 *                                 枚举
 *******************************************************************/

/** 操作类型枚举 */
const CmdTypeEnum = {
  UNLOCK: 'unlock',
  LOCK: 'lock',
  BLANK: 'blank',
};

/** 动画类型枚举 */
const AnimTypeEnum = {
  INVALID: 'invalid',
  FLASH: 'flash',
  STAR: 'star',
  RIVER: 'river',
  RAIN: 'rain',
  SHOW: 'show',
  WORD: 'word',
  CLOSE: 'close',
  OPEN: 'open',
};

/** 查询协议键枚举——非 CmdType 类的独立查询 */
const QueryProtocolKey = {
  COMMUNICATION_READY: 'communicationReady',
  MASTER_VERSION:      'masterVersion',
  SLAVE_VERSION:       'slaveVersion',
};

/*******************************************************************
 *                           动画设置命令
 *******************************************************************/
/** 固定头部 */
const CmdDataHead = [0x5A, 0x09, 0x00, 0x02];
const FLASH_ANIM_TYPE = 0x05;
const BLANK_ANIM_TYPE = 0x07;
const ANIM_FLAG_LOOP = 0x01;
const ANIM_FLAG_Y_MIRROR = 0x04;
const ANIM_FLAG_X_MIRROR = 0x08;

/*
 * 动画资源与灯侧显示策略由小程序维护，314只执行命令参数。
 * rightMirror: none=不镜像，x=左右镜像，xy=左右和上下同时镜像。
 */
const FlashAnimationProfiles = {
  1:  { flashId: 0, rightMirror: 'none' }, // 倒计时（321）
  2:  { flashId: 1, rightMirror: 'x' },
  3:  { flashId: 2, rightMirror: 'x' },
  4:  { flashId: 3, rightMirror: 'x' },
  5:  { flashId: 4, rightMirror: 'x' },
  6:  { flashId: 5, rightMirror: 'xy' },   // 光影秀
  9:  { flashId: 9, rightMirror: 'x' },
  10: { flashId: 8, rightMirror: 'x' },
};

/** cmdType → 保存指令第二字节 */
const CmdTypeSaveByte = {
  [CmdTypeEnum.UNLOCK]: 0x01,
  [CmdTypeEnum.LOCK]: 0x00,
  [CmdTypeEnum.BLANK]: 0x10,
};

/** animType → 保存指令后段字节（接在 [0x04, cmdByte] 之后） */
const AnimSaveBytes = {
  [AnimTypeEnum.STAR]: [0x05, 0x03],
  [AnimTypeEnum.RIVER]: [0x05, 0x01],
  [AnimTypeEnum.RAIN]: [0x05, 0x00],
  [AnimTypeEnum.SHOW]: [0x05, 0x02],
  [AnimTypeEnum.WORD]: [0x06],
  [AnimTypeEnum.CLOSE]: [0x00],
  [AnimTypeEnum.OPEN]: [BLANK_ANIM_TYPE, 0x00],
};

/** animType → 播放指令完整数据 */
const AnimPlayBytes = {
  [AnimTypeEnum.STAR]: [0x02, 0x05, 0x03, 0x03],
  [AnimTypeEnum.RIVER]: [0x02, 0x05, 0x03, 0x01],
  [AnimTypeEnum.RAIN]: [0x02, 0x05, 0x03, 0x00],
  [AnimTypeEnum.SHOW]: [0x02, 0x05, 0x03, 0x02],
  [AnimTypeEnum.WORD]: [0x02, 0x06, 0x03],
  [AnimTypeEnum.OPEN]: [0x02, BLANK_ANIM_TYPE, 0x02],
  [AnimTypeEnum.CLOSE]: [0x00, 0x00, 0x00],
};

/*******************************************************************
 *                           设置查询命令
 *******************************************************************/
/** 设备类型无关的公共查询协议 */
const QUERY_PROTO_COMMON = {
  [QueryProtocolKey.COMMUNICATION_READY]: {
    send: [0x5A, 0x03, 0x00, 0x00, 0x00],
  },
  [QueryProtocolKey.MASTER_VERSION]: {
    send: [0x5A, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00],
    sign: "\x00\x00",
    parseResp: (resp) => parse314Version(new Uint8Array(resp)),
  },
};

/**
 * 设备协议映射表
 * - send:      待发送的字节数组
 * - sign:      writeAndWaitBLEData 的响应特征码（无此字段则为即发即忘）
 * - parseResp: 响应解析函数，入参为 ArrayBuffer
 */
const DevProtocols = {
  [DevTypeEnum.TYPE_MASTER_SLAVE]: {
    ...QUERY_PROTO_COMMON,
    [QueryProtocolKey.SLAVE_VERSION]: {
      send: [0x5A, 0x03, 0x00, 0x01, 0x00, 0x01],
      sign: "SVER",
      parseResp: (resp) => Utils.bufferToStr(resp),
    },
    [CmdTypeEnum.UNLOCK]: {
      send: [0x5A, 0x03, 0x00, 0x01, 0x00, 0x51],
      sign: "\x05\x01",
      parseResp: (resp) => parseLockUnlockConfig(new Uint8Array(resp)),
    },
    [CmdTypeEnum.LOCK]: {
      send: [0x5A, 0x03, 0x00, 0x01, 0x00, 0x50],
      sign: "\x05\x00",
      parseResp: (resp) => parseLockUnlockConfig(new Uint8Array(resp)),
    },
    [CmdTypeEnum.BLANK]: {
      send: [0x5A, 0x03, 0x00, 0x01, 0x00, 0x60],
      sign: "\x05\x10",
      parseResp: (resp) => parseBlankConfig(new Uint8Array(resp)),
    },
  },
  [DevTypeEnum.TYPE_GENERAL]: {
    ...QUERY_PROTO_COMMON,
    [CmdTypeEnum.UNLOCK]: {
      send: [0x5A, 0x03, 0x00, 0x01, 0x00, 0x51],
      sign: "\x05\x01",
      parseResp: (resp) => parseLockUnlockConfig(new Uint8Array(resp)),
    },
    [CmdTypeEnum.LOCK]: {
      send: [0x5A, 0x03, 0x00, 0x01, 0x00, 0x50],
      sign: "\x05\x00",
      parseResp: (resp) => parseLockUnlockConfig(new Uint8Array(resp)),
    },
    [CmdTypeEnum.BLANK]: {
      send: [0x5A, 0x03, 0x00, 0x01, 0x00, 0x60],
      sign: "\x05\x10",
      parseResp: (resp) => parseBlankConfig(new Uint8Array(resp)),
    },
  },
};

/*******************************************************************
 *                       设置命令构建与发送
 *******************************************************************/
/**
 * 通知设备通信就绪
 */
function sendCommunicationReady() {
  return sendQueryCommand(DevTypeEnum.TYPE_MASTER_SLAVE, QueryProtocolKey.COMMUNICATION_READY);
}

/**
 * 获取基础数据段
 * @param {string} cmdType  - CmdTypeEnum 值
 * @param {string} animType - AnimTypeEnum 值
 * @param {string} dataType - 'confirm' | 'play'
 * @returns {number[]}
 */
function getBaseData(cmdType, animType, dataType) {
  let baseData = null;

  if (dataType === 'confirm') {
    baseData = [0x04, CmdTypeSaveByte[cmdType], ...AnimSaveBytes[animType]];
  } else {
    baseData = AnimPlayBytes[animType];
  }

  return baseData;
}

/** 按协议位定义构造动画公共标志字节。 */
function buildAnimationFlags(options = {}) {
  let flags = 0;
  if (options.loop) flags |= ANIM_FLAG_LOOP;
  if (options.yMirror) flags |= ANIM_FLAG_Y_MIRROR;
  if (options.xMirror) flags |= ANIM_FLAG_X_MIRROR;
  return flags;
}

/** 根据动画资源、灯侧和调用方覆盖参数得到实际播放参数。 */
function resolveFlashOptions(animationId, dataType, params = {}) {
  const profile = FlashAnimationProfiles[animationId] || {
    flashId: animationId,
    rightMirror: 'none',
  };
  const mirrorOnRight = params.deviceSide === 'R' ? profile.rightMirror : 'none';

  return {
    flashId: profile.flashId,
    loop: typeof params.loop === 'boolean' ? params.loop : dataType === 'play',
    xMirror: typeof params.xMirror === 'boolean'
      ? params.xMirror : (mirrorOnRight === 'x' || mirrorOnRight === 'xy'),
    yMirror: typeof params.yMirror === 'boolean'
      ? params.yMirror : mirrorOnRight === 'xy',
  };
}

/** 外部 Flash 动画：复用通用配置命令入口构造保存或立即播放命令。 */
function getFlashCommand(cmdType, dataType, params = {}) {
  const animationId = Number(params.animationId);
  const options = resolveFlashOptions(animationId, dataType, params);
  const flags = buildAnimationFlags(options);
  const command = dataType === 'confirm'
    ? [0x04, CmdTypeSaveByte[cmdType], FLASH_ANIM_TYPE, flags, options.flashId]
    : [0x02, FLASH_ANIM_TYPE, flags, options.flashId];

  return [...CmdDataHead, ...command];
}

/**
 * 获取镜像参数字节
 * @param {string} dataType - 'confirm' | 'play'
 * @param {number} xMirror
 * @param {number} yMirror
 * @returns {number} 镜像字节（play 模式已左移2位）
 */
function getMirrorByte(dataType, xMirror, yMirror) {
  const mirror = xMirror << 1 | yMirror;
  return dataType === 'play' ? mirror << 2 : mirror;
}

/** 流星雨：UNLOCK 无镜像，LOCK 镜像(0,1) */
function getStarCommand(cmdType, dataType, params) {
  const baseData = getBaseData(cmdType, AnimTypeEnum.STAR, dataType);
  if (!baseData) return null;

  let sendData = [...CmdDataHead, ...baseData];

  if (cmdType === CmdTypeEnum.LOCK) {
    const mirrorByte = getMirrorByte(dataType, 0, 1);
    if (dataType === 'play') {
      sendData[6] |= mirrorByte;
    } else {
      sendData.push(mirrorByte);
    }
  } else {
    // UNLOCK: 无镜像
  }

  return sendData;
}

/** 璀璨星河：镜像(deviceSide, 0) */
function getRiverCommand(cmdType, dataType, params) {
  const baseData = getBaseData(cmdType, AnimTypeEnum.RIVER, dataType);
  if (!baseData) return null;

  let sendData = [...CmdDataHead, ...baseData];

  const x_mirror = params.deviceSide === 'L' ? 1 : 0;
  const mirrorByte = getMirrorByte(dataType, x_mirror, 0);
  if (dataType === 'play') {
    sendData[6] |= mirrorByte;
  } else {
    sendData.push(mirrorByte);
  }

  return sendData;
}

/** RAIN：无镜像 */
function getRainCommand(cmdType, dataType, params) {
  const baseData = getBaseData(cmdType, AnimTypeEnum.RAIN, dataType);
  if (!baseData) return null;

  return [...CmdDataHead, ...baseData];
}

/** 光影SHOW：镜像(deviceSide, deviceSide) */
function getShowCommand(cmdType, dataType, params) {
  const baseData = getBaseData(cmdType, AnimTypeEnum.SHOW, dataType);
  if (!baseData) return null;

  let sendData = [...CmdDataHead, ...baseData];

  const x_mirror = params.deviceSide === 'L' ? 1 : 0;
  const mirrorByte = getMirrorByte(dataType, x_mirror, x_mirror);
  if (dataType === 'play') {
    sendData[6] |= mirrorByte;
  } else {
    sendData.push(mirrorByte);
  }

  return sendData;
}

/** 专属灯语：替换文本占位符 */
function getWordCommand(cmdType, dataType, params) {
  const baseData = getBaseData(cmdType, AnimTypeEnum.WORD, dataType);
  if (!baseData) return null;

  let sendData = [...CmdDataHead, ...baseData];

  const inputText = params.inputText || '';
  const textBytes = Utils.textToGb2312Bytes(inputText);
  const wordLength = Utils.countAsciiCharacterLen(inputText);
  sendData.push(
    ((wordLength[1] & 0xF) << 4) | (wordLength[0] & 0xF),
    ...textBytes
  );
  sendData[1] = 20;

  return sendData;
}

/** 关闭动画：无镜像 */
function getCloseCommand(cmdType, dataType, params) {
  const baseData = getBaseData(cmdType, AnimTypeEnum.CLOSE, dataType);
  if (!baseData) return null;

  return [...CmdDataHead, ...baseData];
}

/** 光毯打开 */
function getBlankOpenCommand(cmdType, dataType, params) {
  const baseData = getBaseData(cmdType, AnimTypeEnum.OPEN, dataType);
  if (!baseData) return null;

  let sendData = [...CmdDataHead, ...baseData];
  const isLeft = params.deviceSide === 'L';
  const flags = buildAnimationFlags({
    loop: typeof params.loop === 'boolean' ? params.loop : true,
    xMirror: typeof params.xMirror === 'boolean' ? params.xMirror : isLeft,
    yMirror: typeof params.yMirror === 'boolean' ? params.yMirror : false,
  });
  sendData[dataType === 'play' ? 6 : 7] = flags;

  const nearWidth = 100 + 60;
  const farWidth = 80 + 40;
  const adjustedVals = [
    0,
    params.checkboxChecked ? 0x01 : 0x00,
    20, 20,
    130, 50,
    60, 45,
    0, 0, 20,
    (nearWidth >> 4) & 0xFF,
    ((nearWidth & 0xF) << 4) | ((farWidth >> 8) & 0xF),
    farWidth & 0xFF
  ];
  if (dataType === 'play') {
    adjustedVals[0] = 3;
  }
  sendData.push(...adjustedVals);
  sendData[1] = sendData.length - 1;

  return sendData;
}

/**
 * 构建配置/动画命令（按 animType 分发到已有子函数）
 * @param {string} cmdType   - CmdTypeEnum 值：UNLOCK | LOCK | BLANK
 * @param {string} animType  - AnimTypeEnum 值：STAR | RIVER | RAIN | SHOW | WORD | CLOSE | OPEN
 * @param {string} dataType  - 'confirm' | 'play'
 * @param {object} params    - 动画ID、灯侧、循环/镜像和各动画专用参数
 */
function buildConfigCommand(cmdType, animType, dataType, params = {}) {
  let sendData = null;

  switch (animType) {
    case AnimTypeEnum.FLASH: sendData = getFlashCommand(cmdType, dataType, params); break;
    case AnimTypeEnum.STAR:  sendData = getStarCommand(cmdType, dataType, params); break;
    case AnimTypeEnum.RIVER: sendData = getRiverCommand(cmdType, dataType, params); break;
    case AnimTypeEnum.RAIN:  sendData = getRainCommand(cmdType, dataType, params); break;
    case AnimTypeEnum.SHOW:  sendData = getShowCommand(cmdType, dataType, params); break;
    case AnimTypeEnum.WORD:  sendData = getWordCommand(cmdType, dataType, params); break;
    case AnimTypeEnum.CLOSE: sendData = getCloseCommand(cmdType, dataType, params); break;
    case AnimTypeEnum.OPEN:  sendData = getBlankOpenCommand(cmdType, dataType, params); break;
    default: sendData = null; break;
  }

  return sendData;
}

function sendConfigCommand(cmdType, animType, dataType, params = {}) {
  const sendData = buildConfigCommand(cmdType, animType, dataType, params);
  return sendData ? WxBle.writeBLEData(sendData) : false;
}

/*******************************************************************
 *                       查询命令构建与发送
 *******************************************************************/
/**
 * 通用查询命令调度器
 * - 若协议无 sign 字段 → 即发即忘（writeBLEData），返回 true
 * - 若协议有 sign 字段 → writeAndWaitBLEData，响应后调用 parseResp 解析
 *
 * @param {string} devType     - DevTypeEnum 值
 * @param {string} protocolKey - 协议键名（CmdTypeEnum 或 QueryProtocolKey 值）
 * @returns {Promise<any>} 解析结果或 null
 */
async function sendQueryCommand(devType, protocolKey) {
  const devProtocols = DevProtocols[devType];
  if (!devProtocols) return null;

  const proto = devProtocols[protocolKey];
  if (!proto) return null;

  if (!proto.sign) {
    // 如果不需要等待响应，则调用writeBLEData
    return WxBle.writeBLEData(proto.send);
  } else {
    // 如果需要等待响应，则调用writeAndWaitBLEData
    const resp = await WxBle.writeAndWaitBLEData(
      proto.send, proto.sign,
      proto.retryTime || 3,
      proto.retryInterval || 300
    );

    if (resp && proto.parseResp) {
      return proto.parseResp(resp);
    }
    return resp || null;
  }
}

async function askMasterVersionInfo() {
  return sendQueryCommand(DevTypeEnum.TYPE_MASTER_SLAVE, QueryProtocolKey.MASTER_VERSION);
}

async function askSlaveVersionInfo() {
  return sendQueryCommand(DevTypeEnum.TYPE_MASTER_SLAVE, QueryProtocolKey.SLAVE_VERSION);
}

async function askDevInfo() {
  let version = null;
  let devType = DevTypeEnum.TYPE_UNKNOWN;

  // 获取主板类型
  const masterVersionInfo = await askMasterVersionInfo();
  if (masterVersionInfo && masterVersionInfo.is314) {
    return {
      devType: DevTypeEnum.TYPE_MASTER_SLAVE,
      version: masterVersionInfo.version,
    };
  }
  if (masterVersionInfo) {
    if (masterVersionInfo[4] === 'G') {
      // 通用版
      devType = DevTypeEnum.TYPE_GENERAL;
    } else {
      devType = DevTypeEnum.TYPE_MASTER_SLAVE;
    }
  }

  // 获取并整合版本信息
  if (devType === DevTypeEnum.TYPE_GENERAL) {
    version = "GV" + masterVersionInfo.substring(5, 8<masterVersionInfo.length?8:masterVersionInfo.length).split('').join('.');
  } else if (devType === DevTypeEnum.TYPE_MASTER_SLAVE) {
    version = "MV" + masterVersionInfo.substring(4, masterVersionInfo.length);
    const haveSlaveVersion = masterVersionInfo[4] > '0' || masterVersionInfo[6] > '5' || masterVersionInfo[10] > 'b';
    if (haveSlaveVersion) {
      // TODO askSalveVersionInfo有一定概率出现注册监听慢于数据接收导致无法正确解析
      const slaveVersionInfo = await askSlaveVersionInfo();
      if (slaveVersionInfo) {
        version += "-SV" + slaveVersionInfo.substring(4, slaveVersionInfo.length);;
      }
    } else {
      version += "-SV0.5.3.0";
    }
  }

  return {devType, version};
}

async function askLockAnimConfig(devType) {
  return sendQueryCommand(devType, CmdTypeEnum.LOCK);
}

async function askUnlockAnimConfig(devType) {
  return sendQueryCommand(devType, CmdTypeEnum.UNLOCK);
}

async function askBlankConfig(devType) {
  return sendQueryCommand(devType, CmdTypeEnum.BLANK);
}


/**
 * 查询所有设备配置（版本 + 动画），返回解析后的配置对象
 * @returns {Promise<{unlockCfg: object|null, blankCfg: object|null, lockCfg: object|null}>}
 */
async function askAllConfigs() {

  const {devType, version} = await askDevInfo();
  const queryType = devType === DevTypeEnum.TYPE_UNKNOWN
    ? DevTypeEnum.TYPE_MASTER_SLAVE : devType;
  // 请求动画配置
  const unlockCfg = await askUnlockAnimConfig(queryType);
  const blankCfg = await askBlankConfig(queryType);
  const lockCfg = await askLockAnimConfig(queryType);

  return { version, unlockCfg, blankCfg, lockCfg };
}

/*******************************************************************
 *                        响应解析
 *******************************************************************/

function parse314Version(data) {
  let stage = '';
  for (let i = 5; i < data.length && data[i] !== 0; i++) {
    stage += String.fromCharCode(data[i]);
  }

  return {
    is314: true,
    version: `MV${data[2]}.${data[3]}.${data[4]}${stage}`,
  };
}

function parseLockUnlockConfig(data) {
  const cfg = {
    animType: AnimTypeEnum.INVALID,
    animId  : 0,
    xMirror : false,
    yMirror : false,
    word    : "",
  };

  if (!data || data.length < 3) {
    return cfg;
  }

  if (data[2] == 0x05 && data.length >= 5) {
    cfg.animType = AnimTypeEnum.FLASH;
    cfg.animId = Number(Object.keys(FlashAnimationProfiles).find(
      (id) => FlashAnimationProfiles[id].flashId === data[4]
    )) || data[4];
    cfg.xMirror = (data[3] & ANIM_FLAG_X_MIRROR) !== 0;
    cfg.yMirror = (data[3] & ANIM_FLAG_Y_MIRROR) !== 0;
  } else if (data[2] == 0x06 || data[2] == 0x09) {
    // 0x06为旧文本灯语，0x09为远程画布；界面统一归类为“灯语”。
    cfg.animType = AnimTypeEnum.WORD;
  } else if (data[2] == 0x00) {
    cfg.animType = AnimTypeEnum.CLOSE;
  }

  return cfg;
}

function parseBlankConfig(data) {
  const cfg = {
    blankEnable      : false,
    extendBeamEnable : false,
  };

  cfg.blankEnable = data[2] === BLANK_ANIM_TYPE;
  cfg.extendBeamEnable = data[5] === 0x01;

  return cfg;
}

module.exports = {
  // 枚举
  CmdTypeEnum,
  AnimTypeEnum,
  // 命令构建与发送
  sendCommunicationReady,
  sendConfigCommand,
  buildConfigCommand,
  parseLockUnlockConfig,
  // 版本与配置查询
  askAllConfigs,
}
