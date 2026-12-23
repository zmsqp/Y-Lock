/**
 * 升级文件包含内容：
 * - 固件 CRC校验值，4 Byte
 * - 是否校验标志位，1 Byte
 * - APP 起始地址，4 Byte
 * - APP 版本信息，4 Byte
 * - APP CRC校验值，4 Byte
 * - APP-BIN数据
 *
 * 升级流程：
 * - readAndParseFirmeware // 读取并解析固件
 * - checkFirmeware // 校验固件数据是否正确
 * - enterBoot // 进入Boot程序，在APP程序中处理该命令
 * - readBootPartition // 读引导信息，获取当前固件所在分区P
 * - setAppPartitionP, // 设置下载分区为分区P
 * - eraseAppPartitionP, // 擦除APP分区P
 * - writeApp, // 下载 App BIN文件到
 * - eraseBootPartition, // 擦除引导分区
 * - writeBootInfo, // 将APP、Boot信息写入BootAddr
 * - checkApp, // 校验
 * - jumpApp, // 跳转到应用
 */
const Utils = require('../utils/utils.js');
const WxBle = require('../wxble/wxble.js');

const UPDATE_NOTE = "升级中，请勿关闭蓝牙或小程序";

/******************************************************
 *                命令生成和响应解析
 ******************************************************/
const CmdStatusEnum = {
  SUCCESS : 'success',
  FAIL    : 'fail',
  SUSPEND : 'suspend',
  INVALID : 'invalid',
  TIMEOUT : "timeout",
};

const BYTES_BEFORE_DATA = 6;
const BYTES_AFTER_DATA = 3;
const SYNC_BYTE = 0xA8;
const SEPARATOR_BYTE = 0x5A;
const FIRMWARE_CRC_INIT = 0x0000_0000;
const FIRMWARE_CRC_POLY = 0x04C1_1DB7;
const CMD_CRC_INIT = 0x0000;
const CMD_CRC_POLY = 0x1021;

const BootParatitionStateEnum = {
  BOOT_PARATITION_EMPTY: 0b01,
  BOOT_PARATITION_NONE_EMPTY: 0b10,
};

const BootEnterTypeEnum = {
  BOOT_ENTER_COLD: 0b01, // 冷启动，空片无法跳转到APP时
  BOOT_ENTER_HOT:  0b10, // 热启动，APP跳转
};

// 擦除分区枚举
const ErasePartitionEnum = {
  PARTITION_A: 0b000,  // 分区a
  PARTITION_B: 0b001,  // 分区b
  DATA_AREA  : 0b010,  // 数据分区
  BOOT_AREA  : 0b011,  // boot引导区域
  CUSTOM_AREA: 0b100,  // 自定义区域
};

const cmdStatePaserTable = [
  CmdStatusEnum.SUCCESS, CmdStatusEnum.FAIL,
  CmdStatusEnum.SUSPEND, CmdStatusEnum.INVALID,
];

/**
 * 将funcCode和funcData按协议格式打包
 * @param {Uint8Array} funcCodeArray
 * @param {Uint8Array} funcDataArray
 * @returns {Uint8Array} 命令数组
 */
function makeUpdateProtocolCmd(funcCodeArray, funcDataArray) {
  const cmdLen = funcDataArray.length; // 长度仅计算Data段
  const cmdLenArray = Utils.numTo2ByteArray(cmdLen);
  const cmdNoCrc = [
    SYNC_BYTE, ...cmdLenArray, SEPARATOR_BYTE,
    ...funcCodeArray, ...funcDataArray,
  ];
  const crc16 = Utils.crc16(cmdNoCrc, CMD_CRC_INIT, CMD_CRC_POLY);
  const crcArray = Utils.numTo2ByteArray(crc16);
  return [...cmdNoCrc, ...crcArray, SYNC_BYTE];
}

/**
 * 生成进入引导程序命令
 * @param {Uint8Array} device
 * @returns {Uint8Array} 命令数组
 */
function makeEnterBootCmd(data) {
  const funcCodeArray = [0x11, 0x01];
  const funcDataArray = [data & 0x00]; // data段未使用

  return makeUpdateProtocolCmd(funcCodeArray, funcDataArray);
}

/**
 * 解析进入引导程序响应
 * @param {Uint8Array} resp
 * @returns {object} 解析结果
 */
