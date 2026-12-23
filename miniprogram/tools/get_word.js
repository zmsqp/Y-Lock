/**
 * get_word.js
 *
 * 用于生成指定灯语文字对应的命令
 */
const {gb2312_map} = require("../middleware/utils/gb2312_map.js")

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
    else if (text.charAt(i) in gb2312_map) {
      result[byteIndex] = gb2312_map[text.charAt(i)][0]; // 区码（高8位）
      result[byteIndex + 1] = gb2312_map[text.charAt(i)][1]; // 位码（低8位）
      byteIndex += 2;
    }

    // 3. 不支持的字符（跳过，保留0填充）
    else {
      continue;
    }
  }

  return Array.from(result);
}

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

function getWordCommand(inputText) {

  const textBytes = textToGb2312Bytes(inputText);
  const wordLength = countAsciiCharacterLen(inputText);


  let cmd = [
    ((wordLength[1] & 0xF) << 4) | (wordLength[0] & 0xF),
    ...textBytes
  ];
  console.debug(inputText, ...cmd);

  let hexStr = cmd.map(num => {
    let val = num >>> 0; // 转无符号整数
    return val.toString(16).padStart(2, '0');
  }).join(' ');
  console.debug(inputText, hexStr);
}

module.exports = {getWordCommand};

// use method 1:
// getWordCommand('Hello');
// getWordCommand('落霞与孤鹜齐飞');
// getWordCommand('HD像素大灯');
// getWordCommand('从照亮前路');
// getWordCommand('到智能交互');
// getWordCommand('高像素密度');
// getWordCommand('动态光型控制');
// getWordCommand('多传感器融合');
// getWordCommand('软件定义功能');
// getWordCommand('上海恒特电子');
// getWordCommand('科技有限公司');
// getWordCommand('河南谊善车灯');
// getWordCommand('制造有限公司');
// getWordCommand('谢   谢');
// getWordCommand('欢迎大阳领导')
// getWordCommand('莅临参观指导')
// getWordCommand('谊善车灯汇报')

// use method 2:
// node -e "require('./get_word.js').getWordCommand('谢   谢')"
