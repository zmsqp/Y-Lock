// index.js
const Utils = require('../../middleware/utils/utils.js')
const WxBle = require('../../middleware/wxble/wxble.js')
const DeviceCtrl = require('../../middleware/device_ctrl/device_ctrl.js')
const Version = require('../../middleware/version/version.js')
const CanvasStream = require('../../middleware/canvas_stream/canvas_stream.js')
const CanvasRenderer = require('../../middleware/canvas_stream/canvas_renderer.js')

const CANVAS_FONT_SCOPES = ['native', 'skyline']

const Cmd = DeviceCtrl.CmdTypeEnum;
const Anim = DeviceCtrl.AnimTypeEnum;
const concatKey = (cmdType, animType) => `${cmdType}_${animType}`;

const ModalKey = {
  UNLOCK_ANIMATION: 'unlockAnimation',
  LOCK_ANIMATION: 'lockAnimation',
};

const AnimationOptions = [
  { id: 1, label: '倒计时' },
  { id: 2, label: '流星雨' },
  { id: 3, label: '流星雨2' },
  { id: 4, label: '璀璨星河' },
  { id: 5, label: '璀璨星河2' },
  { id: 6, label: '光影秀' },
  { id: 9, label: '小火箭' },
  { id: 10, label: '小飞机' },
];

// 预计算配置键常量，暴露给 WXML 使用
const Key = {
  UNLOCK_ANIMATION: concatKey(Cmd.UNLOCK, Anim.FLASH),
  UNLOCK_STAR:  concatKey(Cmd.UNLOCK, Anim.STAR),
  UNLOCK_RIVER: concatKey(Cmd.UNLOCK, Anim.RIVER),
  UNLOCK_RAIN:  concatKey(Cmd.UNLOCK, Anim.RAIN),
  UNLOCK_SHOW:  concatKey(Cmd.UNLOCK, Anim.SHOW),
  UNLOCK_WORD:  concatKey(Cmd.UNLOCK, Anim.WORD),
  UNLOCK_CLOSE: concatKey(Cmd.UNLOCK, Anim.CLOSE),
  LOCK_ANIMATION: concatKey(Cmd.LOCK, Anim.FLASH),
  LOCK_STAR:    concatKey(Cmd.LOCK, Anim.STAR),
  LOCK_RIVER:   concatKey(Cmd.LOCK, Anim.RIVER),
  LOCK_RAIN:    concatKey(Cmd.LOCK, Anim.RAIN),
  LOCK_SHOW:    concatKey(Cmd.LOCK, Anim.SHOW),
  LOCK_WORD:    concatKey(Cmd.LOCK, Anim.WORD),
  LOCK_CLOSE:   concatKey(Cmd.LOCK, Anim.CLOSE),
  BLANK_OPEN:   concatKey(Cmd.BLANK, Anim.OPEN),
  BLANK_CLOSE:  concatKey(Cmd.BLANK, Anim.CLOSE),
};

