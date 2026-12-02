'use strict'

/* MusicBox Cross — 渲染层 */
const $ = (s) => document.querySelector(s)
const $$ = (s) => Array.from(document.querySelectorAll(s))
const mb = window.mb

// 未捕获异常先落盘再走。Linux 上窗口一旦白板，DevTools 也就跟着没了，
// 只有 Rust 那边的 web.log 能说明是哪一行炸的。日志极小，不心疼。
window.addEventListener('error', (e) => {
  try {
    mb.log(`[崩溃] ${e.message} @ ${(e.filename || '').split('/').pop()}:${e.lineno}:${e.colno}`)
  } catch (_) {}
})
window.addEventListener('unhandledrejection', (e) => {
  try {
    const r = e.reason
    mb.log(`[未处理拒绝] ${(r && (r.stack || r.message)) || r}`)
  } catch (_) {}
})

const STORE_KEY = 'mb.state.v1'

// 常见字体切换：state 里只存 key，CSS 栈由 fonts.js 按平台查表给出。
// 绝不把 CSS 栈当 HTML 属性 value —— 里面的双引号会把属性截断（踩过：
// "苹方" 的栈以 "PingFang SC" 开头，value 直接变空串，选中后永远回退默认）。
//
// 表本身挪到 fonts.js 了：桌面歌词浮层要用同一份，而且 Linux 上真实的可选字体
// 得由 Rust 现场枚举（内置表里全是 mac/Windows 的族名，Linux 上一个都不存在，
// 六个选项会统统回退默认字体 —— 表现就是「字体设置了不生效」）。
const MBF = window.MBFonts
const FONTS = MBF.FONTS
const DEFAULT_FONT = MBF.DEFAULT_KEY
function fontCss(key) {
  return MBF.cssOf(key)
}

// 皮肤预设：accent 主色 + 背景氛围两色（glow）+ 自带壁纸（bg），明暗走 base（dark/light/system）。
// 壁纸放在 renderer/assets/skins/，1400×900 JPEG，已裁掉生成水印。
// custom 也是皮肤之一：背景就是用户上传的图（state.skinImage），没图时退回纯氛围渐变。
// 主题色（state.accent）单独一档，为空表示沿用皮肤自带的 accent。
const SKINS = {
  crimson: { accent: '#e5484d', soft: 'rgba(229,72,77,0.16)', glow: ['rgba(150,32,48,0.30)', 'rgba(90,20,30,0.18)'], base: 'dark', bg: 'assets/skins/crimson.jpg' },
  indigo:  { accent: '#6b8cff', soft: 'rgba(107,140,255,0.16)', glow: ['rgba(52,74,158,0.30)', 'rgba(30,36,80,0.18)'], base: 'dark', bg: 'assets/skins/indigo.jpg' },
  teal:    { accent: '#22c1ad', soft: 'rgba(34,193,173,0.16)', glow: ['rgba(24,102,94,0.30)', 'rgba(16,52,50,0.18)'], base: 'dark', bg: 'assets/skins/teal.jpg' },
  dark:    { accent: '#e5484d', soft: 'rgba(229,72,77,0.14)', glow: ['rgba(40,40,46,0.35)', 'rgba(16,16,20,0.2)'], base: 'dark', bg: 'assets/skins/dark.jpg' },
  // 跟随系统：壁纸跟明暗走，深色用 slate 版、浅色用米白版，所以 bg 是个按 base 取值的表
  system:  { accent: '#e5484d', soft: 'rgba(229,72,77,0.14)', glow: null, base: 'system', bg: { dark: 'assets/skins/system-dark.jpg', light: 'assets/skins/system-light.jpg' } },
  // 自定义：bg 在 applySkin 里换成 state.skinImage，这里留空
  custom:  { accent: '#e5484d', soft: 'rgba(229,72,77,0.14)', glow: ['rgba(60,60,68,0.28)', 'rgba(20,20,24,0.18)'], base: 'dark', bg: '' },
}

// Linux 版不提供实时音谱 —— 这是功能层面的移除，不是默认关闭。
//
// 原因是硬伤：实时频谱只有一条路，用 createMediaElementSource 把 <audio> 接管进
// WebAudio 图。一旦接管，声音就不再走系统的默认输出，而是由 AudioContext 的渲染线程
// 定时供给。WebKitGTK + GStreamer 在 ARM 上这条路的缓冲很薄，音频线程一饿就整段丢样本，
// 听感就是「一卡一卡」；而丢掉的采样不会补回来，媒体元素的时钟（currentTime）却照常
// 往前走，于是歌词越跑越前，最后整段对不上。
//
// 完全不开音谱 = 不建 AudioContext、不接 analyser、不碰 WebAudio 任何一个节点，
// 播放全程交给原生管线。这条路上没有任何环节能拖住时钟。
// 平台结论由 Rust 给（见 platform_info 命令），这里只是初值。
// 早前用 navigator.userAgent 猜 Linux，实测在这台机器上判断失败 —— UA 里没有我们
// 期待的写法，于是 Linux 上照旧走 blob + WebAudio 那一套。能由宿主直接回答的事，
// 就别在前端猜。
const UA_IS_LINUX = /linux/i.test(navigator.userAgent) && !/android/i.test(navigator.userAgent)
let IS_LINUX = UA_IS_LINUX
let SPECTRUM_SUPPORTED = !UA_IS_LINUX

// 音频取源方式
//   blob   —— Rust 抓整首 → 前端分片拼 Uint8Array → Blob URL 交给 <audio>
//   direct —— 把 https 地址直接交给 <audio>，让 GStreamer 自己的 HTTP 源去流式取
//
// 当初选 blob 只有一个目的：跨域直链接进 WebAudio 会被判污染，AnalyserNode 拿不到数据。
// Linux 版已经把音谱整个拿掉，这个前提不存在了，blob 反而带来两个实打实的代价：
//   1) 必须等整首下完才能起播（8MB 的歌就是几十秒的「点了没反应」）；
//   2) 播放期间的数据要从 WebProcess 经 IPC 喂给 GStreamer，喂不上就 underrun —— 听感
//      就是「一卡一卡」，而元素时钟照走，丢掉的样本不补，于是「跳段」、歌词越跑越偏。
// 直连模式下这些环节一个都不存在：GStreamer 直接对源站做 HTTP range，缓冲几十 KB 就能出声。
let SOURCE_MODE_DEFAULT = UA_IS_LINUX ? 'direct' : 'blob'
// 留个后门方便对比两条路（排查时不用重新打包）：localStorage.setItem('mb.source','blob')
function sourceMode() {
  try {
    const v = localStorage.getItem('mb.source')
    if (v === 'direct' || v === 'blob') return v
  } catch (_) {}
  return SOURCE_MODE_DEFAULT
}

// 把 Rust 给的平台结论落到上面这几个开关上。必须在 load() / applySettingsUI()
// 之前调用，否则「Linux 压掉 spectrum」那一步会按错的平台跑。
function applyPlatform(p) {
  if (!p || !p.os) return
  IS_LINUX = p.os === 'linux'
  SPECTRUM_SUPPORTED = p.spectrum !== false
  SOURCE_MODE_DEFAULT = p.directSource ? 'direct' : 'blob'
  // 字体栈也是分平台的：UA 猜出来的初值可能不准，这里按宿主的结论再校正一次
  MBF.setOS(p.os)
  applyFonts()
}

// 起播探针：记下「src 赋值时刻」，等 currentTime 第一次真正往前走时把差值写进日志。
// 「点了半天不响」「一卡一卡」「跳段」这三类抱怨全靠这条时间线定位——
// 光看 playing 事件没用，它在缓冲完之前就触发了，那时 clock 还是死的。
let audioSrcAt = 0
function setAudioSrc(url, mode) {
  audioSrcAt = performance.now()
  audio.dataset.mode = mode || '?'
  audio._firstTick = false
  audio.src = url
}

const defaultState = {
  theme: 'dark', // 兼容旧数据；新逻辑以 skin 为准
  skin: 'crimson',
  skinImage: '', // dataURL（压缩后），只属于 custom 皮肤
  accent: '', // 主题色：#rrggbb；空 = 沿用皮肤自带的 accent
  uiFont: DEFAULT_FONT,
  overlayFont: DEFAULT_FONT,
  lyricSize: 15,
  quality: 320000,
  // 音谱默认关：实时频谱必须用 createMediaElementSource 接管 <audio>，
  // 在部分 Linux（WebKitGTK + GStreamer）环境里会跟播放管线互锁，
  // 表现为点播放后卡住甚至整窗白板。默认走原生播放管线，不碰 WebAudio。
  spectrum: false,
  specMigrated: false, // 一次性迁移标记，见 load()
  // barrageOn 只管开关，barrageCount 记「上次选了几条」。
  // 早前把 0 当成「关」写进 barrageCount，导致一按开关就把双条设置冲成单条
  barrageOn: true,
  barrageCount: 1,
  barrageSpeed: 90,
  volume: 1,
  mode: 'list',
  favorites: [],
  queue: [],
  queueIndex: -1,
  overlay: false,
  overlayAlign: 'left',
  // 0 = 跟随上面「字号」（×2）；用户单独拖过就存具体像素
  overlaySize: 0,
  // 桌面歌词高亮色：两色相同 = 纯色，不同 = 横贯整行的渐变
  overlayAccent: { from: '#ff2d55', to: '#ff8a3d' },
}

let state = load()
let audio = new Audio()
let audioBlobUrl = null // 当前曲目的本地 blob 地址（同源，WebAudio 才认）
let playWatchdog = null // 起播看门狗：超过 N 秒还没出声就重建管线重试
let playRetried = false // 本次起播是否已经重建过一次（只重试一次，免得无限转圈）
let lyricsRenderer = null
let barrage = null
let profile = null
let likedPlaylistId = null
let currentCommentTab = 'hot'
let currentComments = { hot: [], latest: [] }
// 评论分页状态：offset 记住每个分类拉到哪，ended 记住是否已经没有下一页
let commentSongId = null
let commentOffset = { hot: 0, latest: 0 }
let commentEnded = { hot: false, latest: false }
let commentLoading = false
let commentToken = 0
// 推荐歌单：分类 + 下拉分页状态。token 防竞态（切分类时旧请求回来会污染列表）
let discoverCats = []
let discoverCat = ''
let discoverList = []
let discoverOffset = 0
let discoverMore = false
let discoverLoading = false
let discoverToken = 0
let discoverIO = null
let discoverReady = false
const DISCOVER_LIMIT = 30
let playToken = 0
let rafProgress = 0
let seeking = false

function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY)
    if (!raw) return { ...defaultState }
    const s = { ...defaultState, ...JSON.parse(raw) }
    // 老版本把桌面歌词字号存成独立像素值（跟主字号毫无关系，看着像两个设置）。
    // 没有 overlaySizeSet 标记的一律作废，回到「跟随主字号」。
    if (!s.overlaySizeSet) s.overlaySize = 0
    // 弹幕开关从 barrageCount 里拆出来：老数据 barrageCount=0 表示「关」，
    // 那时候条数已经被冲掉了，只能回到默认的单条，但以后开关不再动条数
    if (typeof s.barrageOn !== 'boolean') {
      s.barrageOn = s.barrageCount > 0
      if (!(s.barrageCount > 0)) s.barrageCount = 1
    }
    if (!(s.barrageCount > 0)) s.barrageCount = 1
    // 迁移：旧版只有 theme（dark/light/system），没有 skin。
    // 老 theme=dark → 暗黑皮肤；light → 绯红浅色不存在，落到绯红；system → 跟随系统。
    if (!s.skin) {
      s.skin = s.theme === 'system' ? 'system' : s.theme === 'light' ? 'crimson' : 'dark'
    }
    if (s.skin === 'violet') s.skin = 'indigo' // 紫色皮肤已下线，就近落到靛蓝
    if (!SKINS[s.skin]) s.skin = 'crimson'
    if (typeof s.accent !== 'string') s.accent = ''
    // 「自定义背景图」升级成皮肤列表里的一项：以前是全局覆盖所有皮肤，
    // 现在挂在 custom 上。老数据迁移时把原皮肤的 accent 落成显式主题色，观感不变。
    if (s.skinImage && s.skin !== 'custom' && s.skin !== 'system') {
      s.accent = s.accent || (SKINS[s.skin] ? SKINS[s.skin].accent : '')
      s.skin = 'custom'
    }
    // 字体：现在存 key。旧版存过 css 栈（还被 HTML 截断过），按完整 css 反查一次 key；
    // 认不出来就回系统默认，不再把坏字符串带进新逻辑。
    // "sys:<族名>" 一律放行：读 state 的时候系统字体列表还没从 Rust 回来，
    // 按「不在列表里就回退」处理会把用户上次选中的系统字体每次启动都清掉。
    const toFontKey = (v) => {
      if (!v) return DEFAULT_FONT
      if (MBF.validKey(v)) return v
      const byCss = MBF.BUILTIN.find((f) => f.css === v || f.linux === v)
      return byCss ? byCss.key : DEFAULT_FONT
    }
    s.uiFont = toFontKey(s.uiFont)
    s.overlayFont = toFontKey(s.overlayFont)
    // 2.1.138 起音谱默认关闭。老配置里存着 true 的在这里一次性压成 false ——
    // 早期版本默认就是开，等于所有老用户都被默认带进了 WebAudio 接管媒体元素的路径，
    // 而卡死的正是这条路。之后用户在设置里手动打开会正常保存，不会被反复重置。
    if (!s.specMigrated) {
      s.spectrum = false
      s.specMigrated = true
    }
    // Linux 版根本没有音谱：老配置里存着 true 的也要压掉，
    // 否则设置项显示「开」、实际却不接图，看着像功能坏了
    if (!SPECTRUM_SUPPORTED) s.spectrum = false
    return s
  } catch {
    return { ...defaultState }
  }
}

function save() {
  try {
    localStorage.setItem(
      STORE_KEY,
      JSON.stringify({
        theme: state.theme,
        skin: state.skin,
        skinImage: state.skinImage,
        accent: state.accent,
        uiFont: state.uiFont,
        overlayFont: state.overlayFont,
        uiFontSans141: state.uiFontSans141,
        lyricSize: state.lyricSize,
        quality: state.quality,
        spectrum: state.spectrum,
        specMigrated: state.specMigrated,
        barrageOn: state.barrageOn,
        barrageCount: state.barrageCount,
        barrageSpeed: state.barrageSpeed,
        volume: state.volume,
        mode: state.mode,
        favorites: state.favorites,
        queue: state.queue,
        queueIndex: state.queueIndex,
        overlay: state.overlay,
        overlayAlign: state.overlayAlign,
        overlaySize: state.overlaySize,
        overlaySizeSet: state.overlaySize > 0,
        overlayAccent: state.overlayAccent,
      })
    )
  } catch {}
}

/* ---------- 通用 UI ---------- */

let toastTimer = 0
function toast(msg) {
  const el = $('#toast')
  el.textContent = msg
  el.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200)
}

// 应用内文本输入框，替代 window.prompt：
// Tauri 2 的 WKWebView 没实现 prompt 的 UIDelegate，调用会直接返回 null、不弹任何东西
// （之前「新建歌单」就是这么没反应的）。复用登录浮层的 modal 样式，返回 Promise<string|null>
function askText(title, defaultValue = '') {
  return new Promise((resolve) => {
    const old = document.querySelector('.ask-mask')
    if (old) old.remove()
    const root = document.createElement('div')
    root.className = 'modal-mask ask-mask open'
    root.innerHTML = `
      <div class="modal-card ask-card">
        <div class="modal-head">
          <h3>${escapeHTML(title)}</h3>
          <button class="icon-btn" data-close><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
        </div>
        <input class="modal-input" type="text" maxlength="40" autocomplete="off" spellcheck="false" />
        <div class="modal-actions">
          <button class="ghost-btn" data-cancel>取消</button>
          <button class="primary-btn" data-ok>创建</button>
        </div>
      </div>`
    document.body.appendChild(root)
    const input = root.querySelector('.modal-input')
    input.value = defaultValue
    let done = false
    const finish = (val) => {
      if (done) return
      done = true
      root.remove()
      resolve(val)
    }
    const submit = () => finish(input.value.trim() || null)
    root.querySelector('[data-close]').addEventListener('click', () => finish(null))
    root.querySelector('[data-cancel]').addEventListener('click', () => finish(null))
    root.querySelector('[data-ok]').addEventListener('click', submit)
    root.addEventListener('click', (e) => {
      if (e.target === root) finish(null) // 点遮罩空白处取消
    })
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submit()
      else if (e.key === 'Escape') finish(null)
    })
    input.focus()
    input.select()
  })
}

// 应用内二次确认，同样不用 window.confirm（WKWebView 里不弹）
function askConfirm(title, message, okText = '确定') {
  return new Promise((resolve) => {
    const old = document.querySelector('.ask-mask')
    if (old) old.remove()
    const root = document.createElement('div')
    root.className = 'modal-mask ask-mask open'
    root.innerHTML = `
      <div class="modal-card ask-card">
        <div class="modal-head"><h3>${escapeHTML(title)}</h3></div>
        <p class="ask-msg">${escapeHTML(message)}</p>
        <div class="modal-actions">
          <button class="ghost-btn" data-cancel>取消</button>
          <button class="primary-btn danger" data-ok>${escapeHTML(okText)}</button>
        </div>
      </div>`
    document.body.appendChild(root)
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      root.remove()
      resolve(v)
    }
    root.querySelector('[data-cancel]').addEventListener('click', () => finish(false))
    root.querySelector('[data-ok]').addEventListener('click', () => finish(true))
    root.addEventListener('click', (e) => {
      if (e.target === root) finish(false)
    })
    root.querySelector('[data-ok]').focus()
  })
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

// 封面/头像统一入口：补 https、合并 param、幂等（重复调用不会叠加 ?param）
function imgUrl(url, size) {
  if (!url) return ''
  let u = String(url).replace(/^http:/, 'https:')
  u = u.replace(/([?&])param=[^&]*&?/, '$1').replace(/[?&]$/, '')
  const sep = u.includes('?') ? '&' : '?'
  return `${u}${sep}param=${size || '200y200'}`
}

function cover(url, size) {
  const u = imgUrl(url, size || '200y200')
  // 没封面时返回空串（清掉内联 background-image），让 CSS 里的 --cover-ph
  // 音乐占位图标露出来；返回 'none' 会把这层兜底也盖掉，只剩一块纯色
  return u ? `url("${u}")` : ''
}

function escapeHTML(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

// 加载态统一成「转圈 + 文字」：静止的「加载中…」看不出还在不在动，
// 网络卡住时跟死掉没区别（.spin 在 styles.css 里转）
const SPIN_ICON = '<svg class="loading-spin" viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 0 9 9"/></svg>'
function loadingHTML(text = '加载中…') {
  return `<span class="loading">${SPIN_ICON}${text}</span>`
}

// 下拉加载公共组件：滚动到底补下一页时，三个续页哨兵（曲目 / 推荐歌单 / 评论）
// 的「加载中」态统一用它 —— 转圈图标 + 文案，整行 flex 居中。
// 复用同一个 .load-more 样式类，视觉与居中规则只在一处维护；
// 文案可传，默认「加载中…」。空闲/到底文案不走这里，调用方自己写。
function loadMoreHTML(text = '加载中…') {
  return `<div class="load-more">${SPIN_ICON}<span>${text}</span></div>`
}

// 曲目加载态：封面上压暗罩 + 转圈。整个音频要等 Rust 抓完整首才算就绪，
// 这段时间 UI 上原本只有「转唱片」（跟正在播放一个样），看不出到底在不在加载
let trackLoading = false
function setTrackLoading(on) {
  trackLoading = !!on
  const c = $('#npCover')
  if (c) c.classList.toggle('is-loading', trackLoading)
  renderPlayIcon()
}

// 播放键图标的唯一出口。加载中也要显示「暂停」：歌已经在队列里、正在等音频就绪，
// 这时候给个三角看着像没点动。之前是各处手改 innerHTML，但 stopAudio() 触发的
// pause 事件是异步的，会在加载开始后才跑到，把图标又改回三角
const ICON_PLAY = '<path d="M8 5l11 7-11 7z"/>'
const ICON_PAUSE = '<path d="M9 4.5v15M15 4.5v15"/>'
function renderPlayIcon() {
  const icon = $('#playIcon')
  if (!icon) return
  icon.innerHTML = trackLoading || !audio.paused ? ICON_PAUSE : ICON_PLAY
}

/* ---------- 桌面歌词样式 ---------- */

// 桌面歌词字号：没单独设过就跟着主面板字号走（默认 ×2，远看才够大），
// 单独拖过就用那个值 —— 这样两处字号天然一致，不会一个 15 一个 30 看着像两个设置。
function overlayFontSize() {
  if (state.overlaySize > 0) return state.overlaySize
  return Math.round(state.lyricSize * 2)
}

// 高亮色统一成 {from, to}：两色相同 = 纯色，不同 = 渐变。
// 兼容早期存成字符串的旧状态，别让 localStorage 里的历史值把设置面板搞崩。
function overlayAccent() {
  const a = state.overlayAccent
  if (typeof a === 'string') return { from: a, to: a }
  if (!a || !a.from) return { from: '#ff2d55', to: '#ff8a3d' }
  return { from: a.from, to: a.to || a.from }
}

function setOverlayAccent(from, to) {
  state.overlayAccent = { from, to: to || from }
  save()
  applySettingsUI()
}

function setOverlayFont(key) {
  if (!MBF.validKey(key)) return
  state.overlayFont = key
  save()
  applySettingsUI()
}

/* ---------- 皮肤 / 主题 ---------- */

// 明暗：皮肤 base=system 时跟系统，其余按预设；theme 旧字段同步一份供兼容读取。
function resolvedBase() {
  const sk = SKINS[state.skin] || SKINS.crimson
  if (sk.base === 'system') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
  }
  return sk.base
}