function parseEnterBootResp(resp) {
  const ret = {
    state : CmdStatusEnum.INVALID,
    bootParatitionState : 0b00,
    bootEnterType : 0b00,
  };

  const dataLen = 1; // 反馈信息应该包含的长度
  const respLen = BYTES_BEFORE_DATA + dataLen + BYTES_AFTER_DATA;
  if (resp.length >= respLen) {
    const data = resp.slice(BYTES_BEFORE_DATA, BYTES_BEFORE_DATA + dataLen);
    ret.bootParatitionState = (data >> 4) & 0b11;
    ret.bootEnterType = data & 0b11;

    const paratitionStateValid = (ret.bootParatitionState == BootParatitionStateEnum.BOOT_PARATITION_EMPTY)
                                 || (ret.bootParatitionState == BootParatitionStateEnum.BOOT_PARATITION_NONE_EMPTY);
    console.assert(paratitionStateValid, "进入引导程序：分区数据错误", ret.bootParatitionState);
    const bootEnterTypeValid = (ret.bootEnterType == BootEnterTypeEnum.BOOT_ENTER_COLD)
                               || (ret.bootEnterType == BootEnterTypeEnum.BOOT_ENTER_HOT);
    console.assert(bootEnterTypeValid, "进入引导程序：分区状态错误", ret.bootEnterType);

    if (paratitionStateValid && bootEnterTypeValid) {
      ret.state = CmdStatusEnum.SUCCESS;
    }
  }

  return ret;
}

/**
 * 生成读引导分区命令
 * @param {Uint8Array} device
 * @returns {Uint8Array} 命令数组
 */
function makeReadBootPartitionCmd(device) {
  const funcCodeArray = [0x31, 0x03];
  const funcDataArray = [device & 0b11];

  return makeUpdateProtocolCmd(funcCodeArray, funcDataArray);
}

/**
 * 解析读引导分区响应
 * @param {Uint8Array} resp
 * @returns {object} 解析结果
 */
function parseReadBootPartitionResp(resp) {
  const ret = {
    state : CmdStatusEnum.INVALID,
    activePartition : 0b00,
    appAddr : 0x0000_0000,
    appVersion: 0x0000_0000,
    appSize: 0x0000_0000,
    appCheckSum: 0x0000_0000,
    bootVersion: 0x0000_0000,
    enableVerify: false,
  };

  const dataLen = 22; // 反馈信息应该包含的长度
  const respLen = BYTES_BEFORE_DATA + dataLen + BYTES_AFTER_DATA;
  if (resp.length >= respLen) {
    const data = resp.slice(BYTES_BEFORE_DATA, BYTES_BEFORE_DATA + dataLen);
    ret.activePartition = data[0] & 0x11;
    ret.appAddr = data.slice(1, 1+4);
    ret.appVersion = data.slice(5, 5+4);
    ret.appSize = data.slice(9, 9+4);
    ret.appCheckSum = data.slice(13, 13+4);
    ret.bootVersion = data.slice(17, 17+4);
    ret.enableVerify = data[21];

    ret.state = CmdStatusEnum.SUCCESS;
  }

  return ret;
}

/**
 * 生成模式设置命令
 * @param {Number} mode
 * @param {Number} device
 * @param {Number} enableVerify
 * @param {Number} addr
 * @param {Number} size
 * @returns {Uint8Array} 命令数组
 */
function makeModeSetCmd(mode, device, enableVerify, addr, size) {
  const funcCodeArray = [0x34, 0x01];
  // 根据参数生成命令
  let data = 0;
  data |= (mode & 0b111) << 5;
  data |= (device & 0b11) << 2;
  data |= (enableVerify & 0b1);
  const addrArray = [...Utils.numTo4ByteArray(addr)]
  const sizeArray = [...Utils.numTo4ByteArray(size)];
  const funcDataArray = [data, ...addrArray, ...sizeArray];

  return makeUpdateProtocolCmd(funcCodeArray, funcDataArray);
}

/**
 * 解析模式设置响应
 * @param {Uint8Array} resp
 * @returns {object} 解析结果
 */
function parseModeSetResp(resp) {
  const ret = {
    state           : CmdStatusEnum.INVALID,
    frameSizeByte   : 0,
    frameIntervalMS : 500,
  };

  const dataLen = 5; // 反馈信息应该包含的长度
  const respLen = BYTES_BEFORE_DATA + dataLen + BYTES_AFTER_DATA;
  if (resp.length >= respLen) {
    const data = resp.slice(BYTES_BEFORE_DATA, BYTES_BEFORE_DATA + dataLen);
    if (data[0] < cmdStatePaserTable.length) {
      ret.state = cmdStatePaserTable[data[0]];
    }
    ret.frameSizeByte = (data[1] << 8) | data[2];
    ret.frameIntervalMS = (data[3] << 8) | data[4];
  }

  return ret;
}

