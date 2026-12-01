'use strict'

// 字体表 —— 主窗口设置面板和桌面歌词浮层的快捷菜单共用这一份。
//
// 为什么不能再照 macOS 写死：设置里的六项原来是
//   PingFang SC / Microsoft YaHei / Heiti SC / SimHei / Songti SC / SimSun / Kaiti SC
// 全是 mac + Windows 的族名，Linux 上 fontconfig 一个都查不到，六个选项于是统统
// 落到默认 sans-serif（DejaVu / Noto 兜底），换谁都长得一样 —— 用户看到的就是
// 「字体设置了不生效」。Linux 的中文字体是 Noto CJK / 文泉驿 / AR PL 这一套，
// 必须给每个 key 单独配 Linux 字体栈，光加一个 sans-serif 尾巴是没用的。
//
// 另外，即使配了栈也只是「按常见发行版猜」：用户可能只装了文泉驿，也可能装了
// 思源黑体。所以真正的可选列表在 Linux 上由 Rust 的 list_fonts 现场枚举
// （fc-list :lang=zh），这里负责把枚举结果拼进下拉。存的 key 用 "sys:<族名>"，
// 认不出来的 key 一律按「族名」直接渲染，不会因为列表没加载完就把用户的选择丢掉。
;(function () {
  // css   = macOS / Windows 用的栈（保持原样，别动，那边一直是好的）
  // linux = Linux 用的栈，族名写成各发行版实际装的那几个
  const BUILTIN = [
    {
      key: 'system',
      name: '系统默认',
      css: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif',
      linux:
        '"Noto Sans CJK SC", "Source Han Sans SC", "Noto Sans SC", "WenQuanYi Micro Hei", "Ubuntu", sans-serif',
    },
    {
      key: 'pingfang',
      name: '苹方',
      css: '"PingFang SC", "Hiragino Sans GB", sans-serif',
      // Linux 没有苹方，最接近的现代黑体是思源黑体
      linux: '"Noto Sans CJK SC", "Source Han Sans SC", "WenQuanYi Micro Hei", sans-serif',
    },
    {
      key: 'heiti',
      name: '黑体',
      css: '"Heiti SC", "STHeiti", "SimHei", sans-serif',
      linux: '"Noto Sans CJK SC", "WenQuanYi Zen Hei", "WenQuanYi Micro Hei", "AR PL UMing CN", sans-serif',
    },
    {
      key: 'songti',
      name: '宋体',
      css: '"Songti SC", "STSong", "SimSun", serif',
      linux: '"Noto Serif CJK SC", "Source Han Serif SC", "AR PL UMing CN", serif',
    },
    {
      key: 'kaiti',
      name: '楷体',
      css: '"Kaiti SC", "STKaiti", "KaiTi", serif',
      // AR PL UKai 是 Linux 上最常见的楷体，Debian/Ubuntu 的 fonts-arphic-ukai
      linux: '"AR PL UKai CN", "AR PL UKai TW", "AR PL UKai TW MBE", "Noto Serif CJK SC", serif',
    },
    {
      key: 'yuanti',
      name: '圆体',
      css: '"Yuanti SC", "Yuppy SC", "Microsoft YaHei", sans-serif',
      // Linux 基本没有圆体，退到黑体，至少不是随机默认字体
      linux: '"Noto Sans CJK SC", "WenQuanYi Micro Hei", sans-serif',
    },
  ]

  const DEFAULT_KEY = BUILTIN[0].key

  // 平台初值只能猜（这个脚本在 platform_info 回来之前就要可用），
  // boot 拿到 Rust 的结论后会 setOS 校正一次。猜错的代价只是首帧字体栈不准。
  function guessOS() {
    const ua = navigator.userAgent || ''
    if (/Windows/i.test(ua)) return 'windows'
    if (/Mac OS X|Macintosh/i.test(ua)) return 'macos'
    return 'linux'
  }

  let os = guessOS()
  const FONTS = BUILTIN.slice() // 内置项 + 枚举出来的系统字体，主窗下拉直接用这个数组
  let loading = null
  let loaded = false

  function setOS(v) {
    if (v === 'linux' || v === 'windows' || v === 'macos') os = v
  }

  function isLinux() {
    return os === 'linux'
  }

  function stackOf(item) {
    return isLinux() ? item.linux || item.css : item.css
  }

  function baseStack() {
    return stackOf(BUILTIN[0])
  }

  // key → CSS 字体栈。三条路：内置项按平台取栈；"sys:<族名>" 现拼；
  // 其余（老配置里的脏值）回系统默认。
  function cssOf(key) {
    const b = BUILTIN.find((f) => f.key === key)
    if (b) return stackOf(b)
    if (typeof key === 'string' && key.startsWith('sys:')) {
      const fam = key.slice(4).replace(/"/g, '').trim()
      if (fam) return '"' + fam + '", ' + baseStack()
    }
    return baseStack()
  }

  function nameOf(key) {
    const f = FONTS.find((x) => x.key === key)
    if (f) return f.name
    if (typeof key === 'string' && key.startsWith('sys:')) return key.slice(4)
    return BUILTIN[0].name
  }

  // 栈里第一个族名，用来判断两项是不是其实落到同一款字体上
  function firstFamily(stack) {
    const m = /^\s*"?([^",]+)"?/.exec(stack || '')
    return m ? m[1].trim().toLowerCase() : ''
  }

  // 下拉项：css 已经按当前平台解析好，选中前就能在主菜单里看到真实效果。
  //
  // Linux 上要隐藏「解析完其实和系统默认同一款」的预设（苹方/黑体/圆体都会落到
  // Noto Sans CJK SC）：留着它们只会让人来回点却没任何变化，正是「设置不生效」
  // 的来源。真字体在同列表里以族名明文列出（思源宋体、AR PL 楷体…），一目了然。
  function items() {
    const base = firstFamily(baseStack())
    return FONTS.filter((f) => {
      if (!isLinux() || f.key === DEFAULT_KEY || f.sys) return true
      return firstFamily(cssOf(f.key)) !== base
    }).map((f) => ({ key: f.key, name: f.name, css: cssOf(f.key) }))
  }

  // 合法 key = 内置项，或任意 "sys:<族名>"。
  // 后者必须放行：state 在模块加载时就读完了，那时系统字体列表还没回来，
  // 若这里按「不在列表里就回退默认」处理，用户上次选的字体每次启动都会被悄悄清掉。
  function validKey(key) {
    if (typeof key !== 'string' || !key) return false
    if (BUILTIN.some((f) => f.key === key)) return true
    return key.startsWith('sys:') && key.length > 4
  }

  // 系统字体枚举。只给 Linux 补项 —— macOS/Windows 的内置六项就是真实存在的族名。
  // 排序上让 SC（简体）排前面，剩下的按名字，避免 HK/JP/KR 抢在简体前面。
  function load() {
    if (!isLinux() || loaded) return Promise.resolve(FONTS)
    if (loading) return loading
    loading = (async () => {
      let list = []
      try {
        list = await window.__TAURI__.core.invoke('list_fonts')
      } catch (_) {
        list = [] // 没装 fontconfig 之类：只用内置项，别把设置面板搞挂
      }
      if (!Array.isArray(list)) list = []
      // 排序：简体（SC/GB）和非 CJK 命名的字体（AR PL 楷体、文泉驿）排前面，
      // 繁体/日韩字形（TC/HK/JP/KR）居中，等宽（Mono / 等宽）垫底 —— 下拉有滚动条，
      // 但用户第一眼该看到的是能直接用的那几个，而不是一串 Mono CJK HK。
      // 注意 fc-list 会把族名本地化，文泉驿「等宽」系列得按中文名认。
      const rank = (n) =>
        /Mono|等宽/i.test(n) ? 2 : /SC\b|GB/i.test(n) || !/CJK/i.test(n) ? 0 : 1
      list
        .filter((n) => typeof n === 'string' && n.trim())
        .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
        .forEach((n) => {
          const fam = n.trim()
          const key = 'sys:' + fam
          if (FONTS.some((f) => f.key === key)) return
          FONTS.push({ key, name: fam, css: '"' + fam + '", ' + baseStack(), sys: true })
        })
      loaded = true
      loading = null
      return FONTS
    })()
    return loading
  }

  window.MBFonts = {
    BUILTIN,
    FONTS,
    DEFAULT_KEY,
    setOS,
    isLinux,
    cssOf,
    nameOf,
    items,
    validKey,
    load,
  }
})()