// #rrggbb → rgba()，主题色要拿去做 soft/accent 底色
function hexToRgba(hex, a) {
  let h = String(hex || '').replace('#', '')
  if (h.length === 3) h = h.split('').map((c) => c + c).join('')
  if (!/^[0-9a-f]{6}$/i.test(h)) return `rgba(229,72,77,${a})`
  const n = parseInt(h, 16)
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`
}

// 当前生效的主题色：显式选过就用它，否则跟皮肤
function effectiveAccent() {
  const sk = SKINS[state.skin] || SKINS.crimson
  return (state.accent || sk.accent || '#e5484d').toLowerCase()
}

function applySkin() {
  const sk = SKINS[state.skin] || SKINS.crimson
  const base = resolvedBase()
  document.body.classList.toggle('theme-dark', base === 'dark')
  document.body.classList.toggle('theme-light', base === 'light')
  state.theme = base
  // 强调色 + 背景氛围色写进根变量，全应用跟随
  const root = document.documentElement.style
  const accent = effectiveAccent()
  root.setProperty('--accent', accent)
  root.setProperty('--accent-soft', hexToRgba(accent, 0.16))
  if (sk.glow) {
    root.setProperty('--skin-glow-1', sk.glow[0])
    root.setProperty('--skin-glow-2', sk.glow[1])
  } else {
    root.removeProperty('--skin-glow-1')
    root.removeProperty('--skin-glow-2')
  }
  // 背景图：皮肤自带壁纸；custom 就是用户上传的那张（没图只剩氛围渐变）；
  // 「跟随系统」有自定义图时也用它 —— 用户传过图就是想要那张，明暗只决定其它配色。
  // 共用 .skin-bg.has-image 一条渲染路径，罩色深浅靠 is-custom 区分。
  const userImg = state.skinImage || ''
  const usesUserImg = !!userImg && (state.skin === 'custom' || state.skin === 'system')
  const isCustom = usesUserImg
  const defBg = usesUserImg
    ? userImg
    : (sk.bg && typeof sk.bg === 'object' ? sk.bg[base] : sk.bg)
  const bgImg = defBg || ''
  const bg = $('#skinBg')
  if (bg) {
    if (bgImg) {
      bg.style.setProperty('--skin-img', `url("${bgImg}")`)
      bg.classList.add('has-image')
    } else {
      bg.style.removeProperty('--skin-img')
      bg.classList.remove('has-image')
    }
    bg.classList.toggle('is-custom', isCustom)
  }
  document.body.classList.toggle('has-skin-img', !!bgImg)
  // 只有用户自己的照片才把标题栏/播放条的毛玻璃拿掉（图不可控，得让它铺满）；
  // 自带壁纸是设计过的暗调图，保留毛玻璃更好看
  document.body.classList.toggle('has-custom-img', isCustom)
  $$('#skinGrid button').forEach((b) => b.classList.toggle('active', b.dataset.skin === state.skin))
  syncCustomCard()
}

// 「自定义」卡片：有图就是缩略图，没图是虚线感空框 + 提示双击上传
function syncCustomCard() {
  const card = $('#skinCustomCard')
  if (!card) return
  const has = !!state.skinImage
  if (has) card.style.setProperty('--sk-img', `url("${state.skinImage}")`)
  else card.style.removeProperty('--sk-img')
  card.classList.toggle('skin-empty', !has)
  const txt = card.querySelector('.skin-txt')
  // 加号走描边图标（全角「＋」是实心笔画，跟其余图标不是一套）
  if (txt) {
    txt.innerHTML = has
      ? '自定义'
      : '<svg class="plus" viewBox="0 0 24 24"><path d="M12 5.5v13M5.5 12h13"/></svg>自定义'
  }
  const clr = $('#skinCustomClear')
  if (clr) clr.style.display = has ? '' : 'none'

  // 「跟随系统」用同一张图时，缩略图也跟着换（没图就交回 CSS 按明暗取自带壁纸）
  const sysCard = $('.skin-card[data-skin="system"]')
  if (sysCard) {
    if (has) sysCard.style.setProperty('--sk-img', `url("${state.skinImage}")`)
    else sysCard.style.removeProperty('--sk-img')
  }
}

// 主题色色板的选中态：预设里没匹配上就把彩虹块点亮成当前色
function syncAccentUI() {
  const cur = effectiveAccent()
  const presets = $$('#accentPresets button[data-accent]')
  let matched = false
  presets.forEach((b) => {
    const on = b.dataset.accent.toLowerCase() === cur
    b.classList.toggle('active', on)
    if (on) matched = true
  })
  const pick = $('#accentPick')
  if (pick) {
    pick.classList.toggle('active', !matched)
    pick.classList.toggle('picked', !matched)
    pick.style.setProperty('--c1', cur)
    pick.style.setProperty('--c2', cur)
  }
}

// 字体：--ui-font 作用于整个主界面（body 通过 var 读取），浮层字体走 overlay payload。
function applyFonts() {
  document.documentElement.style.setProperty('--ui-font', fontCss(state.uiFont))
}

function applyTheme() {
  applySkin()
  applyFonts()
  $$('#alignSelect button').forEach((b) => b.classList.toggle('active', b.dataset.align === state.overlayAlign))
  document.documentElement.style.setProperty('--lyric-size', state.lyricSize + 'px')
  if (barrage) setTimeout(() => barrage.resize(), 30)
}

function applySettingsUI() {
  $('#fontSize').value = state.lyricSize
  $('#fontSizeVal').textContent = state.lyricSize
  markFontSelect($('#uiFontSelect'), state.uiFont || DEFAULT_FONT)
  markFontSelect($('#overlayFontSelect'), state.overlayFont || DEFAULT_FONT)
  const accent = overlayAccent()
  $('#overlaySize').value = overlayFontSize()
  $('#overlaySizeVal').textContent = overlayFontSize()
  $('#accentFrom').value = accent.from
  $('#accentTo').value = accent.to
  $$('#accentSwatches button').forEach((b) =>
    b.classList.toggle('active', b.dataset.from === accent.from && b.dataset.to === accent.to)
  )
  $$('#spectrumSelect button').forEach((b) =>
    b.classList.toggle('active', (b.dataset.spectrum === 'on') === Boolean(state.spectrum))
  )
  // 音谱和弹幕条都靠 class 收放：display:none 没法做过渡，
  // 而且弹幕条要真的把高度让出来，下面的封面 / 歌词才会跟着伸缩
  $('#spectrumWrap').classList.toggle('is-off', !state.spectrum)
  $('#barrageWrap').classList.toggle('is-off', !state.barrageOn)
  $('#barrageSpeed').value = state.barrageSpeed
  $('#barrageSpeedVal').textContent = state.barrageSpeed
  $$('#qualitySelect button').forEach((b) => b.classList.toggle('active', +b.dataset.br === state.quality))
  $$('#barrageCount button').forEach((b) =>
    b.classList.toggle('active', +b.dataset.count === (state.barrageOn ? state.barrageCount : 0))
  )
  $$('#alignSelect button').forEach((b) =>
    b.classList.toggle('active', b.dataset.align === state.overlayAlign)
  )
  const lyr = $('#lyricsLines')
  if (lyr) lyr.dataset.align = state.overlayAlign
  $('#volume').value = state.volume
  audio.volume = state.volume
  $('#barrageToggle').textContent = state.barrageOn ? '弹幕 开' : '弹幕 关'
  $('#spectrumToggle').textContent = state.spectrum ? '音谱 开' : '音谱 关'
  syncAccentUI()
  updateModeLabel()
}

// 音谱开关：设置抽屉里的「音谱」和歌词面板左上角那颗共用一套逻辑。
// 面板收起 / 音谱关着时 canvas 的 clientWidth 是 0，重新打开必须再量一次，
// 否则宽高属性还是 0，drawSpectrum 会一直空转着 return。
//
// 关 → 开：现场把当前元素接进 WebAudio 图。setSpectrum 一定跑在点击回调里，
// 属于同步手势，正好是建 / 唤醒 AudioContext 唯一可靠的时机。
// 开 → 关：媒体元素一旦被 MediaElementAudioSourceNode 接管，disconnect 也不会把声音
// 还给默认输出（规范行为），只能换一个新元素用同一个 blob 续播，否则会一直静音。
// Linux 版把音谱入口整个摘掉：设置里的「音谱」行、歌词面板那颗切换按钮、
// 以及底部画布。留一个点不动的开关比没有开关更让人困惑。
function hideSpectrumUI() {
  if (SPECTRUM_SUPPORTED) return
  const wrap = $('#spectrumWrap')
  if (wrap) wrap.style.display = 'none'
  const btn = $('#spectrumToggle')
  if (btn) btn.style.display = 'none'
  const seg = $('#spectrumSelect')
  const row = seg && seg.closest('label.row')
  if (row) row.style.display = 'none'
}

function setSpectrum(on) {
  if (!SPECTRUM_SUPPORTED) {
    if (on) toast('Linux 版已移除实时音谱，播放走原生音频管线')
    return
  }
  if (on && audioDeviceDead) {
    toast('系统没有可用的音频输出设备，无法开启实时音谱')
    return
  }
  state.spectrum = !!on
  save()
  applySettingsUI()
  if (state.spectrum) {
    requestAnimationFrame(() => resizeSpectrum())
    // 先等上下文真的跑起来，再接管媒体元素。顺序反了就是白板的成因：
    // 拿一个 suspended 的上下文去接 <audio>，管线会等一个永远不会来的音频时钟。
    ensureAudioContext().then((ok) => {
      if (!ok || !state.spectrum || audioDeviceDead) return
      if (!audioBlobUrl) return
      attachAnalyser()
    })
    return
  }
  // 关掉音谱：只要真的碰过 WebAudio 就得收拾。
  // 注意判断 audioSrcNode 而不只是 analyser —— 万一当时 source 建成了、analyser 没建成，
  // 元素同样已被接管，光看 analyser 会漏掉这种情况。
  if (!analyser && !audioSrcNode) return
  const wasPlaying = !audio.paused
  const at = audio.currentTime || 0
  detachGraph()
  if (!audioBlobUrl) return
  const url = audioBlobUrl
  const el = new Audio()
  el.volume = state.volume
  bindAudio(el)
  try {
    audio.pause()
  } catch (_) {}
  audio = el
  el.src = url
  if (at > 0 && isFinite(at)) {
    // 媒体还没解析出来时设 currentTime 会被忽略，等元数据到了再定位
    el.addEventListener(
      'loadedmetadata',
      () => {
        try {
          el.currentTime = at
        } catch (_) {}
      },
      { once: true }
    )
  }
  if (wasPlaying) el.play().catch(() => {})
}

// 播放模式用线性图标，状态靠图标形状和 title 区分，不再往播放条里塞文字
const MODE_ICONS = {
  list: {
    title: '播放模式：列表循环',
    // 三条横线，第三条只到一半，右侧接一个实心三角（mage:playlist 的造型）。
    // 三角用 fill 填充并让 stroke 同色带一点描边，靠 linejoin:round 拿到圆角，
    // 缩到 18px 时比纯描边三角形清楚得多
    svg: '<g stroke-width="1.9"><path d="M3.4 6.6h17.2M3.4 12h17.2M3.4 17.4h7.2"/></g><path d="M15.3 15.4 21.8 19l-6.5 3.6z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>',
  },
  single: {
    title: '播放模式：单曲循环',
    svg: '<path d="M3 12a9 9 0 0 1 9-9 9 9 0 0 1 8 5"/><path d="M20 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9 9 0 0 1-8-5"/><path d="M4 21v-5h5"/><text x="12" y="15.5" font-size="8" text-anchor="middle" fill="currentColor" stroke="none">1</text>',
  },
  shuffle: {
    title: '播放模式：随机播放',
    svg: '<path d="M3 6h3c6 0 6 12 12 12h3"/><path d="M18 15l3 3-3 3"/><path d="M3 18h3c2.2 0 3.4-1.2 4.3-3"/><path d="M14 9c1-2.2 2.2-3 4-3h3"/><path d="M18 3l3 3-3 3"/>',
  },
}

function updateModeLabel() {
  const btn = $('#modeBtn')
  if (!btn) return
  const m = MODE_ICONS[state.mode] || MODE_ICONS.list
  btn.innerHTML = '<svg viewBox="0 0 24 24">' + m.svg + '</svg>'
  btn.title = m.title
}

/* ---------- 桌面歌词浮层 ---------- */

let overlayTimer = 0

// 双语歌词会把翻译拼进 text（"原文\n译文"）。浮层只占一行，只取原文，
// 不然桌面歌词会一条歌词两行、两行变四行。
function oneLine(s) {
  return String(s == null ? '' : s).split('\n')[0].trim()
}

// 旁白 / 制作信息行：作词 : 张三、编曲 : 李四、出品：网易云上……这些没人唱，
// 却是带时间戳的歌词行，不过滤就会在开头几句里念制作名单。
const CREDIT_ROLES = new Set([
  '作词', '作曲', '编曲', '词', '曲', '词曲', '制作', '制作人', '出品', '出品人', '出品公司',
  '监制', '监制人', '混音', '混音师', '母带', '录音', '录音师', '录音室', '录音棚', '混音室',
  '混音棚', '母带室', '母带棚', '吉他', '贝斯', '鼓', '键盘', '钢琴', '和声', '和音', '合声',
  '和声编写', '弦乐', '弦乐编写', '配器', '配唱', '人声', '人声编辑', '统筹', '企划', '企画',
  '封面', '文案', '发行', '发行公司', '版权', '版权公司', '宣发', '推广', '经纪', '原唱',
  '演唱', '演唱者', '改编', '旁白', '口白', '念白', '配音', '制作助理', '词作者', '曲作者',
  '特别鸣谢', '导演', '艺术指导', '视觉', 'op', 'sp', 'os', 'vo',
  'producer', 'composer', 'lyricist', 'arranger', 'mixing', 'mastering', 'guitar', 'bass',
  'drums', 'piano', 'vocals', 'writtenby', 'musicby', 'lyricsby', 'producedby', 'recordedby',
  'mixedby', 'masteredby',
])

function isNarration(text) {
  const s = oneLine(text)
  if (!s) return true
  // 纯标注行：括号里只有舞台提示词，如（旁白）（间奏）【前奏】
  if (/^[（(【[]\s*(旁白|独白|念白|口白|间奏|前奏|尾奏|伴奏|音乐|和声|合唱|副歌|主歌|重复)\s*[）)】\]]$/.test(s))
    return true
  const m = /^([^:：]{1,16})[:：]/.exec(s)
  if (!m) return false
  // "混音/母带 : X"、"作词·作曲：Y" 这种合并写法要拆开逐个比对
  const roles = m[1]
    .split(/[/、·,，&+]/)
    .map((x) => x.replace(/\s+/g, '').toLowerCase())
    .filter(Boolean)
  return roles.length > 0 && roles.every((r) => CREDIT_ROLES.has(r))
}

// 浮层用的歌词表（已过滤旁白），按数组身份缓存，避免每 200ms 重算
const overlayList = { src: null, sig: '', list: [] }

function overlayLyrics() {
  const all = (lyricsRenderer && lyricsRenderer.data) || []
  const sig = all.length + '|' + (all[0] ? all[0].time : '') + '|' + (all[all.length - 1] ? all[all.length - 1].time : '')
  if (overlayList.src !== all || overlayList.sig !== sig) {
    overlayList.src = all
    overlayList.sig = sig
    overlayList.list = all.filter((l) => !isNarration(l.text))
  }
  return overlayList.list
}

function updateOverlayUI() {
  $$('#overlaySelect button').forEach((b) =>
    b.classList.toggle('active', (b.dataset.overlay === 'on') === Boolean(state.overlay))
  )
  const btn = $('#lyricsBtn')
  if (btn) {
    btn.classList.toggle('on', Boolean(state.overlay))
    btn.title = state.overlay ? '关闭桌面歌词' : '开启桌面歌词'
  }
}

function stopOverlaySync() {
  if (overlayTimer) clearInterval(overlayTimer)
  overlayTimer = 0
}

function startOverlaySync() {
  stopOverlaySync()
  overlayTimer = setInterval(() => {
    if (!state.overlay || !lyricsRenderer) return
    const cur = state.queue[state.queueIndex]
    const list = overlayLyrics() // 已过滤旁白/制作信息
    const t = audio.currentTime || 0
    if (!list.length) {
      mb.overlaySend({
        type: 'idle',
        text: oneLine(cur ? cur.name + ' — ' + cur.artist : 'MusicBox 桌面歌词'),
        size: overlayFontSize(),
        font: fontCss(state.overlayFont),
        playing: !audio.paused,
        loading: trackLoading,
        fav: cur ? isFav(cur) : false,
      })
      return
    }
    // 两句一组：0-1、2-3… 上行先唱、下行再唱，两句都唱完才整块换下一组。
    // 用播放时间自己算「现在该哪一组」，不依赖 lyricsRenderer.current。
    let c = -1
    for (let i = 0; i < list.length; i++) {
      if (t >= list[i].time - 0.02) c = i
    }
    const from = c <= 0 ? 0 : c - (c % 2)
    const lines = []
    for (let k = 0; k < 2; k++) {
      const l = list[from + k]
      if (!l) break
      const nx = list[from + k + 1]
      const gap = nx ? nx.time - l.time : 0
      // 时长必须裁到下一句开始：yrc 的逐字时间有时会越过下一句，
      // 不裁的话高亮还没走完就被换行（"上面那行没唱完就被顶掉"）
      let dur = l.dur && l.dur > 0 ? l.dur : gap > 0 ? gap : 4
      if (gap > 0.2) dur = Math.min(dur, gap)
      // 最后一个词的结束时间同样裁到下一句开始，保证高亮 100% 正好卡在换行点
      let words = l.words || null
      if (words && gap > 0.2) {
        const end = l.time + dur
        words = words.map((w) =>
          w.t + w.d > end ? { t: w.t, d: Math.max(0.15, end - w.t), text: w.text } : w
        )
      }
      lines.push({ text: oneLine(l.text), words, start: l.time, dur })
    }
    mb.overlaySend({
      type: 'lines',
      lines,
      time: t,
      playing: !audio.paused,
      loading: trackLoading,
      fav: cur ? isFav(cur) : false,
      size: overlayFontSize(),
      font: fontCss(state.overlayFont),
      accent: overlayAccent(),
    })
  }, 200)
}

async function setOverlay(on) {
  const r = await mb.overlayToggle(Boolean(on))
  if (!r.ok) {
    state.overlay = false
    save()
    updateOverlayUI()
    toast('桌面歌词不可用：' + r.error)
    return false
  }
  state.overlay = Boolean(r.data)
  save()
  updateOverlayUI()
  if (state.overlay) startOverlaySync()
  else stopOverlaySync()
  return state.overlay
}

/* ---------- 底部歌词面板 ---------- */

function lyricsOpen() {
  const sheet = $('#lyricsSheet')
  return Boolean(sheet && sheet.classList.contains('open'))
}

let lyricsHideTimer = 0

function setLyricsOpen(open) {
  const sheet = $('#lyricsSheet')
  if (!sheet) return
  // 两个底部抽屉互斥：开歌词就收起播放列表（并且歌词层级更高，不会互相压着）
  if (open) setQueueOpen(false)
  const panel = sheet.querySelector('.lyrics-panel')
  clearTimeout(lyricsHideTimer)
  if (open) {
    // 先以收起态渲染一帧，再加 .open，transition 才会真正播出来
    sheet.style.display = 'block'
    void panel.offsetHeight
    requestAnimationFrame(() => sheet.classList.add('open'))
  } else {
    sheet.classList.remove('open')
    // 等滑下去再 display:none，否则收起没有动画
    lyricsHideTimer = setTimeout(() => {
      sheet.style.display = 'none'
    }, 300)
  }
  sheet.setAttribute('aria-hidden', open ? 'false' : 'true')
  if (!open) return
  // 面板是空的但队列里有歌：直接把歌词铺出来，别让人看到空白
  const cur = state.queue[state.queueIndex]
  if (cur && lyricsRenderer && !lyricsRenderer.data.length) previewLyrics(cur)
  // 面板平时是 display:none，里面的尺寸全是 0，打开后要重新量一次
  requestAnimationFrame(() => {
    try {
      if (lyricsRenderer) lyricsRenderer.scrollTo(lyricsRenderer.current)
      if (barrage) barrage.resize()
      resizeSpectrum()
    } catch {}
  })
  setTimeout(() => {
    try {
      if (lyricsRenderer) lyricsRenderer.scrollTo(lyricsRenderer.current)
      if (barrage) barrage.resize()
      resizeSpectrum()
    } catch {}
  }, 320)
}

/* ---------- 视图切换 ---------- */

function switchView(name) {
  // 歌词已经不是侧栏视图了，改成底部面板
  if (name === 'lyrics') return setLyricsOpen(true)
  if (name !== 'search' && currentCollection) {
    collectionSeq++
    currentCollection = null
    renderCollectionActions()
    const oldBack = $('#backBtn')
    if (oldBack) oldBack.remove()
  }
  $$('.rail-item').forEach((b) => b.classList.toggle('active', b.dataset.view === name))
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name))
  if (name === 'lyrics') {
    // scrollTo 可能因为歌词还没渲染而抛错，不能让它挡住后面的 canvas 重排
    try {
      if (lyricsRenderer) lyricsRenderer.scrollTo(lyricsRenderer.current)
    } catch {}
    if (barrage) barrage.resize()
  }
  if (name === 'comments') {
    // 换歌后回到评论页：数据还是上一首的，重新拉第一页
    const cur = state.queue[state.queueIndex]
    if (cur && commentSongId !== cur.id) loadComments(cur.id)
    else renderComments()
  }
  if (name === 'playlists') loadMyPlaylists()
  if (name === 'discover') loadDiscover()
  if (name === 'hot-albums') loadHotAlbums(true)
  if (name === 'favorites') renderFavorites()
  // 切走时收掉搜索框下的歌单提示
  if (name !== 'search') hideSuggest()
  // 搜索页没有关键词时只显示热搜，不能留着上一次的歌曲列表
  if (name === 'search' && !currentCollection && !$('#searchInput').value.trim()) resetSearchEmpty()
}

// 搜索页大标题：没有关键词的空态下连「搜索」两个字都不显示，
// 免得和顶部搜索框重复；有关键词 / 进了歌单详情才出现
function setSearchTitle(text) {
  const el = $('#searchTitle')
  if (!el) return
  el.textContent = text || ''
  el.style.display = text ? '' : 'none'
  // 标题为空时整行头部一起收掉：这行即使没内容也带着 14px 下边距，
  // 留着会让 banner 顶部比左右各多出一截空白
  const head = el.closest('.view-head')
  if (head) head.style.display = text ? '' : 'none'
}

function resetSearchEmpty() {
  // 没有关键词：属于空态，分类 tabs 和说明都不该出现，只留热搜
  lastSearchKeyword = ''
  lastSearchFailed = false
  $('#searchTabs').style.display = 'none'
  $('#searchList').innerHTML = ''
  setSearchTitle('')
  $('#searchHint').textContent = ''
  showHot(true)
}

// 当前打开的歌单/榜单（右上角两个按钮要按它渲染，切歌单时要能重置）
let currentCollection = null
let collectionFrom = 'charts'
// 从搜索结果进歌单详情时，把搜索页现场（列表节点/标题/tabs）摘下来保存，
// 返回时原样放回去。存真实节点而不是 innerHTML，行项的点击/双击事件才不会丢。
let searchSnapshot = null

function captureSearchPage() {
  const list = $('#searchList')
  const frag = document.createDocumentFragment()
  while (list.firstChild) frag.appendChild(list.firstChild)
  return {
    title: $('#searchTitle').textContent,
    hintHTML: $('#searchHint').innerHTML,
    tabsDisplay: $('#searchTabs').style.display,
    activeKind: searchKind,
    hotHidden: $('#hotWords').classList.contains('hidden'),
    keyword: $('#searchInput').value,
    frag,
  }
}

function restoreSearchPage(s) {
  if (!s) return
  setSearchTitle(s.title || '')
  $('#searchHint').innerHTML = s.hintHTML
  $('#searchTabs').style.display = s.tabsDisplay
  searchKind = s.activeKind
  lastSearchKeyword = (s.keyword || '').trim()
  lastSearchKind = s.activeKind
  $$('#searchTabs button').forEach((b) => b.classList.toggle('active', +b.dataset.kind === searchKind))
  $('#hotWords').classList.toggle('hidden', s.hotHidden)
  const hero = $('#searchHero')
  if (hero) hero.classList.toggle('hidden', s.hotHidden || !heroHasContent())
  $('#searchInput').value = s.keyword
  const list = $('#searchList')
  list.innerHTML = ''
  list.appendChild(s.frag)
}
// 每次打开歌单递增：在飞的接口回来时用它判断结果是否还属于当前详情页，
// 防止「点 A 立刻点 B」或「点进去马上返回」后旧数据覆盖新页面
let collectionSeq = 0

// 打开歌单详情：点击卡片时**不碰接口**，只用手上已有的卡片信息
// （id / 名称 / 封面 / 标称首数）立刻把详情页铺出来，先给用户一个
// 能返回、能看见标题与转圈的页面；接口请求延后到详情页首帧画完再发。
function openCollection(info, from, opts = {}) {
  const seq = ++collectionSeq
  collectionFrom = from || 'charts'
  // 从搜索结果点进来的，先存一份搜索页现场，供「返回」还原
  if (collectionFrom === 'search' && !currentCollection && $('#view-search').classList.contains('active')) {
    searchSnapshot = captureSearchPage()
  } else if (collectionFrom !== 'search') {
    searchSnapshot = null
  }
  currentCollection = { info: { ...info }, tracks: [], loading: true, seq }
  switchView('search')
  $('#searchTabs').style.display = 'none'
  showHot(false)
  $$('.rail-item').forEach((b) => b.classList.toggle('active', b.dataset.view === collectionFrom))
  setSearchTitle(info.name || '歌单')
  $('#searchHint').textContent = '正在加载歌曲…'
  $('#searchList').innerHTML = `<div class="empty">${loadingHTML(opts.album ? '专辑加载中…' : '歌单加载中…')}</div>`
  renderCollectionActions() // tracks 为空 →「播放全部」先禁用
  ensureCollectionBack()
  // 延后一拍：先让浏览器把详情页（标题 + 转圈）绘制出来，再发起请求，
  // 避免接口调用挤掉首帧，也符合「进到详情页再调接口」
  const id = info.id
  setTimeout(() => loadCollectionTracks(id, seq, opts), 0)
}

// 返回按钮只建一次，点它时顺手作废所有在飞的请求
function ensureCollectionBack() {
  const head = $('#view-search .view-head')
  let back = $('#backBtn')
  if (back) return
  back = document.createElement('button')
  back.id = 'backBtn'
  back.className = 'ghost-btn'
  back.textContent = '← 返回'
  back.onclick = () => {
    back.remove()
    collectionSeq++
    currentCollection = null
    renderCollectionActions()
    switchView(collectionFrom)
    // 从搜索结果进来的，把当时的列表和标题原样放回去；
    // 其它来源（榜单/我的歌单）没有快照，switchView 会正常切回对应视图
    if (collectionFrom === 'search' && searchSnapshot) {
      restoreSearchPage(searchSnapshot)
      searchSnapshot = null
    }
  }
  head.insertBefore(back, head.firstChild)
}

// 真正的接口调用，发生在详情页里。数据回来后要再校验一次 seq：
// 期间用户可能已经点了别的歌单、返回了列表，或切到了别的导航。
async function loadCollectionTracks(id, seq, opts = {}) {
  if (seq !== collectionSeq || !currentCollection || currentCollection.seq !== seq) return
  const box = $('#searchList')
  const loadingLabel = opts.album ? '专辑加载中…' : '歌单加载中…'
  box.innerHTML = `<div class="empty">${loadingHTML(loadingLabel)}</div>`
  $('#searchHint').textContent = '正在加载歌曲…'
  let d
  try {
    d = await (opts.album ? mb.album(id) : mb.playlist(id))
  } catch (e) {
    d = { ok: false, error: String((e && e.message) || e) }
  }
  // 请求在飞时页面可能已经换掉，旧结果一律丢弃
  if (seq !== collectionSeq || !currentCollection || currentCollection.seq !== seq) return
  if (!d.ok || !d.data) {
    box.innerHTML = `<div class="empty">
      <span>加载失败：${escapeHTML(d.error || '请稍后再试')}</span>
      <button class="ghost-btn tiny" id="colRetry">重试</button>
    </div>`
    const retry = $('#colRetry')
    if (retry) retry.onclick = () => loadCollectionTracks(id, seq, opts)
    $('#searchHint').textContent = ''
    return
  }
  const tracks = Array.isArray(d.data.tracks) ? d.data.tracks : []
  // 接口给的 info 更权威（count / 收藏态），但保留卡片上的封面等字段兜底
  const info = { ...currentCollection.info, ...(d.data.info || {}) }
  currentCollection = { info, tracks, loading: false, seq }
  // 大歌单可能有个别版权/灰色歌曲取不到详情，标题显示歌单标称总数
  const total = Number(info.count) || tracks.length
  // 只留数量：后面那句操作提示太长，窄窗口下会折行把标题挤歪
  $('#searchHint').textContent = `共 ${total} 首`
  renderTrackList(box, tracks) // 分块渲染，上千首也不会一次钉住主线程
  renderCollectionActions()
  if (opts.autoPlay && tracks.length) playFrom(tracks, 0)
}

/* ---------- 每日推荐 ---------- */
// 「每日推荐」不是真歌单（没有 id），但它和歌单详情共用同一个页面：
// 同一套标题 / 返回 / 播放全部，只是歌曲来源换成 /api/v3/discovery/recommend/songs
function openDailyCollection() {
  const seq = ++collectionSeq
  collectionFrom = 'search'
  if (!currentCollection && $('#view-search').classList.contains('active')) {
    searchSnapshot = captureSearchPage()
  }
  const now = new Date()
  currentCollection = {
    info: { id: null, name: '每日推荐', kind: 'daily', date: `${now.getMonth() + 1}月${now.getDate()}日` },
    tracks: [],
    loading: true,
    seq,
  }
  switchView('search')
  $('#searchTabs').style.display = 'none'
  showHot(false)
  $$('.rail-item').forEach((b) => b.classList.toggle('active', b.dataset.view === 'search'))
  setSearchTitle('每日推荐')
  $('#searchHint').textContent = '正在加载歌曲…'
  $('#searchList').innerHTML = `<div class="empty">${loadingHTML('每日推荐加载中…')}</div>`
  renderCollectionActions()
  ensureCollectionBack()
  setTimeout(() => loadDailyTracks(seq), 0)
}

async function loadDailyTracks(seq) {
  if (seq !== collectionSeq || !currentCollection || currentCollection.seq !== seq) return
  const box = $('#searchList')
  box.innerHTML = `<div class="empty">${loadingHTML('每日推荐加载中…')}</div>`
  $('#searchHint').textContent = '正在加载歌曲…'
  const r = await getDailySongs()
  if (seq !== collectionSeq || !currentCollection || currentCollection.seq !== seq) return
  if (!r.ok || !Array.isArray(r.data)) {
    box.innerHTML = `<div class="empty">
      <span>${escapeHTML(r.error || '登录后才能查看每日推荐')}</span>
      <button class="ghost-btn tiny" id="colRetry">重试</button>
    </div>`
    const retry = $('#colRetry')
    if (retry) retry.onclick = () => loadDailyTracks(seq)
    $('#searchHint').textContent = ''
    return
  }
  const tracks = r.data
  if (!tracks.length) {
    box.innerHTML = '<div class="empty"><span>今天的推荐还没生成，晚点再来看看</span></div>'
    $('#searchHint').textContent = ''
    renderCollectionActions()
    return
  }
  const info = { ...currentCollection.info, count: tracks.length }
  currentCollection = { info, tracks, loading: false, seq }
  $('#searchHint').textContent = `共 ${tracks.length} 首`
  renderTrackList(box, tracks)
  renderCollectionActions()
}

// 「收藏」状态：接口里的 subscribed 只管别人的歌单，自己建的和「我喜欢的音乐」永远是 false，
// 但按钮不该写成「收藏歌单」——从「我的歌单」点进去的东西，本来就都在收藏里。
function collectionSubState(info) {
  const me = (profile && profile.userId) || 0
  const owner = Boolean(info.creatorId && me && String(info.creatorId) === String(me))
  const own = owner || Number(info.specialType) === 5
  // 用户手动点过「取消收藏」后以他的操作为准，别再被「我的歌单」来源兜回已收藏
  const sub =
    info.subOverride !== undefined
      ? Boolean(info.subOverride)
      : Boolean(info.subscribed) || own || collectionFrom === 'playlists'
  return {
    sub,
    // 自己的歌单 / 我喜欢的音乐点了也取消不了，按钮置灰
    locked: own,
  }
}

// 右上角：播放全部（替换播放列表，沿用原来的 playFrom）+ 收藏这个歌单
function renderCollectionActions() {
  const box = $('#collectionActions')
  if (!box) return
  if (!currentCollection) {
    box.innerHTML = ''
    return
  }
  const { info, tracks } = currentCollection
  const n = tracks.length
  const busy = Boolean(currentCollection.loading) // 歌曲还没到，两个按钮都不该能点
  const { sub, locked } = collectionSubState(info)
  // 每日推荐不是真歌单，收藏按钮没有意义，直接不渲染
  const canSub = info.kind !== 'daily'
  box.innerHTML = `
    <button class="ghost-btn primary" id="playAllBtn" ${n && !busy ? '' : 'disabled'} title="替换当前播放列表，从第一首开始播">
      <svg class="play" viewBox="0 0 24 24"><path d="M8 5l11 7-11 7z"/></svg>
      播放全部${n ? ` (${n})` : ''}
    </button>
    ${
      canSub
        ? `<button class="ghost-btn${sub ? ' subbed' : ''}" id="subPlaylistBtn" ${locked || busy ? 'disabled' : ''} title="${
            locked ? '这是你自己的歌单，已默认在收藏里' : sub ? '取消收藏这个歌单' : '收藏这个歌单'
          }">
      <svg viewBox="0 0 24 24"><path d="M12 20s-7-4.4-7-9.2A4 4 0 0 1 12 8a4 4 0 0 1 7 2.8C19 15.6 12 20 12 20Z"/></svg>
      ${sub ? '已收藏' : '收藏歌单'}
    </button>`
        : ''
    }`
  $('#playAllBtn').addEventListener('click', () => {
    if (!tracks.length) return
    playFrom(tracks, 0)
    toast('开始播放：' + (info.name || '歌单'))
  })
  const subBtn = $('#subPlaylistBtn')
  if (subBtn) subBtn.addEventListener('click', toggleCollectionSubscribe)
}

async function toggleCollectionSubscribe() {
  const cur = currentCollection
  if (!cur || !cur.info || cur.info.id == null || cur.info.kind === 'daily') return toast('这个歌单不能收藏')
  if (collectionSubState(cur.info).locked) return toast('这是你自己的歌单，不用收藏')
  if (!profile) return toast('请先登录网易云')
  const on = !collectionSubState(cur.info).sub
  const btn = $('#subPlaylistBtn')
  if (btn) btn.disabled = true
  const r = await mb.subscribe(cur.info.id, on)
  const code = r.ok && r.data ? Number(r.data.code) : 0
  // 网易云鉴权失败时 HTTP 是 200，靠 body 里的 code 判断（301 未登录、-447 需要登录）
  if (!r.ok || (code && code !== 200)) {
    // 405 是网易云的频率限制，501 是「操作失败」—— 两个都不是没登录，别让用户去重登
    const why =
      code === 405
        ? '操作过于频繁，稍后再试'
        : code === 501
          ? '网易云拒绝了这次操作，稍后重试或到 App 里取消'
          : r.error || '请先登录网易云'
    toast((on ? '收藏失败：' : '取消收藏失败：') + why)
    if (btn) btn.disabled = false
    return
  }
  cur.info.subscribed = on
  cur.info.subOverride = on
  renderCollectionActions()
  toast(on ? '已收藏歌单' : '已取消收藏')
}

/* ---------- 加入歌单浮层（歌曲行右侧「列表+」按钮） ---------- */

let addMenuEl = null
let addMenuAnchor = null

function closeAddMenu() {
  if (!addMenuEl) return
  addMenuEl.remove()
  addMenuEl = null
  addMenuAnchor = null
  document.removeEventListener('mousedown', onAddMenuOutside, true)
  document.removeEventListener('keydown', onAddMenuKey)
  window.removeEventListener('resize', closeAddMenu)
  window.removeEventListener('scroll', onAddMenuScroll, true)
}

// 外部滚动（列表滚走、页面换视）就把浮层收掉；浮层内部自己滚不算
function onAddMenuScroll(e) {
  if (addMenuEl && addMenuEl.contains(e.target)) return
  closeAddMenu()
}

function onAddMenuKey(e) {
  if (e.key === 'Escape') closeAddMenu()
}

function onAddMenuOutside(e) {
  // 点trigger本身交给按钮的 click 去切换，否则 mousedown 先关、click 又开，看着像没反应
  if (addMenuAnchor && addMenuAnchor.contains(e.target)) return
  if (addMenuEl && !addMenuEl.contains(e.target)) closeAddMenu()
}

// 浮层贴按钮下沿，右对齐；下方放不下就翻到上方，左右夹在窗口内
function placeAddMenu(menu, anchor) {
  const r = anchor.getBoundingClientRect()
  const mw = menu.offsetWidth || 236
  let left = Math.min(r.right - mw, window.innerWidth - mw - 10)
  if (left < 10) left = 10
  menu.style.left = left + 'px'
  const mh = menu.offsetHeight
  let top = r.bottom + 6
  if (top + mh > window.innerHeight - 10) top = Math.max(10, r.top - mh - 6)
  menu.style.top = top + 'px'
}

// 加歌接口的返回很老派：{ status: 200, body: { code: 200 } }，也有直接 {code:200} 的
function addTracksResult(res) {
  if (!res || !res.ok) return { ok: false, msg: (res && res.error) || '请先登录网易云' }
  const d = res.data || {}
  const body = d.body || {}
  const code = Number(body.code != null ? body.code : d.code)
  if (code === 200) return { ok: true }
  if (code) return { ok: false, msg: body.message || d.message || `错误码 ${code}` }
  // 没有 code 时退回 status（这个接口成功就是 status 200）
  if (Number(d.status) === 200) return { ok: true }
  return { ok: false, msg: (d.message || '未知错误') }
}

function openAddMenu(track, anchor) {
  if (addMenuEl) { closeAddMenu(); return null }
  if (!profile) { toast('请先登录网易云'); return null }
  const menu = document.createElement('div')
  menu.className = 'add-menu'
  menu.style.visibility = 'hidden'
  menu.innerHTML = `
    <div class="add-menu-head">加入歌单</div>
    <div class="add-menu-list">
      <div class="am-empty">${loadingHTML('正在读取歌单…')}</div>
    </div>`
  document.body.appendChild(menu)
  addMenuEl = menu
  addMenuAnchor = anchor
  placeAddMenu(menu, anchor)
  menu.style.visibility = ''
  document.addEventListener('mousedown', onAddMenuOutside, true)
  document.addEventListener('keydown', onAddMenuKey)
  window.addEventListener('resize', closeAddMenu)
  window.addEventListener('scroll', onAddMenuScroll, true)
  fillAddMenu(track, anchor)
  return menu
}

async function fillAddMenu(track, anchor) {
  const menu = addMenuEl
  if (!menu) return
  const r = await mb.playlists(profile.userId)
  if (!menu.isConnected || addMenuEl !== menu) return
  // 只能往自己的歌单里加：别人建的（收藏来的 subscribed）会报错，
  // 「我喜欢的音乐」是特殊歌单，走收藏爱心那条路
  const list = (r.ok && Array.isArray(r.data) ? r.data : []).filter(
    (p) => !p.special && !p.subscribed
  )
  const box = menu.querySelector('.add-menu-list')
  box.innerHTML = ''

  if (!r.ok) {
    box.innerHTML = `<div class="am-empty">读取歌单失败：${escapeHTML(r.error || '')}</div>`
  } else if (!list.length) {
    box.innerHTML = '<div class="am-empty">还没有可加入的自建歌单，新建一个吧</div>'
  } else {
    for (const p of list) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.innerHTML = `
        <span class="am-cover"></span>
        <span class="am-name">${escapeHTML(p.name)}</span>
        <span class="am-count">${p.count || 0} 首</span>`
      btn.querySelector('.am-cover').style.backgroundImage = cover(p.cover, '60y60')
      btn.addEventListener('click', async () => {
        closeAddMenu()
        const res = await mb.addTracks(p.id, [track.id], true)
        const ret = addTracksResult(res)
        if (!ret.ok) return toast('加入失败：' + ret.msg)
        toast(`已加入「${p.name}」`)
        if ($('#view-playlists').classList.contains('active')) loadMyPlaylists()
      })
      box.appendChild(btn)
    }
  }

  const sep = document.createElement('div')
  sep.className = 'am-sep'
  menu.appendChild(sep)
  const create = document.createElement('button')
  create.type = 'button'
  create.className = 'am-new'
  create.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 5.5v13M5.5 12h13"/></svg><span>新建歌单并加入</span>'
  create.addEventListener('click', async () => {
    closeAddMenu()
    const name = await askText('新建歌单', '我的歌单')
    if (!name) return
    const c = await mb.createPlaylist(name)
    const pid = c.ok && c.data && c.data.id
    if (!pid) return toast('创建失败：' + ((c.data && c.data.message) || c.error || '未知错误'))
    const res = await mb.addTracks(pid, [track.id], true)
    const ret = addTracksResult(res)
    if (!ret.ok) return toast(`歌单已建好，但加入失败：${ret.msg}`)
    toast(`已新建「${name}」并加入`)
    setTimeout(loadMyPlaylists, 900) // 网易云写后读有延迟
  })
  menu.appendChild(create)
  placeAddMenu(menu, anchor)
}

/* ---------- 列表渲染 ---------- */

function trackRow(track, index, tracks) {
  const el = document.createElement('div')
  el.className = 'row-item'
  el.dataset.tid = String(track.id) // 高亮按 id 认，不看标题文字
  const isPlaying = state.queue.length && state.queue[state.queueIndex] &&
    state.queue[state.queueIndex].id === track.id
  if (isPlaying) el.classList.add('playing')
  el.innerHTML = `
    <div class="row-idx">${index + 1}</div>
    <div class="row-cover"></div>
    <div class="row-text">
      <div class="row-title">${escapeHTML(track.name)}</div>
      <div class="row-sub">${escapeHTML(track.artist)}${track.album ? ' · ' + escapeHTML(track.album) : ''}</div>
    </div>
    <div class="row-actions">
      <button class="icon-btn small fav-btn${isFav(track) ? ' on' : ''}" data-act="fav" title="收藏">
        <svg viewBox="0 0 24 24"><path d="M12 20s-7-4.4-7-9.2A4 4 0 0 1 12 8a4 4 0 0 1 7 2.8C19 15.6 12 20 12 20Z"/></svg>
      </button>
      <button class="icon-btn small" data-act="addpl" title="加入歌单">
        <svg viewBox="0 0 24 24"><path d="M4 7h10M4 12h10M4 17h6"/><path d="M18 13v6M15 16h6"/></svg>
      </button>
    </div>`
  el.querySelector('.row-cover').style.backgroundImage = cover(track.cover)
  // 单击 = 加到播放列表末尾（不替换队列）；双击 = 以当前列表替换队列并从这首开播。
  // 单击要延后 200ms 才执行：否则双击会先触发两次「加入列表」，再被 playFrom 顶掉，
  // 屏幕上留一条「已在播放列表中」的错提示。
  let addTimer = 0
  el.addEventListener('click', () => {
    clearTimeout(addTimer)
    addTimer = setTimeout(() => {
      const wasEmpty = state.queue.length === 0
      if (state.queue.some((t) => t.id === track.id)) return toast('已在播放列表中')
      enqueue(track)
      toast(wasEmpty ? '已加入播放列表，开始播放' : '已加入播放列表')
      if (wasEmpty) playCurrent()
    }, 200)
  })
  el.addEventListener('dblclick', () => {
    clearTimeout(addTimer)
    playFrom(tracks, index)
  })
  el.querySelector('[data-act="fav"]').addEventListener('click', (e) => {
    e.stopPropagation()
    toggleFavorite(track)
    // 实心状态由 .fav-btn.on 的 CSS 规则决定，这里只切类
    e.currentTarget.classList.toggle('on', isFav(track))
  })
  el.querySelector('[data-act="addpl"]').addEventListener('click', (e) => {
    e.stopPropagation()
    openAddMenu(track, e.currentTarget)
  })
  return el
}

// 上千首的歌单一次性建完 DOM 会把主线程钉住好几秒 —— 点进去就「卡在上一页」，
// 其实数据早回来了。改成先铺一屏，剩下的滚到底再按帧续：滚动条不会跳，
// 也不会因为一屏外的行还没建出来就看不出这页有多少东西
const LIST_CHUNK = 40

function renderTrackList(container, tracks) {
  // 容器是复用的（搜索视图既放歌单详情也放搜索结果），旧观察器必须断掉，
  // 否则残留回调会往已经清空的列表里补行
  if (container._listIO) {
    container._listIO.disconnect()
    container._listIO = null
  }
  container.innerHTML = ''
  container.scrollTop = 0
  if (!tracks.length) {
    container.innerHTML = '<div class="empty">没有内容</div>'
    return
  }

  const sentinel = document.createElement('div')
  sentinel.className = 'list-more'
  let cursor = 0
  let io = null
  let raf = 0

  const stop = () => {
    if (io) {
      io.disconnect()
      // 容器可能已经被下一份列表接管了，别把它的观察器一起清掉
      if (container._listIO === io) container._listIO = null
      io = null
    }
    sentinel.remove()
  }

  const schedule = () => {
    if (raf) return
    raf = requestAnimationFrame(appendChunk)
  }

  function appendChunk() {
    raf = 0
    // 列表被别的渲染（搜索结果、热搜）整块换掉时，哨兵已经不在容器里了：
    // 这时必须收手，否则会一直往别人的列表里塞行
    if (!sentinel.isConnected || sentinel.parentElement !== container) return stop()
    if (cursor >= tracks.length) return stop()
    const frag = document.createDocumentFragment()
    const end = Math.min(tracks.length, cursor + LIST_CHUNK)
    for (; cursor < end; cursor++) frag.appendChild(trackRow(tracks[cursor], cursor, tracks))
    container.insertBefore(frag, sentinel)
    dedupePlaying(container) // 同一首在列表里出现多次时只点亮第一行
    if (cursor >= tracks.length) return stop()
    sentinel.innerHTML = loadMoreHTML(`已加载 ${cursor} / ${tracks.length}`)
    // 一批补完哨兵还在视口附近（窗口很高、滚得很快）就接着补，
    // 别等下一次交叉事件 —— 哨兵没离开过视口，IntersectionObserver 不会再回调
    if (io) {
      const s = sentinel.getBoundingClientRect()
      const c = container.getBoundingClientRect()
      if (s.top < c.bottom + 240) schedule()
    }
  }

  container.appendChild(sentinel)
  appendChunk() // 第一批同步铺满一屏，页面立刻就有内容
  if (cursor < tracks.length) {
    io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) schedule()
      },
      { root: container, rootMargin: '240px 0px' }
    )
    container._listIO = io
    io.observe(sentinel)
  }
}

/* ---------- 搜索 ---------- */

let searchSeq = 0
let searchKind = 1 // 1 单曲 / 1000 歌单 / 10 专辑 / 100 歌手 / 1006 歌词
// 上一次真正发了请求的关键词/分类：切菜单再切回搜索时，只要关键词没变、
// 页面还留着结果，就直接把视图切回来，不再打一次接口。
// （重复搜索既慢，又容易被网易云风控成「操作频繁」，表现出来就是「没有找到」）
let lastSearchKeyword = ''
let lastSearchKind = 1
let lastSearchFailed = false

function renderPlaylistHits(list) {
  const box = $('#searchList')
  box.innerHTML = ''
  for (const p of list) {
    const el = document.createElement('div')
    el.className = 'row-item'
    const creator = (p.creator && p.creator.nickname) || ''
    el.innerHTML = `
      <div class="row-cover"></div>
      <div class="row-text">
        <div class="row-title">${escapeHTML(p.name)}</div>
        <div class="row-sub">${p.trackCount || 0} 首${creator ? ' · ' + escapeHTML(creator) : ''}</div>
      </div>
      <div class="row-actions"><button class="ghost-btn tiny" data-act="open">查看歌单</button></div>`
    el.querySelector('.row-cover').style.backgroundImage = cover(p.coverImgUrl, '80y80')
    const open = () => openCollection(
      { id: p.id, name: p.name, count: p.trackCount, cover: p.coverImgUrl }, 'search')
    el.querySelector('[data-act="open"]').addEventListener('click', (e) => { e.stopPropagation(); open() })
    el.addEventListener('click', open)
    box.appendChild(el)
  }
}

/* ---------- 卡片悬停预览 ---------- */
// 鼠标停在封面上时，除了上浮 + 蒙层，再补一层「歌单名 + 简介 + 前三首」。
// 简介和曲名列表接口都不返回，只能按 id 单独查（后端只取前三首，n=3）。
// 网易云这个接口 TTFB 本身就要 400~600ms，这里不铺骨架屏（会闪一块空壳），
// 而是把「上浮 + 蒙层 + 文案」打包成一次出现：数据回来了才整块淡入。
// 查出来没有简介 / 查不到的卡片，悬停只当没这功能——不上浮、不蒙层、不弹层。
// 结果按 id 缓存（无简介的也缓存成 null），鼠标移开只作废「还要不要画」，
// 请求照旧落进缓存，快速划过再回来就是瞬间弹出。
const peekCache = new Map() // key -> 数据对象 / null（确认没有简介）/ Promise（在途）

function attachPeek(card, kind, id) {
  if (!card || id == null) return card
  const cover = card.querySelector('.card-cover, .hd-cover')
  if (!cover) return card
  const key = kind + ':' + id
  let box = null
  let timer = null
  let hovering = false
  let seq = 0

  const label = () => {
    const el = card.querySelector('.card-name, .hd-name')
    return el ? el.textContent.trim() : ''
  }

  const ensure = () => {
    if (box) return box
    box = document.createElement('div')
    box.className = 'card-peek'
    box.innerHTML =
      '<div class="peek-name"></div><div class="peek-desc"></div><ul class="peek-tracks"></ul>'
    cover.appendChild(box)
    return box
  }

  const paint = (d) => {
    const el = ensure()
    el.querySelector('.peek-name').textContent = d.name || label()
    el.querySelector('.peek-desc').textContent = String(d.desc || '').replace(/\s+/g, ' ').trim()
    const ul = el.querySelector('.peek-tracks')
    ul.innerHTML = ''
    const names = (d.tracks || []).filter(Boolean).slice(0, 3)
    names.forEach((n, i) => {
      const li = document.createElement('li')
      const idx = document.createElement('span')
      idx.className = 'pk-idx'
      idx.textContent = String(i + 1)
      const nm = document.createElement('span')
      nm.className = 'pk-name'
      nm.textContent = n
      li.append(idx, nm)
      ul.appendChild(li)
    })
    if (!names.length) {
      const li = document.createElement('li')
      li.className = 'peek-empty'
      li.textContent = '暂无歌曲'
      ul.appendChild(li)
    }
    // 关键：这块 DOM 是刚刚插入的，如果同一帧里就把 .peeking 加上，
    // 浏览器会把「插入 + opacity:0」和「opacity:1」合并成一次计算，过渡直接跳过，
    // 表现就是封面「啪」一下变黑。先读一次 offsetWidth 把初始态落到渲染树上。
    void el.offsetWidth
    card.classList.add('peeking')
  }

  const hide = () => card.classList.remove('peeking')

  // 一次请求，不管鼠标还在不在都写进缓存：划过去再回来就是瞬开
  const fetchPeek = () => {
    const p = mb
      .peek(kind, id)
      .then((r) => {
        const d = r && r.ok && r.data ? r.data : null
        const val = d && String(d.desc || '').trim() ? d : null
        peekCache.set(key, val)
        return val
      })
      .catch(() => {
        peekCache.delete(key)
        return null
      })
    peekCache.set(key, p)
    return p
  }

  const load = async () => {
    const my = ++seq
    const hit = peekCache.get(key)
    const data = hit === null ? null : hit ? await hit : await fetchPeek()
    // 数据回来时鼠标已经移开（或又开始悬停别的卡）：只留缓存，不画
    if (!hovering || my !== seq) return
    if (!data) return hide() // 没有简介：保持原样，不上浮也不蒙层
    paint(data)
  }

  cover.addEventListener('mouseenter', () => {
    hovering = true
    clearTimeout(timer)
    // 稍微压一下再发：鼠标横穿一排卡片时不要每张都请求
    timer = setTimeout(load, 90)
  })
  cover.addEventListener('mouseleave', () => {
    hovering = false
    clearTimeout(timer)
    seq++
    hide()
  })
  return card
}

// 专辑卡片：热门专辑页 / 歌手页 / 搜索专辑 tab 三处共用
function albumCard(p, from) {
  const card = document.createElement('div')
  card.className = 'card'
  const artist = p.artist || ''
  card.innerHTML = `
    <div class="card-cover">
      <button class="card-play" title="播放专辑"><svg viewBox="0 0 24 24"><path d="M8 5l11 7-11 7z"/></svg></button>
    </div>
    <div class="card-name">${escapeHTML(p.name)}</div>
    <div class="card-sub">${artist ? '<button class="card-artist" data-act="artist">' + escapeHTML(artist) + '</button>' : ''}${
      p.publishTime ? ' · ' + formatDate(p.publishTime) : ''
    }</div>`
  card.querySelector('.card-cover').style.backgroundImage = cover(p.cover, '300y300')
  const info = { id: p.id, name: p.name, count: p.size || 0, cover: p.cover, artist }
  card.querySelector('.card-play').addEventListener('click', (e) => {
    e.stopPropagation()
    openCollection(info, from, { album: true, autoPlay: true })
  })
  const artistBtn = card.querySelector('.card-artist')
  if (artistBtn && p.artistId) {
    artistBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      openArtist({ id: p.artistId, name: artist, cover: '' }, from)
    })
  } else if (artistBtn) {
    artistBtn.remove()
  }
  card.addEventListener('click', () => openCollection(info, from, { album: true }))
  attachPeek(card, 'album', p.id)
  return card
}

function formatDate(ms) {
  const n = Number(ms)
  if (!n) return ''
  const d = new Date(n)
  if (isNaN(d.getTime())) return ''
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}`
}

