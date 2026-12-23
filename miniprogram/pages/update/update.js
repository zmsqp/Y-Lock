// update.js
const Utils = require('../../middleware/utils/utils.js')
const DeviceUpdate = require('../../middleware/device_ctrl/device_update.js')
const Version = require('../../middleware/version/version.js');
const WxBle = require('../../middleware/wxble/wxble.js');
const WifiProvision = require('../../middleware/wifi_provision/wifi_provision.js');
const {Esp32Ota, validateAppBin} = require('../../middleware/esp32_ota/esp32_ota.js');
const {S32K314Ota, validateApp1Bin} = require('../../middleware/s32k314_ota/s32k314_ota.js');

Page({
  data: {
    wxVersionInfo: "V0.0.0.0",
    devVersionInfo: "V0.0.0.0",
    filePath: null,
    wifiDialogVisible: false,
    wifiList: [],
    selectedSsid: '',
    wifiPassword: '',
    wifiScanning: false,
    wifiSending: false,
    wifiConnecting: false,
    wifiStatus: '请先通过蓝牙连接车灯',
    wifiScanTip: '',
    wifiIp: '',
    espOtaVisible: false,
    espOtaFile: null,
    espOtaBusy: false,
    espOtaResetting: false,
    espOtaProgress: 0,
    espOtaStatus: '请先通过蓝牙连接 ESP32，并完成 WiFi 配网',
    espVersion: '',
    s32kOtaVisible: false,
    s32kOtaFile: null,
    s32kOtaBusy: false,
    s32kOtaResetting: false,
    s32kOtaProgress: 0,
    s32kOtaStatus: '请选择314 APP1 BIN文件',
  },

  onLoad() {
    this._espOta = new Esp32Ota();
    this._s32kOta = new S32K314Ota();
    Version.onVersionChange(this.updateVersionInfo);
    this._statusHandler = (status) => this.onWifiProvisionStatus(status);
    this._bleConnectHandler = () => {
      const connected = WxBle.isBLEConnected();
      this.setData({
        wifiStatus: connected ? '蓝牙已连接，可配置 WiFi' : '请先通过蓝牙连接车灯',
        wifiIp: '',
        espVersion: '',
      });
    };
    WifiProvision.onStatus(this._statusHandler);
    WxBle.onBLEConnectChange(this._bleConnectHandler);
  },

  onUnload() {
    this._espOta.cancel();
    this._s32kOta.cancel();
    Version.offVersionChange(this.updateVersionInfo);
    WifiProvision.offStatus(this._statusHandler);
    WxBle.offBLEConnectChange(this._bleConnectHandler);
    this._wifiScanToken = (this._wifiScanToken || 0) + 1;
    if (this.data.wifiDialogVisible || this.data.espOtaVisible || this.data.s32kOtaVisible) wx.showTabBar({animation: false});
  },

  onShow() {
    // 由于onLoad会晚于app.js中对小程序版本的设置，所以再每次onShow时额外进行一次更新
    this.updateVersionInfo();
    if (this.data.wifiDialogVisible || this.data.espOtaVisible || this.data.s32kOtaVisible) wx.hideTabBar({animation: false});
  },

  onOpenWifiDialog() {
    this.setData({wifiDialogVisible: true, wifiScanTip: WxBle.isBLEConnected() ? '' : '请先连接车灯蓝牙，再扫描附近热点'});
    wx.hideTabBar({animation: false});
    if (WxBle.isBLEConnected()) this.onScanWifiBtnClick();
  },

  onCloseWifiDialog() {
    if (this.data.wifiScanning) {
      wx.showToast({title: 'ESP32正在扫描热点，请稍后关闭', icon: 'none'});
      return;
    }
    this._wifiScanToken = (this._wifiScanToken || 0) + 1;
    this.setData({wifiDialogVisible: false, wifiScanning: false});
    wx.showTabBar({animation: false});
  },

  async onConnectSavedWifi() {
    if (this.data.wifiConnecting) return;
    if (!WxBle.isBLEConnected()) {
      wx.showToast({title: '请先连接车灯蓝牙', icon: 'none'});
      return;
    }
    this.setData({wifiConnecting: true, wifiStatus: '正在连接上次保存的 WiFi…', wifiIp: ''});
    try {
      const status = await WifiProvision.queryStatusAndWait();
      if (!status) throw new Error('连接超时，请确认上次配置的热点可用');
      this.onWifiProvisionStatus(status);
      if (status.state === 0) throw new Error('没有可用的默认 WiFi，请先重新配置');
      if (status.state !== 2) throw new Error('默认 WiFi 连接失败，请重新配置');
    } catch (error) {
      this.setData({wifiStatus: error.message || '默认 WiFi 连接失败', wifiIp: ''});
      wx.showToast({title: error.message || '默认 WiFi 连接失败', icon: 'none'});
    } finally {
      this.setData({wifiConnecting: false});
    }
  },

  async onScanWifiBtnClick() {
    if (this.data.wifiScanning) return;
    if (this.data.espOtaBusy || this.data.s32kOtaBusy) {
      this.setData({wifiScanTip: '设备正在升级，请升级结束后扫描'});
      return;
    }
    if (!WxBle.isBLEConnected()) {
      this.setData({wifiScanTip: '请先连接车灯蓝牙，再扫描附近热点'});
      return;
    }
    const scanToken = this._wifiScanToken = (this._wifiScanToken || 0) + 1;
    // 重新扫描时作废旧选择，避免向 ESP32 发送已不在当前列表中的 SSID。
    this.setData({wifiList: [], selectedSsid: '', wifiPassword: '', wifiScanning: true, wifiScanTip: 'ESP32 正在扫描附近热点…'});
    try {
      const wifiList = await WifiProvision.scanNearby();
      if (scanToken !== this._wifiScanToken || !this.data.wifiDialogVisible) return;
      this.setData({
        wifiList,
        wifiScanning: false,
        wifiScanTip: wifiList.length ? `发现 ${wifiList.length} 个热点，请点击名称选择` : 'ESP32 未发现附近热点，请靠近路由器后重新扫描',
      });
    } catch (err) {
      if (scanToken !== this._wifiScanToken) return;
      this.setData({wifiScanning: false, wifiScanTip: err.message || 'ESP32 扫描热点失败，请重试'});
    }
  },

  onSelectWifi(e) {
    const ssid = e.currentTarget.dataset.ssid;
    if (!this.data.wifiList.some(item => item.SSID === ssid)) return;
    this.setData({
      selectedSsid: ssid,
      wifiPassword: '',
      wifiScanTip: '已选择热点，请输入密码',
    });
  },

  onWifiPasswordInput(e) {
    this.setData({wifiPassword: e.detail.value});
  },

  async onProvisionBtnClick() {
    if (this.data.wifiSending) return;
    if (this.data.wifiScanning || !this.data.wifiList.some(item => item.SSID === this.data.selectedSsid)) {
      wx.showToast({title: '请先从扫描结果中选择热点', icon: 'none'});
      return;
    }
    if (!WxBle.isBLEConnected()) {
      wx.showToast({title: '请先连接车灯蓝牙', icon: 'none'});
      return;
    }
    this.setData({wifiSending: true});
    try {
      await WifiProvision.sendCredentials(this.data.selectedSsid, this.data.wifiPassword);
      this.setData({wifiStatus: '配网信息已发送，ESP32 正在连接…', wifiPassword: ''});
    } catch (err) {
      wx.showToast({title: err.message || '配网发送失败', icon: 'none'});
    } finally {
      this.setData({wifiSending: false});
    }
  },

  onWifiProvisionStatus(status) {
    const labels = {
      0: 'ESP32 WiFi 未连接',
      1: 'ESP32 正在连接 WiFi…',
      2: `ESP32 已连接，IP：${status.ip}`,
      3: 'ESP32 连接失败，请检查热点和密码',
      4: '配网参数不正确，请重新输入',
    };
    this.setData({
      wifiStatus: labels[status.state] || 'ESP32 WiFi 状态未知',
      wifiIp: status.state === 2 ? status.ip : '',
    });
  },

  onOpenEspOta() {
    if (this.data.s32kOtaBusy) {
      wx.showToast({title: '314正在升级', icon: 'none'});
      return;
    }
    this.setData({
      espOtaVisible: true,
      espOtaStatus: this.data.wifiIp ? this.data.espOtaStatus : '请先点击“连接默认 WiFi”并确认有效IP',
    });
    wx.hideTabBar({animation: false});
  },

  onCloseEspOta() {
    if (this.data.espOtaBusy) {
      wx.showToast({title: this.data.espOtaResetting ? '请等待复位完成' : '请先取消当前升级', icon: 'none'});
      return;
    }
    this.setData({espOtaVisible: false});
    wx.showTabBar({animation: false});
  },

  async onChooseEspOtaFile() {
    if (this.data.espOtaBusy) return;
    try {
      const res = await Utils.wxPromiseWrapper(wx.chooseMessageFile, {
        count: 1, type: 'file', extension: ['bin'],
      });
      const file = res.tempFiles[0];
      if (!file || !/\.bin$/i.test(file.name || '') || !file.size) {
        throw new Error('请选择完整的 ESP32 APP .bin 文件');
      }
      await validateAppBin(file.path);
      this.setData({
        espOtaFile: {name: file.name, path: file.path, size: file.size},
        espOtaProgress: 0,
        espOtaStatus: '已选择完整 BIN；升级时将先切换 factory，蓝牙会短暂断开',
      });
    } catch (error) {
      if (error && !/cancel/i.test(error.errMsg || '')) {
        wx.showToast({title: error.message || '选择 BIN 文件失败', icon: 'none'});
      }
    }
  },

  onCancelEspOta() {
    this._espOta.cancel();
    this.setData({espOtaStatus: '已取消升级；若已切换 factory，设备将停留在出厂升级模式'});
  },

  async onResetEspToFactory() {
    if (this.data.espOtaBusy) return;
    if (!WxBle.isBLEConnected() || !this.data.wifiIp) {
      wx.showToast({title: '请先蓝牙连接并确认 ESP32 已连 WiFi', icon: 'none'});
      return;
    }
    this.setData({espOtaBusy: true, espOtaResetting: true});
    try {
      const choice = await Utils.wxPromiseWrapper(wx.showModal, {
        title: '确认软件复位',
        content: '将 ESP32 下次启动分区设为 factory 并重启；蓝牙和 WiFi 会短暂断开。当前 APP 不会被擦除，但设备会留在 factory，需重新升级 APP 才能切回。确定继续？',
        confirmText: '切换重启',
        confirmColor: '#d9534f',
      });
      if (!choice.confirm) return;
      const result = await this._espOta.resetToFactory({
        ip: this.data.wifiIp,
        getIp: () => this.data.wifiIp,
        onStatus: status => this.setData({espOtaStatus: status}),
      });
      this.setData({
        espVersion: result.info.version,
        espOtaStatus: `ESP32 已重启并进入 factory，版本 ${result.info.version}`,
      });
      wx.showToast({title: '已进入 factory', icon: 'none'});
    } catch (error) {
      this.setData({espOtaStatus: error.message || 'ESP32 软件复位失败'});
      wx.showToast({title: error.message || '软件复位失败', icon: 'none'});
    } finally {
      this.setData({espOtaBusy: false, espOtaResetting: false});
    }
  },

  async onStartEspOta() {
    if (this.data.espOtaBusy) return;
    if (!this.data.espOtaFile) {
      wx.showToast({title: '请先选择 ESP32 BIN 文件', icon: 'none'});
      return;
    }
    if (!WxBle.isBLEConnected() || !this.data.wifiIp) {
      wx.showToast({title: '请先蓝牙连接并确认 ESP32 已连 WiFi', icon: 'none'});
      return;
    }
    this.setData({espOtaBusy: true, espOtaProgress: 0});
    try {
      const info = await this._espOta.start({
        ip: this.data.wifiIp,
        getIp: () => this.data.wifiIp,
        filePath: this.data.espOtaFile.path,
        fileSize: this.data.espOtaFile.size,
        onStatus: status => this.setData({espOtaStatus: status}),
        onProgress: progress => {
          if (progress !== this.data.espOtaProgress) this.setData({espOtaProgress: progress});
        },
        onDeviceInfo: info => this.setData({espVersion: info.version}),
      });
      this.setData({espVersion: info.version});
      wx.showToast({title: 'ESP32 升级成功', icon: 'success'});
    } catch (error) {
      this.setData({espOtaStatus: error.message || 'ESP32 升级失败'});
      wx.showToast({title: error.message || '升级失败', icon: 'none'});
    } finally {
      this.setData({espOtaBusy: false});
    }
  },

  onOpenS32kOta() {
    if (this.data.espOtaBusy) {
      wx.showToast({title: 'ESP32正在升级', icon: 'none'});
      return;
    }
    this.setData({
      s32kOtaVisible: true,
      s32kOtaStatus: this.data.wifiIp ? this.data.s32kOtaStatus : '请先点击“连接默认 WiFi”并确认有效IP',
    });
    wx.hideTabBar({animation: false});
  },

  onCloseS32kOta() {
    if (this.data.s32kOtaBusy) {
      wx.showToast({title: this.data.s32kOtaResetting ? '请等待复位完成' : '请先取消当前升级', icon: 'none'});
      return;
    }
    this.setData({s32kOtaVisible: false});
    wx.showTabBar({animation: false});
  },

  async onChooseS32kOtaFile() {
    if (this.data.s32kOtaBusy) return;
    try {
      const res = await Utils.wxPromiseWrapper(wx.chooseMessageFile, {
        count: 1, type: 'file', extension: ['bin'],
      });
      const file = res.tempFiles[0];
      if (!file || !/\.bin$/i.test(file.name || '') || !file.size) {
        throw new Error('请选择314 APP1 .bin文件');
      }
      await validateApp1Bin(file.path, file.size);
      this.setData({
        s32kOtaFile: {name: file.name, path: file.path, size: file.size},
        s32kOtaProgress: 0,
        s32kOtaStatus: '已识别314 APP1 BIN，开始后将进入BOOT并升级APP1',
      });
    } catch (error) {
      if (error && !/cancel/i.test(error.errMsg || '')) {
        wx.showToast({title: error.message || '选择314 BIN失败', icon: 'none'});
      }
    }
  },

  onCancelS32kOta() {
    this._s32kOta.cancel();
    this.setData({s32kOtaStatus: '正在中止314升级…'});
  },

  async onStartS32kOta() {
    if (this.data.s32kOtaBusy) return;
    if (!this.data.s32kOtaFile) {
      wx.showToast({title: '请先选择314 APP1 BIN', icon: 'none'});
      return;
    }
    if (!WxBle.isBLEConnected() || !this.data.wifiIp) {
      wx.showToast({title: '请先连接蓝牙和默认 WiFi', icon: 'none'});
      return;
    }
    this.setData({s32kOtaBusy: true, s32kOtaResetting: false, s32kOtaProgress: 0});
    try {
      await this._s32kOta.start({
        ip: this.data.wifiIp,
        filePath: this.data.s32kOtaFile.path,
        fileSize: this.data.s32kOtaFile.size,
        onStatus: status => this.setData({s32kOtaStatus: status}),
        onProgress: progress => {
          if (progress !== this.data.s32kOtaProgress) this.setData({s32kOtaProgress: progress});
        },
      });
      wx.showToast({title: '314升级成功', icon: 'success'});
    } catch (error) {
      this.setData({s32kOtaStatus: error.message || '314升级失败'});
      wx.showToast({title: error.message || '314升级失败', icon: 'none'});
    } finally {
      this.setData({s32kOtaBusy: false, s32kOtaResetting: false});
    }
  },

  async onResetS32kToFactory() {
    if (this.data.s32kOtaBusy) {
      wx.showToast({title: '314操作正在进行', icon: 'none'});
      return;
    }
    if (!WxBle.isBLEConnected() || !this.data.wifiIp) {
      this.setData({s32kOtaStatus: '请先蓝牙连接并确认ESP32已连WiFi'});
      wx.showToast({title: '请先蓝牙连接并确认ESP32已连WiFi', icon: 'none'});
      return;
    }
    this.setData({s32kOtaStatus: '等待确认314复位到Factory'});
    const choice = await Utils.wxPromiseWrapper(wx.showModal, {
      title: '确认切换314 Factory',
      content: '314将进入BOOT、使APP1状态失效并复位到固定Factory。确定继续？',
      confirmText: '确认切换',
      confirmColor: '#d9534f',
    });
    if (!choice.confirm) {
      this.setData({s32kOtaStatus: '已取消314复位到Factory'});
      return;
    }
    this.setData({
      s32kOtaBusy: true,
      s32kOtaResetting: true,
      s32kOtaStatus: '正在发送314 Factory复位指令…',
    });
    try {
      await this._s32kOta.resetToFactory({
        ip: this.data.wifiIp,
        onStatus: status => this.setData({s32kOtaStatus: status}),
      });
      wx.showToast({title: '314已进入Factory', icon: 'success'});
    } catch (error) {
      this.setData({s32kOtaStatus: error.message || '314切换Factory失败'});
      wx.showToast({title: error.message || '切换失败', icon: 'none'});
    } finally {
      this.setData({s32kOtaBusy: false, s32kOtaResetting: false});
    }
  },

  updateVersionInfo() {
    const wxVersionInfo = Version.getVersion(Version.VersionTypeEnum.VER_WX_PROGRAM);
    const devVersionInfo = Version.getVersion(Version.VersionTypeEnum.VER_DEV_SOFTWARE);

    this.setData({
      wxVersionInfo: wxVersionInfo,
      devVersionInfo: devVersionInfo,
    });
  },

  async chooseFile() {
    let filePath = "";
    try {
      const fileManager = await Utils.wxPromiseWrapper(wx.chooseMessageFile, {count: 1, type: 'file'});
      filePath = fileManager.tempFiles[0].path;
    } catch (err) {
      console.error("打开文件失败", err);
    }
    return filePath;
  },

  async onOpenFirmwareBtnClick() {
    let filePath = await this.chooseFile();
    this.setData( {filePath: filePath} );
  },

  onUpdateBtnClick() {
    if (this.data.filePath) {
      DeviceUpdate.startUpdate(this.data.filePath);
    } else {
      wx.showToast({ title: '请先选择文件', icon: 'error', duration: 1500 });
    }
  },
})
