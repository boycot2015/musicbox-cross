'use strict'

// 弹幕条：Canvas 滚动 + 悬停暂停 + 点击点赞（对应 MusicBox 的 CommentBarrageView）
;(function () {
  const AVATAR = 18
  const GAP = 7
  const LIKE_GAP = 8
  const ICON = 14        // 点赞大拇指宽度（视觉宽度 = ICON）
  const COUNT_FONT = 12.5

  class Barrage {
    constructor(canvas, opts = {}) {
      this.canvas = canvas
      this.ctx = canvas.getContext('2d')
      this.speed = opts.speed || 90
      // 每行一个速度系数：双条时上下两行不能用同一速度，
      // 否则两行永远同速平移、同一批评论还会一直上下对齐，看着很假
      this.laneSpeedFactor = [1, 0.78, 0.9]
      this.laneCount = opts.lanes == null ? 1 : opts.lanes
      this.onToggleLike = opts.onToggleLike || (() => {})
      this.comments = []
      this.pieces = []
      this.likeRects = []
      this.hitRects = []
      this.cursor = 0
      this.raf = null
      this.last = 0
      this.hoverPiece = null
      this.hoverLike = false
      this.lastPos = null       // 光标最后一次在弹幕条上的位置（CSS 像素）
      this.pendingRehit = false // 评论刷新清空 pieces 后，需要按 lastPos 重新命中一次
      this.images = new Map()
      this.laneFree = []
      this.active = false
      this.rowH = AVATAR + 2
      this.rowGap = 12
      this.rowPitch = AVATAR + 14
      this.topPad = 12

      this.bindPointer()
      this.resize()
      window.addEventListener('resize', () => this.resize())
      // 视图从 display:none 切回来时，只有 ResizeObserver 能可靠地重新量尺寸
      if (window.ResizeObserver) {
        new ResizeObserver(() => this.resize()).observe(canvas)
      }
    }

    resize() {
      const dpr = window.devicePixelRatio || 1
      const rect = this.canvas.getBoundingClientRect()
      // 隐藏状态下 getBoundingClientRect 为 0，不能拿兜底值去画，
      // 否则像素尺寸和显示尺寸不一致，被浏览器拉伸（文字变宽、头像变椭圆）
      if (rect.width < 1 || rect.height < 1) return

      this.w = rect.width
      this.h = rect.height
      const bw = Math.round(this.w * dpr)
      const bh = Math.round(this.h * dpr)
      if (this.canvas.width !== bw || this.canvas.height !== bh) {
        this.canvas.width = bw
        this.canvas.height = bh
      }
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

      // 行距统一：上下留白 = 行与行之间的留白，几行都一样，
      // 不再用「高度 / 行数」平分（那样 2 行时上下 18/24、中间 42，看着一头大一头小）
      this.layoutLanes()
      for (const p of this.pieces) p.y = this.laneY(p.lane)
      this.laneFree = new Array(Math.max(1, this.laneCount)).fill(0)
    }

    // 每行占 20px（头像 18 + 上下各 1），剩下的空白三等分：上 / 行间 / 下
    layoutLanes() {
      const n = Math.max(1, this.laneCount)
      const rowH = AVATAR + 2
      const gap = Math.max(4, (this.h - n * rowH) / (n + 1))
      this.rowH = rowH
      this.rowGap = gap
      this.rowPitch = rowH + gap
      this.topPad = gap
    }

    laneY(lane) {
      return (this.topPad || 0) + lane * (this.rowPitch || 0) + ((this.rowH || AVATAR) - AVATAR) / 2
    }

    setLanes(n) {
      this.laneCount = n
      this.pieces = []
      this.cursor = 0
      this.dropHover()
      this.resize()
      if (n === 0) this.stop()
      else if (!this.raf) this.start()
    }

    setComments(list) {
      this.comments = list || []
      this.cursor = 0
      this.pieces = []
      // 换歌 / 评论刷新会把 pieces 整批清掉，旧的 hoverPiece 指向的矩形已经没了，
      // 留着会让高亮凭空消失（要等鼠标再动一下才回来），所以这里一并失效，
      // 并用最后的光标位置补一次命中，让光标没动也能继续停在那条新的上
      this.dropHover()
      this.pendingRehit = true
      if (this.comments.length && this.laneCount > 0 && !this.raf) this.start()
    }

    setSpeed(v) {
      this.speed = v
    }

    // 某一行实际用的速度（px/s）：基准速度 × 该行系数
    speedFor(lane) {
      const fs = this.laneSpeedFactor
      const f = fs[lane % fs.length] == null ? 1 : fs[lane % fs.length]
      return this.speed * f
    }

    // 悬停态作废：记住光标位置，等下一帧画完矩形后重新命中一次
    dropHover() {
      this.hoverPiece = null
      this.hoverLike = false
      if (this.canvas) this.canvas.style.cursor = 'default'
    }

    // 按屏幕坐标算一次命中（光标在弹幕条上一直没动，靠这个刷新）
    hitTest(x, y) {
      // 命中要从后往前找：绘制顺序里后画的在上面，命中也该它优先，
      // 否则两条重叠时命中的是被压在底下那条，跟看到的不一致
      const hit = topAt(this.hitRects, x, y)
      const like = topAt(this.likeRects, x, y, 3)
      // 存命中的矩形本身（不是 piece）：draw() 里要靠 hit.piece 认「哪一条被悬停」
      this.hoverPiece = hit || null
      this.hoverLike = Boolean(like)
      this.canvas.style.cursor = like ? 'pointer' : 'default'
    }

    bindPointer() {
      const c = this.canvas
      const pick = (e) => {
        const r = c.getBoundingClientRect()
        return { x: e.clientX - r.left, y: e.clientY - r.top }
      }

      c.addEventListener('mousemove', (e) => {
        const { x, y } = pick(e)
        this.lastPos = { x, y }
        this.hitTest(x, y)
      })
      c.addEventListener('mouseleave', () => {
        this.lastPos = null
        this.dropHover()
      })
      c.addEventListener('click', (e) => {
        const { x, y } = pick(e)
        const hit = topAt(this.likeRects, x, y, 3)
        if (!hit) return
        const piece = hit.piece
        piece.liked = !piece.liked
        piece.count = Math.max(0, piece.count + (piece.liked ? 1 : -1))
        this.onToggleLike(piece.comment, piece.liked)
        this.draw()
      })
    }

    start() {
      if (this.raf) return
      this.active = true
      this.last = performance.now()
      const loop = (now) => {
        const dt = Math.min(0.05, Math.max(0, (now - this.last) / 1000))
        this.last = now
        // 评论列表刷新会把 pieces 整批换掉，光标没动也要按原位置重新命中一次，
        // 否则鼠标停在原地时高亮会莫名消失（要等再动一下鼠标才回来）
        if (this.pendingRehit) {
          this.pendingRehit = false
          if (this.lastPos) this.hitTest(this.lastPos.x, this.lastPos.y)
        }
        this.advance(dt)
        this.draw()
        this.raf = requestAnimationFrame(loop)
      }
      this.raf = requestAnimationFrame(loop)
    }

    stop() {
      if (this.raf) cancelAnimationFrame(this.raf)
      this.raf = null
      this.active = false
      this.ctx.clearRect(0, 0, this.w, this.h)
    }

    measure(piece) {
      const ctx = this.ctx
      ctx.font = this.font(13, 400)
      const text = this.ellipsize(piece.text, this.w * 0.62)
      piece.shown = text
      const tw = ctx.measureText(text).width
      ctx.font = this.font(COUNT_FONT, 500)
      const countText = piece.count > 0 ? this.compact(piece.count) : ''
      const cw = countText ? ctx.measureText(countText).width : 0
      piece.width = AVATAR + GAP + tw + (piece.count >= 0 ? LIKE_GAP + ICON + (cw ? 5 + cw : 0) : 0)
      piece.tw = tw
      piece.cw = cw
      piece.countText = countText
    }

    font(size, weight) {
      const family = getComputedStyle(document.body).fontFamily
      return `${weight} ${size}px ${family}`
    }

    ellipsize(text, maxW) {
      const ctx = this.ctx
      const clean = String(text || '').replace(/\s+/g, ' ').trim()
      if (ctx.measureText(clean).width <= maxW) return clean
      let s = clean
      while (s.length > 1 && ctx.measureText(s + '…').width > maxW) s = s.slice(0, -1)
      return s + '…'
    }

    compact(n) {
      if (n >= 100000) return (n / 10000).toFixed(0) + '万'
      if (n >= 10000) return (n / 10000).toFixed(1).replace('.0', '') + '万'
      return String(n)
    }

    // skipLane：这一行被鼠标悬停停住了，别再往里塞新弹幕，否则新来的照样会追尾
    spawnIfNeeded(skipLane = -1) {
      if (!this.comments.length || this.laneCount === 0) return
      for (let lane = 0; lane < this.laneCount; lane++) {
        if (lane === skipLane) continue
        const tail = this.pieces
          .filter((p) => p.lane === lane)
          .reduce((mx, p) => Math.max(mx, p.x + p.width), -Infinity)
        const gapNeeded = lane === 0 ? 70 : 40
        if (tail > this.w - gapNeeded) continue
        const comment = this.comments[this.cursor % this.comments.length]
        this.cursor++
        const piece = {
          comment,
          lane,
          x: this.w + 8,
          y: this.laneY(lane),
          text: comment.content,
          liked: Boolean(comment.liked),
          count: comment.likedCount || 0,
        }
        this.measure(piece)
        this.pieces.push(piece)
      }
    }

    advance(dt) {
      // 悬停暂停以「行」为单位：停在鼠标下那条所在的一行，其它行照常滚。
      // 不能只定格单条 —— 同一行后面的弹幕没有绕行空间，几秒后必然追尾叠成一团；
      // 也不能整层暂停 —— 上下两行是相互独立的，看上面那条时下面该继续跑。
      const held = this.hoverPiece && this.hoverPiece.piece
      const holdLane = held && this.pieces.includes(held) ? held.lane : -1
      this.spawnIfNeeded(holdLane)
      if (holdLane >= 0) {
        for (const p of this.pieces) if (p.lane !== holdLane) p.x -= this.speedFor(p.lane) * dt
      } else {
        for (const p of this.pieces) p.x -= this.speedFor(p.lane) * dt
      }
      this.pieces = this.pieces.filter((p) => p.lane === holdLane || p.x + p.width > -10)
    }

    draw() {
      const ctx = this.ctx
      ctx.clearRect(0, 0, this.w, this.h)
      this.likeRects = []
      this.hitRects = []
      const accent = getCSS('--accent', '#e5484d')
      const dim = getCSS('--text-dim', '#9a9aa2')
      const faint = getCSS('--text-faint', '#6b6b73')
      const textColor = getCSS('--text', '#f2f2f4')

      // 悬停的那条最后画：同一行里它常被后面（更右边）的弹幕压住文字，
      // 固定显示时它必须是层级最高的一条，否则高亮框会被别人盖掉一半
      const held = this.hoverPiece && this.hoverPiece.piece
      const list = held && this.pieces.includes(held)
        ? this.pieces.filter((p) => p !== held).concat(held)
        : this.pieces

      for (const p of list) {
        const y = p.y
        const hovered = this.hoverPiece && this.hoverPiece.piece === p

        // 悬停高亮整条评论（头像 + 文字 + 点赞），而不只是点赞图标。
        // 底必须是实色：同一行后到的弹幕会从它下面穿过，只铺 12% 的强调色时
        // 别人的文字会透上来，跟这条叠成一团（看着像被盖住 / 叠字）。
        if (hovered) {
          const pill = () => roundRect(ctx, p.x - 8, y + AVATAR / 2 - 13, p.width + 16, 26, 13)
          ctx.fillStyle = getCSS('--bg-solid', '#1b1b20')
          ctx.globalAlpha = 0.92
          pill(); ctx.fill()
          ctx.globalAlpha = 1
          ctx.fillStyle = withAlpha(accent, 0.14)
          pill(); ctx.fill()
          ctx.strokeStyle = withAlpha(accent, 0.42)
          ctx.lineWidth = 1
          pill(); ctx.stroke()
        }

        // 头像
        this.drawAvatar(p, p.x, y)
        // 正文
        ctx.font = this.font(13, 400)
        ctx.fillStyle = textColor
        ctx.textBaseline = 'middle'
        ctx.globalAlpha = 0.92
        ctx.fillText(p.shown, p.x + AVATAR + GAP, y + AVATAR / 2 + 0.5)
        ctx.globalAlpha = 1

        // 点赞块：图标与数字都比正文略大，中线与头像/正文一致
        const likeX = p.x + AVATAR + GAP + p.tw + LIKE_GAP
        const likeMidY = y + AVATAR / 2
        const likeH = ICON + 8
        const likeW = ICON + 10 + (p.cw ? 5 + p.cw : 0)
        const hoverLike = hovered && this.hoverLike
        if (hoverLike) {
          ctx.fillStyle = withAlpha(accent, 0.18)
          roundRect(ctx, likeX - 5, likeMidY - likeH / 2, likeW, likeH, likeH / 2)
          ctx.fill()
        }
        drawThumb(ctx, likeX + ICON / 2, likeMidY, ICON, p.liked || hoverLike ? accent : faint, p.liked)
        if (p.cw) {
          ctx.font = this.font(COUNT_FONT, 500)
          ctx.fillStyle = p.liked ? accent : dim
          ctx.fillText(p.countText, likeX + ICON + 5, likeMidY + 0.5)
        }
        this.likeRects.push({
          x: likeX - 5,
          y: likeMidY - likeH / 2,
          w: likeW,
          h: likeH,
          piece: p,
        })
        this.hitRects.push({
          x: p.x - 8,
          y: y + AVATAR / 2 - 13,
          w: p.width + 16,
          h: 26,
          piece: p,
        })
      }
    }

    drawAvatar(p, x, y) {
      const ctx = this.ctx
      const url = p.comment.avatar
      ctx.save()
      ctx.beginPath()
      ctx.arc(x + AVATAR / 2, y + AVATAR / 2, AVATAR / 2, 0, Math.PI * 2)
      ctx.closePath()
      ctx.clip()
      const img = this.image(url)
      if (img && img.complete && img.naturalWidth) {
        ctx.drawImage(img, x, y, AVATAR, AVATAR)
      } else {
        ctx.fillStyle = withAlpha(getCSS('--text-faint', '#6b6b73'), 0.35)
        ctx.fillRect(x, y, AVATAR, AVATAR)
      }
      ctx.restore()
      ctx.beginPath()
      ctx.arc(x + AVATAR / 2, y + AVATAR / 2, AVATAR / 2 - 0.5, 0, Math.PI * 2)
      ctx.strokeStyle = withAlpha(getCSS('--text-faint', '#6b6b73'), 0.35)
      ctx.lineWidth = 1
      ctx.stroke()
    }

    image(url) {
      if (!url) return null
      if (this.images.has(url)) return this.images.get(url)
      const img = new Image()
      // 网易 CDN 不返回 Access-Control-Allow-Origin，设 crossOrigin 会直接加载失败；
      // 这里只 drawImage 不读像素，不需要 CORS
      img.onload = () => this.draw()
      let u = url.replace(/^http:/, 'https:')
      img.src = u.includes('param=') ? u : u + (u.includes('?') ? '&' : '?') + 'param=40y40'
      this.images.set(url, img)
      return img
    }
  }

  function drawThumb(ctx, x, y, size, color, filled) {
    // 轮廓在 24 网格里的实际墨迹范围是 x:5~21.6, y:3.8~19.5，
    // 按这个包围盒归一化，size 才等于肉眼看到的宽度
    const k = size / 16.6
    ctx.save()
    ctx.translate(x, y)
    ctx.scale(k, k)
    ctx.translate(-13.3, -11.65)
    ctx.beginPath()
    // 简化的大拇指轮廓
    ctx.moveTo(8, 10)
    ctx.lineTo(8, 19)
    ctx.lineTo(18, 19)
    ctx.quadraticCurveTo(20, 19, 20.4, 17.2)
    ctx.lineTo(21.6, 12.2)
    ctx.quadraticCurveTo(22, 10, 19.8, 10)
    ctx.lineTo(15, 10)
    ctx.lineTo(15.6, 7.4)
    ctx.quadraticCurveTo(16, 4.6, 13.6, 4)
    ctx.quadraticCurveTo(12.6, 3.8, 12.2, 5)
    ctx.lineTo(10.4, 9.4)
    ctx.lineTo(8, 10)
    ctx.closePath()
    ctx.moveTo(5, 10)
    ctx.lineTo(5, 19)
    ctx.strokeStyle = color
    ctx.lineWidth = 2.0
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    if (filled) {
      ctx.fillStyle = color
      ctx.fill()
    }
    ctx.stroke()
    ctx.restore()
  }

  function inRect(b, x, y, pad = 0) {
    return x >= b.x - pad && x <= b.x + b.w + pad && y >= b.y - pad && y <= b.y + b.h + pad
  }

  // 命中从后往前找：绘制顺序里后画的在上面，命中也该它优先，
  // 否则两条重叠时命中的是被压在底下那条，跟看到的不一致
  function topAt(rects, x, y, pad = 0) {
    for (let i = rects.length - 1; i >= 0; i--) if (inRect(rects[i], x, y, pad)) return rects[i]
    return null
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath()
    ctx.moveTo(x + r, y)
    ctx.arcTo(x + w, y, x + w, y + h, r)
    ctx.arcTo(x + w, y + h, x, y + h, r)
    ctx.arcTo(x, y + h, x, y, r)
    ctx.arcTo(x, y, x + w, y, r)
    ctx.closePath()
  }

  function withAlpha(color, a) {
    const hex = String(color).trim()
    if (hex.startsWith('#')) {
      const v = hex.length === 4
        ? hex.slice(1).split('').map((c) => parseInt(c + c, 16))
        : [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)]
      return `rgba(${v[0]},${v[1]},${v[2]},${a})`
    }
    if (hex.startsWith('rgb')) return hex.replace('rgb(', 'rgba(').replace(')', `,${a})`)
    return hex
  }

  function getCSS(name, fallback) {
    const v = getComputedStyle(document.body).getPropertyValue(name).trim()
    return v || fallback
  }

  window.Barrage = Barrage
})()