function renderAlbumHits(list, from) {
  const box = $('#searchList')
  box.innerHTML = ''
  const grid = document.createElement('div')
  grid.className = 'cards album-hits'
  for (const p of list) grid.appendChild(albumCard(p, from))
  box.appendChild(grid)
}

function renderArtistHits(list) {
  const box = $('#searchList')
  box.innerHTML = ''
  for (const a of list) {
    const el = document.createElement('div')
    el.className = 'row-item'
    const alias = (a.alias || []).join(' / ')
    el.innerHTML = `
      <div class="row-cover"></div>
      <div class="row-text">
        <div class="row-title">${escapeHTML(a.name)}${alias ? ' <span class="hint">' + escapeHTML(alias) + '</span>' : ''}</div>
        <div class="row-sub">${a.albumSize || 0} 张专辑 · ${a.musicSize || 0} 首歌曲</div>
      </div>
      <div class="row-actions"><button class="ghost-btn tiny" data-act="open">歌手主页</button></div>`
    el.querySelector('.row-cover').style.backgroundImage = cover(a.picUrl, '80y80')
    const open = () => openArtist(
      { id: a.id, name: a.name, cover: a.picUrl || '' }, 'search')
    el.querySelector('[data-act="open"]').addEventListener('click', (e) => { e.stopPropagation(); open() })
    el.addEventListener('click', open)
    box.appendChild(el)
  }
}

function renderLyricHits(list, keyword) {
  const box = $('#searchList')
  box.innerHTML = ''
  for (const song of list) {
    const artist = (song.artists || []).map((a) => a.name).join(' / ')
    const text = (song.lyrics && song.lyrics.txt) || ''
    const lines = text.split('\n').filter(Boolean)
    const hit = lines.find((l) => l.indexOf(keyword) >= 0) || lines.slice(0, 2).join(' ')
    const el = document.createElement('div')
    el.className = 'row-item lyric-hit'
    el.innerHTML = `
      <div class="row-text">
        <div class="row-title">${escapeHTML(song.name)} <span class="hint">${escapeHTML(artist)}</span></div>
        <div class="row-sub lyric-snippet" title="${escapeHTML(hit)}">${escapeHTML(hit || '暂无歌词片段')}</div>
      </div>
      <div class="row-actions"><button class="ghost-btn tiny" data-act="dl">下载歌词</button></div>`
    el.querySelector('[data-act="dl"]').addEventListener('click', async (e) => {
      e.stopPropagation()
      toast('下载中…')
      const r = await mb.downloadLyric(song.id, song.name + (artist ? ' - ' + artist : ''))
      if (!r.ok) return toast('下载失败：' + r.error)
      toast('已下载：' + (r.data || '歌词文件'))
    })
    box.appendChild(el)
  }
}

async function doSearch(keyword) {
  if (!keyword.trim()) return
  hideSuggest()
  const seq = ++searchSeq
  // 搜索页不是歌单详情：作废在飞的歌单请求、收掉右上角按钮和「返回」，
  // 否则旧歌单数据回来会盖掉刚搜出来的结果
  collectionSeq++
  currentCollection = null
  searchSnapshot = null // 重新搜索了，旧的搜索页现场作废
  renderCollectionActions()
  const oldBack = $('#backBtn')
  if (oldBack) oldBack.remove()
  $('#searchTabs').style.display = 'flex'
  switchView('search')
  setSearchTitle(`搜索「${keyword}」`)
  $('#searchHint').innerHTML = loadingHTML('搜索中…')
  showHot(false)
  const kind = searchKind
  const kw = keyword.trim()
  lastSearchKeyword = kw
  lastSearchKind = kind
  lastSearchFailed = false
  if (kind !== 1) {
    const r = await mb.searchRaw(kw, kind, kind === 1000 ? 40 : 50)
    if (seq !== searchSeq) return
    if (!r.ok) {
      lastSearchFailed = true
      $('#searchHint').textContent = '搜索失败：' + r.error
      $('#searchList').innerHTML = ''
      showHot(true)
      return
    }
    // 原始接口返回 { code, result: { songs/playlists } }
    const result = (r.data && r.data.result) || r.data || {}
    const list = (
      kind === 1000 ? result.playlists :
      kind === 10 ? result.albums :
      kind === 100 ? result.artists : result.songs
    ) || []
    if (!list.length) {
      $('#searchHint').textContent = '没有找到，换个关键词试试'
      $('#searchList').innerHTML = ''
      showHot(true)
      return
    }
    $('#searchHint').textContent = `${list.length} 条结果`
    if (kind === 1000) renderPlaylistHits(list)
    else if (kind === 10) renderAlbumHits(list, 'search')
    else if (kind === 100) renderArtistHits(list)
    else renderLyricHits(list, keyword.trim())
    return
  }
  const res = await mb.search(kw, { limit: 50 })
  if (seq !== searchSeq) return
  if (!res.ok) {
    lastSearchFailed = true
    $('#searchHint').textContent = '搜索失败：' + res.error
    showHot(true)
    return
  }
  if (!res.data.length) {
    $('#searchHint').textContent = '没有找到，换个关键词试试'
    $('#searchList').innerHTML = ''
    showHot(true)
    return
  }
  $('#searchHint').textContent = `${res.data.length} 首`
  renderTrackList($('#searchList'), res.data)
  window.__lastSearch = res.data
}

