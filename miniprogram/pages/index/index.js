const ble = require('../../middleware/wxble/wxble')
const wifi = require('../../middleware/wifi_provision/wifi_provision')
const lock = require('../../middleware/lock')

function choose(items) {
  return new Promise((resolve,reject) => wx.showActionSheet({
    itemList:items, success:r => resolve(r.tapIndex), fail:reject
  }))
}
function duration(n) {
  return [Math.floor(n/3600), Math.floor(n/60)%60, n%60].map(v => ('0'+v).slice(v>99 ? 1 : -2)).join(':')
}
function confirm(title, content) {
  return new Promise(resolve => wx.showModal({title, content, confirmColor:'#126455',
    success:r => resolve(r.confirm), fail:() => resolve(false)}))
}
function secondsTo(time, now) {
  const [h,m] = time.split(':').map(Number)
  const date = new Date(now)
  date.setHours(h,m,0,0)
  if (date <= now) date.setDate(date.getDate()+1)
  return Math.ceil((date-now)/1000)
}

Page({
  data: {
    modes:['蓝牙','局域网','远程'], mode:0, busy:false, online:false, paired:false,
    name:'Y-Lock', ip:'', host:'', tab:0, tabs:['定时','动画','连接'],
    position:'未连接', voltage:'—', wifi:'—', active:0, slots:[1,2,3],
    timerType:0, target:'', countdown:'', action:0, minutes:'30', time:'08:00',
    ssid:'', password:'', progress:-1, message:'在圆屏菜单选择「蓝牙配对」，再搜索设备'
  },
  onLoad() {
    const saved = wx.getStorageSync('ylock') || {}
    this.key = saved.key
    if (this.key) this.setData({name:saved.name, ip:saved.ip || '', host:saved.host || '', tab:2,
      message:'选择连接方式。蓝牙重连前请在锁上开启配对'})
    this.wifiListener = status => {
      const state = ['未联网','连接中','已联网','连接失败','配网异常'][status.state]
      this.setData({wifi:state})
      if (status.state === 2) this.save(status.ip)
    }
    wifi.onStatus(this.wifiListener)
  },
  onShow() {
    this.poll = setInterval(() => {
      if (this.data.online && !this.data.busy && !this.refreshing) this.refresh()
    }, 2500)
  },
  onHide() { clearInterval(this.poll) },
  onUnload() {
    clearInterval(this.poll)
    wifi.offStatus(this.wifiListener)
    ble.close()
  },
  config() {
    const {mode,ip,host} = this.data
    return {mode,ip,host,key:this.key}
  },
  save(ip) {
    if (ip && ip !== this.data.ip) this.setData({ip})
    const id = JSON.stringify([this.data.ip,this.data.host,this.data.name,this.key])
    if (id === this.saved) return
    this.saved = id
    if (this.key) wx.setStorageSync('ylock', {name:this.data.name, ip:this.data.ip, host:this.data.host, key:this.key})
  },
  status(s) {
    this.setData({...s, ip:s.ip || this.data.ip, countdown:duration(s.seconds),
      online:true, message:''})
    this.save(s.ip)
  },
  offline(message) {
    this.setData({online:false, position:'未连接', voltage:'—', wifi:'—', target:'', active:0, message})
  },
  async refresh() {
    this.refreshing = true
    const version = this.version
    try {
      const s = await lock.command(this.config(),'query')
      if (version === this.version) this.status(s)
    } catch (e) {
      if (version === this.version) this.offline('通信中断，请重新连接核对锁状态')
    } finally { this.refreshing = false }
  },
  async run(fn) {
    if (this.data.busy) return
    this.setData({busy:true})
    try {
      while (this.refreshing) await new Promise(r => setTimeout(r,50))
      await fn()
    } catch(e) {
      const msg = e.message || e.errMsg || '请求失败，请重新连接'
      if (msg.includes('cancel')) this.setData({message:''})
      if (!msg.includes('cancel')) this.setData({message:msg})
    } finally { this.setData({busy:false, progress:-1}) }
  },
  field(e) {
    const k = e.currentTarget.dataset.field
    this.setData({[k]:e.detail.value})
    if (k === 'ip' || k === 'host') {
      this.version = (this.version || 0)+1
      this.offline('地址已修改，请连接')
    }
  },
  select(e) {
    const {field, value} = e.currentTarget.dataset
    if (this.data.busy) return
    this.setData({[field]:+value})
    if (field === 'mode') {
      this.version = (this.version || 0)+1
      this.offline('请连接设备')
      this.setData({tab:2})
    }
  },
  connect() {
    this.run(async () => {
      if (!this.data.mode && !this.data.paired) {
        this.setData({message:'正在搜索附近的 Y-Lock…'})
        const devices = await ble.discover(() => {
          this.setData({paired:false})
          if (!this.data.mode) this.offline('蓝牙已断开，请重新配对')
        })
        if (!devices.length) throw Error('未找到设备，请先在圆屏开启蓝牙配对')
        const device = devices[await choose(devices.slice(0,6).map(d => d.name))]
        this.setData({message:'请在系统配对弹窗输入圆屏上的六位数字'})
        try {
          await ble.connect(device.id)
          const key = await lock.pair()
          if (String(this.key) !== String(key)) this.setData({ip:'',host:''})
          this.key = key
          this.setData({name:device.name, paired:true})
          this.save()
        } catch (e) { ble.close(); throw e }
      }
      this.status(await lock.command(this.config(),'query'))
    })
  },
  disconnect() {
    if (this.data.busy) return
    if (!this.data.mode) ble.close()
    this.version = (this.version || 0)+1
    this.offline('已断开')
  },
  scan() {
    this.run(async () => {
      this.setData({message:'锁正在扫描附近的 2.4 GHz 热点…'})
      const list = await wifi.scanNearby()
      if (!list.length) throw Error('未发现热点，可手动填写')
      const index = await choose(list.slice(0,6).map(w => w.SSID))
      this.setData({ssid:list[index].SSID,password:'',message:''})
    })
  },
  provision() {
    this.run(async () => {
      await wifi.sendCredentials(this.data.ssid,this.data.password)
      this.setData({password:'',message:'配网信息已发送，等待获取 IP'})
    })
  },
  setRelay() {
    this.run(async () => {
      const host = this.data.host.trim().toLowerCase().replace(/\/$/,'')
      if (!await confirm(host ? '写入中继域名' : '关闭远程连接', '重启锁后生效。请先确认没有未执行的定时任务。')) return
      await lock.setRelay(host)
      this.setData({host, message:'已保存，重启锁后生效'})
      this.save()
    })
  },
  copyRoute() {
    if (!this.key) return this.setData({message:'请先蓝牙配对'})
    wx.setClipboardData({data:lock.route(this.key)})
  },
  move(e) {
    const action = +e.currentTarget.dataset.value
    this.run(async () => {
      if (await confirm(action?'确认闭锁':'确认开锁','立即执行，并取消当前定时任务。'))
        this.status(await lock.command(this.config(),'move',action))
    })
  },
  timer() {
    this.run(async () => {
      const {minutes,time,action,timerType} = this.data
      if (!timerType && (!/^\d+$/.test(minutes) || minutes<1 || minutes>10080)) throw Error('请输入 1–10080 分钟')
      const wait = () => timerType ? secondsTo(time,new Date()) : Number(minutes)*60
      const s = wait()
      if (await confirm('设置定时'+(action?'闭锁':'开锁'),duration(s)+' 后执行，将替换已有任务。')) {
        const remaining = wait()
        if (timerType && remaining>s) throw Error('该时刻已过，请重新选择')
        this.status(await lock.command(this.config(),'timer',action,remaining))
      }
    })
  },
  cancel() { this.run(async () => this.status(await lock.command(this.config(),'cancel'))) },
  play(e) {
    this.run(async () => this.status(await lock.command(this.config(),'play',+e.currentTarget.dataset.value)))
  },
  upload(e) {
    const slot = +e.currentTarget.dataset.value
    this.run(async () => {
      const file = await new Promise((resolve,reject) => wx.chooseMessageFile({
        count:1, type:'file', extension:['gif'], success:r => resolve(r.tempFiles[0]), fail:reject
      }))
      if (file.size > 262144) throw Error('文件超过 256 KB')
      if (!await confirm('替换动画 '+slot, file.name+' 上传完成后将自动播放。')) return
      const buf = wx.getFileSystemManager().readFileSync(file.path)
      this.setData({progress:0,message:''})
      this.status(await lock.upload(this.config(),slot,buf,p => {
        if (this.data.progress !== p) this.setData({progress:p})
      }))
    })
  }
})