Component({
  data: {
    // 暴露常量到 WXML
    Key: Key,
    Cmd: Cmd,
    ModalKey: ModalKey,
    pageState: {
      isRefreshing: false,
      loadConfigDone: false,
      activeUnlockType: '',
      activeLockType: '',
      activeBlankType: '',
    },
    modalBtnName: ModalKey.UNLOCK_ANIMATION,
    wordModal: {
      show: false,
      cmdType: Cmd.UNLOCK,
      title: '迎宾模式 · 灯语',
    },
    canvasEditor: {
      text: 'HD像素大灯\n智能交互',
      // x/y 表示文字框中心点，初始放在 320 x 80 画布正中。
      x: CanvasStream.CANVAS_WIDTH / 2,
      y: CanvasStream.CANVAS_HEIGHT / 2,
      fontSize: 20,
      brightness: 180,
      playSeconds: 0,
      fontFamily: 'SimHei, "Microsoft YaHei", sans-serif',
      fontIndex: 0,
      fontLabel: '黑体',
      fontOptions: [
        { label: '黑体', family: 'SimHei, "Microsoft YaHei", sans-serif' },
        { label: '宋体', family: 'SimSun, STSong, serif' },
        {
          label: '思源黑体',
          family: 'CanvasNotoSansSC, "Microsoft YaHei", sans-serif',
          loadFamily: 'CanvasNotoSansSC',
          source: 'url("https://cdn.jsdelivr.net/npm/@fontsource/noto-sans-sc@5.3.0/files/noto-sans-sc-chinese-simplified-400-normal.woff")',
        },
        {
          label: '思源宋体',
          family: 'CanvasNotoSerifSC, SimSun, serif',
          loadFamily: 'CanvasNotoSerifSC',
          source: 'url("https://cdn.jsdelivr.net/npm/@fontsource/noto-serif-sc@5.3.0/files/noto-serif-sc-chinese-simplified-400-normal.woff")',
        },
        {
          label: '得意黑',
          family: 'CanvasSmileySans, "Microsoft YaHei", sans-serif',
          loadFamily: 'CanvasSmileySans',
          source: 'url("https://cdn.jsdelivr.net/npm/font-smiley-sans@1.0.0/SmileySans-Oblique.ttf")',
        },
        {
          label: '站酷小薇',
          family: 'CanvasZcoolXiaowei, SimSun, serif',
          loadFamily: 'CanvasZcoolXiaowei',
          source: 'url("https://cdn.jsdelivr.net/npm/@fontsource/zcool-xiaowei@5.3.0/files/zcool-xiaowei-chinese-simplified-400-normal.woff")',
        },
        {
          label: '庆科黄油',
          family: 'CanvasZcoolQingke, "Microsoft YaHei", sans-serif',
          loadFamily: 'CanvasZcoolQingke',
          source: 'url("https://cdn.jsdelivr.net/npm/@fontsource/zcool-qingke-huangyou@5.3.0/files/zcool-qingke-huangyou-chinese-simplified-400-normal.woff")',
        },
        {
          label: '马善政',
          family: 'CanvasMaShanZheng, "Microsoft YaHei", sans-serif',
          loadFamily: 'CanvasMaShanZheng',
          source: 'url("https://cdn.jsdelivr.net/npm/@fontsource/ma-shan-zheng@5.3.1/files/ma-shan-zheng-chinese-simplified-400-normal.woff")',
        },
      ],
      targetSlot: 1,
      eventPlayEnable: true,
      fontLoading: false,
      sending: false,
      canceling: false,
      sendProgress: 0,
    },
    modalConfigs: {
      [ModalKey.UNLOCK_ANIMATION]: {
        kind: 'animation',
        cmdType: Cmd.UNLOCK,
        modalTitle: '迎宾模式 · 动画',
        showItems: ['animationList', 'confirm', 'playBtn'],
        animationOptions: AnimationOptions,
        selectedOptionId: 1,
        tipText: '请选择迎宾时播放的动画',
      },
      [Key.UNLOCK_CLOSE]: {
        kind: 'device',
        cmdType: Cmd.UNLOCK,
        animType: Anim.CLOSE,
        modalTitle: '迎宾模式 · 关闭',
        showItems: ['confirm', 'playBtn'],
        tipText: '保存：迎宾时默认关闭；播放：立即关闭当前灯效',
      },
      [ModalKey.LOCK_ANIMATION]: {
        kind: 'animation',
        cmdType: Cmd.LOCK,
        modalTitle: '回家模式 · 动画',
        showItems: ['animationList', 'confirm', 'playBtn'],
        animationOptions: AnimationOptions,
        selectedOptionId: 1,
        tipText: '请选择回家时播放的动画',
      },
      [Key.LOCK_CLOSE]: {
        kind: 'device',
        cmdType: Cmd.LOCK,
        animType: Anim.CLOSE,
        modalTitle: '回家模式 · 关闭',
        showItems: ['confirm', 'playBtn'],
        tipText: '保存：回家时默认关闭；播放：立即关闭当前灯效',
      },
      [Key.BLANK_OPEN]: {
        kind: 'device',
        cmdType: Cmd.BLANK,
        animType: Anim.OPEN,
        modalTitle: '循迹光毯 · 打开',
        showItems: ['confirm', 'playBtn'],
        tipText:'近光灯开启时打开循迹光毯',
        sliderConfigs: {
          slider1: { tipText: '光毯亮度：', min: 100, max: 200, step: 1, value: 150 },
          slider2: { tipText: '远处起点：', min: 0, max: 250, step: 1, value: 30 },
          slider3: { tipText: '近处宽度：', min: 0, max: 100, step: 1, value: 500, offset: 100},
          slider4: { tipText: '远处宽度：', min: 0, max: 80, step: 1, value: 40, offset: 80 },
        }
      },
      [Key.BLANK_CLOSE]: {
        kind: 'device',
        cmdType: Cmd.BLANK,
        animType: Anim.CLOSE,
        modalTitle: '循迹光毯 · 关闭',
        showItems: ['confirm', 'playBtn'],
        tipText:'近光灯开启时关闭循迹光毯'
      },
    },
    bleState: {}, // 通过事件总线同步
  },
  lifetimes: {
    attached() {
      this.loadedCanvasFonts = {};
      this.loadingCanvasFonts = {};
      this.canvasFontChangeSeq = 0;
      this.canvasFontLoadingCount = 0;
      this.canvasEditorSnapshot = null;
      this.canvasSendCancelRequested = false;
      // 订阅蓝牙模块的事件
      // 使用=>函数，以便传递this对象
      WxBle.onBLEConnectChange( (isConnect) => {this.BLEConnectChangeHandler(isConnect);} );
      WxBle.onBLEStateChange( (newState) => {this.BLEStateChangeHandler(newState);} );
      WxBle.onBLEDataReceive( "BLEONLINE", (data) => {this.BLERecvOnline(data);} );
      WxBle.onBLEDataReceive( "ACK", (data) => {this.BLERecvACK(data);} );
      WxBle.onBLEDataReceive( "IDENSTART", (data) => {this.BLERecvIdenStart(data);} );
      WxBle.onBLEDataReceive( "IDENPASS", (data) => {this.BLERecvIdenPass(data);} );
    },
    detached() {
      // 取消订阅，防止内存泄漏。TODO 匿名=>函数是否可以正确销毁？
      // 使用=>函数，以便传递this对象
      WxBle.offBLEConnectChange( (isConnect) => {this.BLEConnectChangeHandler(isConnect);} );
      WxBle.offBLEStateChange( (newState) => {this.BLEStateChangeHandler(newState);} );
      WxBle.offBLEDataReceive( "BLEONLINE", (data) => {this.BLERecvOnline(data);} );
      WxBle.offBLEDataReceive( "ACK", (data) => {this.BLERecvACK(data);} );
      WxBle.offBLEDataReceive( "IDENSTART", (data) => {this.BLERecvIdenStart(data);} );
      WxBle.offBLEDataReceive( "IDENPASS", (data) => {this.BLERecvIdenPass(data);} );
    }
  },
  methods: {
    /*******************************************************************
     *                        蓝牙事件处理
     *******************************************************************/

    /**
     * 监听蓝牙状态变化，同步到组件data
     */
    BLEStateChangeHandler(newState) {
      this.setData({ bleState: newState });
    },
    async BLEConnectChangeHandler(isConnect) {
      if (isConnect) {
        await this.notifyCommunicationReady();
        await this.askAnimConfig();
      } else {
        console.debug("BLEConnectChangeHandler", isConnect);
        this.cleanAnimConfig();
      }
    },
    BLERecvOnline() {
      // do nothing
    },
    BLERecvACK() {
      wx.showToast({ title: '发送成功', icon: 'success', duration: 650 });
    },
    BLERecvIdenStart() {
      wx.showToast({ title: '请开关三次远光灯以解锁控制', icon: 'success', duration: 3000 });
    },
    BLERecvIdenPass() {
      wx.showToast({ title: '控制解锁成功', icon: 'success', duration: 3000 });
      // 解锁之后才能读取到配置信息，不能在连接成功时直接读取
      this.askAnimConfig();
    },
    /*******************************************************************
     *                          config解析和读取
     *******************************************************************/
    parseLockConfig(cfg) {
      const patch = { 'pageState.activeLockType': '' };
      if (cfg.animType === Anim.FLASH) {
        patch['pageState.activeLockType'] = Key.LOCK_ANIMATION;
        patch[`modalConfigs.${ModalKey.LOCK_ANIMATION}.selectedOptionId`] = cfg.animId;
      } else if (cfg.animType === Anim.WORD) {
        patch['pageState.activeLockType'] = Key.LOCK_WORD;
      } else if (cfg.animType === Anim.CLOSE) {
        patch['pageState.activeLockType'] = Key.LOCK_CLOSE;
      }
      this.setData(patch);
    },
    parseUnlockConfig(cfg) {
      const patch = { 'pageState.activeUnlockType': '' };
      if (cfg.animType === Anim.FLASH) {
        patch['pageState.activeUnlockType'] = Key.UNLOCK_ANIMATION;
        patch[`modalConfigs.${ModalKey.UNLOCK_ANIMATION}.selectedOptionId`] = cfg.animId;
      } else if (cfg.animType === Anim.WORD) {
        patch['pageState.activeUnlockType'] = Key.UNLOCK_WORD;
      } else if (cfg.animType === Anim.CLOSE) {
        patch['pageState.activeUnlockType'] = Key.UNLOCK_CLOSE;
      }
      this.setData(patch);
    },
    parseBlankConfig(cfg) {
      if (cfg.blankEnable) {
        this.setData({ 'pageState.activeBlankType': Key.BLANK_OPEN });
      } else {
        this.setData({ 'pageState.activeBlankType': Key.BLANK_CLOSE });
      }
    },
    cleanAnimConfig() {
      Version.cleanDevVersion();
      this.setData({
        "pageState.loadConfigDone": false,
        "pageState.activeUnlockType": '',
        "pageState.activeLockType": '',
        "pageState.activeBlankType": Key.BLANK_CLOSE,
      });
    },
    notifyCommunicationReady() {
      this.cleanAnimConfig();
      return DeviceCtrl.sendCommunicationReady();
    },
    async askAnimConfig() {
      this.cleanAnimConfig();

      const configs = await DeviceCtrl.askAllConfigs();

      Version.setVersion({ [Version.VersionTypeEnum.VER_DEV_SOFTWARE]: configs.version });
      // 请求解锁动画信息
      if (configs.unlockCfg) {
        this.parseUnlockConfig(configs.unlockCfg);
      }
      // 请求光毯动画信息
      if (configs.blankCfg) {
        this.parseBlankConfig(configs.blankCfg);
      }
      // 请求闭锁动画信息
      if (configs.lockCfg) {
        this.parseLockConfig(configs.lockCfg);
      }

      this.setData({ "pageState.loadConfigDone": true });
    },
    /*******************************************************************
     *                          modal控制
     *******************************************************************/
    /**
     * 点击功能按钮 - 显示配置弹窗（核心：根据按钮类型配置显示内容）
     */
    showConfigModal(e) {
      const key = e.currentTarget.dataset.name;
      const config = this.data.modalConfigs[key];
      if (!config) {
        return;
      }
      this.setData({ "modalBtnName": key });
      this.selectComponent('#config-modal').show(config);
    },

    /**
     * 将config-modal组件中的数据复制到页面modalConfigs中对应btnName中
     * @param {Object} data
     */
    copyModalData2PageData(data) {
      const key = this.data.modalBtnName;
      for (let k in data) {
        if (k in this.data.modalConfigs[key]) {
          // 此处可以不使用this.setData，因为不需要和wxml同步
          this.data.modalConfigs[key][k] = data[k];
        }
      }
    },

    /**
     * 从页面状态中提取命令参数，供 DeviceCtrl.sendConfigCommand 使用
     * @returns {object} 命令参数 { deviceSide, inputText, checkboxChecked }
     */
    _extractCommandParams() {
      const deviceLocalName = this.data.bleState.deviceLocalName || '';
      const key = this.data.modalBtnName;
      return {
        deviceSide: WxBle.getDeviceSide(deviceLocalName),
        inputText: this.data.modalConfigs[key] ? this.data.modalConfigs[key].inputText : '',
        checkboxChecked: this.data.modalConfigs[key] ? this.data.modalConfigs[key].checkboxChecked : false,
      };
    },

    /**
     *  弹窗取消
     */
    onModalCancel() {
      // 取消只关闭弹窗，不写回本次临时选择。
    },

    /**
     * 弹窗确认 - 生成指令并发送蓝牙数据
     */
    async onModalConfirm(e) {
      const data = e.detail;
      this.copyModalData2PageData(data);

      const key = this.data.modalBtnName;
      const config = this.data.modalConfigs[key];
      if (!config) {
        return;
      }

      if (config.kind === 'animation') {
        const params = {
          ...this._extractCommandParams(),
          animationId: config.selectedOptionId,
        };
        await DeviceCtrl.sendConfigCommand(
          config.cmdType,
          Anim.FLASH,
          'confirm',
          params
        );
        const activeType = config.cmdType === Cmd.UNLOCK
          ? Key.UNLOCK_ANIMATION
          : Key.LOCK_ANIMATION;
        const stateKey = config.cmdType === Cmd.UNLOCK ? 'activeUnlockType' : 'activeLockType';
        this.setData({ [`pageState.${stateKey}`]: activeType });
        await new Promise((resolve) => setTimeout(resolve, 500));
        this.askAnimConfig();
        return;
      }

      const params = this._extractCommandParams();
      DeviceCtrl.sendConfigCommand(config.cmdType, config.animType, 'confirm', params);
      await new Promise((resolve) => setTimeout(resolve, 500));
      this.askAnimConfig();
    },

    /**
     * 弹窗播放动画
     */
    onModalPlay(e) {
      const data = e.detail;
      this.copyModalData2PageData(data);

      const key = this.data.modalBtnName;
      const config = this.data.modalConfigs[key];
      if (!config) {
        return;
      }

      if (config.kind === 'animation') {
        const params = {
          ...this._extractCommandParams(),
          animationId: config.selectedOptionId,
        };
        DeviceCtrl.sendConfigCommand(
          config.cmdType,
          Anim.FLASH,
          'play',
          params
        );
        return;
      }

      const params = this._extractCommandParams();
      DeviceCtrl.sendConfigCommand(config.cmdType, config.animType, 'play', params);
    },

    showCanvasModal(e) {
      const cmdType = e.currentTarget.dataset.cmdType === Cmd.LOCK ? Cmd.LOCK : Cmd.UNLOCK;
      const isLock = cmdType === Cmd.LOCK;
      const editor = this.data.canvasEditor;
      this.canvasEditorSnapshot = {
        text: editor.text,
        x: editor.x,
        y: editor.y,
        fontSize: editor.fontSize,
        brightness: editor.brightness,
        playSeconds: editor.playSeconds,
        fontFamily: editor.fontFamily,
        fontIndex: editor.fontIndex,
        fontLabel: editor.fontLabel,
        targetSlot: editor.targetSlot,
        eventPlayEnable: editor.eventPlayEnable,
      };

      this.canvasEditorNode = null;
      this.canvasEditorCtx = null;
      this.canvasEditorDisplay = null;
      this.canvasDragState = null;
      this.canvasSendCancelRequested = false;
      this.setData({
        'wordModal.show': true,
        'wordModal.cmdType': cmdType,
        'wordModal.title': isLock ? '回家模式 · 灯语' : '迎宾模式 · 灯语',
        'canvasEditor.targetSlot': isLock ? 0 : 1,
        'canvasEditor.eventPlayEnable': true,
        'canvasEditor.canceling': false,
        'canvasEditor.sendProgress': 0,
      }, () => {
        wx.nextTick(() => this.initCanvasEditor());
      });
    },

    _discardCanvasModal() {
      const patch = { 'wordModal.show': false };
      if (this.canvasEditorSnapshot) {
        Object.keys(this.canvasEditorSnapshot).forEach((key) => {
          patch[`canvasEditor.${key}`] = this.canvasEditorSnapshot[key];
        });
      }
      this.canvasEditorSnapshot = null;
      this.canvasEditorNode = null;
      this.canvasEditorCtx = null;
      this.canvasEditorDisplay = null;
      this.canvasDragState = null;
      this.setData(patch);
    },

    onCanvasModalCancel() {
      if (this.data.canvasEditor.sending) {
        this.canvasSendCancelRequested = true;
        this.setData({ 'canvasEditor.canceling': true });
        return;
      }
      this._discardCanvasModal();
    },

    _applyWordModeSelection() {
      const isLock = this.data.wordModal.cmdType === Cmd.LOCK;
      this.canvasEditorSnapshot = null;
      this.canvasSendCancelRequested = false;
      this.setData({
        'wordModal.show': false,
        [isLock ? 'pageState.activeLockType' : 'pageState.activeUnlockType']:
          isLock ? Key.LOCK_WORD : Key.UNLOCK_WORD,
      });
      this.canvasEditorNode = null;
      this.canvasEditorCtx = null;
      this.canvasEditorDisplay = null;
      this.canvasDragState = null;
    },

    async onCanvasSaveTap() {
      const sent = await this.onCanvasExportTap({ saveOnly: true });
      if (sent) {
        this._applyWordModeSelection();
      }
    },

    async onCanvasPlayTap() {
      const sent = await this.onCanvasExportTap({ saveOnly: false });
      if (sent) {
        this._applyWordModeSelection();
      }
    },

    /*******************************************************************
     *                          canvas灯语设计
     *******************************************************************/
    initCanvasEditor() {
      this.createSelectorQuery()
        .select('#text-canvas')
        .fields({ node: true, size: true })
        .exec((res) => {
          const info = res && res[0];
          if (!info || !info.node) {
            return;
          }

          this.canvasEditorNode = info.node;
          this.canvasEditorCtx = info.node.getContext('2d');
          this.canvasEditorDisplay = {
            width: info.width,
            height: info.height,
          };
          info.node.width = CanvasStream.CANVAS_WIDTH;
          info.node.height = CanvasStream.CANVAS_HEIGHT;
          this.redrawCanvasEditor();
        });
    },
    redrawCanvasEditor() {
      if (!this.canvasEditorCtx) {
        return;
      }
      CanvasRenderer.drawTextFrame(this.canvasEditorCtx, this.data.canvasEditor, { showGuides: true });
    },
    drawCanvasExportFrame() {
      CanvasRenderer.drawTextFrame(this.canvasEditorCtx, this.data.canvasEditor, { showGuides: false });
    },
    getCanvasEditorValue(field, value) {
      const num = Number(value) || 0;
      const rules = {
        fontSize: [8, 72],
        brightness: [0, 255],
        playSeconds: [0, CanvasStream.CANVAS_PLAY_SECONDS_MAX],
      };
      const range = rules[field];
      return range ? Utils.clip(range[0], num, range[1]) : value;
    },
    updateCanvasEditorField(field, rawValue) {
      const patch = {};
      patch[`canvasEditor.${field}`] = this.getCanvasEditorValue(field, rawValue);
      this.setData(patch, () => this.redrawCanvasEditor());
    },
    onCanvasTextInput(e) {
      this.updateCanvasEditorField('text', e.detail.value);
    },
    onCanvasFontSizeInput(e) {
      this.updateCanvasEditorField('fontSize', Utils.clip(8, Number(e.detail.value) || 8, 72));
    },
    onCanvasBrightnessInput(e) {
      this.updateCanvasEditorField('brightness', Utils.clip(0, Number(e.detail.value) || 0, 255));
    },
    onCanvasPlaySecondsInput(e) {
      this.updateCanvasEditorField('playSeconds', Utils.clip(0, Number(e.detail.value) || 0, CanvasStream.CANVAS_PLAY_SECONDS_MAX));
    },
    onCanvasSliderChanging(e) {
      const field = e.currentTarget.dataset.field;
      this.updateCanvasEditorField(field, e.detail.value);
    },
    onCanvasSliderChange(e) {
      const field = e.currentTarget.dataset.field;
      this.updateCanvasEditorField(field, e.detail.value);
    },
    loadCanvasFont(font) {
      if (!font || !font.source || !font.loadFamily) {
        return Promise.resolve();
      }
      if (this.loadedCanvasFonts && this.loadedCanvasFonts[font.loadFamily]) {
        return Promise.resolve();
      }
      if (this.loadingCanvasFonts && this.loadingCanvasFonts[font.loadFamily]) {
        return this.loadingCanvasFonts[font.loadFamily];
      }

      const task = new Promise((resolve, reject) => {
        wx.loadFontFace({
          family: font.loadFamily,
          source: font.source,
          scopes: CANVAS_FONT_SCOPES,
          success: resolve,
          fail: reject,
        });
      }).then((res) => {
        this.loadedCanvasFonts[font.loadFamily] = true;
        return res;
      }).finally(() => {
        delete this.loadingCanvasFonts[font.loadFamily];
      });

      this.loadingCanvasFonts[font.loadFamily] = task;
      return task;
    },
    async ensureCanvasFontLoaded(font) {
      if (!font || !font.source) {
        return true;
      }
      if (this.loadedCanvasFonts && this.loadedCanvasFonts[font.loadFamily]) {
        return true;
      }

      this.canvasFontLoadingCount = (this.canvasFontLoadingCount || 0) + 1;
      this.setData({ 'canvasEditor.fontLoading': true });
      wx.showLoading({ title: '字体加载中', mask: true });
      let loadFailed = false;
      try {
        await this.loadCanvasFont(font);
        return true;
      } catch (err) {
        console.error('load canvas font failed', err);
        loadFailed = true;
        return false;
      } finally {
        this.canvasFontLoadingCount = Math.max(0, (this.canvasFontLoadingCount || 1) - 1);
        if (this.canvasFontLoadingCount === 0) {
          wx.hideLoading();
          this.setData({ 'canvasEditor.fontLoading': false });
        }
        if (loadFailed) {
          wx.showToast({ title: '字体加载失败', icon: 'error' });
        }
      }
    },
    async onCanvasFontChange(e) {
      const index = Number(e.detail.value) || 0;
      const font = this.data.canvasEditor.fontOptions[index] || this.data.canvasEditor.fontOptions[0];
      const seq = ++this.canvasFontChangeSeq;
      const ok = await this.ensureCanvasFontLoaded(font);
      if (!ok || seq !== this.canvasFontChangeSeq) {
        return;
      }
      this.setData({
        'canvasEditor.fontIndex': index,
        'canvasEditor.fontLabel': font.label,
        'canvasEditor.fontFamily': font.family,
      }, () => this.redrawCanvasEditor());
    },
    getCanvasTouchPoint(e) {
      const touch = e.touches && e.touches[0];
      if (!touch || !this.canvasEditorDisplay) {
        return null;
      }

      return {
        x: touch.x * CanvasStream.CANVAS_WIDTH / this.canvasEditorDisplay.width,
        y: touch.y * CanvasStream.CANVAS_HEIGHT / this.canvasEditorDisplay.height,
      };
    },
    onCanvasTouchStart(e) {
      const point = this.getCanvasTouchPoint(e);
      if (!point) {
        return;
      }

      // 记录按下点和文字原位置；按下本身不改变文字位置。
      this.canvasDragState = {
        touchX: point.x,
        touchY: point.y,
        textX: this.data.canvasEditor.x,
        textY: this.data.canvasEditor.y,
      };
    },
    onCanvasTouchMove(e) {
      const point = this.getCanvasTouchPoint(e);
      if (!point) {
        return;
      }
      if (!this.canvasDragState) {
        this.onCanvasTouchStart(e);
        return;
      }

      // 以手指按下点为基准，只叠加手指移动量，避免文字跳到触点。
      const x = Math.round(this.canvasDragState.textX + point.x - this.canvasDragState.touchX);
      const y = Math.round(this.canvasDragState.textY + point.y - this.canvasDragState.touchY);
      this.setData({
        'canvasEditor.x': Utils.clip(0, x, CanvasStream.CANVAS_WIDTH - 1),
        'canvasEditor.y': Utils.clip(0, y, CanvasStream.CANVAS_HEIGHT - 1),
      }, () => this.redrawCanvasEditor());
    },
    onCanvasTouchEnd() {
      this.canvasDragState = null;
    },
    async onCanvasExportTap(options = {}) {
      if (this.data.canvasEditor.fontLoading) {
        return false;
      }
      if (!this.canvasEditorCtx) {
        this.initCanvasEditor();
        wx.showToast({ title: '画布未就绪', icon: 'error' });
        return false;
      }

      const font = this.data.canvasEditor.fontOptions[this.data.canvasEditor.fontIndex] || this.data.canvasEditor.fontOptions[0];
      const fontReady = await this.ensureCanvasFontLoaded(font);
      if (!fontReady) {
        return false;
      }

      this.drawCanvasExportFrame();
      const imageData = this.canvasEditorCtx.getImageData(
        0,
        0,
        CanvasStream.CANVAS_WIDTH,
        CanvasStream.CANVAS_HEIGHT
      );
      const canvasBytes = CanvasRenderer.imageDataToBrightnessBytes(imageData);
      const textBounds = CanvasRenderer.getTextFrameBounds(this.canvasEditorCtx, this.data.canvasEditor);
      const sendMeta = {
        ...this.data.canvasEditor,
        // 协议仍发送文字框左上角坐标，避免改变下位机已有坐标语义。
        x: Utils.clip(0, Math.round(textBounds.left), CanvasStream.CANVAS_WIDTH - 1),
        y: Utils.clip(0, Math.round(textBounds.top), CanvasStream.CANVAS_HEIGHT - 1),
        saveOnly: options.saveOnly === true,
      };

      this.redrawCanvasEditor();
      this.canvasSendCancelRequested = false;
      this.setData({
        'canvasEditor.sending': true,
        'canvasEditor.canceling': false,
        'canvasEditor.sendProgress': 0,
      });
      wx.showLoading({ title: '发送中', mask: true });
      try {
        await CanvasStream.sendCanvasStream(
          async (packet) => WxBle.writeBLEData(packet),
          canvasBytes,
          sendMeta,
          {
            intervalMs: 1,
            maxPacketFailures: 3,
            isCancelled: () => this.canvasSendCancelRequested,
            waitAckPacket: async (packet, sign, timeout, info) => {
              const waitTask = WxBle.waitBLEData(sign, timeout).catch(() => null);
              const ok = await WxBle.writeBLEData(packet);
              const ackData = ok ? await waitTask : null;
              if (ackData && info && info.totalPackets) {
                const currentProgress = this.data.canvasEditor.sendProgress || 0;
                const nextProgress = Math.min(99, Math.round((info.packetIndex + 1) * 100 / info.totalPackets));
                this.setData({
                  'canvasEditor.sendProgress': Math.max(currentProgress, nextProgress),
                });
              }
              return ackData;
            },
          }
        );
        this.setData({ 'canvasEditor.sendProgress': 100 });
        wx.hideLoading();
        wx.showToast({
          title: options.saveOnly ? '保存已提交' : '发送完成',
          icon: 'success',
        });
        return true;
      } catch (err) {
        wx.hideLoading();
        if (err && err.cancelled) {
          wx.showToast({ title: '已取消', icon: 'none' });
        } else {
          console.error('send canvas stream failed', err);
          const title = err && err.message && err.message.includes('通信异常') ? '通信异常' : '发送失败';
          wx.showToast({ title, icon: 'error' });
        }
        return false;
      } finally {
        const cancelled = this.canvasSendCancelRequested;
        this.canvasSendCancelRequested = false;
        this.setData({
          'canvasEditor.sending': false,
          'canvasEditor.canceling': false,
        }, () => {
          if (cancelled) {
            this._discardCanvasModal();
          }
        });
      }
    },
    /*******************************************************************
     *                          按键响应
     *******************************************************************/
    onRefresh() {
      this.setData({ "pageState.isRefreshing": false });
      this.askAnimConfig();
    },
    onSearchBtnClick() {
      WxBle.initBLE();
    },
    onDisconnectBtnClick() {
      WxBle.disconnectBLEDevice();
    },
    onDeviceSelect(e) {
      WxBle.closeAndConnectNewBLEDevice(e);
    },
  }
});