// 单曲 / 歌单 / 歌词 切换：有关键词就立刻按新分类重搜
$$('#searchTabs button').forEach((b) =>
  b.addEventListener('click', () => {
    searchKind = +b.dataset.kind || 1
    $$('#searchTabs button').forEach((x) => x.classList.toggle('active', x === b))
    const kw = $('#searchInput').value.trim()
    if (kw) doSearch(kw)
  })
)

$('#searchInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const back = $('#backBtn')
    if (back) back.remove()
    doSearch(e.target.value)
  }
  if (e.key === 'Escape') { hideSuggest(); e.target.blur() }
})

$('#searchInput').addEventListener('input', (e) => {
  const q = e.target.value.trim()
  if (q) {
    // 只在纯搜索页才给歌单提示；看歌单/歌手详情时不打扰
    if ($('#view-search').classList.contains('active') && !$('#backBtn')) {
      clearTimeout(suggestTimer)
      suggestTimer = setTimeout(() => refreshSuggest(q), 220)
    } else {
      hideSuggest()
    }
    return
  }
  hideSuggest()
  // 只在“纯搜索页”里回退到热搜，浏览歌单时不打扰
  if (!$('#view-search').classList.contains('active') || $('#backBtn')) return
  resetSearchEmpty()
})

/* ---------- 排行榜 / 歌单 ---------- */

/* ---------- 搜索空态顶部：banner + 每日推荐 ---------- */

let heroBanners = []
let heroIndex = 0
let heroTimer = null

// 每日推荐一天只变一次：缓存下来，搜索页画日历卡封面和点进去看列表共用同一份，
// 免得为了一张封面图多打一次接口
let dailyCache = { day: '', songs: null }

async function getDailySongs() {
  const today = new Date().toDateString()
  if (dailyCache.day === today && dailyCache.songs) return { ok: true, data: dailyCache.songs }
  const r = await mb.dailySongs()
  if (r.ok && Array.isArray(r.data)) dailyCache = { day: today, songs: r.data }
  return r
}

async function loadHero() {
  const box = $('#searchHero')
  if (!box || box.dataset.ready) return
  const [br, dr, ds] = await Promise.all([mb.banners(), mb.dailyRecommend(2), getDailySongs()])
  heroBanners = br && br.ok && Array.isArray(br.data) ? br.data : []
  renderHeroBanner()
  const daily = dr && dr.ok && Array.isArray(dr.data) ? dr.data : []
  // 日历卡的底图取今日推荐第一首的专辑封面，拉不到就退回纯色渐变
  const first = ds && ds.ok && Array.isArray(ds.data) && ds.data.length ? ds.data[0] : null
  renderHeroDaily(daily, first)
  box.dataset.ready = '1'
  if (!heroBanners.length && !daily.length) box.dataset.empty = '1'
  // 数据到位后再按当前页面状态补一次显隐（首次加载时 hero 是隐藏的）
  if ($('#view-search').classList.contains('active') && !currentCollection && !$('#searchInput').value.trim()) {
    showHot(true)
  }
}

function showHeroSlide(i) {
  const box = $('#heroBanner')
  if (!box || !heroBanners.length) return
  heroIndex = ((i % heroBanners.length) + heroBanners.length) % heroBanners.length
  box.querySelectorAll('.hero-slide').forEach((el, k) => el.classList.toggle('on', k === heroIndex))
  box.querySelectorAll('.hero-dot').forEach((el, k) => el.classList.toggle('on', k === heroIndex))
  // 角标跟着数据走：每张 banner 的 typeTitle 不一样（新碟首发 / 歌单 / 专栏 / 广告…）
  box.querySelectorAll('.hero-tag').forEach((el, k) => el.classList.toggle('on', k === heroIndex))
}

function openHeroBanner(b) {
  if (!b) return
  const type = Number(b.targetType) || 0
  const id = Number(b.targetId) || 0
  // 歌单 / 专辑直接进详情，其它类型（活动页、外链）交给系统浏览器
  if (id && (type === 1000 || type === 10)) {
    openCollection({ id, name: b.title || (type === 10 ? '专辑' : '歌单') }, 'search', { album: type === 10 })
    return
  }
  if (b.url) mb.openUrl(b.url)
}

// 角标文案直接用接口返回的 typeTitle；没给就按 targetType 兜一个
function heroTagOf(b) {
  if (!b) return { text: '', tone: '' }
  const text = String(b.title == null ? '' : b.title).trim()
  if (text) return { text, tone: String(b.tone || '').trim() }
  const type = Number(b.targetType) || 0
  const fallback = type === 1000 ? '歌单' : type === 10 ? '专辑' : type === 1 ? '单曲' : b.url ? '活动' : ''
  return { text: fallback, tone: '' }
}

function renderHeroBanner() {
  const box = $('#heroBanner')
  if (!box) return
  if (!heroBanners.length) {
    box.innerHTML = ''
    box.classList.add('is-empty')
    const hero = $('#searchHero')
    if (hero) hero.classList.add('no-banner')
    return
  }
  box.classList.remove('is-empty')
  const hero = $('#searchHero')
  if (hero) hero.classList.remove('no-banner')
  // 每张图配一个自己的角标（索引一一对应，切图时同步显隐）；没有文案的留空占位
  const tags = heroBanners
    .map((b, i) => {
      const { text, tone } = heroTagOf(b)
      const cls = `hero-tag${i === 0 ? ' on' : ''}${text ? '' : ' empty'}`
      return `<span class="${cls}" data-tone="${escapeHTML(tone)}">${escapeHTML(text)}</span>`
    })
    .join('')
  box.innerHTML =
    heroBanners.map((_, i) => `<div class="hero-slide${i === 0 ? ' on' : ''}"></div>`).join('') +
    tags +
    (heroBanners.length > 1
      ? '<div class="hero-dots">' +
        heroBanners.map((_, i) => `<span class="hero-dot${i === 0 ? ' on' : ''}"></span>`).join('') +
        '</div>'
      : '')
  box.querySelectorAll('.hero-slide').forEach((el, i) => {
    const img = heroBanners[i] && heroBanners[i].image
    el.style.backgroundImage = img ? `url("${img}")` : ''
  })
  heroIndex = 0
  box.onclick = (e) => {
    const dot = e.target.closest('.hero-dot')
    if (dot) {
      showHeroSlide(Array.prototype.indexOf.call(box.querySelectorAll('.hero-dot'), dot))
      return
    }
    openHeroBanner(heroBanners[heroIndex])
  }
  if (heroTimer) {
    clearInterval(heroTimer)
    heroTimer = null
  }
  if (heroBanners.length > 1) {
    heroTimer = setInterval(() => showHeroSlide(heroIndex + 1), 6000)
  }
}

function renderHeroDaily(list, dailyFirst) {
  const box = $('#heroDaily')
  if (!box) return
  const h = new Date().getHours()
  const greet = h < 6 ? '凌晨好' : h < 11 ? '上午好' : h < 14 ? '中午好' : h < 18 ? '下午好' : '晚上好'
  box.innerHTML = `<div class="hd-head">${greet}，猜你喜欢听</div><div class="hd-grid"></div>`
  const grid = box.querySelector('.hd-grid')

  // 第一张固定「每日推荐」：封面是今日第一首的专辑图，底部压一行「从哪首听起」
  const now = new Date()
  const daily = document.createElement('button')
  daily.className = 'hd-item hd-daily'
  const firstName = (dailyFirst && dailyFirst.name) || ''
  const cap = firstName
    ? `每日推荐 | 从「${escapeHTML(firstName)}」 听起`
    : '每日推荐 | 每天为你挑一批好歌'
  daily.innerHTML =
    '<span class="hd-cover">' +
    `<span class="hd-daily-badge"><span class="hd-cal-ico">${now.getDate()}</span>每日推荐</span>` +
    `<span class="hd-daily-cap">${cap}</span>` +
    '</span>'
  daily.addEventListener('click', () => {
    // 不进播放器，先进歌单列表：和点其它卡片的行为保持一致
    openDailyCollection()
  })
  // 底图直接用第一首的专辑封面；没登录 / 拉不到歌就保留纯色渐变
  const calCover = cover(dailyFirst && dailyFirst.cover, '300y300')
  if (calCover) {
    // 顶上压一点点暗，保证白色角标看得清；底部由 .hd-daily-cap 自己带渐变
    daily.querySelector('.hd-cover').style.backgroundImage =
      'linear-gradient(180deg, rgba(0,0,0,0.24), rgba(0,0,0,0) 42%), ' + calCover
  }
  grid.appendChild(daily)

  for (const p of list.slice(0, 2)) {
    const b = document.createElement('button')
    b.className = 'hd-item'
    b.innerHTML = `<span class="hd-cover"></span><span class="hd-name">${escapeHTML(p.name || '')}</span>`
    b.querySelector('.hd-cover').style.backgroundImage = cover(p.cover, '300y300')
    b.addEventListener('click', () =>
      openCollection({ id: p.id, name: p.name, count: p.count, cover: p.cover }, 'search')
    )
    attachPeek(b, 'playlist', p.id)
    grid.appendChild(b)
  }
}

/* ---------- 热搜 ---------- */

function fmtHot(n) {
  if (!n) return ''
  if (n >= 100000000) return (n / 100000000).toFixed(1).replace('.0', '') + '亿'
  if (n >= 10000) return (n / 10000).toFixed(1).replace('.0', '') + '万'
  return String(n)
}

function heroHasContent() {
  const hero = $('#searchHero')
  return !!hero && hero.dataset.ready === '1' && hero.dataset.empty !== '1'
}

function showHot(on) {
  const box = $('#hotWords')
  if (box) box.classList.toggle('hidden', !on)
  // banner + 每日推荐和热搜是同一个空态区块，一起显隐；
  // 数据没到 / 拉到空的时候保持隐藏，别留一块空白把热搜顶下去
  const hero = $('#searchHero')
  if (hero) hero.classList.toggle('hidden', !on || !heroHasContent())
}

async function loadHotWords() {
  const box = $('#hotWords')
  if (!box || box.dataset.ready) return
  const r = await mb.hotSearch()
  if (!r.ok) {
    box.innerHTML = '<div class="empty">热搜加载失败：' + escapeHTML(r.error) + '</div>'
    return
  }
  const list = (r.data || []).slice(0, 20)
  if (!list.length) return
  box.innerHTML =
    '<div class="hot-head"><h3>热搜榜</h3><span>网易云实时热度 · 点击直接搜</span></div>' +
    '<div class="hot-grid" id="hotGrid"></div>'
  const grid = $('#hotGrid')
  list.forEach((h, i) => {
    const b = document.createElement('button')
    b.className = 'hot-word' + (i < 3 ? ' top' : '')
    b.innerHTML =
      `<span class="hw-rank">${i + 1}</span>` +
      `<span class="hw-text">${escapeHTML(h.word)}</span>` +
      (h.hot ? '<span class="hw-tag">热</span>' : '') +
      `<span class="hw-score">${fmtHot(h.score)}</span>`
    b.addEventListener('click', () => {
      $('#searchInput').value = h.word
      doSearch(h.word)
    })
    grid.appendChild(b)
  })
  box.dataset.ready = '1'
}

/* ---------- 热门专辑 / 歌手主页 / 搜索框歌单提示 ---------- */

let hotAlbumOffset = 0
let hotAlbumMore = true
let hotAlbumLoading = false
let hotAlbumArea = 'ALL'
let hotAlbumIO = null
let hotAlbumToken = 0

// 语区分类：对应 /api/album/new 的 area 参数
const HOT_ALBUM_AREAS = [
  { name: '全部', area: 'ALL' },
  { name: '华语', area: 'ZH' },
  { name: '欧美', area: 'EA' },
  { name: '韩国', area: 'KR' },
  { name: '日本', area: 'JP' },
]

function renderHotAlbumCats() {
  const box = $('#hotAlbumCats')
  if (!box) return
  box.innerHTML = ''
  for (const c of HOT_ALBUM_AREAS) {
    const b = document.createElement('button')
    b.className = 'cat-chip' + (c.area === hotAlbumArea ? ' active' : '')
    b.textContent = c.name
    b.addEventListener('click', () => {
      if (c.area === hotAlbumArea) return
      hotAlbumArea = c.area
      renderHotAlbumCats()
      loadHotAlbums(true)
    })
    box.appendChild(b)
  }
}

// 续页哨兵放在网格内部：网格自己是滚动容器，观察器 root 必须指向它，
// 否则「底部哨兵」永远不会重新进入视口，滚到底也补不了下一页。
async function loadHotAlbums(reset = false) {
  const grid = $('#hotAlbumGrid')
  if (!grid) return
  if (hotAlbumLoading && !reset) return
  hotAlbumLoading = true
  const token = ++hotAlbumToken
  const area = hotAlbumArea

  if (reset) {
    if (hotAlbumIO) { hotAlbumIO.disconnect(); hotAlbumIO = null }
    hotAlbumOffset = 0
    hotAlbumMore = true
    grid.scrollTop = 0
    grid.innerHTML = `<div class="empty">${loadingHTML('专辑加载中…')}</div>`
    $('#hotAlbumHint').textContent = ''
  } else if (hotAlbumOffset > 0) {
    const old = grid.querySelector('.grid-more')
    if (old) old.innerHTML = loadMoreHTML()
  }

  const r = await mb.hotAlbums(area, hotAlbumOffset, 30)
  if (token !== hotAlbumToken) return // 期间切了分类，旧结果直接丢
  hotAlbumLoading = false
  if (!r.ok) {
    if (hotAlbumOffset === 0) {
      grid.innerHTML = `<div class="empty">加载失败：${escapeHTML(r.error)}
        <button class="ghost-btn tiny" id="hotAlbumRetry">重试</button></div>`
      const retry = $('#hotAlbumRetry')
      if (retry) retry.addEventListener('click', () => loadHotAlbums(true))
    } else {
      // 续页失败：哨兵别一直转圈，改成可点重试
      const old = grid.querySelector('.grid-more')
      if (old) {
        old.textContent = '加载失败，点击重试'
        old.onclick = () => loadHotAlbums(false)
      }
    }
    return
  }
  const list = (r.data && r.data.list) || []
  if (hotAlbumOffset === 0) grid.innerHTML = ''
  else {
    const old = grid.querySelector('.grid-more')
    if (old) old.remove()
  }
  for (const p of list) grid.appendChild(albumCard(p, 'hot-albums'))
  hotAlbumOffset += list.length
  hotAlbumMore = !!(r.data && r.data.more) && list.length > 0
  $('#hotAlbumHint').textContent = r.data && r.data.total ? `共 ${r.data.total} 张` : ''

  if (hotAlbumMore) {
    const sentinel = document.createElement('div')
    sentinel.className = 'grid-more'
    sentinel.textContent = '下拉加载更多'
    sentinel.addEventListener('click', () => loadHotAlbums(false))
    grid.appendChild(sentinel)
    hotAlbumIO = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) loadHotAlbums(false)
    }, { root: grid, rootMargin: '240px 0px' })
    hotAlbumIO.observe(sentinel)
  } else if (hotAlbumOffset > 0) {
    const end = document.createElement('div')
    end.className = 'grid-more'
    end.textContent = '没有更多了'
    grid.appendChild(end)
  }
}

// 歌手主页：整页独立视图；从搜索歌手 tab 进来时同样保存搜索现场，
// 从专辑卡片上的歌手名进来时则回到上一页（专辑页或热门专辑页）。
let artistFrom = 'search'
let artistSnapshot = null
let artistSeq = 0

function openArtist(info, from) {
  const seq = ++artistSeq
  const wasCollection = !!currentCollection
  collectionSeq++
  currentCollection = null
  renderCollectionActions()
  const oldBack = $('#backBtn')
  if (oldBack) oldBack.remove()
  hideSuggest()
  artistFrom = from || 'search'
  if (artistFrom === 'search' && $('#view-search').classList.contains('active') && !wasCollection) {
    artistSnapshot = captureSearchPage()
  } else if (artistFrom !== 'search') {
    artistSnapshot = null
  }
  switchView('artist')
  $('#artistName').textContent = info.name || '歌手'
  $('#artistHint').textContent = '正在加载…'
  $('#artistHead').innerHTML = ''
  $('#artistAlbumGrid').innerHTML = `<div class="empty">${loadingHTML('歌手资料加载中…')}</div>`
  $('#artistSongs').innerHTML = ''
  setTimeout(() => loadArtist(info.id, seq), 0)
}

async function loadArtist(id, seq) {
  const r = await mb.artist(id)
  if (seq !== artistSeq) return
  if (!r.ok || !r.data) {
    $('#artistHint').textContent = ''
    $('#artistAlbumGrid').innerHTML = `<div class="empty">加载失败：${escapeHTML((r && r.error) || '请稍后再试')}</div>`
    return
  }
  const info = r.data.info || {}
  const albums = r.data.albums || []
  const tracks = r.data.tracks || []
  $('#artistName').textContent = info.name || '歌手'
  $('#artistHint').textContent = `${info.albumSize || albums.length} 张专辑 · ${info.musicSize || tracks.length} 首歌曲`
  const head = $('#artistHead')
  head.innerHTML = `
    <div class="artist-cover"></div>
    <div class="artist-meta">
      <h1>${escapeHTML(info.name || '')}</h1>
      <p>${escapeHTML(info.desc || '')}</p>
    </div>`
  head.querySelector('.artist-cover').style.backgroundImage = cover(info.cover, '300y300')
  const grid = $('#artistAlbumGrid')
  grid.innerHTML = ''
  if (albums.length) albums.forEach((p) => grid.appendChild(albumCard(p, 'artist')))
  else grid.innerHTML = '<div class="empty">暂时没有找到专辑</div>'
  renderTrackList($('#artistSongs'), tracks)
}

$('#artistBack').addEventListener('click', () => {
  artistSeq++
  switchView(artistFrom === 'search' ? 'search' : artistFrom)
  if (artistFrom === 'search' && artistSnapshot) {
    restoreSearchPage(artistSnapshot)
    artistSnapshot = null
  }
})

// 输入框下方「歌单提示」：输入即按歌单类型查 6 条，点一条直接进详情
let suggestTimer = 0
let suggestSeq = 0
function hideSuggest() {
  const box = $('#searchSuggest')
  if (!box) return
  box.classList.remove('open')
  box.innerHTML = ''
}

async function refreshSuggest(q) {
  const box = $('#searchSuggest')
  if (!box) return
  const seq = ++suggestSeq
  const r = await mb.searchRaw(q, 1000, 6)
  if (seq !== suggestSeq) return
  const list = ((r.data && r.data.result && r.data.result.playlists) || [])
  box.innerHTML = '<div class="sg-head">歌单提示</div>'
  if (!r.ok || !list.length) {
    box.insertAdjacentHTML('beforeend', '<div class="sg-empty">没有匹配的歌单</div>')
    box.classList.add('open')
    return
  }
  for (const p of list) {
    const b = document.createElement('button')
    b.innerHTML =
      `<span class="sg-cover"></span>` +
      `<span>${escapeHTML(p.name)}</span>` +
      `<span class="sg-sub">${p.trackCount || 0} 首</span>`
    b.querySelector('.sg-cover').style.backgroundImage = cover(p.coverImgUrl, '80y80')
    b.addEventListener('click', (e) => {
      e.stopPropagation()
      hideSuggest()
      openCollection(
        { id: p.id, name: p.name, count: p.trackCount, cover: p.coverImgUrl }, 'search')
    })
    box.appendChild(b)
  }
  box.classList.add('open')
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('.search-wrap')) hideSuggest()
})

async function loadCharts() {
  const box = $('#chartCards')
  if (box.dataset.ready) return
  const r = await mb.charts()
  if (!r.ok) {
    box.innerHTML = '<div class="empty">榜单加载失败：' + escapeHTML(r.error) + '</div>'
    return
  }
  const list = r.data || []
  box.innerHTML = ''
  for (const c of list) {
    const card = document.createElement('div')
    card.className = 'card'
    card.innerHTML = `
      <div class="card-cover">
        <button class="card-play"><svg viewBox="0 0 24 24"><path d="M8 5l11 7-11 7z"/></svg></button>
      </div>
      <div class="card-name">${escapeHTML(c.name)}</div>
      <div class="card-sub">${escapeHTML(c.updateFrequency || '网易云榜单')}${c.count ? ' · ' + c.count + ' 首' : ''}</div>`
    card.querySelector('.card-cover').style.backgroundImage = cover(c.cover, '300y300')
    card.querySelector('.card-play').addEventListener('click', (e) => {
      e.stopPropagation()
      openCollection(
        { id: c.id, name: c.name, count: c.count, cover: c.cover },
        'charts', { autoPlay: true })
    })
    card.addEventListener('click', () => openCollection(
      { id: c.id, name: c.name, count: c.count, cover: c.cover }, 'charts'))
    attachPeek(card, 'playlist', c.id)
    box.appendChild(card)
  }
  box.dataset.ready = '1'

  mb.log(`charts ${list.length} cover0=${list[0] ? list[0].cover : '-'}`)
  if (list[0] && list[0].cover) {
    const im = new Image()
    im.onload = () => mb.log(`chart-cover ok ${im.naturalWidth}x${im.naturalHeight}`)
    im.onerror = () => mb.log('chart-cover FAIL ' + list[0].cover)
    im.src = imgUrl(list[0].cover, '300y300')
  }
}

/* ---------- 推荐歌单：分类 + 下拉分页 ---------- */

// 进入视图时按需加载：分类只拉一次，歌单每次进入重置到「全部歌单」第一页
async function loadDiscover() {
  const catBox = $('#discoverCats')
  if (!discoverReady) {
    discoverReady = true
    catBox.innerHTML = `<span class="hint">分类加载中…</span>`
    const r = await mb.playlistCatalogue()
    if (!r.ok) {
      discoverReady = false // 下次进入重试
      catBox.innerHTML = `<span class="hint">分类加载失败：${escapeHTML(r.error)}</span>`
      return
    }
    discoverCats = Array.isArray(r.data) ? r.data : []
    renderDiscoverCats()
  }
  // 切分类由按钮处理；这里只负责首次进入拉第一页。已有内容时不重置滚动位置
  if (!discoverList.length && !discoverLoading) loadDiscoverPage(true)
}

function renderDiscoverCats() {
  const box = $('#discoverCats')
  box.innerHTML = ''
  for (const c of discoverCats) {
    const b = document.createElement('button')
    b.className = 'cat-chip' + (c.cat === discoverCat ? ' active' : '')
    b.textContent = c.name
    b.dataset.cat = c.cat || ''
    b.addEventListener('click', () => {
      if (b.classList.contains('active')) return
      discoverCat = c.cat || ''
      $$('#discoverCats .cat-chip').forEach((x) => x.classList.toggle('active', x === b))
      loadDiscoverPage(true) // 切分类：清空 + 从第 0 条重拉
    })
    box.appendChild(b)
  }
}

// 分页拉歌单。reset=true 表示换分类/首次进入，清空后重来。
async function loadDiscoverPage(reset) {
  // 下拉续页（reset=false）在加载中要忽略，避免观察器重复触发；
  // 但换分类（reset=true）必须能抢占在飞请求，旧结果靠 token 丢弃
  if (discoverLoading && !reset) return
  discoverLoading = true
  const token = ++discoverToken
  const grid = $('#discoverGrid')
  const hint = $('#discoverHint')

  if (reset) {
    if (discoverIO) { discoverIO.disconnect(); discoverIO = null }
    discoverList = []
    discoverOffset = 0
    discoverMore = false
    grid.innerHTML = ''
    grid.scrollTop = 0
    hint.textContent = ''
  }
  let sentinel = grid.querySelector('.grid-more')
  if (!sentinel && discoverList.length) {
    sentinel = document.createElement('div')
    sentinel.className = 'grid-more'
    grid.appendChild(sentinel)
  }
  if (sentinel) sentinel.innerHTML = loadMoreHTML()
  else if (!discoverList.length) grid.innerHTML = `<div class="empty">${loadingHTML('歌单加载中…')}</div>`

  const r = await mb.recommendPlaylists(discoverCat, discoverOffset, DISCOVER_LIMIT)
  if (token !== discoverToken) return // 期间切了分类，丢弃旧结果（loading 由新请求接管）
  discoverLoading = false

  if (!r.ok) {
    grid.innerHTML = `<div class="empty">加载失败：${escapeHTML(r.error)}
      <button class="ghost-btn tiny" id="discoverRetry">重试</button></div>`
    $('#discoverRetry').addEventListener('click', () => loadDiscoverPage(true))
    return
  }
  const data = r.data || {}
  const batch = Array.isArray(data.list) ? data.list : []
  // 清掉 loading 占位 / 上一页留下的哨兵：新卡片必须排在哨兵之前
  if (!discoverList.length) grid.innerHTML = ''
  else {
    const old = grid.querySelector('.grid-more')
    if (old) old.remove()
  }
  for (const p of batch) grid.appendChild(discoverCard(p))
  discoverList = discoverList.concat(batch)
  discoverOffset += batch.length
  discoverMore = !!data.more && batch.length > 0

  const total = Number(data.total) || discoverList.length
  hint.textContent = `共 ${total} 个 · 已加载 ${discoverList.length}`

  // 续接哨兵滚动到底补下一页；换分类时观察器已在 reset 里断掉
  if (discoverIO) { discoverIO.disconnect(); discoverIO = null }
  if (discoverMore) {
    sentinel = document.createElement('div')
    sentinel.className = 'grid-more'
    sentinel.textContent = '下拉加载更多'
    grid.appendChild(sentinel)
    discoverIO = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) loadDiscoverPage(false)
    }, { root: grid, rootMargin: '240px 0px' })
    discoverIO.observe(sentinel)
  } else if (discoverList.length) {
    const end = document.createElement('div')
    end.className = 'grid-more'
    end.textContent = '没有更多了'
    grid.appendChild(end)
  }
}

function discoverCard(p) {
  const card = document.createElement('div')
  card.className = 'card'
  card.innerHTML = `
    <div class="card-cover">
      <button class="card-play" title="播放歌单"><svg viewBox="0 0 24 24"><path d="M8 5l11 7-11 7z"/></svg></button>
    </div>
    <div class="card-name">${escapeHTML(p.name)}</div>
    <div class="card-sub">${p.count || 0} 首${p.playCount ? ' · ' + fmtHot(p.playCount) + '次播放' : ''}</div>`
  card.querySelector('.card-cover').style.backgroundImage = cover(p.cover, '300y300')
  const info = { id: p.id, name: p.name, count: p.count, cover: p.cover }
  card.querySelector('.card-play').addEventListener('click', (e) => {
    e.stopPropagation()
    openCollection(info, 'discover', { autoPlay: true })
  })
  card.addEventListener('click', () => openCollection(info, 'discover'))
  attachPeek(card, 'playlist', p.id)
  return card
}

