'use strict'

// 桌面歌词浮层：主窗每 200ms 推最近 3 行歌词（文本 + 逐字时间 + 当前播放位置），
// 这里自己跑 rAF 做插值，避免高频 IPC。
//
// 两行的语义：
//   上行 = 上一句（已经唱完，整行都是强调色），下行 = 正在唱的这句。
//   只有当「下行」唱完（逐字高亮走完）时，整块才上移一行；
//   否则只把高亮从上行接到下行，文字不动。
;(function () {
  const { invoke } = window.__TAURI__.core
  const { listen } = window.__TAURI__.event

  const overlayEl = document.querySelector('.overlay')
  const topEl = document.getElementById('line')
  const botEl = document.getElementById('next')
  const tools = document.querySelector('.tools')
  const lockBtn = document.getElementById('lockBtn')
  const dotEls = Array.from(document.querySelectorAll('.dots i'))
  const ptools = document.getElementById('ptools')
  const playIcon = document.getElementById('ovPlayIcon')
  const palette = document.getElementById('ovColors')
  const fontBtn = document.getElementById('ovFont')
  const fontMenu = document.getElementById('ovFonts')
  const favBtn = document.getElementById('ovFav')

  let lines = [] // 本次推送的这一组（上行 + 下行）
  let shown = [] // 当前画在窗口里的那一组
  let prelude = false // 还没开唱（上行显示三个点）
  let baseTime = 0
  let playing = false
  let loading = false
  let receivedAt = 0
  let topSlot = null
  let botSlot = null
  let locked = false
  let fav = false

  // 三层文字：底色 + 按宽度裁切的强调色（做逐字填充）。
  // 强调色再分上下两层：底层纯起始色，上层纯结束色 + 垂直 mask 渐隐，
  // 视觉上就是「字从上到下由 from 渐变到 to」。不用 background-clip:text ——
  // WebKit 里和按百分比宽度裁切叠在一起时整段不显示（踩过）。
  function makeWord(text) {
    // 逐字 span 是 inline-block，行末空格会被吞，英文会粘成 Babylifewasgoodtome
    const shown = String(text == null ? '' : text).replace(/ /g, '\u00A0')
    const s = document.createElement('span')
    s.className = 'word'
    const base = document.createElement('span')
    base.className = 'w-base'
    base.textContent = shown
    const fill = document.createElement('span')
    fill.className = 'w-fill'
    const a = document.createElement('span')
    a.className = 'w-a'
    a.textContent = shown
    const b = document.createElement('span')
    b.className = 'w-b'
    b.textContent = shown
    fill.append(a, b)
    s.append(base, fill)
    return s
  }

  function setFill(el, p) {
    if (!el) return
    el.style.setProperty('--p', p <= 0 ? '0%' : p >= 1 ? '100%' : (p * 100).toFixed(1) + '%')
  }

  function clamp01(p) {
    return p < 0 ? 0 : p > 1 ? 1 : p
  }

  // 把一行渲染进容器，返回这一行的切片信息
  function renderInto(el, line) {
    el.innerHTML = ''
    const spans = []
    const words = line.words && line.words.length ? line.words : null
    if (words) {
      for (const w of words) {
        const s = makeWord(w.text)
        el.appendChild(s)
        spans.push(s)
      }
    } else {
      const s = makeWord(line.text || '♪')
      el.appendChild(s)
      spans.push(s)
    }
    return { line, spans, words }
  }

  // 主窗按「两句一组」推：上行先唱、下行再唱，两句都唱完才整块换下一组。
  // 这里只负责把推送来的这一组画出来，来了新组也要等它的第一句真的开始才换
  // （主窗 current 偶尔会提前一格，不能跟着跳）。
  function shownKey(pair) {
    return pair && pair.length
      ? pair.map((l) => (l ? l.start + '|' + l.text : '')).join('#')
      : ''
  }

  function fillSlot(slot, t) {
    if (!slot) return
    const { line, spans, words } = slot
    if (words) {
      for (let i = 0; i < words.length; i++) {
        const w = words[i]
        setFill(spans[i], clamp01((t - w.t) / w.d))
      }
    } else if (spans[0]) {
      setFill(spans[0], clamp01((t - line.start) / line.dur))
    }
  }

  function paint() {
    // 歌词永远是正常的两行：上行 = 组内第一句，下行 = 第二句。
    // 还没开唱时只是在第一行上方浮出三个预备点（.prelude 控制显示），不占行。
    topSlot = shown[0] ? renderInto(topEl, shown[0]) : null
    botSlot = shown[1] ? renderInto(botEl, shown[1]) : null
    if (!shown[0]) topEl.innerHTML = '<span class="placeholder">♪</span>'
    if (!shown[1]) botEl.innerHTML = ''
    overlayEl.classList.toggle('prelude', Boolean(prelude) && Boolean(shown[0]))
  }

  // 高亮色：两色相同 = 纯色；不同 = 从上到下的垂直渐变（CSS 里用两层 + mask 实现）。
  function applyAccent(spec) {
    if (!spec) return
    const from = typeof spec === 'string' ? spec : spec.from || spec.color || '#e5484d'
    const to = typeof spec === 'string' ? spec : spec.to || from
    const grad = String(from).toLowerCase() !== String(to).toLowerCase()
    overlayEl.dataset.accent = grad ? 'grad' : 'solid'
    overlayEl.style.setProperty('--accent', from)
    overlayEl.style.setProperty('--accent-2', to)
  }

  function sync(force) {
    if (!lines.length) return
    const t = now()
    const key = shownKey(lines)
    // 换组条件：还没画过；或这一组的第一句已经开唱；或时间跳回去（拖动进度条）
    const started = !lines[0] || t >= lines[0].start - 0.02
    const rewound = shown.length && lines[0] && t < shown[0].start - 0.5
    const changed = Boolean(force) || !shown.length || (key !== shownKey(shown) && (started || rewound))
    if (changed) shown = lines.slice(0, 2)
    const pre = shown.length > 0 && t < shown[0].start - 0.02
    if (changed || pre !== prelude) {
      prelude = pre
      paint()
    }
    fillSlot(topSlot, t)
    fillSlot(botSlot, t)
    if (prelude) updateDots(t)
  }

  // 开唱倒计时：最后 3 秒里每秒熄灭一个点（3 → 2 → 1 → 0），
  // 比三个点一直亮到开唱更接近酷狗那种"马上要来了"的节奏。
  function updateDots(t) {
    if (!shown[0]) return
    const remain = shown[0].start - t
    const alive = remain >= 3 ? 3 : Math.max(0, Math.ceil(remain))
    for (let i = 0; i < dotEls.length; i++) dotEls[i].classList.toggle('off', i >= alive)
  }

  // 播放/暂停图标 + 收藏心：主窗每次推送都会带上当前状态
  // loading 时也画「暂停」：歌已经选好、正在等音频就绪，跟主窗播放键保持一致
  function paintPlay() {
    if (!playIcon) return
    const showPause = playing || loading
    playIcon.innerHTML = showPause
      ? '<path d="M9 4.5v15M15 4.5v15"/>'
      : '<path d="M8 5l11 7-11 7z"/>'
    const btn = document.getElementById('ovPlay')
    if (btn) btn.title = showPause ? '暂停' : '播放'
  }

  function paintFav() {
    if (favBtn) favBtn.classList.toggle('on', Boolean(fav))
  }

  function now() {
    return baseTime + (playing ? (performance.now() - receivedAt) / 1000 : 0)
  }

  function apply(p) {
    if (!p) return
    if (p.type === 'idle') {
      if (p.size) overlayEl.style.setProperty('--size', Math.max(12, p.size) + 'px')
      if (p.font) overlayEl.style.setProperty('--ov-font', p.font)
      lines = []
      shown = []
      prelude = false
      overlayEl.classList.remove('prelude')
      topSlot = botSlot = null
      topEl.innerHTML = '<span class="placeholder">' + (p.text || '未在播放') + '</span>'
      botEl.innerHTML = ''
      playing = Boolean(p.playing)
      loading = Boolean(p.loading)
      fav = Boolean(p.fav)
      paintPlay()
      paintFav()
      return
    }
    if (!p.lines || !p.lines.length) return
    lines = p.lines
    baseTime = p.time || 0
    playing = Boolean(p.playing)
    loading = Boolean(p.loading)
    fav = Boolean(p.fav)
    paintPlay()
    paintFav()
    receivedAt = performance.now()
    // 字号/高亮色都用 CSS 变量驱动，每次推送都写一遍：
    // 设置里一改，下一帧就生效，不用等换行、也不用重建 DOM。
    overlayEl.style.setProperty('--size', Math.max(12, p.size || 30) + 'px')
    if (p.font) overlayEl.style.setProperty('--ov-font', p.font)
    if (p.accent) applyAccent(p.accent)
    sync()
  }

  function tick() {
    sync()
    paintPlay()
  paintFav()
  requestAnimationFrame(tick)
  }

  listen('overlay', (e) => apply(e.payload))

  // 统一处理锁定态的界面切换
  function applyLockUI(next) {
    locked = next
    overlayEl.classList.toggle('locked', next)
    // 锁定后中间播放控制条整体隐藏
    if (ptools) ptools.style.display = next ? 'none' : ''
    // 锁定后底部工具栏（复位/锁定/关闭）收起。
    // 解锁入口不在这里：锁定即真穿透，本窗口已经收不到鼠标事件了，
    // 「解锁」由 Rust 侧独立的小浮窗 lyrics-unlock 接管。
    tools.style.display = next ? 'none' : 'flex'
  }

  listen('overlay-lock', (e) => {
    applyLockUI(Boolean(e.payload && e.payload.locked))
  })

  document.getElementById('resetBtn').addEventListener('click', () => {
    invoke('overlay_reset_pos').catch(() => {})
  })

  document.getElementById('lockBtn').addEventListener('click', async () => {
    // 锁定 = 真穿透，点了之后本窗口就不再接收鼠标事件
    const r = await invoke('overlay_lock', { locked: true }).catch((e) => String(e))
    if (r === true) applyLockUI(true)
  })

  // 左上角控件：动作统一走 overlay_control，由主窗执行（浮层只是遥控器）
  function control(action, value) {
    invoke('overlay_control', { action, value: value || null }).catch(() => {})
  }

  document.getElementById('ovPrev').addEventListener('click', () => control('prev'))
  document.getElementById('ovNext').addEventListener('click', () => control('next'))
  document.getElementById('ovPlay').addEventListener('click', () => control('play'))
  document.getElementById('ovFav').addEventListener('click', () => control('fav'))

  // 字号：A− / A+ / 重置。浮层只发指令，真正的 state 存在主窗，下一帧 payload 带回来
  document.getElementById('ovFontDec').addEventListener('click', (e) => {
    e.stopPropagation()
    control('fontSize', 'down')
  })
  document.getElementById('ovFontInc').addEventListener('click', (e) => {
    e.stopPropagation()
    control('fontSize', 'up')
  })
  document.getElementById('ovFontReset').addEventListener('click', (e) => {
    e.stopPropagation()
    control('fontSize', 'reset')
  })

  document.getElementById('ovPalette').addEventListener('click', (e) => {
    e.stopPropagation()
    palette.classList.toggle('open')
  })

  palette.querySelectorAll('button').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation()
      const from = b.dataset.from
      const to = b.dataset.to
      palette.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b))
      control('accent', { from, to })
      palette.classList.remove('open')
    })
  })

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.pt-palette-wrap')) palette.classList.remove('open')
    if (!e.target.closest('.pt-font-wrap')) fontMenu.classList.remove('open')
  })

  // 快捷字体下拉：key 与主窗一致，点选走 control('font') 落地到主窗。
  // CSS 栈里带双引号，绝不能塞进 HTML 属性（style/data-* 都会被截断）——
  // 先建光按钮，再用 DOM 设 fontFamily。
  const FONT_LIST = [
    { key: 'system', name: '系统', css: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif' },
    { key: 'pingfang', name: '苹方', css: '"PingFang SC", "Hiragino Sans GB", sans-serif' },
    { key: 'heiti', name: '黑体', css: '"Heiti SC", "STHeiti", "SimHei", sans-serif' },
    { key: 'songti', name: '宋体', css: '"Songti SC", "STSong", "SimSun", serif' },
    { key: 'kaiti', name: '楷体', css: '"Kaiti SC", "STKaiti", "KaiTi", serif' },
    { key: 'yuanti', name: '圆体', css: '"Yuanti SC", "Yuppy SC", "Microsoft YaHei", sans-serif' },
  ]
  if (fontMenu) {
    fontMenu.innerHTML = FONT_LIST.map((f) =>
      `<button data-key="${f.key}">${f.name}</button>`
    ).join('')
    fontMenu.querySelectorAll('button').forEach((b, i) => {
      b.style.fontFamily = FONT_LIST[i].css
      b.addEventListener('click', (e) => {
        e.stopPropagation()
        control('font', { key: b.dataset.key })
        fontMenu.classList.remove('open')
      })
    })
    fontBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      fontMenu.classList.toggle('open')
    })
  }

  document.getElementById('closeBtn').addEventListener('click', () => {
    invoke('overlay_toggle', { open: false })
      .then(() => invoke('overlay_closed'))
      .catch(() => {})
  })

  // ---------- 拖动：整个歌词区域可拖，按钮除外 ----------
  // 优先用系统原生拖动（macOS 走 performWindowDragWithEvent，光标跟手不抖）；
  // 原生拖动失败时退回手动模式：按下时的窗口位置 + 指针累计位移，逐帧 set_position。
  // 手动模式不能用 screenX 算位移 —— 窗口跟着动会让 screenX 产生反馈抖动。
  const DRAG_MODE = 'native'

  let drag = null
  let pendingMove = null
  let rafMove = 0

  function flushMove() {
    rafMove = 0
    if (!pendingMove) return
    const { x, y } = pendingMove
    pendingMove = null
    invoke('overlay_move', { x, y }).catch(() => {})
  }

  overlayEl.addEventListener('mousedown', async (e) => {
    if (e.button !== 0 || locked) return
    if (e.target.closest('button, .ptools, .tools')) return
    if (DRAG_MODE === 'native') {
      const err = await invoke('overlay_drag')
        .then(() => null)
        .catch((x) => String(x))
      if (err) invoke('log_line', { msg: '[ov] drag failed: ' + err }).catch(() => {})
      return
    }
    const r = await invoke('overlay_pos').catch(() => null)
    if (!r) return
    drag = { wx: r[0], wy: r[1], dx: 0, dy: 0 }
    overlayEl.classList.add('dragging')
    e.preventDefault()
  })

  window.addEventListener('mousemove', (e) => {
    if (!drag) return
    drag.dx += e.movementX || 0
    drag.dy += e.movementY || 0
    if (!drag.dx && !drag.dy) return
    pendingMove = { x: drag.wx + drag.dx, y: drag.wy + drag.dy }
    if (!rafMove) rafMove = requestAnimationFrame(flushMove)
  })

  function endDrag() {
    if (!drag) return
    drag = null
    overlayEl.classList.remove('dragging')
    if (rafMove) {
      cancelAnimationFrame(rafMove)
      rafMove = 0
    }
    flushMove()
  }

  window.addEventListener('mouseup', endDrag)
  window.addEventListener('blur', endDrag)

  // 双击空白处复位到底部居中
  overlayEl.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, .ptools, .tools')) return
    invoke('overlay_reset_pos').catch(() => {})
  })

  requestAnimationFrame(tick)


})()