/**
 * 生成擦除分区命令
 * @param {Number} partition - 擦除分区类型，使用 ErasePartitionEnum
 * @param {Number} addr - 擦除地址（仅自定义模式使用）
 * @param {Number} size - 擦除大小（仅自定义模式使用）
 * @returns {Uint8Array} 命令数组
 */
function makeErasePartitionCmd(partition, addr = 0, size = 0) {
  const funcCodeArray = [0x34, 0x02];
  // 构建 Data 段（共 9 字节）
  let dataByte = partition & 0b111;  // Bit[2:0] 为擦除设置
  const addrArray = Utils.numTo4ByteArray(addr);
  const sizeArray = Utils.numTo4ByteArray(size);
  const funcDataArray = [dataByte, ...addrArray, ...sizeArray];

  return makeUpdateProtocolCmd(funcCodeArray, funcDataArray);
}

/**
 * 生成下载命令
 * @param {Number} count 下载计数器
 * @param {Uint8Array} dataArray 待下载数据
 * @returns {Uint8Array} 命令数组
 */
function makeDownloadCmd(count, dataArray) {
  let rollingCnt = count % 0x100;
  const funcCodeArray = [0x36, 0x01];
  const funcDataArray = [rollingCnt, ...dataArray];

  return makeUpdateProtocolCmd(funcCodeArray, funcDataArray);
}

/**
 * 解析下载命令反馈
 * @param {Uint8A} resp 响应数据
 * @returns {object} 解析结果
 */
function parseDownloadResp(resp) {
  const ret = {
    state: CmdStatusEnum.INVALID,
    count: 0,
  };

  const dataLen = 2;
  const respLen = BYTES_BEFORE_DATA + dataLen + BYTES_AFTER_DATA;

  if (resp.length >= respLen) {
    let dataIdx = BYTES_BEFORE_DATA;
    if (resp.length >= respLen * 2) {
      // 出现拼包，默认Success会被拼到后半部分
      dataIdx = BYTES_BEFORE_DATA + respLen;
    }
    const resultCode = resp[dataIdx];
    const count = resp[BYTES_BEFORE_DATA+1];
    // 仅在状态有效时处理
    if (resultCode < cmdStatePaserTable.length) {
      ret.state = cmdStatePaserTable[resultCode];
      ret.count = count;
    }
  }
  return ret;
}

/**
 * 生成校验数据命令
 * @param {Number} device
 */
function makeCheckAppCmd(device) {
  const funcCodeArray = [0x31, 0x01];
  const funcDataArray = [device & 0b11];

  return makeUpdateProtocolCmd(funcCodeArray, funcDataArray);
}

/**
 * 生成跳转到应用命令
 * @param {Number} device
 */
function makeJumpAppCmd(device) {
  const funcCodeArray = [0x31, 0x02];
  const funcDataArray = [device & 0b11];

  return makeUpdateProtocolCmd(funcCodeArray, funcDataArray);
}

/**
 * 解析执行状态响应
 * @param {Uint8Array} resp - 响应数据
 * @returns {object} 解析结果
 */
function parseWorkStatusResp(resp) {
  const ret = {
    state: CmdStatusEnum.INVALID,
  };

  // 响应数据长度：头(6B) + Data(1B) + CRC(2B) + 尾(1B) = 10 字节
  const dataLen = 1;
  const respLen = BYTES_BEFORE_DATA + dataLen + BYTES_AFTER_DATA;

  if (resp.length >= respLen) {
    let dataIdx = BYTES_BEFORE_DATA;
    // 擦除时会周期反馈Suspend，并在成功时反馈Success
    // 最后一次可能会出现Suspend和Success两个报文被拼在一起的情况
    // 因此此处根据长度判断是否发生了拼包
    if (resp.length >= respLen * 2) {
      // 出现拼包，默认Success会被拼到后半部分
      dataIdx = BYTES_BEFORE_DATA + respLen;
      console.debug("出现拼包");
    }
    const resultCode = resp[dataIdx] & 0b11;  // Bit[1:0] 为执行结果

    // 映射结果状态
    if (resultCode < cmdStatePaserTable.length) {
      ret.state = cmdStatePaserTable[resultCode];
    }
  }

  return ret;
}

/******************************************************
 *                     步骤实现
 ******************************************************/