async function loadMyPlaylists() {
  const box = $('#playlistCards')
  box.innerHTML = ''
  if (!profile) {
    box.innerHTML = '<div class="empty">登录后可查看歌单</div>'
    return
  }
  box.innerHTML = `<div class="empty">${loadingHTML()}</div>`
  const r = await mb.playlists(profile.userId)
  if (!r.ok) {
    box.innerHTML = '<div class="empty">加载失败：' + escapeHTML(r.error) + '</div>'
    return
  }
  box.innerHTML = ''
  for (const p of r.data) {
    if (p.special) likedPlaylistId = p.id
    const card = document.createElement('div')
    card.className = 'card'
    // 「我喜欢的音乐」是网易云内置歌单，删不掉，也不给删除入口
    const canDelete = !p.special
    card.innerHTML = `
      <div class="card-cover">
        <button class="card-play" title="播放歌单"><svg viewBox="0 0 24 24"><path d="M8 5l11 7-11 7z"/></svg></button>
        ${canDelete ? '<button class="card-del" title="删除歌单"><svg viewBox="0 0 24 24"><path d="M4 7h16M10 4h4M9 7V4.5h6V7M6.5 7l0.8 12.2A1.5 1.5 0 0 0 8.8 20.5h6.4a1.5 1.5 0 0 0 1.5-1.3L17.5 7M10 10.5v6.5M14 10.5v6.5"/></svg></button>' : ''}
      </div>
      <div class="card-name">${escapeHTML(p.name)}</div>
      <div class="card-sub">${p.count || 0} 首${p.special ? ' · 我喜欢的音乐' : ''}</div>`
    card.querySelector('.card-cover').style.backgroundImage = cover(p.cover, '300y300')
    card.querySelector('.card-play').addEventListener('click', (e) => {
      e.stopPropagation()
      openCollection({ id: p.id, name: p.name, count: p.count, cover: p.cover }, 'playlists', { autoPlay: true })
    })
    if (canDelete) {
      card.querySelector('.card-del').addEventListener('click', async (e) => {
        e.stopPropagation() // 别把删除点击冒泡成「打开歌单」
        const yes = await askConfirm('删除歌单', `确定删除「${p.name}」吗？歌单本身会被移除，歌曲不会从本地收藏里删除。`, '删除')
        if (!yes) return
        const r = await mb.deletePlaylist(p.id)
        if (r.ok && (r.data == null || r.data.code === 200)) {
          toast('已删除：' + p.name)
          loadMyPlaylists()
        } else {
          toast('删除失败：' + ((r.data && r.data.message) || r.error || '未知错误'))
        }
      })
    }
    card.addEventListener('click', () => openCollection(
      { id: p.id, name: p.name, count: p.count, cover: p.cover }, 'playlists'))
    attachPeek(card, 'playlist', p.id)
    box.appendChild(card)
  }
}

$('#newPlaylistBtn').addEventListener('click', async () => {
  if (!profile) return toast('请先登录网易云')
  const name = await askText('新建歌单', '我的歌单')
  if (!name) return
  const r = await mb.createPlaylist(name)
  if (r.ok && r.data && r.data.id) {
    toast('已创建：' + name)
    loadMyPlaylists()
    // 网易云写后读有延迟：创建刚成功时列表接口可能还看不到这个新歌单，
    // 隔一会儿再拉一次，别让用户以为没建成
    setTimeout(loadMyPlaylists, 900)
  } else {
    toast('创建失败：' + (r.error || (r.data && r.data.message) || '未知错误'))
  }
})

/* ---------- 收藏 ---------- */

function isFav(track) {
  return state.favorites.some((t) => t.id === track.id)
}

async function toggleFavorite(track) {
  const on = !isFav(track)
  if (on) {
    state.favorites.unshift(track)
  } else {
    state.favorites = state.favorites.filter((t) => t.id !== track.id)
  }
  save()
  updateFavButton()
  if ($('#view-favorites').classList.contains('active')) renderFavorites()
  if (profile) {
    const r = await mb.likeSong(track.id, on)
    if (!r.ok || (r.data && r.data.code && r.data.code !== 200)) {
      toast(`已${on ? '收藏' : '取消'}到本地，云端同步失败`)
    } else {
      toast(on ? '已收藏到「我喜欢的音乐」' : '已取消收藏')
    }
  } else {
    toast(on ? '已收藏（本地）' : '已取消收藏')
  }
}

function updateFavButton() {
  const cur = state.queue[state.queueIndex]
  const btn = $('#favBtn')
  // 实心状态由 #favBtn.on 的 CSS 规则决定，只切类
  btn.classList.toggle('on', Boolean(cur && isFav(cur)))
}

function renderFavorites() {
  $('#favHint').textContent = state.favorites.length ? `${state.favorites.length} 首` : '双击列表里的歌收藏'
  renderTrackList($('#favList'), state.favorites)
}

$('#favBtn').addEventListener('click', () => {
  const cur = state.queue[state.queueIndex]
  if (!cur) return toast('未在播放')
  toggleFavorite(cur)
})

/* ---------- 歌词时差 / 导入 ---------- */

// 取歌词并整理成「可直接渲染」的行：导入的本地歌词优先，网络歌词过滤旁白、合并翻译。
// 播放和「没播放时先展示歌词」都走这一份，行为才一致。
async function fetchLyricLines(track) {
  if (!track) return []
  const imported = lyricImports[track.id]
  if (imported) return window.Lyrics.parseLRC(imported)
  const r = await mb.lyric(track.id)
  if (!r.ok) return []
  // 旁白/制作信息（作词、作曲、混音……）在主面板里也过滤掉。
  // 这类行没有逐字时间，走整行填充层，Webkit 下两层字距稍有差异就会看出重影。
  const lines = window.Lyrics.build(r.data.lrc, r.data.yrc).filter((l) => !isNarration(l.text))
  // 双语歌词：把翻译合并到对应行
  if (r.data.tlyric) {
    const tr = window.Lyrics.parseLRC(r.data.tlyric)
    if (tr.length) {
      for (const line of lines) {
        const t = tr.find((x) => Math.abs(x.time - line.time) < 0.3)
        if (t && t.text) line.text = line.text + '\n' + t.text
      }
    }
  }
  return lines
}

// 还没开始播放时也把当前曲目的歌词铺出来（不再显示「点击播放开始」）
async function previewLyrics(track) {
  if (!track || !lyricsRenderer) return
  lyricsRenderer.clear(loadingHTML('歌词加载中…'))
  const lines = await fetchLyricLines(track)
  const cur = state.queue[state.queueIndex]
  if (!cur || cur.id !== track.id) return
  lyricBase = lines
  lyricOffset = lyricOffsets[track.id] || 0
  updateOffsetLabel()
  applyLyricData()
  // 没在播放时也把第一句点亮，否则整块歌词都是灰的，看着像没加载出来
  if (lyricsRenderer.data.length) lyricsRenderer.tick(Math.max(0, lyricsRenderer.data[0].time))
}


// 每首歌单独记时差和导入的歌词：换歌不串，回来还在
const lyricOffsets = {}
const lyricImports = {}
let lyricBase = []
let lyricOffset = 0
let reloadLyrics = null

function updateOffsetLabel() {
  const el = $('#lyricOffsetVal')
  if (el) el.textContent = (lyricOffset > 0 ? '+' : '') + lyricOffset.toFixed(1) + 's'
}

// 只挪歌词时间，不动播放进度：整行和逐字时间都一起平移
function applyLyricData() {
  const shifted = lyricBase.map((l) => ({
    ...l,
    time: Math.max(0, l.time + lyricOffset),
    words: l.words ? l.words.map((w) => ({ ...w, t: Math.max(0, w.t + lyricOffset) })) : null,
  }))
  lyricsRenderer.set(shifted)
}

function adjustLyricOffset(delta) {
  const cur = state.queue[state.queueIndex]
  if (!cur || !lyricBase.length) return toast('还没有歌词')
  lyricOffset = Math.round((lyricOffset + delta) * 10) / 10
  lyricOffsets[cur.id] = lyricOffset
  updateOffsetLabel()
  applyLyricData()
  toast(`歌词${delta > 0 ? '延后' : '提前'} ${Math.abs(delta)}s（当前 ${lyricOffset.toFixed(1)}s）`)
}

$('#lyricBack').addEventListener('click', () => adjustLyricOffset(-0.5))
$('#lyricFwd').addEventListener('click', () => adjustLyricOffset(0.5))
$('#lyricImport').addEventListener('click', () => $('#lyricFile').click())
$('#lyricReset').addEventListener('click', () => {
  const cur = state.queue[state.queueIndex]
  if (!cur) return toast('未在播放')
  delete lyricImports[cur.id]
  delete lyricOffsets[cur.id]
  lyricOffset = 0
  updateOffsetLabel()
  if (reloadLyrics) reloadLyrics() // 只重拉歌词，不打断播放
  toast('已恢复网络歌词')
})

$('#lyricFile').addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0]
  e.target.value = ''
  if (!file) return
  const reader = new FileReader()
  reader.onload = () => {
    const text = String(reader.result || '')
    const parsed = window.Lyrics.parseLRC(text)
    if (!parsed.length) return toast('这段文本里没有可识别的 LRC 歌词')
    const cur = state.queue[state.queueIndex]
    if (!cur) return toast('未在播放')
    lyricImports[cur.id] = text
    lyricBase = parsed
    lyricOffset = lyricOffsets[cur.id] || 0
    updateOffsetLabel()
    applyLyricData()
    toast(`已导入 ${parsed.length} 行歌词`)
  }
  reader.onerror = () => toast('读取歌词文件失败')
  reader.readAsText(file)
})

/* ---------- 底部音谱 / 歌词滚轮 ---------- */

const spectrumCanvas = $('#spectrumCanvas')
let specPhase = 0

// 真实频谱：<audio> 接进 WebAudio，AnalyserNode 拿 FFT 数据，竖条才是真波形而不是算出来的
let audioCtx = null
let analyser = null
let audioSrcNode = null
let freqData = null
let specBars = null
let webAudioTried = false
let webAudioOk = false
// 音频输出设备是否已经确认不可用（无声卡 / 音频服务没跑）。
// 一旦确认为 true，就不再尝试任何 WebAudio 接线 —— 接进一个起不来的 AudioContext，
// 媒体元素的时钟和声音会一起卡住，严重时把整个渲染进程拖死。
let audioDeviceDead = false

// 把 <audio> 接进 WebAudio 取 FFT。只在 src 指向本地 blob（同源）时调用：
// 跨域直链一旦接进图里，WebKit 会按“污染源”处理 —— 声音变没、频谱全是 0。
//
// 一个 MediaElementAudioSourceNode 只能建一次：同一个元素第二次 createMediaElementSource
// 会直接抛 InvalidStateError。所以用 audioSrcNode 记住当前接的是哪个元素，
// 只有元素真的换了（resetPlainAudio）才重建。
function attachAnalyser() {
  // Linux 版没有音谱：连 AudioContext 都不会建，这里直接短路
  if (!SPECTRUM_SUPPORTED) return false
  // 音谱没开就彻底不碰 WebAudio：不建 source 节点、不接图。
  // 播放完全走原生媒体管线，这条路上不存在「图与管线互锁」的可能。
  if (!state.spectrum) return false
  // 设备已经确认起不来：接进去只会让时钟一起停住
  if (audioDeviceDead) return false
  if (!audioCtx) return false
  // 只有真正 running 的上下文才能接管媒体元素。
  // 这一条是整个修复的关键：suspended（尤其是 resume 失败、底层设备打不开）的上下文
  // 一旦把 <audio> 接进去，媒体管线会等一个永远不来的音频时钟，play() 就此挂住，
  // 渲染进程跟着卡死，表现就是「点播放整个窗口变白」。
  if (audioCtx.state !== 'running') return false
  if (!analyser) {
    try {
      const src = audioCtx.createMediaElementSource(audio)
      audioSrcNode = src
      analyser = audioCtx.createAnalyser()
      analyser.fftSize = 2048 // 分辨率 ~21Hz，低频段才不至于几根条共用一个 bin
      analyser.smoothingTimeConstant = 0.58
      src.connect(analyser)
      analyser.connect(audioCtx.destination)
      freqData = new Uint8Array(analyser.frequencyBinCount)
      webAudioOk = true
      mb.log('webaudio: 已接入实时频谱')
      return true
    } catch (e) {
      mb.log('webaudio 接入失败 ' + e.message)
      return false
    }
  }
  return true
}

// 设备起不来时只处理一次：关掉音谱、摘图、给用户一句人话
function markAudioDeviceDead(reason) {
  if (audioDeviceDead) return
  audioDeviceDead = true
  mb.log('音频设备不可用，切换到无声模式：' + reason)
  const wasOn = Boolean(state.spectrum)
  if (wasOn) setSpectrum(false)
  toast(
    wasOn
      ? '系统没有可用的音频输出设备，已关闭实时音谱'
      : '系统没有可用的音频输出设备，播放只有画面'
  )
}

// 建 / 唤醒 AudioContext。只允许在同步用户手势里调用（点击），否则会一直 suspended。
// 返回 Promise<boolean>：只有上下文**真的 running** 才给 true。
// 调用方必须等到 true 再去 attachAnalyser —— 否则会拿着一个开不起来的上下文去接管
// 媒体元素，把播放时钟一起拖死（见 attachAnalyser 里的说明）。
function ensureAudioContext() {
  if (!SPECTRUM_SUPPORTED) return Promise.resolve(false)
  if (!state.spectrum) return Promise.resolve(false)
  if (audioDeviceDead) return Promise.resolve(false)
  if (!audioCtx) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext
      if (!AC) {
        markAudioDeviceDead('浏览器不支持 WebAudio')
        return Promise.resolve(false)
      }
      audioCtx = new AC()
      mb.log('webaudio: context 已建立 state=' + audioCtx.state)
    } catch (e) {
      mb.log('webaudio 建立失败 ' + e.message)
      markAudioDeviceDead(e && e.message ? e.message : String(e))
      return Promise.resolve(false)
    }
  }
  if (audioCtx.state === 'running') return Promise.resolve(true)
  return audioCtx.resume().then(
    () => {
      mb.log('webaudio: resumed ' + audioCtx.state)
      if (audioCtx.state !== 'running') {
        markAudioDeviceDead('context 未能进入 running')
        return false
      }
      return true
    },
    (e) => {
      mb.log('webaudio: resume 失败 ' + e)
      markAudioDeviceDead(e && e.message ? e.message : String(e))
      return false
    }
  )
}

// 上下文可能在首次点击时已经建好，这里只负责把上下文唤醒
function ensureAudioRunning() {
  if (!SPECTRUM_SUPPORTED || !state.spectrum || audioDeviceDead) return false
  if (audioCtx && audioCtx.state !== 'running') audioCtx.resume().catch(() => {})
  return webAudioOk
}

function resizeSpectrum() {
  if (!spectrumCanvas) return
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const w = Math.round(spectrumCanvas.clientWidth * dpr)
  const h = Math.round(spectrumCanvas.clientHeight * dpr)
  if (w > 0 && h > 0 && (spectrumCanvas.width !== w || spectrumCanvas.height !== h)) {
    spectrumCanvas.width = w
    spectrumCanvas.height = h
  }
}

