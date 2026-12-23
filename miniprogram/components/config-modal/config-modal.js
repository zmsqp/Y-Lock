Component({
  properties: {
    show: {
      type: Boolean,
      value: false
    },
    gifUrl: {
      type: String,
      value: 'https://example.com/default.gif' // 默认Gif
    },
    tipText: {
      type: String,
      value: '' // 默认空，按需传入
    },
    modalTitle: {
      type: String,
      value: ''
    },
    animationOptions: {
      type: Array,
      value: []
    },
    selectedOptionId: {
      type: Number,
      value: 0
    },
    placeHolder: {
      type: String,
      value: '请输入内容（最多7个汉字）'
    },
    // 文本输入内容
    inputText: {
      type: String,
      value: ''
    },
    maxInputLength: {
      type: Number,
      value: 7 // 最大输入长度
    },
    // 复选框文本
    checkboxLabel: {
      type: String,
      value: '启用特殊效果'
    },
    checkboxLabel2: {
      type: String,
      value: '启用特殊效果2'
    },
    checkboxChecked: {
      type: Boolean,
      value: false
    },
    checkboxChecked2: {
      type: Boolean,
      value: false
    },
    // 4组数值调节的独立配置（min/max/step/defaultVal）
    sliderConfigs: {
      type: Object,
      value: {
        slider1: { tipText: '参数1', min: 0, max: 300, step: 1, value: 150 },
        slider2: { tipText: '参数2', min: 0, max: 300, step: 1, value: 150 },
        slider3: { tipText: '参数3', min: 0, max: 300, step: 1, value: 150 },
        slider4: { tipText: '参数4', min: 0, max: 300, step: 1, value: 150 }
      }
    },
    // 控制显示的子内容（数组元素可选：gif、input、slider1、slider2、slider3、slider4）
    showItems: {
      type: Array,
      value: ['gif', 'slider1', 'confirm'] // 默认显示Gif、1组数值调节、确认取消
    }
  },
  data: {
  },
  observers: {
    // 弹窗关闭时清空输入
    show(show) {
      if (!show) {
        this.setData({ inputText: '' });
      }
    }
  },
  methods: {
    /*******************************************************************
     *                          输入监听
     *******************************************************************/
    // 文本输入监听，用于限制输入字符数量
    inputChange(e) {
      const value = e.detail.value;
      if (value.length <= this.data.maxInputLength) {
        this.setData({ inputText: value });
      }
    },
    onAnimationSelect(e) {
      this.setData({ selectedOptionId: Number(e.currentTarget.dataset.id) });
    },
    checkboxChange(e) {
      this.setData({ checkboxChecked: e.detail.value.length > 0 });
    },
    checkboxChange2(e) {
      this.setData({ checkboxChecked2: e.detail.value.length > 0 });
    },
    // 数值调节（加减按钮）
    changeSliderVal(e) {
      const { type, sliderKey } = e.currentTarget.dataset; // sliderKey: slider1/slider2/slider3/slider4
      const config = this.data.sliderConfigs[sliderKey];
      let value = config.value;
      
      // 计算新值（限制在min-max范围内）
      value = type === 'add'
        ? Math.min(config.max, value + config.step)
        : Math.max(config.min, value - config.step);
      
      this.data.sliderConfigs[sliderKey].value = value;
      this.setData({sliderConfigs: this.data.sliderConfigs});
    },
    // 数值调节（拖动条）
    sliderChange(e) {
      const { sliderKey } = e.currentTarget.dataset;
      const value = e.detail.value;
      this.data.sliderConfigs[sliderKey].value = value;
      this.setData({sliderConfigs: this.data.sliderConfigs});
    },
    /*******************************************************************
     *                          按钮点击
     *******************************************************************/
    // 取消按钮
    onCancel() {
      this.triggerEvent('cancel', {
        inputText: this.data.inputText.trim(),
        checkboxChecked: this.data.checkboxChecked, // 传递复选框状态
        checkboxChecked2: this.data.checkboxChecked2, // 传递复选框状态
        selectedOptionId: this.data.selectedOptionId,
      });
      this.setData({ show: false });
    },
    // 确认按钮：携带所有配置值回调
    onConfirm() {
      this.triggerEvent('confirm', {
        inputText: this.data.inputText.trim(),
        checkboxChecked: this.data.checkboxChecked, // 传递复选框状态
        checkboxChecked2: this.data.checkboxChecked2, // 传递复选框状态
        selectedOptionId: this.data.selectedOptionId,
        sliderConfigs: { ...this.data.sliderConfigs } // 4组数值调节值
      });
      this.setData({ show: false });
    },
    // 播放按钮
    onPlay() {
      this.triggerEvent('play', {
        inputText: this.data.inputText.trim(),
        checkboxChecked: this.data.checkboxChecked, // 传递复选框状态
        checkboxChecked2: this.data.checkboxChecked2, // 传递复选框状态
        selectedOptionId: this.data.selectedOptionId,
        sliderConfigs: { ...this.data.sliderConfigs } // 4组数值调节值
      });
      this.setData({ show: false });
    },
    /*******************************************************************
     *                          显示控制
     *******************************************************************/
    /**
     * 控制窗口显示。
     *   通过`.selectComponent('#config-modal').show(modalConfigs);`方式显示
     *   其中`#config-modal`需与wxml中使用该组件时为元素设置id一致
     * @param {Object} modalConfigs 允许的参数及其类型如下，详见本组件的properties。
     * 若类型不一致可能导致程序出错。特别是sliderConfigs中的子数据。
     * {
     *  checkboxChecked: Boolean,
     *  checkboxChecked2: Boolean,
     *  checkboxLabel: String,
     *  checkboxLabel2: String,
     *  gifUrl: String,
     *  placeHolder: String,
     *  inputText: String,
     *  maxInputLength: Integer,
     *  showItems: Array of String,
     *  sliderConfigs: Object,
     *  tipText: String,
     * }
     */
    show(modalConfigs) {
      // 设置允许的key，仅允许修改properties中的数据，防止修改内部成员。
      // 其中properties中的show为config-modal自动控制，同样不允许外部修改。
      const allowKey = [
        'checkboxChecked', 'checkboxChecked2', 'checkboxLabel', 'checkboxLabel2',
        'gifUrl', 'placeHolder', 'inputText', 'maxInputLength', 'showItems',
        'sliderConfigs', 'tipText', 'modalTitle', 'animationOptions',
        'selectedOptionId',
      ];
      for (let key in modalConfigs) {
        // 直接使用`this.data.includes(key)`判断会导致可以修改内部成员
        if (allowKey.includes(key)) {
          // 直接使用this.data[key]复制无法同步到wxml
          this.setData({ [key]: modalConfigs[key] });
        }
      }
      this.setData({ show: true });
    },
  }
});