// 因为一些参数是跨步骤传递的，以及跨发送函数和接收函数处理
// 因此用全局变量而非函数参数管理更合适
const updateControl = {
  filePath: "", // 文件路径
  // 包含在升级固件内
  firmwareCheckSum: 0x0000_0000,
  firmwareEnableVerify: false,
  firmwareAppStartAddr: 0x0001_0000,
  firmwareAppVersion: 0x0000_0000,
  firmwareAppCheckSum: 0x0000_0000,
  firmwareAppData: [],
  // 板内Boot信息
  bootParatitionState: 0,
  bootEnterType: 0,
  activePartition: 0,
  activeAppAddr: 0x0000_0000,
  activeAppVersion: 0x0000_0000,
  activeAppSize: 0x0000_0000,
  activeApppCheckSum: 0x0000_0000,
  bootVersion: 0x0000_0000,
  bootEnableVerify: false,
  // 下载控制
  frameSizeByte: 0,
  frameIntervalMS: 0,
};
/**
 * 设置固件文件路径
 * @param {String} filePath
 */
function setFirmwareFilePath(filePath) {
  updateControl.filePath = filePath;
}
/**
 * 解析固件
 * @returns {Boolean} 是否成功
 */
async function readAndParseFirmware() {
  let readDone = false;
  const fs = wx.getFileSystemManager();
  fs.readFile({
    filePath: updateControl.filePath,
    // 不指定encoding，默认读取结果为ArrayBuffer，使用'hex'则为十六进制字符串
    success(res) {
      const data = new Uint8Array(res.data);
      updateControl.firmwareCheckSum = Utils.array4ByteToNum([...data.slice(0, 4)]);
      updateControl.firmwareEnableVerify = data[4];
      updateControl.firmwareAppStartAddr = Utils.array4ByteToNum([...data.slice(5, 5+4)]); // UInt32
      updateControl.firmwareAppVersion = [...data.slice(9, 9+4)]; // [major, minor, patch, note]
      updateControl.firmwareAppCheckSum = Utils.array4ByteToNum([...data.slice(13, 13+4)]); // UInt32
      updateControl.firmwareAppData = [...data.slice(17, data.length)]; // 剩余所有内容
      readDone = true;
    },
    fail(err) {
      console.error("读取文件失败", err);
      wx.showToast({ title: '读取文件内容失败，请确认打开文件是否正确', icon: 'error', duration: 1500 });
      readDone = true;
    }
  })
  // readFile接口文档描述该接口不支持Promise方式调用，故此处通过Timeout实现伪同步
  // 由于readFile接口无论成功还是失败，都会将readDone设置为true，因此不会导致死循环
  while (!readDone) {
    await new Promise((resolve, reject) => setTimeout(resolve, 2));
  }
  return readDone;
}

/**
 * 校验固件
 * @returns {Boolean} 是否成功
 */
function checkFirmware() {
  let stateRet = false;
  const crc = Utils.crc32(
    [
      updateControl.firmwareEnableVerify,
      ...Utils.numTo4ByteArray(updateControl.firmwareAppStartAddr),
      ...updateControl.firmwareAppVersion,
      ...Utils.numTo4ByteArray(updateControl.firmwareAppCheckSum),
      ...updateControl.firmwareAppData
    ],
    FIRMWARE_CRC_INIT, FIRMWARE_CRC_POLY
  );
  if (crc === updateControl.firmwareCheckSum) {
    stateRet = true;
  }
  return stateRet;
}

/**
 * 进入引导程序
 */
async function enterBoot() {
  let stateRet = false;
  const cmd = makeEnterBootCmd(0);
  const respSign = '\xA8\x00\x01\x5A\x51\x01'
  const waitTime = 1000;

  WxBle.writeBLEData(cmd);
  try {
    const resp = await WxBle.waitBLEData(respSign, waitTime);

    const ret = parseEnterBootResp(new Uint8Array(resp));
    if (ret.state == CmdStatusEnum.SUCCESS) {
      updateControl.bootParatitionState = ret.bootParatitionState;
      updateControl.bootEnterType = ret.bootEnterType;

      if (updateControl.bootParatitionState == BootParatitionStateEnum.BOOT_PARATITION_EMPTY) {
        console.warn("boot paratition is empty!");
      }
      if (updateControl.bootEnterType == BootEnterTypeEnum.BOOT_ENTER_COLD) {
        console.warn("cold start boot, app is empty or break!");
      }

      stateRet = true;
    }
  } catch (err) {
    // 超时，交由上层程序处理和发送提示
  }
  return stateRet;
}

/**
 * 读引导分区
 * @returns {Boolean} 是否成功
 */