// 参考酷我桌面歌词：一排等宽等距的细竖条，全部踩在同一条底线上往上长，
// 高度是多峰包络（中间几个峰、两端自然收到零），横贯面板 100% 宽、贴在最底部。
function hexAlpha(color, alpha) {
  const c = String(color || '').trim()
  if (/^#[0-9a-f]{6}$/i.test(c)) {
    const n = parseInt(c.slice(1), 16)
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`
  }
  return c
}

// 竖条从低到高排：第 0 根 = 低频，最后一根 = 高频，不做镜像。
// 频段只取 1k~8kHz。左边界一路从 60 → 560 往上抬过来的：560 以下全是 DC 泄漏加鼓/贝斯的
// 宽包络，560~1k 这段能量照样饱和到 byte 顶格，十几根条画出来是一模一样的平顶墙，
// 属于纯噪声采样——没有起伏就没有信息量，直接裁掉，剩下的频段铺满全宽。
// 8k 以上基本没能量，同样是齐平的矮条，一起不取。
const SPEC_FMIN = 1000
const SPEC_FMAX = 8000

// 分位数近似：值域 [0, ~2]（补了 tilt 之后可能略超 1），64 个桶够用且无分配。
// 每帧都跑，不能有垃圾产生 —— 否则 GC 一抖，音谱和进度条会一起卡一下。
const SPEC_BUCKETS = 64
const specHist = new Uint16Array(SPEC_BUCKETS)
function quantileOf(arr, q) {
  specHist.fill(0)
  let maxV = 0
  for (let i = 0; i < arr.length; i++) if (arr[i] > maxV) maxV = arr[i]
  if (maxV <= 0) return 0
  const scale = (SPEC_BUCKETS - 1) / maxV
  for (let i = 0; i < arr.length; i++) {
    let b = (arr[i] * scale) | 0
    if (b < 0) b = 0
    else if (b > SPEC_BUCKETS - 1) b = SPEC_BUCKETS - 1
    specHist[b]++
  }
  const target = arr.length * q
  let acc = 0
  for (let b = 0; b < SPEC_BUCKETS; b++) {
    acc += specHist[b]
    if (acc >= target) return (b / (SPEC_BUCKETS - 1)) * maxV
  }
  return maxV
}

function computeBars(n, playing) {
  if (!specBars || specBars.length !== n) specBars = new Float32Array(n)

  if (analyser && freqData && playing) {
    analyser.getByteFrequencyData(freqData)
    const nyq = (audioCtx && audioCtx.sampleRate ? audioCtx.sampleRate : 44100) / 2
    const binHz = nyq / freqData.length
    const ratio = SPEC_FMAX / SPEC_FMIN
    let raw = new Float32Array(n)
    for (let k = 0; k < n; k++) {
      const f0 = SPEC_FMIN * Math.pow(ratio, k / n)
      const f1 = SPEC_FMIN * Math.pow(ratio, (k + 1) / n)
      let b0 = Math.floor(f0 / binHz)
      let b1 = Math.ceil(f1 / binHz)
      b0 = Math.min(freqData.length - 1, Math.max(0, b0))
      b1 = Math.min(freqData.length, Math.max(b0 + 1, b1))
      let peak = 0
      for (let b = b0; b < b1; b++) if (freqData[b] > peak) peak = freqData[b]
      // 音乐能量天然往高频掉，不补的话右半截整体趴着；补到 1+0.85t 才让每根条都有内容
      const tilt = 1 + 0.85 * (k / Math.max(1, n - 1))
      raw[k] = (peak / 255) * tilt
    }
    // 平滑一遍：单 bin 跳变画成竖条是毛刺，太花也不像频谱
    const sm = new Float32Array(n)
    for (let k = 0; k < n; k++) {
      const a = raw[Math.max(0, k - 1)]
      const c = raw[Math.min(n - 1, k + 1)]
      sm[k] = a * 0.25 + raw[k] * 0.5 + c * 0.25
    }
    // 音乐能量几乎都挤在 byte 0.45~1.0 这一段（byte 本身就是 dB 线性映射），
    // 直接画出来整排一样高、等于没采样。按本帧 3/97 分位把这段铺满高度差，
    // 每根条才落在一段有信息量的区间里。下限取 3 分位（不是 8）：
    // 取高了低频那段整片压到 0.08，看着就是一排等高的死条；gamma 0.55 再把弱频段抬起来。
    //
    // 分位数改用 64 桶直方图近似，不再每帧 Array.from(...).sort()：
    // 每帧排序 200 个元素外加一次数组分配，在软件渲染的 Linux 上跟 canvas 绘制叠起来
    // 会吃掉相当一部分帧预算，切歌那一瞬直接顶到掉帧。直方图是 O(n)，无分配。
    const lo = quantileOf(sm, 0.03) || 0.45
    const hi = quantileOf(sm, 0.97) || 1
    const span = Math.max(0.1, hi - lo)
    // 整体高度跟着响度走：安静段落整排矮下去，而不是被拉满
    const loud = Math.min(1, Math.max(0.45, (hi - 0.4) / 0.26))
    for (let k = 0; k < n; k++) {
      const norm = Math.min(1, Math.max(0, (sm[k] - lo) / span))
      const v = (0.08 + 0.92 * Math.pow(norm, 0.72)) * loud
      // 上得快、落得慢，才有音浪的手感
      specBars[k] = Math.max(v, specBars[k] * 0.86)
    }
    return
  }

  // 停顿 / 没有实时数据：缓慢回落，不留残影
  if (!playing) {
    for (let i = 0; i < n; i++) specBars[i] = Math.max(0.08, specBars[i] * 0.9)
    return
  }
  // 兜底：拿不到真实数据时用模拟起伏，同样左低右高的倾斜
  for (let i = 0; i < n; i++) {
    const t = i / Math.max(1, n - 1)
    const wob =
      0.5 +
      0.3 * Math.sin(specPhase * 1.6 + t * 9.4) +
      0.2 * Math.sin(specPhase * 2.7 - t * 17.3)
    specBars[i] = Math.min(1, (0.35 + 0.5 * Math.max(0, wob)) * (1 - 0.35 * t))
  }
}

// 真正的「在出声」判定：只看 audio.paused 不够 —— 缓存刚落地、src 换成 blob 后
// paused 立刻变 false，但音频还没开始泵数据，此刻 analyser 会吐出一次瞬态（听感上
// 就是「脉冲闪一下又停」）。改成要求 currentTime 连续推进若干帧、且没在 seek，
// 才允许取 FFT 数据，开头那段只让旧高度自然回落。
let specLastTime = -1
let specSteadyFrames = 0
let specArmed = false // 这一轮已经过完热身、进过正常采样
const SPEC_WARMUP_FRAMES = 12 // ≈200ms @60fps，换曲后必须连续推进这么久才采样
const SPEC_RESUME_FRAMES = 3 // 暂停再继续只防一下起播的爆音
// 起播后头一秒 currentTime 基本不动、音频管线还在补首个缓冲，这段 FFT 全是假的
// （听感上就是「停一下才开始走进度」，那一秒音谱的脉冲就是它）。进度真的走过
// 这么久之后才开放采样。
const SPEC_MIN_POS = 0.9

function spectrumPlaying() {
  // readyState < HAVE_FUTURE_DATA 说明还在补数据，这时候的 FFT 只有噪声
  if (!audio || audio.paused || audio.seeking || audio.readyState < 3) {
    specSteadyFrames = 0
    return false
  }
  const ct = audio.currentTime
  // 换曲 / 拖进度导致时间倒退：重新热身，别拿上一首的残影接着画
  const advanced = ct > specLastTime + 0.0005
  const jumped = ct < specLastTime - 0.25
  specLastTime = ct
  if (jumped) {
    specSteadyFrames = 0
    specArmed = false
    return false
  }
  // 新载入的歌：等进度真正走起来（越过起播那段静默）再采样；续播不受影响
  if (!specArmed && ct < SPEC_MIN_POS) {
    specSteadyFrames = 0
    return false
  }
  const need = specArmed ? SPEC_RESUME_FRAMES : SPEC_WARMUP_FRAMES
  if (!advanced) return specSteadyFrames > need
  specSteadyFrames++
  if (specSteadyFrames > need) {
    specArmed = true
    return true
  }
  return false
}

// 换曲时清一次：热身计数归零，竖条回到底线，别让上一首的残影接着画
function resetSpectrumSampling() {
  specLastTime = -1
  specSteadyFrames = 0
  specArmed = false
  if (specBars) specBars.fill(0.08)
}

function drawSpectrum() {
  requestAnimationFrame(drawSpectrum)
  if (!SPECTRUM_SUPPORTED || !spectrumCanvas || !state.spectrum) return
  const w = spectrumCanvas.width
  const h = spectrumCanvas.height
  if (!w || !h) return
  const ctx = spectrumCanvas.getContext('2d')
  ctx.clearRect(0, 0, w, h)
  const playing = spectrumPlaying()
  specPhase += playing ? 0.05 : 0.014
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const accent =
    getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#e5484d'

  const step = 5 * dpr // 条距
  const barW = 2.2 * dpr // 条宽
  const baseY = h - 2 * dpr // 所有竖条共用的底线：贴着面板最底
  const maxH = h * 0.7 // 最高条的像素高度
  const n = Math.max(4, Math.floor(w / step))
  const gap = (w - n * step) / 2 // 两端留白，保证 100% 铺满又不贴边

  computeBars(n, playing)

  const grad = ctx.createLinearGradient(0, baseY - maxH, 0, baseY)
  grad.addColorStop(0, hexAlpha(accent, playing ? 0.95 : 0.55))
  grad.addColorStop(0.55, hexAlpha(accent, playing ? 0.82 : 0.45))
  grad.addColorStop(1, hexAlpha(accent, playing ? 0.6 : 0.3))

  const path = () => {
    ctx.beginPath()
    for (let i = 0; i < n; i++) {
      const bh = Math.max(barW, Math.min(1, specBars[i]) * maxH)
      const x = gap + i * step + step / 2
      ctx.moveTo(x, baseY)
      ctx.lineTo(x, baseY - bh)
    }
  }

  ctx.save()
  ctx.lineWidth = barW
  ctx.lineCap = 'round'
  ctx.strokeStyle = grad
  // 柔光垫一层：加粗 + 低透明度，比 shadowBlur 便宜得多（后者在 WKWebView 里会拖死渲染进程）
  ctx.save()
  ctx.lineWidth = barW * 2.6
  ctx.globalAlpha = 0.14
  path()
  ctx.stroke()
  ctx.restore()

  path()
  ctx.stroke()

  // 左右两端淡出：用 destination-in 把两侧 alpha 擦掉，和歌词上下淡出同一个观感。
  // 走 canvas 而不是 CSS mask：mask 挂在容器上时 WebKit 会跳过容器的 transform 过渡
  // （音谱开关就变成「啪」一下消失），所以上下淡出也一起在这里画。
  const fade = ctx.createLinearGradient(0, 0, w, 0)
  fade.addColorStop(0, 'rgba(0,0,0,0)')
  fade.addColorStop(0.1, 'rgba(0,0,0,1)')
  fade.addColorStop(0.9, 'rgba(0,0,0,1)')
  fade.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.save()
  ctx.globalCompositeOperation = 'destination-in'
  ctx.fillStyle = fade
  ctx.fillRect(0, 0, w, h)
  ctx.restore()

  // 顶端再淡一层：竖条最高处不硬邦邦地撞到画布上沿（同样的 destination-in，取交集）
  const vfade = ctx.createLinearGradient(0, 0, 0, h)
  vfade.addColorStop(0, 'rgba(0,0,0,0)')
  vfade.addColorStop(0.3, 'rgba(0,0,0,1)')
  ctx.save()
  ctx.globalCompositeOperation = 'destination-in'
  ctx.fillStyle = vfade
  ctx.fillRect(0, 0, w, h)
  ctx.restore()
  ctx.restore()
}
drawSpectrum()

// 歌词区滚轮：renderer 内部维护手动偏移，自动切行时不会被拽回去
$('#lyricsScroll').addEventListener(
  'wheel',
  (e) => {
    e.preventDefault()
    lyricsRenderer.scrollBy(e.deltaY * 0.6)
  },
  { passive: false }
)

$('#lyricLocate').addEventListener('click', () => {
  lyricsRenderer.resetUserScroll()
  if (lyricsRenderer.current >= 0) lyricsRenderer.scrollTo(lyricsRenderer.current)
  toast('已回到当前播放位置')
})

/* ---------- 播放器 ---------- */

function setNowPlaying(track) {
  $('#npTitle').textContent = track ? track.name : '未在播放'
  $('#npArtist').textContent = track ? track.artist : '—'
  // 没封面时留空串：CSS 的 --cover-ph 占位音符会显示，不会是一块纯色
  $('#npCover').style.backgroundImage = cover(track ? track.cover : '')
  const lc = $('#lyricsCover')
  if (lc) lc.style.backgroundImage = cover(track ? track.cover : '')
  // 面板底色：当前封面放大高斯模糊（CSS 里 blur + 压暗两层的变量）
  const panel = document.querySelector('.lyrics-panel')
  if (panel) panel.style.setProperty('--np-cover', track ? cover(track.cover, '500y500') : '')
  $('#lyricsTitle').textContent = track ? track.name : '未在播放'
  $('#lyricsSub').textContent = track ? `${track.artist}${track.album ? ' · ' + track.album : ''}` : ''
  // 时长兜底：音频要等 blob 下来才有 duration，没开始播时进度条右侧只能是 00:00，
  // 看着像"这首歌没有时长"。先用接口给的 duration（毫秒）填上，元数据到了再被 tickLoop 覆盖。
  const known = track && Number(track.duration) > 0 ? track.duration / 1000 : 0
  $('#durTime').textContent = fmtTime(known)
  $('#curTime').textContent = fmtTime(0)
  $('#progressFill').style.width = '0%'
  $('#progressKnob').style.left = '0%'
  updateFavButton()
  highlightPlaying()
}

// 同一份列表里同名/同 id 的歌可能有两行，高亮只留第一行
function dedupePlaying(scope) {
  const rows = scope.querySelectorAll('.row-item.playing')
  for (let i = 1; i < rows.length; i++) rows[i].classList.remove('playing')
}

function highlightPlaying() {
  const cur = state.queue[state.queueIndex]
  // 只按 id 认歌：之前按标题文字比对，搜「晴天」时同名的一排全被点亮了
  const boxes = new Set()
  $$('.row-item').forEach((row) => {
    row.classList.toggle('playing', Boolean(cur) && row.dataset.tid === String(cur.id))
    if (row.parentElement) boxes.add(row.parentElement)
  })
  boxes.forEach(dedupePlaying)
  renderQueue()
}

async function playFrom(tracks, index) {
  state.queue = tracks.slice()
  state.queueIndex = index
  save()
  playCurrent()
}

// 立刻停掉当前这首：切歌后新歌要等 Rust 下载完才能播，这几秒不能还在放上一首。
//
// 这里只做 pause()，绝不碰 src。两个原因：
//   1) `removeAttribute('src') + load()` 会让 WebKitGTK 背后的 GStreamer 在主线程同步
//      把整条 pipeline 拆到 NULL —— 要等所有 sink 线程收尾。切歌时上一首往往还在填缓冲，
//      两边互等，窗口直接僵住。
//   2) 换成 data: 空音频同样要拆一次管线，而且本工程的 CSP 是 `media-src https: blob:`，
//      data: 不在白名单里，一赋值就被拦，白跑一次注定失败的加载。
// pause() 已经让声音停干净了；等新歌 blob 就绪时一次性替换 src，过渡最平滑。
// 旧的 blob URL 也先留着 —— src 还指着它，提前 revoke 会让元素直接报错。
function stopAudio() {
  clearPlayWatchdog()
  try {
    audio.pause()
  } catch (_) {}
  delete audio.dataset.resumeAt
  audio._wasPlaying = false
  $('#progressFill').style.width = '0%'
  $('#progressKnob').style.left = '0%'
  $('#curTime').textContent = '00:00'
}

function playCurrent() {
  const track = state.queue[state.queueIndex]
  if (!track) return
  const token = ++playToken
  playRetried = false
  stopAudio()
  setNowPlaying(track)
  // 先把封面切成「加载中」：转唱片要等真的放出声才转（见 bindAudio 的 playing 回调）
  $('#npCover').classList.remove('spin')
  setTrackLoading(true)

  const drawLyrics = async () => {
    lyricsRenderer.clear(loadingHTML('歌词加载中…'))
    const lines = await fetchLyricLines(track)
    if (token !== playToken) return
    lyricBase = lines
    lyricOffset = lyricOffsets[track.id] || 0
    updateOffsetLabel()
    applyLyricData()
  }
  reloadLyrics = drawLyrics

  const drawBarrage = async () => {
    if (!state.barrageOn) return barrage.setComments([])
    const r = await mb.comments(track.id, { limit: 60 })
    if (token !== playToken) return
    if (!r.ok) return
    // 评论页自己在翻页，别被弹幕这批数据覆盖掉分页状态
    if (!$('#view-comments').classList.contains('active')) {
      currentComments = { hot: r.data.hot, latest: r.data.latest }
    }
    const seen = new Set()
    const pool = [...r.data.hot, ...r.data.latest].filter((c) => {
      const key = c.user + '|' + c.content
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    window.__commentCache = pool
    barrage.setComments(pool)
  }

  drawLyrics()
  drawBarrage()
  if ($('#view-comments').classList.contains('active')) loadComments(track.id)

  mb.songUrl(track.id, state.quality).then((r) => {
    if (token !== playToken) return
    const d = r.ok ? r.data : null
    if (!d || !d.url) {
      toast('该歌曲无法播放（可能需会员或无版权）')
      $('#npCover').classList.remove('spin')
      setTrackLoading(false)
      setTimeout(() => nextTrack(true), 1200)
      return
    }
    ensureAudioRunning()
    audio.volume = state.volume
    mb.log(`audio src ${d.url.slice(0, 60)}…`)

    const fail = (err) => {
      // NotSupportedError 多半是地址被 ATS/CSP 拦掉或源站 4xx
      const map = {
        1: '加载被中断',
        2: '网络错误',
        3: '解码失败',
        4: '音频无法加载（地址被拦或已失效）',
      }
      const code = audio.error ? audio.error.code : 0
      clearPlayWatchdog()
      // 只有设备确实起不来、且错误码指向「源不支持 / 没报错」时才归因到设备。
      // 否则网络、解码失败会被误报成「没有音频设备」，反而更难查。
      if (audioDeviceDead && (code === 0 || code === 4)) {
        toast('系统没有可用的音频输出设备，无法播放声音')
      } else {
        toast('播放失败：' + (map[code] || (err && err.message) || '未知错误'))
      }
      mb.log(`audio error code=${code} msg=${err && err.message} src=${d.url.slice(0, 60)}`)
      $('#npCover').classList.remove('spin')
      setTrackLoading(false)
    }

    // 直连：把地址直接交给元素，GStreamer 边下边放，不用等整首下完。
    // 音谱已在 Linux 上移除，不再需要同源 blob —— 少了「先整首下载再起播」和
    // 「播放期间靠 IPC 喂数据」这两段，起播快，也不会有喂不上导致的 underrun。
    if (sourceMode() === 'direct') {
      setAudioSrc(d.url, 'direct')
      armPlayWatchdog(token, d.url)
      audio.play().catch(fail)
      return
    }

    // 音频走 Rust 抓整首 → blob 再播放。原因：跨域直链接进 WebAudio 会被判污染，
    // 声音没了、频谱还全是 0；blob 是同源，AnalyserNode 才拿得到真数据。
    loadTrackBlob(track.id, d.url, token)
      .then((blobUrl) => {
        // 下载期间已经切歌了：这个 blob 没人要，得自己回收，否则一直占内存
        if (token !== playToken) {
          URL.revokeObjectURL(blobUrl)
          return
        }
        if (!blobUrl) throw new Error('音频数据为空')
        // 旧 blob 先记着，等新 src 生效后再延迟回收：
        // 立刻 revoke 会让还挂在元素上的旧资源报错，甚至打断 GStreamer 的收尾。
        const prevUrl = audioBlobUrl
        audioBlobUrl = blobUrl
        resetSpectrumSampling()
        // 顺序：先把 <audio> 接进 WebAudio 图，再给 src、再 play。
        // 反过来（先 src + play 再 createMediaElementSource）会让元素先接到默认输出，
        // 等再接进图时 WebKitGTK 要把已经在跑的管道拆了重连 —— 声音断一下，有时整条管线停住。
        attachAnalyser()
        setAudioSrc(blobUrl, 'blob')
        if (prevUrl) setTimeout(() => URL.revokeObjectURL(prevUrl), 8000)
        if (state.spectrum && !audioDeviceDead && audioCtx && audioCtx.state !== 'running') {
          audioCtx.resume().catch(() => {})
        }
        armPlayWatchdog(token, blobUrl)
        audio.play().catch(fail)
      })
      .catch((err) => {
        if (token !== playToken) return
        // 抓不到就退回直连（放弃实时频谱，音谱回退模拟波形），至少歌能放。
        // 注意这里必须显式传 0：新歌一定从头放，绝不能继承上一首的播放位置。
        mb.log('audio blob 失败，回退直连 ' + (err && err.message))
        resetPlainAudio(false, 0)
        resetSpectrumSampling()
        setAudioSrc(d.url, 'direct-fallback')
        armPlayWatchdog(token, d.url)
        audio.play().catch(fail)
      })
  })
}

// 取整首歌：Rust 负责下载 + 落盘缓存，前端按 256KB 分片要，拼成 Uint8Array 再做 blob。
//
// 为什么必须分片而不能一次要完：Tauri 的 IPC 返回值只能走 JSON 里的一条字符串。
// 整首 8MB 会变成 11MB base64 —— 前端要 JSON.parse 一遍、atob 一遍、再逐字节写进
// Uint8Array 八百多万次，全部压在主线程。ARM 设备上能连着堵好几秒，而 WebKit 的
// WebProcess 长时间不应答 UI 进程就会被杀掉，用户看到的就是「点了播放直接白板」。
// 分片把同样的总量拆到几十次事件循环里，每次只堵几十毫秒，进程不会被判死。
const CHUNK = 256 * 1024
// 防御：异常大的缓存文件（坏文件 / 下错内容）直接判失败，不去分配几十 MB
const MAX_AUDIO_BYTES = 96 * 1024 * 1024

// 把一片 base64 解到 out 的指定偏移，返回实际写入字节数
function b64ToBytes(b64, out, off, max) {
  const bin = atob(b64)
  const n = Math.min(bin.length, max)
  for (let i = 0; i < n; i++) out[off + i] = bin.charCodeAt(i)
  return n
}

async function loadTrackBlob(id, url, token) {
  const prep = await mb.audioPrepare(id, url)
  if (!prep.ok) throw new Error(prep.error || '音频下载失败')
  const total = Number(prep.data) || 0
  if (!total) throw new Error('音频数据为空')
  if (total > MAX_AUDIO_BYTES) throw new Error('音频体积异常，已放弃加载')

  const out = new Uint8Array(total)
  let off = 0
  while (off < total) {
    // 下载这几秒里用户可能已经换歌了：剩下的往返没必要再打
    if (token !== playToken) throw new Error('已切换歌曲')
    const r = await mb.audioChunk(id, off, CHUNK)
    if (!r.ok || r.data === undefined) throw new Error(r.error || '音频分片读取失败')
    if (!r.data) break
    const take = b64ToBytes(r.data, out, off, total - off)
    if (!take) break
    off += take
    // 显式让出一轮宏任务：invoke 的 promise 在某些路径上是微任务，光靠 await 不能保证
    // 画面有机会重绘。这里给一帧的机会，加载中动画才不至于冻住。
    await new Promise((r) => setTimeout(r, 0))
  }

  if (off < 4096) throw new Error('音频数据不完整')
  mb.log(`audio blob ${off}/${total}B`)
  return URL.createObjectURL(new Blob([out.subarray(0, off)], { type: 'audio/mpeg' }))
}

// 事件绑成函数：万一要换掉 <audio> 元素（比如从 WebAudio 图里退出来）能重新绑一遍
function bindAudio(el) {
  el.addEventListener('loadedmetadata', () => {
    // 时长拿不到（0）时不覆盖接口给的时长
    if (!el.duration || !isFinite(el.duration)) return
    $('#durTime').textContent = fmtTime(el.duration)
  })
  // 起播探针收尾：currentTime 第一次真正往前走，说明解码 + 管线 + sink 全通了。
  // 和 src 赋值时刻的差值就是「点下去到出声」的真实耗时，blob / direct 各记一份，
  // 排查「点了半天不响」时不用再猜是哪一段慢。
  el.addEventListener('timeupdate', () => {
    if (el._firstTick || el.currentTime <= 0.05) return
    el._firstTick = true
    if (audioSrcAt) {
      mb.log(`audio 起播耗时 ${Math.round(performance.now() - audioSrcAt)}ms mode=${el.dataset.mode || '?'}`)
    }
  })
  // 遮挡 / 最小化时 WebKit 会停掉 requestAnimationFrame，进度和歌词就冻在原地，
  // 窗口再出现时「唰」地跳到当前句 —— 看起来就是「歌词和声音完全对不上」。
  // timeupdate 不受可见性影响（约 4Hz），rAF 停摆时用它兜底把界面拉回正确位置。
  el.addEventListener('timeupdate', () => {
    if (performance.now() - lastPaint < 400) return
    lastPaint = performance.now()
    paintTime(el.currentTime || 0)
  })
  el.addEventListener('ended', () => nextTrack())
  el.addEventListener('play', () => {
    renderPlayIcon()
    if (state.spectrum && !audioDeviceDead && audioCtx && audioCtx.state !== 'running') {
      audioCtx.resume().catch(() => {})
    }
  })
  // 真出声了才收掉加载态：'play' 只是「想放」，blob 还没解出来时它照样会触发，
  // 拿它收转圈会出现「转圈没了但仍然没声音」的空窗
  el.addEventListener('playing', () => {
    // 真的出声了，看门狗可以撤了
    clearPlayWatchdog()
    // 这条是排查「点了没反应」时最关键的一行：有它就说明解码和管线都通了
    mb.log(`audio playing t=${(el.currentTime || 0).toFixed(2)}`)
    setTrackLoading(false)
    $('#npCover').classList.add('spin')
  })
  el.addEventListener('pause', () => {
    // 加载中那次 pause 是 playCurrent 里 stopAudio() 顺带触发的（事件是异步派发的，
    // 一定晚于 setTrackLoading(true) 才跑到），不是用户按了暂停。这时既不能撤掉加载态，
    // 也不能把图标切回三角 —— 否则加载的几秒里就是「▶ + 转圈」，看着像没点动
    if (trackLoading) return
    $('#npCover').classList.remove('spin')
    renderPlayIcon()
  })
  // 播放健康度：卡顿与「跳段」的现场证据全在这几个事件上。
  //   waiting / stalled → 管线在等数据（blob 读不出、网络、解码跟不上）
  //   ended 提前到     → 解码提前收尾，会直接触发自动切下一首
  //   emptied / abort  → src 被换掉或被中断
  //   seeking / seeked → 位置被外部改过
  // 之前这些一个都没记，出问题只能靠用户描述猜，绕了很多弯路。
  for (const ev of ['waiting', 'stalled', 'ended', 'emptied', 'abort', 'seeking', 'seeked', 'ratechange']) {
    el.addEventListener(ev, () => {
      mb.log(`audio ${ev} t=${(el.currentTime || 0).toFixed(2)} ready=${el.readyState}`)
    })
  }
}
bindAudio(audio)

// 存活心跳：WebKitGTK 的渲染进程崩掉后窗口会变成白板，宿主进程却还活着。
// 每秒报到一次，Rust 侧 45s 收不到就重新导航把 WebProcess 拉起来。
// 用 setTimeout 串行而不是 setInterval —— 主线程被堵住时心跳必须跟着停，
// 这样「卡死」才会被识别出来；setInterval 会把积压的回调在恢复后一口气全发出去。
;(function beat() {
  if (mb.heartbeat) mb.heartbeat()
  setTimeout(beat, 1000)
})()

// 播放健康度采样：每 30 秒记一条「播放位置 + 单调时钟」。
// 两者一比就知道音频有没有丢样本 —— Δt 明显小于 Δwall 就是管线在掉数据，
// 这时候 currentTime 跑得比听到的声音快，歌词自然越走越前。这是排查
// 「卡顿 / 跳段 / 歌词不同步」最直接的一条证据，正常播放时几乎是静默的。
let healthAt = 0
;(function health() {
  setTimeout(health, 5000)
  if (audio.paused || audio.readyState < 2) return
  const now = performance.now()
  if (healthAt && now - healthAt < 30000) return
  healthAt = now
  const t = audio.currentTime || 0
  const dur = Number.isFinite(audio.duration) ? audio.duration.toFixed(1) : '?'
  mb.log(`audio t=${t.toFixed(1)} dur=${dur} wall=${(now / 1000).toFixed(1)} ready=${audio.readyState}`)
})()

// 启动先问一次有没有音频输出设备。无头虚拟机 / 容器 / 精简系统上常常没有，
// 这种环境里「点了播放没反应」很容易被当成卡死。确认没有就彻底不碰 WebAudio。
// 原生播放不受影响：GStreamer 在无声卡时会退到虚拟 sink，进度 / 歌词照常走。
if (mb.audioOutputAvailable) {
  mb.audioOutputAvailable().then((r) => {
    if (!r || !r.ok) return
    if (r.data !== false) return
    audioDeviceDead = true
    mb.log('系统没有音频输出设备，本次运行不启用 WebAudio')
    if (state.spectrum) {
      state.spectrum = false
      save()
      applySettingsUI()
    }
  })
}

// 退回普通播放：媒体源已接进 WebAudio 却拿不到本地 blob 时，只能换一个新元素，
// 否则跨域直链在 WebAudio 里会静音。换完音谱走模拟波形。
//
// 关键点：`<audio>` 一旦被 createMediaElementSource 接管，它的输出就永久改走 WebAudio 图，
// 单纯 disconnect 节点**不会**把声音还给默认输出（这是规范行为，不是 WebKit 的 bug）。
// 所以要恢复直连只能换元素。keepBlob=true 时保留当前 blob URL（超时重播要用）。
function detachGraph() {
  try {
    if (audioSrcNode) audioSrcNode.disconnect()
  } catch (_) {}
  try {
    if (analyser) analyser.disconnect()
  } catch (_) {}
  audioSrcNode = null
  analyser = null
  freqData = null
  webAudioOk = false
}

// resumeAt：换元素后要从哪继续。默认 0（从头），只有「同一首歌重试」才传当前位置。
// 早前这里无条件取旧元素的 currentTime，于是「取 blob 失败 → 回退直链」时会带着
// 上一首的进度（日志里出现过 t=94.01 直接开播）—— 用户看到的就是「歌从中间开始」。
function resetPlainAudio(keepBlob, resumeAt = 0) {
  if (!analyser && !audioSrcNode) return
  const at = Number(resumeAt) > 0 ? Number(resumeAt) : 0
  const wasPlaying = !audio.paused
  detachGraph()
  const el = new Audio()
  el.volume = state.volume
  bindAudio(el)
  try {
    audio.pause()
  } catch (_) {}
  // 刻意不 removeAttribute('src')：这个元素已经 disconnect、马上要被丢掉，
  // 再让 GStreamer 拆一次管线只是白白在主线程上等一轮收尾。
  audio = el
  if (!keepBlob && audioBlobUrl) {
    URL.revokeObjectURL(audioBlobUrl)
    audioBlobUrl = null
  }
  if (at > 0) audio.dataset.resumeAt = String(at)
  else delete audio.dataset.resumeAt
  if (wasPlaying) audio._wasPlaying = true
}

// 起播看门狗：WebAudio 图和 GStreamer 在某些 Linux 环境里会互相卡住 ——
// 元素 load 完了、时间也在走，但一声不出，加载转圈永远转下去。
// 这种时候不该让用户干等：超时就把图摘掉，换元素用同一个 blob 重播（放弃实时频谱）。
// 只在「还没出过声」时动手，正常播放时会被 'playing' 事件按时清掉。
function clearPlayWatchdog() {
  if (playWatchdog) {
    clearTimeout(playWatchdog)
    playWatchdog = null
  }
}

// 元数据还没到就设 currentTime 会被元素忽略（此时 duration 还是 NaN），
// 所以要等 loadedmetadata 再定位，否则「续播」实际是从头放。
function seekWhenReady(el, at) {
  if (!(at > 0)) return
  const apply = () => {
    try {
      el.currentTime = at
    } catch (_) {}
  }
  if (el.readyState >= 1) return apply()
  el.addEventListener('loadedmetadata', apply, { once: true })
}

function armPlayWatchdog(token, url) {
  clearPlayWatchdog()
  playWatchdog = setTimeout(() => {
    playWatchdog = null
    if (token !== playToken || !trackLoading) return
    // 时钟已经往前走 = 真出声了，看门狗收工
    if (audio.currentTime > 0.2) return
    if (playRetried) {
      // 重建过一次还是没起来：别再让人干等，明确说一句
      mb.log(`起播仍失败 mode=${audio.dataset.mode} ready=${audio.readyState}`)
      setTrackLoading(false)
      toast('播放失败，可以试试下一首')
      return
    }
    playRetried = true
    const at = audio.currentTime || 0
    mb.log(`起播超时（9s 未出声），重建管线重试 mode=${audio.dataset.mode} ready=${audio.readyState}`)
    resetPlainAudio(true, at)
    setAudioSrc(url, audio.dataset.mode)
    seekWhenReady(audio, at)
    // 再给一轮 9 秒：源站握手慢的时候第一次经常刚好差一点
    armPlayWatchdog(token, url)
    audio.play().catch((err) => {
      mb.log('重试仍失败 ' + (err && err.message))
      setTrackLoading(false)
      toast('播放失败，可以试试下一首')
    })
  }, 9000)
}

// 把「当前位置」画到界面上：进度条 + 时间 + 歌词。raf 和 timeupdate 两条路都调它。
let lastPaint = 0
function paintTime(t) {
  if (!seeking) {
    const dur = audio.duration || 0
    const p = dur ? Math.min(1, t / dur) : 0
    $('#progressFill').style.width = (p * 100).toFixed(2) + '%'
    $('#progressKnob').style.left = (p * 100).toFixed(2) + '%'
    $('#curTime').textContent = fmtTime(t)
    if (dur) $('#durTime').textContent = fmtTime(dur)
  }
  if (lyricsRenderer) lyricsRenderer.tick(t)
}

function tickLoop(ts) {
  // 50ms（20fps）的刷新率已经够进度条和逐字歌词跟手了。
  // 原来每帧（60fps）都改一次样式：进度条宽度 + 游标 left + 两个时间文本 +
  // 当前行每个字的 --p，软件渲染的 WebKitGTK 上等于每 16ms 强制排版一次。
  // 主线程长期满载时，媒体管线拿不到该有的时机，听感就是卡顿。
  const now = ts || performance.now()
  if (!lastPaint || now - lastPaint >= 50) {
    lastPaint = now
    paintTime(audio.currentTime || 0)
  }
  rafProgress = requestAnimationFrame(tickLoop)
}
rafProgress = requestAnimationFrame(tickLoop)

function nextTrack(auto = false) {
  if (!state.queue.length) return
  if (state.mode === 'single' && auto) {
    audio.currentTime = 0
    audio.play().catch(() => {})
    return
  }
  if (state.mode === 'shuffle') {
    state.queueIndex = Math.floor(Math.random() * state.queue.length)
  } else {
    state.queueIndex = (state.queueIndex + 1) % state.queue.length
  }
  save()
  playCurrent()
}

function prevTrack() {
  if (!state.queue.length) return
  state.queueIndex = (state.queueIndex - 1 + state.queue.length) % state.queue.length
  save()
  playCurrent()
}

function enqueue(track) {
  state.queue.push(track)
  if (state.queueIndex < 0) state.queueIndex = 0
  save()
  renderQueue()
}

function renderQueue() {
  const box = $('#queueList')
  const total = state.queue.length
  box.innerHTML = ''
  if (!total) {
    box.innerHTML = '<div class="empty">播放列表是空的</div>'
  } else {
    state.queue.forEach((t, i) => {
      const el = document.createElement('div')
      el.className = 'q-item' + (i === state.queueIndex ? ' playing' : '')
      el.innerHTML = `
        <div class="q-idx">${i + 1}</div>
        <div class="q-cover"></div>
        <div class="q-text">
          <div class="q-title">${escapeHTML(t.name)}</div>
          <div class="q-artist">${escapeHTML(t.artist)}</div>
        </div>`
      el.querySelector('.q-cover').style.backgroundImage = cover(t.cover, '80y80')
      el.addEventListener('click', () => {
        state.queueIndex = i
        save()
        playCurrent()
        renderQueue()
      })
      box.appendChild(el)
    })
  }
  $('#queueCount').textContent = total > 99 ? '99+' : String(total)
  $('#queueCount').classList.toggle('hidden', total === 0)
  $('#queueTotal').textContent = total ? `共 ${total} 首` : ''
}

/* 底部抽屉开合 */
const queueSheet = $('#queuePanel')
function setQueueOpen(open) {
  // 只保留单向：开歌词面板会收起播放列表；反过来开播放列表不收起歌词（列表浮在歌词上）
  queueSheet.classList.toggle('open', open)
  queueSheet.setAttribute('aria-hidden', open ? 'false' : 'true')
  $('#queueBtn').classList.toggle('active', open)
  if (open) {
    const cur = queueSheet.querySelector('.q-item.playing')
    if (cur) cur.scrollIntoView({ block: 'nearest' })
  }
}
const queueIsOpen = () => queueSheet.classList.contains('open')
$('#queueBtn').addEventListener('click', () => setQueueOpen(!queueIsOpen()))
$('#lyricsBtn').addEventListener('click', () => setOverlay(!state.overlay))
$('#closeQueue').addEventListener('click', () => setQueueOpen(false))

// 只有在用户开了音谱时，第一次点击才需要把 AudioContext 建起来并 resume ——
// 只有同步的用户手势能唤醒它。（放在 playCurrent 的 Promise 链里建，上下文会一直
// suspended，频谱和声音都没有）
// 音谱默认关，这条路径平时根本不执行：不建上下文，也就不会去碰音频设备。
document.addEventListener(
  'click',
  () => {
    if (!state.spectrum) return
    ensureAudioContext()
  },
  true
)

$('#playBtn').addEventListener('click', () => {
  // 加载中按一下 = 撤掉这次加载。此时按钮显示的是「暂停」，按下去理应能停
  // （token++ 让在飞的下载回来发现自己过期，自己回收 blob）
  if (trackLoading) {
    playToken++
    stopAudio()
    setTrackLoading(false)
    return
  }
  if (!audio.src) {
    const cur = state.queue[state.queueIndex]
    if (cur) playCurrent()
    else toast('队列是空的')
    return
  }
  if (audio.paused) audio.play().catch(() => {})
  else audio.pause()
})
$('#nextBtn').addEventListener('click', () => nextTrack())
$('#prevBtn').addEventListener('click', prevTrack)
$('#modeBtn').addEventListener('click', () => {
  state.mode = { list: 'single', single: 'shuffle', shuffle: 'list' }[state.mode]
  updateModeLabel()
  save()
})
$('#clearQueue').addEventListener('click', () => {
  state.queue = []
  state.queueIndex = -1
  audio.pause()
  audio.removeAttribute('src')
  save()
  renderQueue()
  setNowPlaying(null)
})

/* 进度拖动 */
const progressEl = $('#progress')
function seekAt(clientX) {
  const rect = progressEl.getBoundingClientRect()
  const p = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
  if (Number.isFinite(audio.duration) && audio.duration > 0) {
    audio.currentTime = p * audio.duration
    $('#progressFill').style.width = (p * 100).toFixed(2) + '%'
    $('#progressKnob').style.left = (p * 100).toFixed(2) + '%'
  }
}
progressEl.addEventListener('pointerdown', (e) => {
  seeking = true
  progressEl.setPointerCapture(e.pointerId)
  seekAt(e.clientX)
})
progressEl.addEventListener('pointermove', (e) => {
  if (seeking) seekAt(e.clientX)
})
progressEl.addEventListener('pointerup', () => {
  seeking = false
})

$('#volume').addEventListener('input', (e) => {
  state.volume = +e.target.value
  audio.volume = state.volume
  save()
})
$('#volBtn').addEventListener('click', () => {
  state.volume = state.volume > 0 ? 0 : 1
  audio.volume = state.volume
  $('#volume').value = state.volume
  save()
})

/* ---------- 评论 ---------- */

const COMMENT_PAGE = 30

async function loadComments(songId) {
  commentSongId = songId
  commentToken++
  commentOffset = { hot: 0, latest: 0 }
  commentEnded = { hot: false, latest: false }
  commentLoading = false
  currentComments = { hot: [], latest: [] }
  $('#commentTotal').textContent = ''
  $('#commentList').innerHTML = `<div class="empty">${loadingHTML()}</div>`
  await fetchComments(true)
}

// 翻页：offset 续拉「最新」；「热门」只有第一页，翻到底就提示切最新
async function fetchComments(reset) {
  if (!commentSongId || commentLoading) return
  let tab = currentCommentTab
  if (!reset && commentEnded[tab]) return
  const token = commentToken
  commentLoading = true
  if (!reset) renderComments() // 先把「加载中…」显示出来
  const r = await mb.comments(commentSongId, {
    limit: COMMENT_PAGE,
    offset: reset ? 0 : commentOffset[tab],
  })
  if (token !== commentToken) return
  commentLoading = false
  if (!r.ok) {
    if (reset) $('#commentList').innerHTML = '<div class="empty">加载失败，稍后再试</div>'
    else renderComments()
    return
  }
  const data = r.data || {}
  const total = Number(data.total) || 0
  if (total) $('#commentTotal').textContent = `共 ${total} 条`
  if (reset) {
    currentComments = { hot: data.hot || [], latest: data.latest || [] }
    commentOffset = { hot: currentComments.hot.length, latest: currentComments.latest.length }
    // 热门评论是接口固定返回的一小批，续拉也只会拿到空，直接标记到底
    commentEnded.hot = true
    // 评论太少时接口不给热门（hot 为空），直接落到「最新」，别让页面空着
    if (!currentComments.hot.length && currentComments.latest.length && currentCommentTab === 'hot') {
      currentCommentTab = 'latest'
      tab = 'latest'
      $$('#commentTabs button').forEach((x) => x.classList.toggle('active', x.dataset.tab === 'latest'))
    }
    commentEnded.latest = total ? currentComments.latest.length >= total : currentComments.latest.length < COMMENT_PAGE
  } else {
    const fresh = (tab === 'hot' ? data.hot : data.latest) || []
    const seen = new Set(currentComments[tab].map((c) => c.id))
    const add = fresh.filter((c) => !seen.has(c.id))
    currentComments[tab] = currentComments[tab].concat(add)
    commentOffset[tab] += fresh.length
    if (!fresh.length || !add.length) commentEnded[tab] = true
    if (total && currentComments[tab].length >= total) commentEnded[tab] = true
  }
  if (tab === currentCommentTab) {
    renderComments()
    // 一屏都没撑满时「上滑」永远触发不到，主动再拉一页
    const box = $('#commentList')
    if (!commentEnded[tab] && box.scrollHeight <= box.clientHeight + 4) {
      setTimeout(() => fetchComments(false), 40)
    }
  }
}

function commentFootText() {
  const tab = currentCommentTab
  if (commentLoading) return '加载中…'
  if (!(currentComments[tab] || []).length) return ''
  if (commentEnded[tab]) return tab === 'hot' ? '热门评论就这些 · 切到「最新」看更多' : '没有更多了'
  return '继续上滑加载更多'
}

function renderComments() {
  const box = $('#commentList')
  const list = currentComments[currentCommentTab] || []
  const keep = box.scrollTop
  box.innerHTML = ''
  if (!list.length) {
    box.innerHTML = `<div class="empty">${commentLoading ? loadingHTML() : '暂无评论'}</div>`
    return
  }
  for (const c of list) {
    const el = document.createElement('div')
    el.className = 'comment'
    el.innerHTML = `
      <div class="c-avatar"></div>
      <div class="c-body">
        <div class="c-top"><span class="c-user">${escapeHTML(c.user)}</span><span class="c-time">${relTime(c.time)}</span></div>
        <div class="c-text">${escapeHTML(c.content)}</div>
        ${c.replied ? `<div class="c-replied">${escapeHTML(c.replied)}</div>` : ''}
      </div>
      <button class="c-like ${c.liked ? 'liked' : ''}">
        <svg viewBox="0 0 24 24"><path d="M7 10l4-6a2 2 0 0 1 2.6 2.2L13 10h4.6a2 2 0 0 1 2 2.4l-1.2 6A2 2 0 0 1 16.4 20H7M7 10H4v10h3"/></svg>
        <span>${c.likedCount || ''}</span>
      </button>`
    el.querySelector('.c-avatar').style.backgroundImage = cover(c.avatar, '80y80')
    el.querySelector('.c-like').addEventListener('click', async () => {
      const track = state.queue[state.queueIndex]
      if (!track) return
      if (!profile) return toast('登录后才能点赞')
      const on = !c.liked
      c.liked = on
      c.likedCount = Math.max(0, (c.likedCount || 0) + (on ? 1 : -1))
      const btn = el.querySelector('.c-like')
      btn.classList.toggle('liked', on)
      btn.querySelector('span').textContent = c.likedCount || ''
      const r = await mb.likeComment(track.id, c.id, on)
      if (!r.ok || (r.data && r.data.code && r.data.code !== 200)) toast('点赞同步失败')
      // 弹幕里同一条评论也要跟着变
      const pool = window.__commentCache || []
      const hit = pool.find((x) => x.id === c.id)
      if (hit) {
        hit.liked = on
        hit.likedCount = c.likedCount
        if (barrage) barrage.setComments(pool.slice())
      }
    })
    box.appendChild(el)
  }
  const text = commentFootText()
  if (text) {
    const foot = document.createElement('div')
    foot.className = 'comment-foot'
    // 状态类不能叫 loading：全局 .loading 是 inline-flex（给转圈+文字用的），
    // 挂在页脚上会让整块收缩成文字宽度，居中就没了
    if (commentLoading) foot.classList.add('is-loading')
    else if (commentEnded[currentCommentTab]) foot.classList.add('end')
    else {
      foot.classList.add('clickable')
      foot.title = '点击加载下一页'
      foot.addEventListener('click', () => fetchComments(false))
    }
    foot.innerHTML = commentLoading ? loadMoreHTML() : escapeHTML(text)
    box.appendChild(foot)
  }
  // 重绘（点赞、点赞同步）别把滚动位置带回去
  box.scrollTop = keep
}

function relTime(ms) {
  const diff = Date.now() - ms
  const min = diff / 60000
  if (min < 1) return '刚刚'
  if (min < 60) return Math.floor(min) + ' 分钟前'
  const hr = min / 60
  if (hr < 24) return Math.floor(hr) + ' 小时前'
  const day = hr / 24
  if (day < 30) return Math.floor(day) + ' 天前'
  const y = new Date(ms)
  return `${y.getFullYear()}-${String(y.getMonth() + 1).padStart(2, '0')}-${String(y.getDate()).padStart(2, '0')}`
}

$$('#commentTabs button').forEach((b) =>
  b.addEventListener('click', () => {
    currentCommentTab = b.dataset.tab
    $$('#commentTabs button').forEach((x) => x.classList.toggle('active', x === b))
    renderComments()
    // 切过去是空的（比如热门没数据）就补拉一页
    if (!currentComments[currentCommentTab].length && !commentEnded[currentCommentTab]) {
      fetchComments(false)
    }
  })
)

// 评论列表上滑到底自动翻页（离底部 180px 就开始拉，滚动手感更连续）
$('#commentList').addEventListener('scroll', () => {
  const box = $('#commentList')
  if (commentLoading || commentEnded[currentCommentTab]) return
  if (!currentComments[currentCommentTab].length) return
  if (box.scrollTop + box.clientHeight >= box.scrollHeight - 180) fetchComments(false)
})

$('#commentsBtn').addEventListener('click', () => {
  const track = state.queue[state.queueIndex]
  if (!track) return toast('未在播放')
  setLyricsOpen(false)
  switchView('comments')
  loadComments(track.id)
})

/* ---------- 账号 ---------- */

$$('#spectrumSelect button').forEach((b) =>
  b.addEventListener('click', () => {
    setSpectrum(b.dataset.spectrum === 'on')
    toast(state.spectrum ? '音谱已开启' : '音谱已关闭')
  })
)

async function refreshAccount() {
  const r = await mb.account()
  profile = r.ok ? r.data : null
  const nameEl = $('#accountName')
  const avatarEl = $('#accountAvatar')
  if (profile) {
    nameEl.textContent = profile.nickname
    avatarEl.style.backgroundImage = cover(profile.avatarUrl, '60y60')
    $('#accountBtn').title = `${profile.nickname}（点击展开账号菜单）`
    mb.likedPlaylist(profile.userId).then((res) => {
      if (res.ok) likedPlaylistId = res.data
    })
  } else {
    nameEl.textContent = '未登录'
    avatarEl.style.backgroundImage = 'none'
    $('#accountBtn').title = '登录网易云'
  }
  updateDataInfo()
}

function closeAccountMenu() {
  $('#accountMenu').classList.remove('open')
}

$('#accountBtn').addEventListener('click', async (e) => {
  e.stopPropagation()
  if (profile) {
    const menu = $('#accountMenu')
    if (!menu.classList.contains('open')) {
      // 挂在 body 上的固定定位菜单：按头像按钮的实际位置落位
      const r = $('#accountBtn').getBoundingClientRect()
      menu.style.left = Math.round(r.left) + 'px'
      menu.style.top = Math.round(r.bottom + 6) + 'px'
    }
    menu.classList.toggle('open')
    return
  }
  toast('正在打开登录窗口…')
  const r = await mb.login()
  if (r.ok && r.data && r.data.ok) {
    await refreshAccount()
    toast('登录成功：' + (profile ? profile.nickname : ''))
  } else {
    toast('未完成登录')
  }
})

async function doLogout() {
  await mb.logout()
  profile = null
  likedPlaylistId = null
  closeAccountMenu()
  closeDrawer()
  await refreshAccount()
  toast('已退出登录')
}

// 头像菜单：退出走本地动作，其余直接开网易云对应网页
$('#accountMenu').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]')
  if (!btn) return
  e.stopPropagation()
  const act = btn.dataset.act
  closeAccountMenu()
  if (act === 'logout') return doLogout()
  const uid = (profile && profile.userId) || ''
  const links = {
    home: `https://music.163.com/#/user/home?id=${uid}`,
    msg: 'https://music.163.com/#/msg',
    level: 'https://music.163.com/#/user/level',
    settings: 'https://music.163.com/#/user/update',
  }
  const url = links[act]
  if (!url) return
  if ((act === 'home' || act === 'level') && !uid) {
    return toast('登录后才能查看')
  }
  const r = await mb.openUrl(url)
  if (!r.ok) toast('打开失败：' + r.error)
})

