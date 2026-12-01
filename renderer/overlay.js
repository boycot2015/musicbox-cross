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
  // 字体表在 fonts.js，和主窗共用一份。放在最前面取：
  // 这个 IIFE 中间任何一处抛错都会中断后面的 fitWindow —— 窗口高度就不会跟着字号走，
  // 会一直停在建窗时的初始值（表现为浮层莫名很高、盖住主面板底部控件）。
  const MBF = window.MBFonts || {
    BUILTIN: [],
    cssOf: () => '',
    setOS: () => {},
  }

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

  // 窗口高度跟着字号走：顶部控制条净空 + 两行歌词 + 底部留白。
  // 三个间距都从 CSS 变量/计算值读，改样式不用同步改这里。
  // 早先高度写死 120：字号调到 40 以上两行就被窗口底边裁掉，字号调小又留一大片空白。
  let fitH = 0
  function fitWindow() {
    const cs = getComputedStyle(overlayEl)
    const size = parseFloat(cs.getPropertyValue('--size')) || 30
    const lh = parseFloat(cs.getPropertyValue('--ov-lh')) || 1.1
    const padTop = parseFloat(cs.paddingTop) || 34
    const padBot = parseFloat(cs.paddingBottom) || 2
    // 两行之间那条缝也得算进来（--ov-gap 是 calc，取计算后的 px）：
    // 漏掉它第二行就会被窗口底边裁掉，正好是「调了行距反而更挤」的成因
    const block = document.querySelector('.lyric-block')
    const gap = block ? parseFloat(getComputedStyle(block).rowGap) || 0 : 0
    const h = Math.ceil(padTop + padBot + size * lh * 2 + gap + 2)
    if (Math.abs(h - fitH) < 2) return
    fitH = h
    // 高度是浮层最容易出错的地方（盖住主面板、第二行被裁），把算式写进日志，
    // 出问题时能直接看出是哪一项变了，而不用猜。
    invoke('log_line', {
      msg: `overlay fit h=${h} size=${size} lh=${lh} gap=${gap} padTop=${padTop} padBot=${padBot}`,
    }).catch(() => {})
    invoke('overlay_fit', { height: h }).catch((e) =>
      invoke('log_line', { msg: '[ov] overlay_fit 失败: ' + String(e) }).catch(() => {})
    )
  }

  function now() {
    return baseTime + (playing ? (performance.now() - receivedAt) / 1000 : 0)
  }

  function apply(p) {
    if (!p) return
    if (p.type === 'idle') {
      if (p.size) overlayEl.style.setProperty('--size', Math.max(12, p.size) + 'px')
      if (p.font) overlayEl.style.setProperty('--ov-font', p.font)
      fitWindow()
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
    fitWindow()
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
  //
  // 字体表来自 fonts.js（和主窗同一份），按平台解析出真实存在的族名：
  // 原来这里抄了一份 macOS 的栈（PingFang SC / Microsoft YaHei），Linux 上
  // 六个按钮点下去全是一个样，等于菜单是坏的。
  //
  // 浮层窗口只有一百多像素高，两列三行是上限，所以只放内置六项；
  // 系统里另枚举出来的字体（Linux 上可能有十几个）在主窗设置里选，
  // 浮层会被主窗推来的字体栈渲染，和这个快捷菜单无关。
  function buildFontMenu() {
    if (!fontMenu) return
    fontMenu.innerHTML = MBF.BUILTIN.map((f) => `<button data-key="${f.key}">${f.name}</button>`).join('')
    fontMenu.querySelectorAll('button').forEach((b) => {
      b.style.fontFamily = MBF.cssOf(b.dataset.key)
      b.addEventListener('click', (e) => {
        e.stopPropagation()
        control('font', { key: b.dataset.key })
        fontMenu.classList.remove('open')
      })
    })
  }
  // 菜单推迟到脚本末尾再建：这里抛错会连累后面的 fitWindow/拖动，
  // 而字体菜单坏了顶多是点不出选择框，不该让整个歌词窗跟着失灵。
  if (fontBtn) {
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

  // 先把版式算一遍：窗口高度全靠它，比字体菜单重要得多
  fitWindow()
  try {
    buildFontMenu()
  } catch (err) {
    console.warn('字体菜单构建失败', err)
  }

  // 字体栈按宿主给的平台校正一次（fonts.js 里的初值是按 UA 猜的），
  // 校正完重建菜单，保证 Linux 上六个按钮预览的就是实际会生效的字体。
  invoke('platform_info')
    .then((p) => {
      if (!p || !p.os) return
      MBF.setOS(p.os)
      try {
        buildFontMenu()
      } catch (_) {}
    })
    .catch(() => {})

  requestAnimationFrame(tick)


})()