async function readBootPartition() {
  let stateRet = false;

  if (updateControl.bootParatitionState == BootParatitionStateEnum.BOOT_PARATITION_EMPTY) {
    updateControl.activePartition = 0b00; // 分区1
    updateControl.activeAppAddr = 0x0000_0000;
    updateControl.activeAppVersion = 0x0000_0000;
    updateControl.activeAppSize = 0x0000_0000;
    updateControl.activeApppCheckSum = 0x0000_0000;
    updateControl.bootVersion = 0x0000_0000;
    updateControl.bootEnableVerify = false;

    stateRet = true;
  } else {
    const cmd = makeReadBootPartitionCmd(0);
    const respSign = '\xA8\x00\x16\x5A\x71\x03';
    const waitTime = 200;

    WxBle.writeBLEData(cmd);
    try {
      const resp = await WxBle.waitBLEData(respSign, waitTime);

      const ret = parseReadBootPartitionResp(new Uint8Array(resp));
      if (ret.state == CmdStatusEnum.SUCCESS) {
        updateControl.activePartition = ret.activePartition;
        updateControl.activeAppAddr = ret.appAddr;
        updateControl.activeAppVersion = ret.appVersion;
        updateControl.activeAppSize = ret.appSize;
        updateControl.activeApppCheckSum = ret.appCheckSum;
        updateControl.bootVersion = ret.bootVersion;
        updateControl.bootEnableVerify = ret.enableVerify;

        stateRet = true;
      }
    } catch (err) {
      // 超时，交由上层程序处理和发送提示
    }
  }

  return stateRet;
}

/**
 * 模式设置
 * @returns {Boolean} 是否成功
 */
async function setMode() {
  let stateRet = false;
  const cmd = makeModeSetCmd(1, 0, 0, updateControl.firmwareAppStartAddr, updateControl.firmwareAppData.length);
  const respSign = '\xA8\x00\x05\x5A\x74\x01';
  const waitTime = 200;

  WxBle.writeBLEData(cmd);
  try {
    const resp = await WxBle.waitBLEData(respSign, waitTime);
    const ret = parseModeSetResp(new Uint8Array(resp));
    if (ret.state == CmdStatusEnum.SUCCESS) {
      updateControl.frameSizeByte = ret.frameSizeByte;
      updateControl.frameIntervalMS = ret.frameIntervalMS;

      // 发送字节数不在0到128字节范围以内，会导致蓝牙接口发送失败
      const sizeRangeValid = (0 <= updateControl.frameSizeByte) && (updateControl.frameSizeByte <= 128);
      console.assert(sizeRangeValid, "模式设置：指定单次通信数据量异常", updateControl.frameSizeByte);
      const intervalRangeValid = (0 <= updateControl.frameIntervalMS) && (updateControl.frameIntervalMS <= 500);
      console.assert(intervalRangeValid, "模式设置：指定单次通信间隔异常", updateControl.frameIntervalMS);

      updateControl.stepStatus = ret.state;
      stateRet = true;
    }
  } catch(err) {
    // 超时，交由上层程序处理和发送提示
  }

  return stateRet;
}

/**
 * 擦除 APP 分区
 * 根据当前活动分区，擦除非活动分区用于写入新固件
 * @returns {Boolean} 是否成功
 */
async function eraseAppPartition() {
  let stateRet = false;
  // 根据升级流程，擦除分区 A（本步骤固定擦除分区 A）
  // 如果需要根据 activePartition 动态选择，可改为：
  // const targetPartition = updateControl.activePartition === 0b00
  //   ? ErasePartitionEnum.PARTITION_B
  //   : ErasePartitionEnum.PARTITION_A;
  const targetPartition = ErasePartitionEnum.PARTITION_A;
  const cmd = makeErasePartitionCmd(targetPartition);
  const respSign = '\xA8\x00\x01\x5A\x74\x02';
  const waitTime = 1000;

  WxBle.writeBLEData(cmd);
  try {
    let ret = {state: CmdStatusEnum.INVALID};
    do {
      const resp = await WxBle.waitBLEData(respSign, waitTime);
      ret = parseWorkStatusResp(new Uint8Array(resp));
    } while (ret.state == CmdStatusEnum.SUSPEND);
    if (ret.state == CmdStatusEnum.SUCCESS) {
      stateRet = true;
    }
  } catch(err) {
    // 超时，交由上层程序处理和发送提示
  }

  return stateRet;
}

/**
 * 写入第count帧
 * @param {Number} count
 */