/* ---------- 设置抽屉 ---------- */

function openDrawer() {
  $('#settingsDrawer').classList.add('open')
  $('#drawerMask').classList.add('open')
  updateDataInfo()
}
function closeDrawer() {
  $('#settingsDrawer').classList.remove('open')
  $('#drawerMask').classList.remove('open')
}
$('#settingsBtn').addEventListener('click', openDrawer)
$('#closeSettings').addEventListener('click', closeDrawer)
$('#drawerMask').addEventListener('click', closeDrawer)

// 点设置面板外面收起（遮罩负责挡住内容区；这里兜住点击穿透/层级例外）
document.addEventListener('click', (e) => {
  if (!$('#settingsDrawer').classList.contains('open')) return
  if (e.target.closest('#settingsDrawer, #settingsBtn, #accountBtn, #accountMenu')) return
  closeDrawer()
})

// 点头像菜单外面收起
document.addEventListener('click', (e) => {
  if (!e.target.closest('#accountBtn, #accountMenu')) closeAccountMenu()
  if (ap && !e.target.closest('.accent-panel, #accentPick')) closeAccentPanel()
})

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeDrawer(); closeAccountMenu(); closeAccentPanel(); closeUpdate() }
  if (e.key === ' ' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'TEXTAREA') {
    e.preventDefault()
    $('#playBtn').click()
  }
})

// 皮肤列表：单击选中。自定义卡片例外——单击就弹选图：
// 没图时是「选一张」，已经有图且正在用时是「换一张」，不必先双击再发现没反应
$$('#skinGrid button').forEach((b) => {
  b.addEventListener('click', () => {
    const next = b.dataset.skin
    if (next === 'custom') {
      // 先切到 custom（已有图就直接用那张图，没图则让氛围渐变先顶上），再开文件选择
      if (state.skin !== 'custom') {
        state.skin = 'custom'
        state.accent = ''
        save()
        applySkin()
        applySettingsUI()
      }
      $('#skinImageFile').click()
      return
    }
    // 换皮肤 = 换整套配色，主题色回到该皮肤的默认值；点同一张不算切换
    if (next !== state.skin) state.accent = ''
    state.skin = next
    save()
    applySkin()
    applySettingsUI()
  })
})

// 主题色：预设色板
$$('#accentPresets button[data-accent]').forEach((b) =>
  b.addEventListener('click', () => {
    state.accent = b.dataset.accent
    save()
    applySkin()
    syncAccentUI()
  })
)
// 主题色：自定义取色（应用内小面板，比 macOS 原生取色器 NSPanel 更贴这套皮）
$('#accentPick').addEventListener('click', (e) => {
  e.stopPropagation()
  openAccentPanel()
})

/* ---------- 主题色取色面板 ----------
   不用 <input type="color">：WKWebView 会拉出系统的 NSColorPanel，
   一个灰色大浮窗，跟这套深色皮肤完全不搭，而且没法放「跟随皮肤」这种入口。
   自己画：SV 方块（白→色相 横轴，黑 纵轴）+ 色相条，拖动实时改 --accent。 */
let ap = null // { el, h, s, v, dot, hdot, hex }

function hsvToHex(h, s, v) {
  const c = v * s
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const m = v - c
  const seg = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][Math.floor(h / 60) % 6]
  const to = (n) => Math.round((n + m) * 255).toString(16).padStart(2, '0')
  return '#' + to(seg[0]) + to(seg[1]) + to(seg[2])
}

function hexToHsv(hex) {
  const h = String(hex || '').replace('#', '')
  if (!/^[0-9a-f]{6}$/i.test(h)) return { h: 0, s: 1, v: 1 }
  const r = parseInt(h.slice(0, 2), 16) / 255
  const g = parseInt(h.slice(2, 4), 16) / 255
  const b = parseInt(h.slice(4, 6), 16) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  let hue = 0
  if (d) {
    if (max === r) hue = ((g - b) / d) % 6
    else if (max === g) hue = (b - r) / d + 2
    else hue = (r - g) / d + 4
    hue *= 60
    if (hue < 0) hue += 360
  }
  return { h: hue, s: max ? d / max : 0, v: max }
}

function closeAccentPanel() {
  if (!ap) return
  ap.el.remove()
  ap = null
}

function openAccentPanel() {
  closeAccentPanel()
  const anchor = $('#accentPick').getBoundingClientRect()
  const cur = hexToHsv(effectiveAccent())
  const el = document.createElement('div')
  el.className = 'accent-panel'
  el.innerHTML = `
    <div class="ap-sv"><i class="ap-white"></i><i class="ap-black"></i><span class="ap-dot"></span></div>
    <div class="ap-hue"><span class="ap-hdot"></span></div>
    <div class="ap-foot"><b class="ap-hex"></b><button type="button" class="ap-follow">跟随皮肤</button></div>`
  document.body.appendChild(el)

  // 面板贴着彩虹色块出现，超出窗口就往上/往左挪
  const r = el.getBoundingClientRect()
  let left = anchor.right - r.width
  let top = anchor.bottom + 8
  if (top + r.height > window.innerHeight - 8) top = anchor.top - r.height - 8
  left = Math.max(8, Math.min(left, window.innerWidth - r.width - 8))
  el.style.left = left + 'px'
  el.style.top = Math.max(8, top) + 'px'

  ap = {
    el,
    h: cur.h, s: cur.s, v: cur.v,
    dot: el.querySelector('.ap-dot'),
    hdot: el.querySelector('.ap-hdot'),
    hex: el.querySelector('.ap-hex'),
  }

  const sv = el.querySelector('.ap-sv')
  const hue = el.querySelector('.ap-hue')
  const paint = () => {
    sv.style.background = `hsl(${ap.h}, 100%, 50%)`
    ap.dot.style.left = ap.s * 100 + '%'
    ap.dot.style.top = (1 - ap.v) * 100 + '%'
    ap.dot.style.background = hsvToHex(ap.h, ap.s, ap.v)
    ap.hdot.style.left = (ap.h / 360) * 100 + '%'
    const hex = hsvToHex(ap.h, ap.s, ap.v)
    ap.hex.textContent = hex.toUpperCase()
    state.accent = hex
    applySkin()
    syncAccentUI()
  }

  const pickSV = (e) => {
    const b = sv.getBoundingClientRect()
    ap.s = Math.min(1, Math.max(0, (e.clientX - b.left) / b.width))
    ap.v = 1 - Math.min(1, Math.max(0, (e.clientY - b.top) / b.height))
    paint()
  }
  const pickHue = (e) => {
    const b = hue.getBoundingClientRect()
    ap.h = Math.min(1, Math.max(0, (e.clientX - b.left) / b.width)) * 360
    paint()
  }
  const drag = (target, fn) => {
    target.addEventListener('pointerdown', (e) => {
      e.preventDefault()
      target.setPointerCapture(e.pointerId)
      fn(e)
      const move = (ev) => fn(ev)
      const up = () => {
        target.removeEventListener('pointermove', move)
        target.removeEventListener('pointerup', up)
        save()
      }
      target.addEventListener('pointermove', move)
      target.addEventListener('pointerup', up)
    })
  }
  drag(sv, pickSV)
  drag(hue, pickHue)

  el.querySelector('.ap-follow').addEventListener('click', () => {
    state.accent = '' // 空 = 跟皮肤自带
    save()
    applySkin()
    syncAccentUI()
    closeAccentPanel()
  })
  paint()
  el.addEventListener('click', (e) => e.stopPropagation())
}

// 自定义背景图：不再模糊，按 Retina 屏取更大边长（2200px）保证清晰，仍然控制在 localStorage 能接受的大小
function compressImage(file, maxEdge, quality) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.onload = () => {
      const img = new Image()
      img.onerror = () => reject(new Error('图片解析失败'))
      img.onload = () => {
        let { width: w, height: h } = img
        const scale = Math.min(1, maxEdge / Math.max(w, h))
        w = Math.max(1, Math.round(w * scale))
        h = Math.max(1, Math.round(h * scale))
        const cvs = document.createElement('canvas')
        cvs.width = w
        cvs.height = h
        cvs.getContext('2d').drawImage(img, 0, 0, w, h)
        try {
          resolve(cvs.toDataURL('image/jpeg', quality || 0.8))
        } catch (err) {
          reject(err)
        }
      }
      img.src = reader.result
    }
    reader.readAsDataURL(file)
  })
}

// 双击自定义卡片（或首次上传）都会走到这里；传完自动切到 custom 皮肤
$('#skinImageFile').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0]
  e.target.value = ''
  if (!file) return
  toast('正在处理图片…')
  try {
    const dataUrl = await compressImage(file, 2200, 0.86)
    state.skinImage = dataUrl
    state.skin = 'custom'
    save()
    applySkin()
    applySettingsUI()
    toast('背景图已应用')
  } catch (err) {
    toast('图片处理失败：' + (err && err.message ? err.message : '未知错误'))
  }
})
// 卡片右上角的 ×：清掉自定义图（不点名当前皮肤，清了就退回氛围渐变）
$('#skinCustomClear').addEventListener('click', (e) => {
  e.stopPropagation()
  state.skinImage = ''
  save()
  applySkin()
  applySettingsUI()
  toast('已清除自定义图')
})

/* ---------- 自定义下拉 ----------
   不用原生 <select>：macOS 深色下原生弹层是灰渐变块，跟界面完全不搭，
   而且没法让每个字选项用自己的字体渲染（选之前看不到效果）。
   面板挂在 body 上：抽屉是 transform:translateX + 内部 overflow-y:auto 的，
   放在抽屉里的绝对定位面板会被裁掉，getBoundingClientRect 也会受 transform 干扰。 */
const selects = new Map() // el -> { items, onPick }
let selMenu = null
let selOpenEl = null

function ensureSelMenu() {
  if (!selMenu) {
    selMenu = document.createElement('div')
    selMenu.className = 'sel-menu'
    document.body.appendChild(selMenu)
  }
  return selMenu
}

function buildSelect(el, items, onPick) {
  if (!el) return
  el.innerHTML =
    '<button type="button" class="sel-btn"><span class="sel-text"></span>' +
    '<svg class="sel-caret" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></button>'
  selects.set(el, { items, onPick })
  el.querySelector('.sel-btn').addEventListener('click', (e) => {
    e.stopPropagation()
    if (selOpenEl === el) closeSelect()
    else openSelect(el)
  })
}

function setSelect(el, key) {
  const rec = el && selects.get(el)
  if (!rec) return
  const it = rec.items.find((x) => x.key === key) || rec.items[0]
  el.dataset.value = it.key
  el.querySelector('.sel-text').textContent = it.name
}

function openSelect(el) {
  const rec = selects.get(el)
  if (!rec) return
  closeSelect()
  const menu = ensureSelMenu()
  menu.textContent = ''
  for (const it of rec.items) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'sel-opt' + (it.key === el.dataset.value ? ' active' : '')
    b.textContent = it.name
    if (it.css) b.style.fontFamily = it.css // 用自己的字体渲染，选之前就能看到效果
    b.addEventListener('click', (e) => {
      e.stopPropagation()
      closeSelect()
      setSelect(el, it.key)
      rec.onPick(it.key)
    })
    menu.appendChild(b)
  }
  const r = el.getBoundingClientRect()
  menu.style.width = r.width + 'px'
  menu.style.left = r.left + 'px'
  menu.classList.add('open')
  // 先显示再量高度：下方放不下就翻到上方
  const h = menu.offsetHeight
  const below = window.innerHeight - r.bottom - 10
  const above = r.top - 10
  const top = below >= h || below >= above ? r.bottom + 4 : Math.max(8, r.top - h - 4)
  menu.style.top = top + 'px'
  el.classList.add('open')
  selOpenEl = el
}

function closeSelect() {
  if (selOpenEl) selOpenEl.classList.remove('open')
  selOpenEl = null
  if (selMenu) selMenu.classList.remove('open')
}

document.addEventListener('click', () => closeSelect())
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeSelect()
})
window.addEventListener('scroll', () => closeSelect(), true)

// 选中项可能不在列表里（Linux 上与系统默认等效的预设被隐藏了，或者选的是
// 本次没枚举到的系统字体）：setSelect 会退回第一项，那显示就是在撒谎。
// key 本身仍然有效，所以直接按 key 还原显示名。
function markFontSelect(el, key) {
  setSelect(el, key)
  if (!el || el.dataset.value === key || !MBF.validKey(key)) return
  el.dataset.value = key
  el.querySelector('.sel-text').textContent = MBF.nameOf(key)
}

// 字体选择（主界面 + 桌面歌词）
// 下拉项按当前平台解析 css，选中之前就能看到真实效果；
// Linux 的系统字体是异步枚举回来的，到齐后要重建一次（见 boot）。
function buildFontSelects() {
  buildSelect($('#uiFontSelect'), MBF.items(), (key) => {
    state.uiFont = key
    save()
    applyFonts()
  })
  buildSelect($('#overlayFontSelect'), MBF.items(), (key) => setOverlayFont(key))
  markFontSelect($('#uiFontSelect'), state.uiFont || DEFAULT_FONT)
  markFontSelect($('#overlayFontSelect'), state.overlayFont || DEFAULT_FONT)
}
buildFontSelects()

