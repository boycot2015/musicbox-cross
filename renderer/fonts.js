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
      // 黑体的本色是「比系统黑体更方正一点」：文泉驿正黑是 Linux 上最接近的，
      // 和思源黑体字形确实不同，不是同一个东西换个名字
      linux: '"WenQuanYi Zen Hei", "Noto Sans CJK SC", sans-serif',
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
      // Linux 没有圆体，取笔画最圆润的一档：文泉驿微米黑（末端收圆，比正黑软）
      linux: '"WenQuanYi Micro Hei", "Noto Sans CJK SC", sans-serif',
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
  const FONTS = BUILTIN.slice() // 内置项；主窗下拉直接用这个数组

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

  // 下拉项：css 已经按当前平台解析好，选中前就能在主菜单里看到真实效果。
  //
  // 六个预设全给，和桌面歌词的快捷字体菜单保持一致 —— 之前 Linux 上会把
  // 「解析完和系统默认同一款」的项筛掉（苹方/黑体/圆体），下拉只剩三项，
  // 跟歌词那边六个对不上，看着像少了一半。宁可让苹方≈系统默认（mac 上它本来
  // 就是系统字体），也不要把列表剪短：选项多少不该随平台变。
  function items() {
    return FONTS.map((f) => ({ key: f.key, name: f.name, css: cssOf(f.key) }))
  }

  // 合法 key = 内置项，或任意 "sys:<族名>"。
  // 丢回去会让设置项显示空白、cssOf 把文字打回默认 —— 老配置不该被这样弄坏。
  function validKey(key) {
    if (typeof key !== 'string' || !key) return false
    if (BUILTIN.some((f) => f.key === key)) return true
    return key.startsWith('sys:') && key.length > 4
  }

  // 系统字体枚举：2.1.140 试过一版，用 fc-list :lang=zh 把机器上装了的中文字体全塞进
  // 下拉（十几到几十项：Noto CJK 的 SC/TC/HK/JP/KR 各字重、AR PL 明体/楷体、文泉驿
  // 点阵……）。实测两个问题：
  //   1. 列表长得像字体安装目录，不是在选「界面用什么字」，挑起来比默认还费劲；
  //   2. 里面大半是 14px 下根本不能看的（点阵明体、细楷、等宽），预览一片糊。
  // 所以 2.1.141 撤掉，只留内置这几项 —— 它们已经按平台映射到真实存在的好字体上，
  // 「设置不生效」的问题不需要靠枚举来解。
  // cssOf / nameOf / validKey 仍认 "sys:<族名>"：老配置里存过的值不能变成空白或崩掉。
  function load() {
    return Promise.resolve(FONTS)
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