async function writeFrame(count) {
  let stateRet = false;

  const respSign = '\xA8\x00\x02\x5A\x76\x01';
  const waitTime = 1000;

  const startIdx = count * updateControl.frameSizeByte;
  const endIdx = Math.min(startIdx + updateControl.frameSizeByte, updateControl.firmwareAppData.length);
  const frameData = updateControl.firmwareAppData.slice(startIdx, endIdx);
  // 客户端要求滚动计数从一开始，到0xFF之后再从零开始。
  // 数据索引从零开始，故生成命令时执行+1操作对齐偏移。
  const cmd = makeDownloadCmd(count + 1, frameData);

  const writeState = await WxBle.writeBLEData(cmd);
  if (writeState) {
    try {
      let ret = {state: CmdStatusEnum.INVALID};
      do {
        const resp = await WxBle.waitBLEData(respSign, waitTime);
        ret = parseDownloadResp(new Uint8Array(resp));
      } while (ret.state == CmdStatusEnum.SUSPEND);
      if (ret.state == CmdStatusEnum.SUCCESS) {
        stateRet = true;
      } else {
        console.warn("write frame not receive response or response invalid");
      }
    } catch(err) {
      // 超时，交由上层程序处理和发送提示
      console.warn("write frame err = ", err);
    }
  }
  return stateRet;
}

/**
 * 写入 APP 分区
 * 根据当前活动分区，擦除非活动分区用于写入新固件
 * @returns {Boolean} 是否成功
 */
async function writeAppData() {
  let stateRet = false;
  const totalCount = Math.ceil(updateControl.firmwareAppData.length / updateControl.frameSizeByte);

  let count = 0; // 发送计数
  let frameWriteSuccess = true; // 当前帧是否发送成功
  while (frameWriteSuccess && (count < totalCount)) {
    // 有帧发送失败则提前退出
    let tryTime = 5;
    let trySuccess = false;
    while (!trySuccess && tryTime) {
      // 尝试未成功则一直尝试
      trySuccess = await writeFrame(count);
      tryTime --;
    }
    if (!trySuccess) {
      frameWriteSuccess = false;
      break;
    }
    // 帧与帧之间延时指定时间
    await new Promise((resolve, reject) => setTimeout(resolve, updateControl.frameIntervalMS));
    count ++;
  }

  if (frameWriteSuccess && (count == totalCount)) {
    // 最后一次发送成功，且发完所有帧
    stateRet = true;
  } else {
    stateRet = false;
  }

  return stateRet;
}

/**
 * 设置写入地址到BootInfo地址
 * @returns {Boolean} 是否成功
 */
async function setWriteToBootInfo() {
  let stateRet = false;
  const cmd = makeModeSetCmd(1, 0, 0, 0x0003_F800, 0x0000_0080);
  const respSign = '\xA8\x00\x05\x5A\x74\x01';
  const waitTime = 200;

  WxBle.writeBLEData(cmd);
  try {
    const resp = await WxBle.waitBLEData(respSign, waitTime);
    const ret = parseModeSetResp(new Uint8Array(resp));
    if (ret.state == CmdStatusEnum.SUCCESS) {
      updateControl.frameSizeByte = ret.frameSizeByte;
      updateControl.frameIntervalMS = ret.frameIntervalMS;

      // 发送字节数不在0到128字节范围以内，会导致蓝牙接口发送失败
      const sizeRangeValid = (0 <= updateControl.frameSizeByte) && (updateControl.frameSizeByte <= 128);
      console.assert(sizeRangeValid, "模式设置：指定单次通信数据量异常", updateControl.frameSizeByte);
      const intervalRangeValid = (0 <= updateControl.frameIntervalMS) && (updateControl.frameIntervalMS <= 500);
      console.assert(intervalRangeValid, "模式设置：指定单次通信间隔异常", updateControl.frameIntervalMS);

      updateControl.stepStatus = ret.state;
      stateRet = true;
    }
  } catch(err) {
    // 超时，交由上层程序处理和发送提示
  }

  return stateRet;
}

/**
 * 擦除引导信息分区
 * @returns {Boolean} 是否成功
 */
async function eraseBootPartition() {
  let stateRet = false;
  const targetPartition = ErasePartitionEnum.BOOT_AREA;
  const cmd = makeErasePartitionCmd(targetPartition);
  const respSign = '\xA8\x00\x01\x5A\x74\x02';
  const waitTime = 1000;

  WxBle.writeBLEData(cmd);
  try {
    let ret = {state: CmdStatusEnum.INVALID};
    do {
      const resp = await WxBle.waitBLEData(respSign, waitTime);
      ret = parseWorkStatusResp(new Uint8Array(resp));
    } while (ret.state == CmdStatusEnum.SUSPEND);
    if (ret.state == CmdStatusEnum.SUCCESS) {
      stateRet = true;
    }
  } catch(err) {
    // 超时，交由上层程序处理和发送提示
  }

  return stateRet;
}