$('#fontSize').addEventListener('input', (e) => {
  state.lyricSize = +e.target.value
  $('#fontSizeVal').textContent = state.lyricSize
  document.documentElement.style.setProperty('--lyric-size', state.lyricSize + 'px')
  lyricsRenderer && lyricsRenderer.scrollTo(lyricsRenderer.current)
  // 桌面歌词没单独设过字号时跟着走，滑杆也要跟着动
  $('#overlaySize').value = overlayFontSize()
  $('#overlaySizeVal').textContent = overlayFontSize()
  save()
})
$('#overlaySize').addEventListener('input', (e) => {
  state.overlaySize = +e.target.value
  $('#overlaySizeVal').textContent = state.overlaySize
  save()
})
$$('#accentSwatches button').forEach((b) =>
  b.addEventListener('click', () => setOverlayAccent(b.dataset.from, b.dataset.to))
)
$('#accentFrom').addEventListener('input', (e) => setOverlayAccent(e.target.value, overlayAccent().to))
$('#accentTo').addEventListener('input', (e) => setOverlayAccent(overlayAccent().from, e.target.value))
$$('#qualitySelect button').forEach((b) =>
  b.addEventListener('click', () => {
    state.quality = +b.dataset.br
    save()
    applySettingsUI()
    if (audio.src) playCurrent()
  })
)
// 实际画几条：开关关掉就是 0，但 state.barrageCount 保留，开关回来自动恢复
function barrageLanes() {
  return state.barrageOn ? state.barrageCount : 0
}
$$('#barrageCount button').forEach((b) =>
  b.addEventListener('click', () => {
    const n = +b.dataset.count
    if (n > 0) {
      state.barrageOn = true
      state.barrageCount = n
    } else {
      state.barrageOn = false // 只关掉，别把 n=0 写进条数
    }
    save()
    applySettingsUI()
    barrage.setLanes(barrageLanes())
    if (state.barrageOn) {
      const pool = window.__commentCache || []
      if (!pool.length) {
        const track = state.queue[state.queueIndex]
        if (track) {
          mb.comments(track.id, { limit: 60 }).then((r) => {
            if (!r.ok) return
            const seen = new Set()
            const list = [...r.data.hot, ...r.data.latest].filter((c) => {
              const key = c.user + '|' + c.content
              if (seen.has(key)) return false
              seen.add(key)
              return true
            })
            window.__commentCache = list
            barrage.setComments(list)
          })
        }
      } else {
        barrage.setComments(pool.slice())
      }
    }
  })
)
$('#barrageSpeed').addEventListener('input', (e) => {
  state.barrageSpeed = +e.target.value
  $('#barrageSpeedVal').textContent = state.barrageSpeed
  barrage.setSpeed(state.barrageSpeed)
  save()
})
$$('#alignSelect button').forEach((b) =>
  b.addEventListener('click', () => {
    state.overlayAlign = b.dataset.align
    save()
    applySettingsUI()
  })
)
$$('#overlaySelect button').forEach((b) =>
  b.addEventListener('click', async () => {
    const on = b.dataset.overlay === 'on'
    const ok = await setOverlay(on)
    if (ok) toast(on ? '桌面歌词已开启，可拖动到任意位置' : '桌面歌词已关闭')
  })
)
$('#barrageToggle').addEventListener('click', () => {
  state.barrageOn = !state.barrageOn
  save()
  applySettingsUI()
  barrage.setLanes(barrageLanes())
  if (state.barrageOn && window.__commentCache) barrage.setComments(window.__commentCache.slice())
})

// 面板左上角的音谱开关：和设置里的「音谱」是同一个 state，点哪边另一边都跟着变
$('#spectrumToggle').addEventListener('click', () => setSpectrum(!state.spectrum))

function updateDataInfo() {
  const info = window.__info || {}
  $('#dataInfo').innerHTML = [
    `版本 ${info.version || '-'} · Tauri ${info.tauri || '-'} · Rust`,
    `平台 ${info.platform || '-'}`,
    `登录 ${profile ? profile.nickname : '未登录'}`,
    `收藏 ${state.favorites.length} 首 · 队列 ${state.queue.length} 首`,
  ].join('<br>')
}

/* ---------- 导入 ---------- */

function parseImport(text) {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const m = line.split(/\s+[-–—]\s+/)
      if (m.length >= 2) return { name: m[0].trim(), artist: m.slice(1).join(' - ').trim() }
      return { name: line, artist: '' }
    })
}

$('#importBtn').addEventListener('click', async () => {
  const items = parseImport($('#importText').value)
  if (!items.length) return toast('没有可解析的行')
  const btn = $('#importBtn')
  btn.disabled = true
  const box = $('#importList')
  box.innerHTML = ''
  const found = []
  for (let i = 0; i < items.length; i++) {
    $('#importHint').textContent = `解析中 ${i + 1}/${items.length}`
    const q = items[i].artist ? `${items[i].name} ${items[i].artist}` : items[i].name
    const r = await mb.search(q, { limit: 3 })
    if (r.ok && r.data.length) {
      const best =
        r.data.find((t) => items[i].artist && t.artist.includes(items[i].artist)) || r.data[0]
      found.push(best)
    }
  }
  btn.disabled = false
  $('#importHint').textContent = `匹配到 ${found.length}/${items.length} 首`
  renderTrackList(box, found)
  window.__importTracks = found
  if (found.length) {
    const wrap = document.createElement('div')
    wrap.className = 'import-actions'
    const add = document.createElement('button')
    add.className = 'primary-btn'
    add.textContent = `全部加入队列（${found.length}）`
    add.onclick = () => {
      for (const t of found) enqueue(t)
      toast('已加入队列')
    }
    wrap.appendChild(add)
    box.parentElement.insertBefore(wrap, box)
  }
})

/* ---------- 窗口控制 / 键盘 ---------- */

// 无边框窗口：标题栏空白处按住就走系统原生拖动（光标和窗口 1:1，不会抖）。
// 按钮/输入框/搜索框留出来，不然点不到。
document.querySelector('.titlebar').addEventListener('mousedown', (e) => {
  if (e.button !== 0) return
  if (e.target.closest('button, input, .search-wrap')) return
  mb.window('drag')
})

$('#minBtn').addEventListener('click', () => mb.window('minimize'))
$('#maxBtn').addEventListener('click', () => mb.window('maximize'))
$('#closeBtn').addEventListener('click', () => mb.window('close'))
document.querySelector('.drag-region').addEventListener('dblclick', () => mb.window('maximize'))
$$('.rail-item').forEach((b) =>
  b.addEventListener('click', () => {
    // 歌单/榜单详情借的是搜索视图，点侧栏「搜索」得真的退回来：
    // 有关键词就重搜（doSearch 会自己清掉 currentCollection 和返回按钮），没有就回热搜空态
    if (b.dataset.view === 'search') {
      const kw = $('#searchInput').value.trim()
      if (kw) {
        // 关键词没变、也没停在歌单详情里：页面上还是上次的结果，
        // 直接把视图切回来即可。再打一次接口既慢，还会被风控成「操作频繁」
        const same = kw === lastSearchKeyword && searchKind === lastSearchKind && !lastSearchFailed
        if (same && !currentCollection) return switchView('search')
        return doSearch(kw)
      }
      if (currentCollection) {
        currentCollection = null
        renderCollectionActions()
        const back = $('#backBtn')
        if (back) back.remove()
      }
      switchView('search')
      resetSearchEmpty()
      return
    }
    switchView(b.dataset.view)
  })
)

$('#npBlock').addEventListener('click', (e) => {
  if (e.target.closest('button')) return // 收藏按钮不跟着弹面板
  setLyricsOpen(!lyricsOpen())
})
$('#closeLyrics').addEventListener('click', () => setLyricsOpen(false))

// 顶部横杠点一下收起（歌词面板和播放列表都这样）
$$('.queue-grip').forEach((grip) =>
  grip.addEventListener('click', () => {
    if (grip.closest('#lyricsSheet')) setLyricsOpen(false)
    else setQueueOpen(false)
  })
)

// 点面板外的留白也收起（面板铺满内容区后主要靠上面几种方式）
$('#lyricsSheet').addEventListener('click', (e) => {
  if (e.target.id === 'lyricsSheet') setLyricsOpen(false)
})

// 点外面收起（统一口径）：
// - 播放列表是右下角浮层，点内容区/标题栏任何地方都算「外面」
// - 歌词面板铺满内容区，只有顶部标题栏还算「外面」
// - 播放条是常驻控件，点它不算（否则调音量、拖进度都会顺手把面板关掉）
document.addEventListener('click', (e) => {
  if (e.target.closest('footer.player')) return
  if (queueIsOpen() && !e.target.closest('#queuePanel, #queueBtn')) setQueueOpen(false)
  // 设置齿轮/设置抽屉不算「外面」：调完主题回来还想接着看歌词面板，别顺手给收了
  if (
    lyricsOpen() &&
    e.target.closest('.titlebar') &&
    !e.target.closest('#settingsBtn, #settingsDrawer, #drawerMask')
  ) {
    setLyricsOpen(false)
  }
})

document.addEventListener('keydown', (e) => {
  const inField = ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)
  if (!inField && (e.metaKey || e.ctrlKey)) {
    if (e.key === 'ArrowRight') nextTrack()
    if (e.key === 'ArrowLeft') prevTrack()
    if (e.key.toLowerCase() === 'l') {
      e.preventDefault()
      setQueueOpen(!queueIsOpen())
    }
  }
  // Esc 优先收播放列表，其次收歌词面板
  if (e.key === 'Escape' && queueIsOpen() && $('#settingsDrawer').classList.contains('open') === false) {
    setQueueOpen(false)
  }
  if (e.key === 'Escape' && lyricsOpen()) setLyricsOpen(false)
})

/* ---------- 启动 ---------- */

/* ---------- 图片自检 ---------- */

function probeImage() {
  const src = imgUrl('https://p1.music.126.net/0SUEG8yDACfx0Bw2MYFv4Q==/109951170048519512.jpg', '200y200')
  const img = new Image()
  const t0 = Date.now()
  img.onload = () => mb.log(`img ok ${img.naturalWidth}x${img.naturalHeight} ${Date.now() - t0}ms ${src}`)
  img.onerror = () => mb.log(`img FAIL ${src}`)
  img.src = src
}

// 窗口尺寸自愈：macOS 会把上次的 frame 恢复回来，偶尔恢复成一个 100×100 的
// 残值（比配置里的 minWidth 880 还小），界面根本没法用，只能手动拖回来。
// 启动时量一次逻辑尺寸，小到不可能是正常窗口就重置成设计尺寸并居中。
async function healWindowSize() {
  try {
    // 用 WebView 的 CSS 视口尺寸判断：innerSize() 有时返回正常值，
    // 但窗口实际已被系统压成 104×99（macOS 恢复残值），量不到真实状况
    const w = window.innerWidth || 0
    const h = window.innerHeight || 0
    if (w >= 300 && h >= 200) return // 正常范围（含用户自己调小），不插手
    // 走 Rust 侧 win_control("heal-size")：前端 JS 的 setSize 在这个版本拿不到
    // LogicalSize 构造、传普通对象也不生效，Rust 侧 LogicalSize 最可靠
    await mb.window('heal-size')
    mb.log(`窗口视口异常 ${Math.round(w)}x${Math.round(h)}，已重置为 1040x680`)
  } catch (e) {
    mb.log('窗口自愈失败：' + ((e && e.message) || e))
  }
}

// macOS 偶尔会在窗口已经正常之后又把它缩回 104×99（恢复 frame 的残值），
// 只在 boot 时查一次挡不住，挂个低频巡检兜底。
function watchWindowSize() {
  setInterval(healWindowSize, 3000)
}

async function boot() {
  healWindowSize() // 不阻塞启动，量到残值再修
  watchWindowSize()
  // 平台结论必须最先落地：state 在模块加载时就 load() 过了（那时只有 UA 可猜），
  // 这里拿到宿主的答案后要再压一次，否则 Linux 上老配置里的 spectrum=true 会留下来。
  const platRes = mb.platformInfo ? await mb.platformInfo() : null
  const plat = platRes && platRes.ok ? platRes.data : null
  applyPlatform(plat)
  // 2.1.140 把 Linux 的字体栈补全之后，一个历史遗留冒了出来：老配置里存着
  // uiFont='kaiti'/'songti' 的，在 2.1.139 之前 Linux 上根本找不到这些族名，
  // 一直静默回退成思源黑体；2.1.140 起它们真的生效了 —— 14px 的界面文字
  // 立刻变成细楷/细宋，笔画细、字距散、压在壁纸上几乎糊成一片。
  // 这不是用户选的「现在这个样子」，所以一次性退回系统默认；想再用楷体，
  // 下拉里还在，只是不再由旧配置替用户决定。桌面歌词不动：那边字号 22px 起，
  // 楷体好看，也不存在小字糊的问题。
  if (IS_LINUX && !state.uiFontSans141) {
    if (state.uiFont === 'kaiti' || state.uiFont === 'songti') {
      state.uiFont = DEFAULT_FONT
      applyFonts()
    }
    state.uiFontSans141 = true
    save()
  }
  if (!SPECTRUM_SUPPORTED && state.spectrum) {
    state.spectrum = false
    save()
  }
  mb.log(
    `平台 os=${(plat && plat.os) || '?'} 音谱=${SPECTRUM_SUPPORTED} ` +
      `取源=${SOURCE_MODE_DEFAULT} ua=${navigator.userAgent}`
  )
  const infoRes = await mb.info()
  const info = (infoRes && infoRes.ok ? infoRes.data : null) || {}
  window.__info = info
  if (info.platform === 'darwin') document.body.classList.add('platform-darwin')
  $('#version').textContent = info.version ? 'v' + info.version : ''

  applyTheme()
  applySettingsUI()
  hideSpectrumUI()

  $('#lyricsSheet').style.display = 'none'
  lyricsRenderer = new window.Lyrics.Renderer($('#lyricsScroll'), $('#lyricsLines'))
  lyricsRenderer.clear('未在播放')
  // 点歌词某一行 → 播放位置跳到这一句
  lyricsRenderer.onPick = (i, line) => {
    const track = state.queue[state.queueIndex]
    if (!track || !line) return
    if (!audio.currentSrc && !audio.src) return
    const dur = Number.isFinite(audio.duration) ? audio.duration : 0
    const target = Math.max(0, line.time)
    if (dur && target > dur - 0.3) return toast('这句超出了歌曲时长')
    audio.currentTime = target
    // 跳过去之后自动重新居中，别停在手动滚动的位置
    lyricsRenderer.resetUserScroll()
    lyricsRenderer.tick(target)
    toast(`已跳到 ${Math.floor(target / 60)}:${String(Math.floor(target % 60)).padStart(2, '0')}`)
  }

  barrage = new window.Barrage($('#barrageCanvas'), {
    speed: state.barrageSpeed,
    lanes: barrageLanes(),
    onToggleLike: async (comment, liked) => {
      const track = state.queue[state.queueIndex]
      if (!track) return
      if (!profile) {
        toast('登录后才能点赞')
        return
      }
      const c = currentComments.hot.find((x) => x.id === comment.id) ||
        currentComments.latest.find((x) => x.id === comment.id)
      if (c) {
        c.liked = liked
        c.likedCount = Math.max(0, (c.likedCount || 0) + (liked ? 1 : -1))
        comment.likedCount = c.likedCount
      }
      const r = await mb.likeComment(track.id, comment.id, liked)
      if (!r.ok || (r.data && r.data.code && r.data.code !== 200)) toast('点赞同步失败')
      if ($('#view-comments').classList.contains('active')) renderComments()
    },
  })

  await refreshAccount()
  renderQueue()
  setNowPlaying(state.queue[state.queueIndex] || null)

  // 有队列则恢复当前曲目信息（不自动播放，避免启动就吓人）
  if (state.queue.length) {
    const cur = state.queue[state.queueIndex]
    if (cur) {
      previewLyrics(cur) // 没播放也先把歌词铺出来
      $('#npCover').style.backgroundImage = cover(cur.cover)
      mb.comments(cur.id, { limit: 40 }).then((r) => {
        if (r.ok) {
          const seen = new Set()
          const pool = [...r.data.hot, ...r.data.latest].filter((c) => {
            const key = c.user + '|' + c.content
            if (seen.has(key)) return false
            seen.add(key)
            return true
          })
          window.__commentCache = pool
          currentComments = { hot: r.data.hot, latest: r.data.latest }
          barrage.setComments(pool)
        }
      })
    }
  }

  loadCharts()
  loadHotWords()
  loadHero()
  // 启动时停在搜索页且没有关键词：按空态渲染，不要留上次的分类 tabs / 说明
  if ($('#view-search').classList.contains('active') && !currentCollection && !$('#searchInput').value.trim()) {
    resetSearchEmpty()
  }

  // 托盘菜单动作
  const { listen } = window.__TAURI__.event
  listen('tray', (e) => {
    const a = e.payload && e.payload.action
    if (a === 'play') $('#playBtn').click()
    else if (a === 'next') nextTrack()
    else if (a === 'prev') prevTrack()
    else if (a === 'lock-changed') toast(e.payload.locked ? '歌词已锁定（点击穿透）' : '歌词已解锁')
    else if (a === 'overlay-hint') toast('先打开桌面歌词，再锁定')
  })
  // 桌面歌词左上角的遥控器：播放/切歌/收藏/配色都在这里落地
  listen('overlay-control', (e) => {
    const action = e.payload && e.payload.action
    const value = e.payload && e.payload.value
    if (action === 'play') $('#playBtn').click()
    else if (action === 'next') nextTrack()
    else if (action === 'prev') prevTrack()
    else if (action === 'fav') {
      const cur = state.queue[state.queueIndex]
      if (!cur) return toast('未在播放')
      toggleFavorite(cur)
    } else if (action === 'accent' && value && value.from) {
      setOverlayAccent(value.from, value.to || value.from)
      toast('歌词颜色已更新')
    } else if (action === 'font' && value && value.key) {
      setOverlayFont(value.key)
      toast('歌词字体已更新')
    } else if (action === 'fontSize') {
      // 20~46 与设置面板滑杆同范围；重置 = 清掉单独设定，回到跟随主面板字号
      const cur = overlayFontSize()
      if (value === 'reset') state.overlaySize = 0
      else if (value === 'up') state.overlaySize = Math.min(46, cur + 2)
      else if (value === 'down') state.overlaySize = Math.max(20, cur - 2)
      else return
      save()
      applySettingsUI()
      toast('歌词字号 ' + overlayFontSize())
    }
  })
  listen('overlay-closed', () => {
    state.overlay = false
    save()
    updateOverlayUI()
    stopOverlaySync()
  })

  updateOverlayUI()
  if (state.overlay) setOverlay(true)

  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
    const sk = SKINS[state.skin] || SKINS.crimson
    if (sk.base === 'system') applySkin()
  })
  // 启动自检：验证 webview 里图片能否加载（CSP / https / 协议）
  probeImage()
  renderHotAlbumCats()
  initUpdateUI()

  setTimeout(() => toast('按 ⏎ 搜索，双击歌曲播放'), 600)
}

/* ---------- 版本与更新 ----------
   更新源就是本项目的 GitHub Releases，内置在包里，装好就能查，不用用户填。
   面板在没联网时用内置 CHANGELOG 兜底，所以「更新日志」永远点得开。 */
const RELEASE_REPO = 'boycot2015/musicbox-cross'
let updateReleases = null
let updateChecking = false
const updatePlatform = (() => {
  const ua = navigator.userAgent.toLowerCase()
  if (ua.includes('mac')) return 'mac'
  if (ua.includes('win')) return 'win'
  return 'linux'
})()
const ASSET_EXT = {
  mac: ['.dmg', '.app.tar.gz', '.tar.gz'],
  win: ['.msi', '.exe'],
  linux: ['.appimage', '.deb'],
}

function curVersion() {
  return String((window.__info && window.__info.version) || '')
}

function verNums(v) {
  return String(v || '')
    .replace(/^v/i, '')
    .split(/[.\-+_]/)
    .map((x) => parseInt(x, 10) || 0)
}

// 1 表示 a 比 b 新；只看数字段，tag 里的 v 前缀不算
function verCmp(a, b) {
  const A = verNums(a), B = verNums(b)
  for (let i = 0; i < Math.max(A.length, B.length); i++) {
    const x = A[i] || 0, y = B[i] || 0
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

function pickAsset(rel) {
  const assets = (rel && rel.assets) || []
  for (const ext of ASSET_EXT[updatePlatform] || []) {
    const hit = assets.find((a) => String(a.name || '').toLowerCase().endsWith(ext))
    if (hit) return hit
  }
  return null
}

function assetLabel(a) {
  const n = String(a.name || '').toLowerCase()
  if (n.endsWith('.dmg')) return '下载 macOS 安装包'
  if (n.endsWith('.msi') || n.endsWith('.exe')) return '下载 Windows 安装包'
  if (n.endsWith('.appimage')) return '下载 AppImage'
  if (n.endsWith('.deb')) return '下载 deb 包'
  return '下载 ' + a.name
}

function humanSize(n) {
  if (!n) return ''
  const mb = n / 1048576
  return mb >= 1 ? mb.toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'
}

// GitHub 的正文是 Markdown，只认「标题 / 列表 / 段落」三档就够读了，
// renderer 没有构建步骤，不引 Markdown 库
function mdLines(body) {
  const out = []
  String(body || '').split(/\r?\n/).forEach((raw) => {
    let line = raw.trim()
    if (!line || line.startsWith('|') || /^[-*_]{3,}$/.test(line)) return
    if (/^#{1,6}\s+/.test(line)) {
      out.push({ sec: line.replace(/^#{1,6}\s+/, '').replace(/\*\*/g, '') })
      return
    }
    line = line
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+[.)]\s+/, '')
      .replace(/\*\*/g, '')
      .replace(/`/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    if (line) out.push({ text: line })
  })
  return out
}

function updEntries() {
  if (updateReleases && updateReleases.length) {
    return updateReleases.map((r) => ({
      version: r.version,
      date: String(r.date || '').slice(0, 10),
      lines: mdLines(r.notes),
      assets: r.assets || [],
      page: r.page || '',
      prerelease: !!r.prerelease,
    }))
  }
  return (window.CHANGELOG || []).map((c) => ({
    version: c.version,
    date: c.date || '',
    lines: (c.notes || []).map((t) => ({ text: t })),
    assets: [],
    page: '',
    prerelease: false,
  }))
}

function setVerNote(text, cls) {
  const el = $('#verNote')
  if (!el) return
  el.textContent = text || ''
  el.className = 'ver-note' + (cls ? ' ' + cls : '')
}

function renderUpdates() {
  const list = $('#updList')
  if (!list) return
  const cur = curVersion()
  const entries = updEntries()
  const newest = entries.length ? entries[0].version : ''
  const hasNew = !!newest && !!cur && verCmp(newest, cur) > 0
  const sub = $('#updSub')
  if (sub) {
    sub.textContent =
      (cur ? '当前版本 v' + cur : '') + (hasNew ? ` · 最新 v${newest}` : '')
  }
  list.innerHTML = ''
  if (!entries.length) {
    list.innerHTML = '<div class="upd-empty">还没有更新记录。</div>'
    return
  }
  entries.forEach((e) => {
    const item = document.createElement('article')
    item.className = 'upd-item' + (hasNew && e.version === newest ? ' is-new' : '')
    const head = document.createElement('div')
    head.className = 'upd-head'
    const ver = document.createElement('b')
    ver.textContent = 'v' + e.version
    head.appendChild(ver)
    if (e.date) {
      const d = document.createElement('span')
      d.className = 'upd-date'
      d.textContent = e.date
      head.appendChild(d)
    }
    const badge = (text, muted) => {
      const b = document.createElement('em')
      b.className = 'upd-badge' + (muted ? ' muted' : '')
      b.textContent = text
      return b
    }
    if (cur && e.version === cur) head.appendChild(badge('当前', true))
    else if (e.prerelease) head.appendChild(badge('预览', true))
    else if (hasNew && e.version === newest) head.appendChild(badge('新版本', false))
    item.appendChild(head)

    const ul = document.createElement('ul')
    ul.className = 'upd-notes'
    const lines = e.lines.length ? e.lines : [{ text: '这个版本没有填写更新说明' }]
    lines.slice(0, 40).forEach((l) => {
      const li = document.createElement('li')
      if (l.sec) {
        li.className = 'sec'
        li.textContent = l.sec
      } else {
        li.textContent = l.text
      }
      ul.appendChild(li)
    })
    item.appendChild(ul)

    const asset = pickAsset(e)
    if (asset || e.page) {
      const acts = document.createElement('div')
      acts.className = 'upd-actions'
      if (asset) {
        const dl = document.createElement('button')
        dl.className = 'primary-btn up-btn'
        dl.textContent = assetLabel(asset) + (asset.size ? ` · ${humanSize(asset.size)}` : '')
        dl.addEventListener('click', () => {
          if (dl.dataset.done) {
            mb.revealPath(dl.dataset.done)
            return
          }
          downloadAsset(asset, dl)
        })
        acts.appendChild(dl)
      }
      if (e.page) {
        const open = document.createElement('button')
        open.className = 'ghost-btn tiny'
        open.textContent = '在浏览器打开'
        open.addEventListener('click', () => mb.openUrl(e.page))
        acts.appendChild(open)
      }
      item.appendChild(acts)
    }
    list.appendChild(item)
  })
}

function openUpdate(mode) {
  const mask = $('#updateMask')
  if (!mask) return
  $('#updTitle').textContent = mode === 'check' ? '检查更新' : '更新日志'
  mask.classList.add('open')
  renderUpdates()
}

function closeUpdate() {
  const mask = $('#updateMask')
  if (mask) mask.classList.remove('open')
}

async function downloadAsset(asset, btn) {
  const label = btn.textContent
  btn.disabled = true
  btn.textContent = '下载中…'
  const r = await mb.updateDownload(asset.url, asset.name)
  btn.disabled = false
  if (!r.ok) {
    btn.textContent = label
    toast('下载失败：' + r.error)
    return
  }
  btn.dataset.done = r.data
  btn.textContent = '已下载 · 在文件夹中显示'
  toast('已下载到 ' + r.data)
}

async function checkUpdates(manual) {
  if (updateChecking) return
  if (manual) openUpdate('check')
  updateChecking = true
  setVerNote('正在检查更新…')
  mb.log('[update] check ' + RELEASE_REPO)
  const r = await mb.updateCheck(RELEASE_REPO)
  mb.log('[update] result ok=' + r.ok + ' ' + (r.ok ? (r.data.releases || []).length + ' releases' : r.error))
  updateChecking = false
  if (!r.ok) {
    setVerNote('检查失败：' + r.error, 'err')
    if (manual) toast('检查失败：' + r.error)
    return
  }
  updateReleases = (r.data && r.data.releases) || []
  const cur = curVersion()
  const newest = updateReleases.length ? updateReleases[0].version : ''
  const hasNew = !!newest && !!cur && verCmp(newest, cur) > 0
  renderUpdates()
  const ver = $('#version')
  syncVerHint(hasNew, newest)
  if (hasNew) {
    setVerNote(`发现新版本 v${newest}`, 'ok')
    if (ver) ver.classList.add('has-update')
    if (manual) toast(`发现新版本 v${newest}`)
  } else {
    setVerNote(newest ? '已是最新版本' : '这个仓库还没有发布版本', newest ? 'ok' : '')
    if (ver) ver.classList.remove('has-update')
    if (manual) toast(newest ? '已是最新版本' : '这个仓库还没有发布版本')
  }
}

function syncVerHint(hasNew, newest) {
  const el = $('#verCurrent')
  if (el) el.textContent = hasNew ? '可升级到 v' + newest : ''
}

function initUpdateUI() {
  const name = $('#updRepoName')
  if (name) name.textContent = RELEASE_REPO
  // 更新源内置，启动后静默查一次，晚 8 秒，别和首屏那批接口抢网络
  setTimeout(() => checkUpdates(false), 8000)
}

$('#checkUpdateBtn').addEventListener('click', () => checkUpdates(true))
$('#changelogBtn').addEventListener('click', () => openUpdate('log'))
$('#updCheck').addEventListener('click', () => checkUpdates(true))
$('#updClose').addEventListener('click', closeUpdate)
$('#updateMask').addEventListener('click', (e) => {
  if (e.target === $('#updateMask')) closeUpdate()
})

boot()
