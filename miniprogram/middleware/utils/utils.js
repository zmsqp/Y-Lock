const Gb2312Map = require('./gb2312_map.js')

const ONE_BYTE_MASK = 0xFF;

function clip(min, val, max) {
  return Math.max(min, Math.min(max, val));
}

function numTo4ByteArray(num) {
  return [
    (num >> 24) & ONE_BYTE_MASK,
    (num >> 16) & ONE_BYTE_MASK,
    (num >> 8) & ONE_BYTE_MASK,
    num & ONE_BYTE_MASK,
  ];
}

function array4ByteToNum(array) {
  let num = 0;
  if (array.length >= 4) {
    num |= (array[0] & ONE_BYTE_MASK) << 24;
    num |= (array[1] & ONE_BYTE_MASK) << 16;
    num |= (array[2] & ONE_BYTE_MASK) << 8;
    num |= array[3] & ONE_BYTE_MASK;
  }
  // 32位数值，需通过`>>>0`运算转换为无符号类型
  return num >>> 0; 
}

function numTo2ByteArray(num) {
  return [
    (num >> 8) & ONE_BYTE_MASK,
    num & ONE_BYTE_MASK,
  ];
}

function array2ByteToNum(array) {
  let num = 0;
  if (array.length >= 2) {
    num |= (array[0] & ONE_BYTE_MASK) << 8;
    num |= array[1] & ONE_BYTE_MASK;
  }
  return num;
}

function crc32(data, init, poly) { 
  let crc = init & 0xFFFF_FFFF;
  const polynomial = poly & 0xFFFF_FFFF;
  
  for (const byte of data) {
      crc ^= (byte << 24);
      for (let i = 0; i < 8; i++) {
          if (crc & 0x8000_0000) {
              crc = (crc << 1) ^ polynomial;
          } else {
              crc <<= 1;
          }
      }
  } 
  // 32位数值，需通过`>>>0`运算转换为无符号类型
  return (crc & 0xFFFF_FFFF) >>> 0;
}

function crc16(data, init, poly) { 
  let crc = init & 0xFFFF;
  const polynomial = poly & 0xFFFF;
  
  for (const byte of data) {
      crc ^= (byte << 8);
      for (let i = 0; i < 8; i++) {
          if (crc & 0x8000) {
              crc = (crc << 1) ^ polynomial;
          } else {
              crc <<= 1;
          }
      }
  }
  
  return crc & 0xFFFF;
}

function crc16DnpUpdate(crc, data) {
  let value = crc & 0xFFFF;
  for (const byte of data) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      value = (value & 1) ? ((value >>> 1) ^ 0xA6BC) : (value >>> 1);
    }
  }
  return value & 0xFFFF;
}

function crc16Dnp(data) {
  return (~crc16DnpUpdate(0, data)) & 0xFFFF;
}

/**
 * 计算文本中ASCII字符数量和非ASCII字符数量
 * @param {String} text 
 * @param {Array} [] [ASCII字符数, 非ASCII字符数]
 */
function countAsciiCharacterLen(text) {
  let asciiCnt = 0;
  let noneAsciiCnt = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) {
      asciiCnt ++;
    } else {
      noneAsciiCnt ++;
    }
  }
  return [asciiCnt, noneAsciiCnt];
}

/**
 * Unicode 转 GB2312 字节数组（不依赖第三方库）
 * 仅支持 GB2312 常用字符（简体中文、英文、数字、基本符号）
 */
function textToGb2312Bytes(text) {
  const maxBytesLength = 14; // 最多7个汉字（每个汉字2字节）
  const result = new Uint8Array(maxBytesLength + 1).fill(0); // 初始化全0，长度需增加一个字符串结束符
  let byteIndex = 0;
  
  for (let i = 0; i < text.length && byteIndex < maxBytesLength; i++) {
    const charCode = text.charCodeAt(i);

    // 1. 英文/数字/半角符号（ASCII 字符，GB2312 与 ASCII 兼容）
    if (charCode < 128) {
      result[byteIndex] = charCode;
      byteIndex += 1;
    }

    // 2. 简体中文（GB2312 字符集：Unicode 范围 0x4E00-0x9FA5，需映射为 GB2312 编码）
    else if (text.charAt(i) in Gb2312Map.gb2312_map) {
      result[byteIndex] = Gb2312Map.gb2312_map[text.charAt(i)][0]; // 区码（高8位）
      result[byteIndex + 1] = Gb2312Map.gb2312_map[text.charAt(i)][1]; // 位码（低8位）
      byteIndex += 2;
    }

    // 3. 不支持的字符（跳过，保留0填充）
    else {
      continue;
    }
  }

  return Array.from(result);
}

/**
 * ArrayBuffer转字符串，仅支持ASCII字符。若包含非ASCII字符，会导致未知错误
 * @param {ArrayBuffer} buffer 
 */
function bufferToStr(buffer) {
  const typedArray = new Uint8Array(buffer);
  const array = [];
  for (let i = 0; i < typedArray.length; i++) {
    array.push(String.fromCharCode(typedArray[i]));
  }
  return array.join('');
}

function hexStrToArray(str, separator) {
  return str.split(separator).map(s => parseInt(s, 16));
}

/**
 * Array转为Uint8表示的ArrayBuffer
 */
function arrayToBuffer(intArray, length) {
  // 初始化20字节缓冲区
  const buffer = new ArrayBuffer(length);
  const dataView = new DataView(buffer);
  
  // 填充整数列表，不足补0，超出截断
  for (let i = 0; i < length; i++) {
    // 确保值在0-255范围内（防止非法值）
    const value = intArray[i] || 0;
    dataView.setUint8(i, Math.max(0, Math.min(255, value)));
  }
  return buffer;
}

function wxPromiseWrapper(fun, args) {
  return new Promise((resolve, reject) => {
    if (!args) {
      args = {};
    }
    args.success = (res) => resolve(res);
    args.fail = (err) => reject(err);
    fun(args);
  });
}

function readFileChunk(filePath, position, length) {
  return new Promise((resolve, reject) => {
    wx.getFileSystemManager().readFile({
      filePath, position, length,
      success: result => resolve(result.data),
      fail: reject,
    });
  });
}

/**
 * 导出函数
 */
module.exports = {
  clip,
  numTo4ByteArray,
  array4ByteToNum,
  numTo2ByteArray,
  array2ByteToNum,
  crc32,
  crc16,
  crc16Dnp,
  crc16DnpUpdate,
  countAsciiCharacterLen,
  textToGb2312Bytes,
  bufferToStr,
  hexStrToArray,
  arrayToBuffer,
  wxPromiseWrapper,
  readFileChunk,
};