/**
 * 写入引导信息
 * @returns {Boolean} 是否成功
 */
async function writeBootPartition() {
  let stateRet = false;
  const respSign = '\xA8\x00\x02\x5A\x76\x01';
  const waitTime = 1000;

  const bootInfoData = [
    0x5A, // 引导信息头部
    updateControl.activePartition,
    0xFF, // 保留字节
    updateControl.enableVerify ? 0x01 : 0x00,
    ...Utils.numTo4ByteArray(updateControl.firmwareAppStartAddr).reverse(),
    ...Utils.numTo4ByteArray(updateControl.firmwareAppData.length).reverse(),
    ...Utils.numTo4ByteArray(updateControl.firmwareAppCheckSum).reverse(),
    ...Utils.numTo4ByteArray(updateControl.firmwareAppVersion).reverse(),
    ...Utils.numTo4ByteArray(updateControl.bootVersion).reverse(),
    ...new Uint8Array(128-24).fill(0xFF),
  ];
  const cmd = makeDownloadCmd(1, bootInfoData);

  const writeState = await WxBle.writeBLEData(cmd);
  if (writeState) {
    try {
      let ret = {state: CmdStatusEnum.INVALID};
      do {
        const resp = await WxBle.waitBLEData(respSign, waitTime);
        ret = parseDownloadResp(new Uint8Array(resp));
      } while (ret.state == CmdStatusEnum.SUSPEND);
      if (ret.state == CmdStatusEnum.SUCCESS) {
        stateRet = true;
      } else {
        console.warn("write boot info not receive response or response invalid");
      }
    } catch(err) {
      // 超时，交由上层程序处理和发送提示
      console.warn("write boot info err = ", err);
    }
  }

  return stateRet;
}

/**
 * 设置写入结尾标识符
 * @returns {Boolean} 是否成功
 */
async function setWriteToTailSign() {
  let stateRet = false;
  const cmd = makeModeSetCmd(1, 0, 0, 0x0003_FF80, 0x0000_0080);
  const respSign = '\xA8\x00\x05\x5A\x74\x01';
  const waitTime = 200;

  WxBle.writeBLEData(cmd);
  try {
    const resp = await WxBle.waitBLEData(respSign, waitTime);
    const ret = parseModeSetResp(new Uint8Array(resp));
    if (ret.state == CmdStatusEnum.SUCCESS) {
      updateControl.frameSizeByte = ret.frameSizeByte;
      updateControl.frameIntervalMS = ret.frameIntervalMS;

      // 发送字节数不在0到128字节范围以内，会导致蓝牙接口发送失败
      const sizeRangeValid = (0 <= updateControl.frameSizeByte) && (updateControl.frameSizeByte <= 128);
      console.assert(sizeRangeValid, "模式设置：指定单次通信数据量异常", updateControl.frameSizeByte);
      const intervalRangeValid = (0 <= updateControl.frameIntervalMS) && (updateControl.frameIntervalMS <= 500);
      console.assert(intervalRangeValid, "模式设置：指定单次通信间隔异常", updateControl.frameIntervalMS);

      updateControl.stepStatus = ret.state;
      stateRet = true;
    }
  } catch(err) {
    // 超时，交由上层程序处理和发送提示
  }

  return stateRet;
}

/**
 * 写入结尾标识符
 * @returns {Boolean} 是否成功
 */
async function writeTailSign() {
  let stateRet = false;
  const respSign = '\xA8\x00\x02\x5A\x76\x01';
  const waitTime = 1000;

  const bootInfoData = [
    ...new Uint8Array(126).fill(0xFF),
    0xAA, 0x55,
  ];
  const cmd = makeDownloadCmd(1, bootInfoData);

  const writeState = await WxBle.writeBLEData(cmd);
  if (writeState) {
    try {
      let ret = {state: CmdStatusEnum.INVALID};
      do {
        const resp = await WxBle.waitBLEData(respSign, waitTime);
        ret = parseDownloadResp(new Uint8Array(resp));
      } while (ret.state == CmdStatusEnum.SUSPEND);
      if (ret.state == CmdStatusEnum.SUCCESS) {
        stateRet = true;
      } else {
        console.warn("write tail sign not receive response or response invalid");
      }
    } catch(err) {
      // 超时，交由上层程序处理和发送提示
      console.warn("write tail sign err = ", err);
    }
  }

  return stateRet;
}

/**
 * 执行校验
 * @returns {Boolean} 是否成功
 */
