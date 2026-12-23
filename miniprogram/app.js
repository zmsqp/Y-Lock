// app.js
const Version = require('./middleware/version/version.js')

App({
  onShow() {
    this.versionInit();
  },

  versionInit() {
    // 此处无法触发更新，因为子pages还未完成版本变更的回调函数注册
    const versions = {[Version.VersionTypeEnum.VER_WX_PROGRAM]: this.data.VerWxProgram};
    Version.setVersion(versions);
  },

  data: {
    VerWxProgram: "V0.5.4.a"
  }
})
