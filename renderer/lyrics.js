'use strict'

// 歌词：LRC 整行 + YRC 逐字（对应 MusicBox 的 LRC.parseYRC / LyricsView.preciseWidth）
// yrc 行格式：[行开始ms,行时长ms](字开始ms,字时长ms,0)字…(…)
;(function () {
  const LINE_YRC = /^\[(\d+),(\d+)\](.*)$/
  const WORD_YRC = /\((\d+),(\d+),-?\d+\)([^(]*)/g
  const LINE_LRC = /^\[(\d{2}):(\d{2})[.:](\d{2,3})\](.*)$/

  function parseLRC(text) {
    const out = []
    for (const raw of text.split(/\r?\n/)) {
      const m = LINE_LRC.exec(raw.trim())
      if (!m) continue
      const min = +m[1]
      const sec = +m[2]
      const fracRaw = m[3]
      const frac = fracRaw.length === 2 ? +fracRaw / 100 : +fracRaw / 1000
      const content = m[4].trim()
      out.push({ time: min * 60 + sec + frac, text: content, words: null, dur: 0 })
    }
    return out
  }

  function parseYRC(text) {
    const out = []
    for (const raw of text.split(/\r?\n/)) {
      const m = LINE_YRC.exec(raw.trim())
      if (!m) continue
      const lineStart = +m[1]
      const lineDur = +m[2]
      const body = m[3] || ''
      const words = []
      let wm
      WORD_YRC.lastIndex = 0
      while ((wm = WORD_YRC.exec(body))) {
        const wt = +wm[1]
        const wd = +wm[2]
        const wtext = wm[3]
        if (!wtext) continue
        words.push({ t: wt / 1000, d: Math.max(wd, 1) / 1000, text: wtext })
      }
      if (!words.length) continue
      out.push({
        time: lineStart / 1000,
        dur: lineDur / 1000,
        text: words.map((w) => w.text).join(''),
        words,
      })
    }
    return out
  }

  // 双层文字：底色 span + 按宽度裁切的强调色 span。
  // 不用 background-clip:text —— WebKit/WebKitGTK 在父级有 mask/transform 时
  // 会退化成实心色块（就是之前歌词区那几条红灰横条）。
  function makeFillSpan(cls, text) {
    const outer = document.createElement('span')
    outer.className = cls
    // 逐字层是 inline-block，行末的空格会被吞掉 —— 英文歌会变成 Babywasgoodtome。
    // 换成不换行空格，宽度一致又不会被折叠。
    const shown = String(text == null ? '' : text).replace(/ /g, '\u00A0')
    const base = document.createElement('span')
    base.className = 'lw-base'
    base.textContent = shown
    const fill = document.createElement('span')
    fill.className = 'lw-fill'
    fill.textContent = shown
    outer.append(base, fill)
    return outer
  }

  function setFill(el, p) {
    if (!el) return
    el.style.setProperty('--p', p <= 0 ? '0%' : p >= 1 ? '100%' : (p * 100).toFixed(1) + '%')
  }

  // 比较歌词是否「同一句」：去掉空白和标点后一致就算
  function normText(text) {
    return String(text || '')
      .replace(/[\s\u3000]+/g, '')
      .replace(/[，。！？、,.!?~～…·:：;；\u201c\u201d\u2018\u2019"'()（）\[\]【】\-—_/\\|]/g, '')
      .toLowerCase()
  }

  function sameLine(a, b) {
    if (!a || !b) return false
    const na = normText(a.text)
    return Boolean(na) && na === normText(b.text)
  }

  // 同一句在 3 秒内重复出现 → 只留一条（优先留带逐字时间的）
  function dedupe(lines) {
    const out = []
    for (const line of lines) {
      let dup = -1
      for (let i = out.length - 1; i >= 0 && line.time - out[i].time < 3; i--) {
        if (sameLine(out[i], line)) {
          dup = i
          break
        }
      }
      if (dup < 0) {
        out.push(line)
        continue
      }
      if (!out[dup].words && line.words) out[dup] = line
    }
    return out
  }

  function build(lrc, yrc) {
    const wordLines = yrc ? parseYRC(yrc) : []
    if (wordLines.length >= 2) {
      // yrc 覆盖率高时直接用yrc；否则把lrc里yrc没有的行补进来
      const lrcLines = parseLRC(lrc || '')
      const merged = wordLines.slice()
      for (const l of lrcLines) {
        if (!l.text.trim()) continue // 空行只当间隔，补进来会变成一行「♪」
        // 同一句的 lrc / yrc 时间常差 0.4~1s，只按 0.35s 对不齐，
        // 结果整句被补一遍 —— 就是歌词里出现上下两行一模一样的原因。
        // 这里放宽到 1.2s，并额外用「去掉空格标点后文字相同」兜住时间差更大的情况。
        const hit = merged.some((x) => {
          const dt = Math.abs(x.time - l.time)
          return dt < 0.6 || (dt < 8 && sameLine(x, l))
        })
        if (!hit) merged.push({ time: l.time, dur: 0, text: l.text, words: null })
      }
      merged.sort((a, b) => a.time - b.time)
      return dedupe(merged)
    }
    return dedupe(parseLRC(lrc || ''))
  }


  class Renderer {
    constructor(scrollEl, linesEl) {
      this.scroll = scrollEl
      this.lines = linesEl
      this.data = []
      this.elements = []
      this.current = -1
      this.built = false
      this.tickTime = 0
      this.baseOffset = 0
      this.userOffset = 0 // 鼠标滚轮手动滚动的像素，自动切行时保留
      this.onPick = null // 点某一行 → 跳转到该行时间
      this.manualUntil = 0 // 手动滚动后的一小段静默期：这期间不自动跟随当前行
    }

    clear(placeholder) {
      this.data = []
      this.elements = []
      this.current = -1
      this.built = false
      this.baseOffset = 0
      this.userOffset = 0
      this.manualUntil = 0
      this.lines.style.transform = 'translateY(0)'
      this.lines.innerHTML = ''
      if (placeholder) {
        const d = document.createElement('div')
        d.className = 'lyric-line'
        // 加载态进来的是「转圈 + 文字」的 HTML（loadingHTML()），纯文案（暂无歌词）仍按文本插
        if (String(placeholder).includes('<')) d.innerHTML = placeholder
        else d.textContent = placeholder
        this.lines.appendChild(d)
      }
    }

    set(lines) {
      this.data = lines || []
      this.built = false
      this.current = -1
      this.lines.innerHTML = ''
      if (!this.data.length) {
        this.clear('暂无歌词')
        return
      }
      const frag = document.createDocumentFragment()
      this.data.forEach((line, i) => {
        const el = document.createElement('div')
        el.className = 'lyric-line'
        el.dataset.i = String(i)
        el.title = '点击跳到这一句'
        el.addEventListener('click', () => {
          if (this.onPick) this.onPick(i, line)
        })
        if (line.words && line.words.length) {
          for (const w of line.words) el.appendChild(makeFillSpan('lyric-word', w.text))
        } else {
          // 纯 LRC 行仍然做从左到右的渐进填充（原功能），靠下面 CSS 让两层排版一致来避免重影
          el.appendChild(makeFillSpan('lyric-plain', line.text || '♪'))
        }
        frag.appendChild(el)
      })
      this.lines.appendChild(frag)
      this.elements = Array.from(this.lines.children)
      this.built = true
      this.tick(0)
    }

    // 找当前行：最后一个 start <= t 的行
    indexAt(t) {
      const d = this.data
      if (!d.length) return -1
      let lo = 0
      let hi = d.length - 1
      let ans = -1
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (d[mid].time <= t + 0.12) {
          ans = mid
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
      return ans
    }

    tick(t) {
      if (!this.built) return
      this.tickTime = t
      const idx = this.indexAt(t)
      if (idx !== this.current) {
        if (this.current >= 0 && this.elements[this.current]) {
          const prev = this.elements[this.current]
          prev.classList.remove('current')
          prev.querySelectorAll('.lyric-word,.lyric-plain').forEach((w) => w.style.setProperty('--p', '0%'))
        }
        this.current = idx
        this.elements.forEach((el, i) => {
          el.classList.toggle('near', Math.abs(i - idx) <= 2 && i !== idx)
        })
        if (idx >= 0 && this.elements[idx]) {
          this.elements[idx].classList.add('current')
          // 用户刚手动滚过就先别拽回去，否则一边滚一边被自动跟随顶回去；
          // 静默期结束后回到当前行，并清掉残留的手动偏移
          if (!this.isManual()) {
            this.userOffset = 0
            this.scrollTo(idx)
          }
        }
      }
      if (idx < 0) return
      const line = this.data[idx]
      const el = (this.elements || [])[idx]
      if (!el) return

      if (line.words) {
        const spans = el.children
        for (let i = 0; i < line.words.length; i++) {
          const w = line.words[i]
          const span = spans[i]
          if (!span) continue
          const p = (t - w.t) / w.d
          setFill(span, p < 0 ? 0 : p > 1 ? 1 : p)
        }
      } else {
        // 没有逐字时间：按“到下一行为止”的间隔推进，避免 4s 跑完然后干等
        const nextLine = this.data[idx + 1]
        const dur =
          line.dur && line.dur > 0
            ? line.dur
            : nextLine
              ? Math.max(0.8, nextLine.time - line.time)
              : 4
        // 没有逐字时间：按到下一行的间隔做整行渐进填充
        setFill(el.firstElementChild, Math.min(1, Math.max(0, (t - line.time) / dur)))
      }
    }

    applyScroll() {
      this.lines.style.transform = `translateY(${-(this.baseOffset + this.userOffset)}px)`
    }

    scrollTo(idx) {
      const el = this.elements[idx]
      if (!el) return
      this.baseOffset = el.offsetTop + el.offsetHeight / 2
      this.clampUserScroll()
      this.applyScroll()
    }

    // 可滚动余量：内容比可视区高出来的部分，就是手动上下滚的最大范围
    scrollRange() {
      const total = this.lines.offsetHeight
      const view = this.scroll.clientHeight
      if (!total || !view || total <= view) return 0
      return total - view
    }

    // 手动滚动不能滚出内容边界：往上最多到首行贴顶，往下最多到末行贴底
    clampUserScroll() {
      const max = this.scrollRange()
      if (!max) {
        this.userOffset = 0
        return
      }
      const shift = Math.min(max, Math.max(0, this.baseOffset + this.userOffset))
      this.userOffset = shift - this.baseOffset
    }

    isManual() {
      return Date.now() < this.manualUntil
    }

    // 滚轮滚动：只改手动偏移，不碰 baseOffset；滚完 4 秒内暂停自动跟随
    scrollBy(delta) {
      const max = this.scrollRange()
      if (!max) return
      this.userOffset += delta
      this.clampUserScroll()
      this.applyScroll()
      this.manualUntil = Date.now() + 4000
    }

    resetUserScroll() {
      this.userOffset = 0
      this.manualUntil = 0
      this.applyScroll()
    }
  }

  window.Lyrics = { parseLRC, parseYRC, build, Renderer }
})()