async function checkApp() {
  let stateRet = false;
  const respSign = '\xA8\x00\x01\x5A\x71\x01';
  const waitTime = 300;

  const cmd = makeCheckAppCmd(0);

  const writeState = await WxBle.writeBLEData(cmd);
  if (writeState) {
    try {
      let ret = {state: CmdStatusEnum.INVALID};
      do {
        const resp = await WxBle.waitBLEData(respSign, waitTime);
        ret = parseWorkStatusResp(new Uint8Array(resp));
      } while (ret.state == CmdStatusEnum.SUSPEND);
      if (ret.state == CmdStatusEnum.SUCCESS) {
        stateRet = true;
      } else {
        console.warn("checkApp not receive response or response invalid", ret.state);
      }
    } catch(err) {
      // 超时，交由上层程序处理和发送提示
      console.warn("checkApp err = ", err);
    }
  }

  return stateRet;
}

/**
 * 跳转到应用
 * @returns {Boolean} 是否成功
 */
async function jumpApp() {
  const cmd = makeJumpAppCmd(0);
  const writeState = await WxBle.writeBLEData(cmd);

  return writeState;
}

/******************************************************
 *                     组装为控制链
 ******************************************************/

// 使用类，以便统一节点包含内容
// 由于不同步骤对响应的处理不尽相同。存在一发一收控制，和一发多收控制。
// 因此节点只通过start调用该步骤处理方式，在其中实现蓝牙数据的收和发。
// 而不是用两个回调函数，用start处理发送，用其他函数处理接收。
class UpdateStepNode {
  constructor(name, start, tryTime = 3, tryIntervalMS = 100) {
    this.name = name;
    this.start = start;
    this.tryTime = tryTime;
    this.tryIntervalMS = tryIntervalMS;
  }
}

const updateChain = [
  // 按照升级流程顺序添加
  //                 name           start
  new UpdateStepNode("读取固件",     readAndParseFirmware,   1, 0),
  new UpdateStepNode("校验固件",     checkFirmware,          1, 0),
  new UpdateStepNode("进入升级模式", enterBoot,              5, 1000),
  new UpdateStepNode("读取软件信息", readBootPartition,      3, 500),
  new UpdateStepNode("准备更新软件", setMode,                3, 500),
  new UpdateStepNode("清理软件空间", eraseAppPartition,      3, 500),
  new UpdateStepNode("写入软件数据", writeAppData,           3, 500),
  new UpdateStepNode("准备更新版本", setWriteToBootInfo,     3, 500),
  new UpdateStepNode("清理版本信息", eraseBootPartition,     3, 500),
  new UpdateStepNode("写入版本信息", writeBootPartition,     3, 500),
  new UpdateStepNode("准备更新标识", setWriteToTailSign,     3, 500),
  new UpdateStepNode("写入尾部标识", writeTailSign,          3, 500),
  new UpdateStepNode("校验软件内容", checkApp,               3, 500),
  new UpdateStepNode("启动应用",     jumpApp,                3, 500),
];

/**
 * 根据预设升级控制链，执行升级
 * @param {String} filePath 待升级固件路径字符串
 */
async function startUpdate(filePath) {
  // 将文件路径存入升级控制变量中，供升级节点访问
  setFirmwareFilePath(filePath);
  // 遍历升级链，依次执行
  let currentStepIdx = 0;
  const totalStepNum = updateChain.length;
  wx.showLoading({'title': UPDATE_NOTE});
  while (currentStepIdx < totalStepNum) {
    const step = updateChain[currentStepIdx];
    wx.showLoading({'title': UPDATE_NOTE+`\n${currentStepIdx+1}/${totalStepNum}: ${step.name}`});
    // 重置当前运行状态
    let stepSuccess = false;
    let tryTime = step.tryTime;
    // 尝试直到成功或者超出重试次数限制
    while (!stepSuccess && tryTime--) {
      stepSuccess = await step.start();
      await new Promise((resolve, reject) => setTimeout(resolve, step.tryIntervalMS));
    }
    // 判断当前节点运行结果，如果失败则发送提示并结束升级
    if (!stepSuccess) {
      break;
    }
    currentStepIdx++;
  }
  wx.hideLoading();
  if (currentStepIdx === totalStepNum) {
    wx.showToast({ title: '升级完成，感谢您的使用！', icon: 'error', duration: 1500 });
  } else {
    wx.showToast({ title: '升级步骤-'+`${updateChain[currentStepIdx].name}`+'出现错误\n请重新尝试', icon: 'error', duration: 3000 });
  }
}

module.exports = {
  startUpdate,
}
