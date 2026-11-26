# MusicBox Cross

把原 macOS 版 MusicBox（11,000 行 AppKit、手绘弹幕与逐字歌词）重做成 **Windows / Linux / macOS 三平台**可运行的版本。

技术栈：**Tauri 2 + Rust 后端 + 原生 HTML/CSS/Canvas 前端**。

> 为什么不是 swift-cross-ui：那套框架是 0.2.x 的声明式 UI，只有 Text/Button/Slider/List 这类基础控件，既没有 Canvas 自绘（弹幕逐帧动画、歌词按字宽裁切），也没有 WebView 和菜单栏常驻能力。想"全功能跨平台"，只能换技术栈。详见文末对照表。

## 结构

```
musicbox-cross/
├── renderer/            # 前端（无构建步骤，直接跑）
│   ├── index.html
│   ├── styles.css       # 主题变量、毛玻璃、播放条、抽屉
│   ├── app.js           # 状态机：搜索/榜单/歌单/收藏/评论/导入/播放器
│   ├── lyrics.js        # LRC + YRC 解析，逐字裁切高亮
│   ├── barrage.js       # Canvas 弹幕：滚动、悬停暂停、点赞命中
│   └── tauri-bridge.js  # 把 Rust command 包成 mb.* API（含扫码登录浮层）
└── src-tauri/
    ├── src/main.rs      # 命令注册、窗口控制、启动装配
    ├── src/netease.rs   # 网易云接口层：cookie 仓 + 全部接口 + 二维码
    ├── tauri.conf.json  # 窗口、CSP、三平台打包目标
    └── capabilities/    # Tauri 2 权限
```


## 与原生版共存（2.0.2 起）

原 macOS 原生版 1.2.8 与 Tauri 版的 bundle id 都是 `org.boycot.musicbox`，装在一起会互相覆盖。
2.0.2 起已改：

| 项 | 原生版 | Tauri 版 |
|---|---|---|
| 应用名 | `MusicBox.app` | `MusicBox Cross.app` |
| Bundle ID | `org.boycot.musicbox` | `org.boycot.musicbox.cross` |
| 数据目录 | `~/Library/Application Support/MusicBox` | `~/Library/Application Support/org.boycot.musicbox.cross` |

两者 cookie、登录态、设置完全隔离，可以同时运行。

签名注意：ad-hoc 签名**必须在工作区内完成**，再整体拷贝到 `/Applications`。
直接对 `/Applications` 里的包跑 `codesign` 会残留 `musicbox.cstemp` 引用，
`codesign --verify` 报 `a sealed resource is missing or invalid`（本机文件保护机制导致）。

## 开发

```bash
# 依赖：Node 18+、Rust 1.8x、系统 WebView 运行时
# macOS 自带 WKWebView；Windows 需 WebView2（Win11 自带）；Linux 需 webkit2gtk-4.1
npm install
npx tauri dev
```

## 打包

```bash
npx tauri build --bundles app,dmg        # macOS
npx tauri build --bundles nsis           # Windows
npx tauri build --bundles appimage,deb   # Linux
```

产物在 `src-tauri/target/release/bundle/`（若设置了 `CARGO_TARGET_DIR`，则在对应目录下）。

三平台原生包建议直接走 CI：`.github/workflows/build.yml` 已配好 `tauri-action`，push tag 会自动出
`.dmg` / `.msi` / `.AppImage` / `.deb`。

## 功能对照

| 能力 | 原 macOS 版 | 本版 |
|---|---|---|
| 搜索 / 榜单 / 歌单 / 收藏 | ✅ | ✅ |
| 播放器（进度、音量、模式、队列） | ✅ AVFoundation | ✅ HTMLAudioElement |
| 逐字歌词（yrc） | ✅ NSView 自绘 | ✅ CSS 渐变裁切 |
| 弹幕（滚动、悬停暂停、点赞） | ✅ Canvas | ✅ Canvas |
| 评论 + 点赞 | ✅ | ✅ |
| 网易云登录 | ✅ WKWebView 抓 cookie | ✅ 扫码登录（纯 HTTP）+ Cookie 粘贴兜底 |
| 歌单增删 / 收藏同步云端 | ✅ | ✅ |
| 文本歌单导入 | ✅ | ✅ |
| 托盘常驻 + 菜单（显示/播放/切换/歌词/退出） | ✅ | ✅ 三平台 |
| 桌面歌词浮层（透明置顶、拖动、逐字高亮） | ✅ | ✅ 三平台 |
| 歌词锁定（点击穿透） | ✅ | ✅ macOS / Windows，Linux 不支持 |
| 全局快捷键 | ✅ | ❌（用托盘菜单代替） |

## 托盘与桌面歌词

**托盘常驻**：`tray-icon` feature。菜单项：显示面板 / 播放-暂停 / 上一首 / 下一首 / 桌面歌词 /
锁定歌词 / 退出。左键点击图标唤起面板（macOS、Windows 生效）。
窗口右上角关闭按钮 = 收进托盘，真正退出走托盘菜单「退出 MusicBox」。

**桌面歌词**：独立透明置顶窗口（label `lyrics`，`overlay.html`）。主窗每 200ms 推最近 3 行
`{文本, 逐字时间, 起始时间, 时长}` + 当前播放位置，浮层自己用 rAF 插值，避免高频 IPC。

**拖动**：整块歌词区域都可拖，按住任意位置拖走即可（悬停的「复位 / 锁定 / 关闭」按钮除外）。
走系统原生拖动（`Window::start_dragging` → macOS `performWindowDragWithEvent`），光标与窗口 1:1 跟手；
位置定期写 `app_data_dir/overlay_pos.json`，下次打开回到原地，双击歌词区或点「复位」回到屏幕底部居中。

两个坑：
- **不能用 `e.screenX` 算位移**：窗口跟着动会让 `screenX` 产生反馈，实测拖 540px 只走 30px 还抖。
- **非聚焦浮层默认吞掉第一次点击**（macOS `acceptsFirstMouse`），必须 `.accept_first_mouse(true)`，
  否则第一次按下既拖不动也点不到按钮。

平台限制：
- **Linux 的 appindicator 不回传左键事件**，Ubuntu 上只能通过菜单操作；`libayatana-appindicator3` 必须装。
- **点击穿透在 Linux 上不可用**（winit 未实现），调用会返回错误提示。
- 浮层透明依赖合成器，Ubuntu GNOME/KDE 默认可用；无合成器的轻量 WM 上会显示成黑底。

## 播放列表抽屉（2.0.4）

播放队列从右侧常驻栏改成**底部抽屉**：

- 播放条上的「列表」按钮开合，徽标显示队列数量（99+ 封顶）；`⌘/Ctrl + L` 同效，`Esc` 收起。
- 抽屉贴在播放条上沿（`bottom: 76px`），`max-height: 48vh`，关闭时用
  `translateY(calc(100% + 76px))` 完全移出视口，不占布局、不吃点击。
- 内部用 `grid` 自适应多列（`minmax(238px, 1fr)`），每项带头像、序号、歌名歌手，点击直接切歌。

## 播放失败 / 逐字歌词的坑（2.0.4）

**1. `播放失败：The operation is not supported.`**

`/api/song/enhance/player/url` 返回的是 `http://m701.music.126.net/...`。Tauri 注入的 CSP 里
`media-src https: blob:` 不含 `http:`，WKWebView 的 ATS 也默认拒绝明文媒体，两边都会拦，
`<audio>` 报 `MEDIA_ERR_SRC_NOT_SUPPORTED`（code 4）。CDN 两种协议都支持，所以后端 `song_url()`
统一走 `to_https()`（同时给封面/头像复用）。前端把 `audio.error.code` 翻成中文提示，不再直接抛英文。

**2. 歌词区出现红灰色横条**

逐字歌词原来用 `background-clip: text` + `linear-gradient` 做填充。WebKit 在祖先有
`mask-image`（`.lyrics-scroll`）时不会把渐变裁到字形上，于是整段变成实心色块；`.lyric-plain`
（无逐字时间的行）更是直接把整行涂成一条。

改成**双层文字**：`<span class="lyric-word"><span class="lw-base">字</span><span class="lw-fill">字</span></span>`，
`lw-fill` 绝对定位、`width: var(--p)`、`overflow: hidden`，用宽度裁切做出卡拉OK效果。
纯文字渲染，不依赖 `background-clip`，macOS / Windows / Linux 表现一致。

**3. 弹幕被压扁（头像变椭圆）**

`Barrage.resize()` 在歌词视图 `display:none` 时量到 0，退化成 `600x84` 兜底值，视图切回来又不重新量，
canvas 像素尺寸和 CSS 尺寸不一致 → 浏览器拉伸，字变宽、头像变圆饼。

现在：量到 0 直接 return（不写兜底值），并用 `ResizeObserver` 监听 canvas，尺寸变化时重设 backing store
并按新行高重排已有弹幕的 `y`。

**4. 悬停只有点赞图标能暂停**

原命中判定只测 `likeRects`。现在额外维护 `hitRects`（整条评论：头像 + 文字 + 点赞），
悬停任意位置都暂停并给整条加圆角高亮，只有落在点赞区才变手型、点击才点赞。

**5. 切到歌词页抛异常，连带 resize 不执行**

`lyrics.js` 的 `this.elements` 只在 `render()` 里赋值，歌词还没渲染时 `scrollTo()` 抛
`undefined is not an object (evaluating 'this.elements[idx]')`，把同一分支里的 `barrage.resize()`
挡在后面。现在构造函数/`clear()` 都初始化 `elements = []`，`switchView` 的 `scrollTo` 也加了 try/catch。

## 桌面歌词的逐字填充（2.0.5）

浮层原来和主窗一样用 `background-clip: text` + `linear-gradient` 做逐字高亮，同一套 WebKit 问题：
整行唱完时所有词都是 `color: accent`，看起来就是"整行变红"，没有卡拉OK推进感。

现在浮层也换成双层文字（`overlay.js` 的 `makeWord` / `setFill`）：

```html
<span class="word"><span class="w-base">字</span><span class="w-fill">字</span></span>
```

- `.w-base` 半透明白（`rgba(255,255,255,0.42)`）打底，保证在任意壁纸上都能读。
- `.w-fill` 绝对定位、`width: var(--p)`、`overflow: hidden`、`color: var(--accent)`，
  按当前词/行进度裁切，rAF 每帧只改一个 CSS 变量，不走 IPC。
- 有 yrc 逐字时间就按**每个词**推进；只有 LRC 的行退化成整行从左到右擦过（`dur` 兜底 4s）。

浮层自测（`MUSICBOX_OVERLAY_SELFTEST=1` 启动）会推一行三词的假数据，日志可验证：

```
[qa] overlay words=3 自测：=100%(90/90) 逐字=50.0%(30/60) 高亮=0%(0/60)
```

注意浮层窗口创建到 webview 加载完有延迟，事件发早了会丢；自测里创建窗口后要等 2.5s 再 emit。

## 2.0.7：歌词对齐与高亮节奏

**设置图标又改了一次**：2.0.6 的 8 向放射式（细齿 + 圆环）在 18px 下看着就是太阳。换成标准 cog
（Lucide `settings` 的 6 齿圆角路径 + 内圈 `r=3`），线宽、圆角与标题栏其它图标一致。

**浮层两行对齐**：两行原本一个居中一个左对齐（`.next` 没写 `text-align`），左右边缘对不上。
现在 `.line` / `.next` 包进 `.lyric-block`（`inline-flex`，宽度 = 长的那行），块整体在窗口里居中：

- `data-align="left"`：两行左边缘严格一致（默认）
- `data-align="center"` / `"right"`：居中 / 右对齐
- 设置面板新增「歌词对齐」三选项，改完 200ms 内生效（塞在每帧推送的 payload 里）

**高亮节奏**：纯 LRC 的行没有逐字时间，原来用固定 `dur = 4s`，于是高亮 4 秒跑满、剩下 6–8 秒干等，
看起来就是"上一句高亮完停住，下一句才跟上"。现在用**到下一行的真实间隔**当本行时长：

```js
const lineDur = line.dur > 0 ? line.dur : next ? Math.max(0.8, next.time - line.time) : 4
```

主窗 `lyrics.js` 和浮层 `app.js` 两处都改了，高亮现在正好在换句瞬间到 100%。

实测（不懂事，LRC）：
```
p=[3.9%] → 18.9% → 34.0% → 49.0% → 64.0% → 79.0% → 94.0% → (换句) 4.3% …
nextW=0   // 下一行从不染色
```

另外 `apply()` 的 key 加上了 `lineStart`，连续两句歌词文本相同时也会重建 span（之前会复用上一句的）。

## 2.1.82 ~ 2.1.84：设置面板整理

**1. 高亮预设 6 → 8 个**

补了「翠 → 青」`#34d399→#22d3ee` 和「紫 → 玫」`#a855f7→#f43f5e`，插在纯色两个之前。
8 个 × 20px + 7 × 4px gap = 188px，抽屉宽度刚好一行放得下，不会换行。

**2. 皮肤卡片的选中描边贴边**

原来 `border: 1.5px solid transparent` 占位，白色内描边从 border 内缘起算，
卡片外沿和描边之间露出一条 1.5px 的卡片色缝隙，看着像"边框没贴住盒子"。
改成 `border: 0` + `inset 0 0 0 2.5px`，描边直接压在最外圈；同时去掉
`0 0 0 1.5px var(--accent)` 的外发光环——那圈会让选中卡比邻居大一号。

**3. 高亮色块的选中态**

`border: 2px solid transparent` 同样把渐变压小了 2px。改成 `border: 0` +
`inset 0 0 0 2px #fff, inset 0 0 0 3.5px rgba(0,0,0,.45)`。
描边不能用 `var(--text)`：抽屉是固定深色底，浅色主题下 `--text` 是近黑，
选中框在深色面板上直接消失。

**4. 新增「歌词样式」模块**

`字号`（`--lyric-size`，面板内歌词）和 `面板对齐`（`#alignSelect`）原来散在
「字体」下面和抽屉最底部，中间隔着音质/音谱/弹幕一堆无关项。现在收进独立的
`.row.col > .sect` 块，紧跟「字体」之后：

```
皮肤 / 自定义
字体（界面字体 --ui-font）
歌词样式 ── 字号、对齐
音质 / 音谱 / 弹幕 / 弹幕速度
桌面歌词（开关）
桌面歌词样式 ── 字体、字号、高亮、自定义色
数据
```

## 2.1.110 ~ 2.1.112：卡片 hover 截断 / 自建歌单删除 / 窗口巡检

**hover 上浮被容器裁掉**（2.1.110）

`.cards` 是 `overflow-y:auto`，卡片 hover 时 `translateY(-2px)`，第一排卡片贴着容器顶边，
上浮那 2px 被裁掉，封面顶上就出现一道截断的横线（用户截图标注处）。给 `.cards`
加 `padding: 6px 4px 12px; margin-top:-6px`，留出上浮空间、视觉位置不变。

**自建歌单可删除**（2.1.110 ~ 2.1.111）

- 卡片右上角加 `.card-del`（垃圾桶 SVG），和播放按钮一样 hover 才显示，放在
  `.card-cover` 内部，避免被容器 overflow 裁掉；「我喜欢的音乐」等 special 歌单不给删除入口。
- 确认同样不能用 `window.confirm`（WKWebView 不弹），新增应用内 `askConfirm()`。
- 后端接口踩坑：删除走 **`/api/playlist/remove` + `ids="[id]"`**（数组字符串）。
  一开始按社区文档以为叫 `/api/playlist/delete?id=`，实际返回 `400 请求参数错误`；
  NeteaseCloudMusicApi 源码里是 `weapi/playlist/remove` + `ids: '[' + id + ']'`，
  明文 `/api/playlist/remove` 同样可用。
- 删除成功后 `loadMyPlaylists()` 刷新，toast 提示。

**窗口自愈加巡检**（2.1.112）

macOS 偶尔会在窗口已经正常后又缩回 104×99，`healWindowSize()` 只在 boot 跑一次挡不住。
加 `setInterval(healWindowSize, 3000)` 低频兜底；正常尺寸直接 return，不打扰用户手动调窗。

## 2.1.108 ~ 2.1.109：「新建歌单」点了没反应

**根因：`window.prompt` 在 Tauri 的 WKWebView 里不存在**

```js
const name = prompt('新歌单名称', '我的歌单')
if (!name) return
```

Tauri 2 没有给 WKWebView 设 `WKUIDelegate`，`prompt()` 不会弹任何原生输入框，
而是**立刻返回 `null`**，下一行 `if (!name) return` 就把流程吞掉了 —— 表现就是
「点了完全没反应」，不报错、不留日志。`alert/confirm` 同理。

**改法：应用内输入弹层**

新增 `askText(title, defaultValue)`，复用登录浮层的 `.modal-mask / .modal-card`
样式，返回 `Promise<string|null>`：

```js
const name = await askText('新建歌单', '我的歌单')
```

交互：默认值自动全选（直接打字就替换）、Enter 提交、Esc / 取消 / 点遮罩关闭、
输入为空按提交等同取消、`maxlength=40`。

**顺手补的**（2.1.109）：网易云 `/api/playlist/create` 写后读有延迟，创建成功瞬间
`loadMyPlaylists()` 拉回来的列表里可能还没有新歌单，用户会以为没建成。现在成功后
立刻刷一次、900ms 再补一次。

## 2.1.107：评论加载态居中 + 弹幕开关不动条数

**评论列表「加载中…」跑到左边**（2.1.107）

`renderComments()` 给页脚加的是 `foot.classList.add('loading')`，而这个类名同时被全局的

```css
.loading { display: inline-flex; align-items: center; gap: 6px; }
```

命中。页脚本来是个块级 div，被这条规则改成 `inline-flex` 之后宽度收缩到文字那么宽，
`text-align:center` 自然失效，加载文字就贴在列表左边（截图里那一坨）。

两处一起改：

- 状态类改名 `.comment-foot.is-loading`，不再和「转圈+文字」的 `.loading` 撞名；
- `.comment-foot` / `.list-more` 直接用 flex 居中，不靠 `text-align` 传导：

```css
.comment-foot { display: flex; align-items: center; justify-content: center; gap: 6px; }
```

**弹幕开关把条数设置冲掉**（2.1.107）

以前 `barrageCount` 一个字段既表示「开没开」又表示「单条/双条」：面板上的「弹幕 开/关」
按钮直接写 `state.barrageCount = count > 0 ? 0 : 1`，关一下再把 0 存进设置，
双条就永久变成单条，重开也只能回单条。

现在拆成两个字段：

```js
barrageOn: true,   // 只管开关
barrageCount: 1,   // 记住上次选了几条，关弹幕时不动它
function barrageLanes() { return state.barrageOn ? state.barrageCount : 0 }
```

设置里点「关」只把 `barrageOn` 置 false；点「单条/双条」则同时打开开关并记住条数。
老数据没有 `barrageOn`，按 `barrageCount > 0` 迁移，并把被冲成 0 的条数复位为 1。

## 2.1.105 ~ 2.1.106：弹幕上移、音谱全宽贴底

**弹幕移到面板顶部**（2.1.105）

`.barrage-wrap` 的 DOM 从 `.lyrics-layout` 之后挪到之前，成为顶部横条。右上角那排工具
（`-0.5s / 导入 / 弹幕 / 评论 / ✕`）是 `position:absolute; top:8px`、高 28px，直接盖在
弹幕第一行上，所以给 `.barrage-wrap` 加了 `margin-top:16px` 让开。顶部合计
`grip 18 + margin 16 + 弹幕 84`，跟原来「底部 84」的总高几乎一致，歌词区高度不变。

**音谱改成面板底部全宽**（2.1.105）

以前 `<canvas class="spectrum">` 在 `.lyrics-main` 里，`left/right:0` 只到歌词区边界
（x≈265 起），左侧封面那列是空的。现在把 canvas 提到 `.lyrics-panel` 的直属子元素：

```html
<div class="queue-grip">…</div>
<canvas class="spectrum" id="spectrumCanvas"></canvas>   <!-- 绝对定位贴底全宽 -->
<div class="barrage-wrap" id="barrageWrap">…</div>        <!-- 顶部弹幕 -->
<div class="lyrics-layout">…</div>
```

两个坑：

- `.lyrics-panel > *:not(.sheet-tools) { position: relative; z-index: 1 }` 会把直属子元素
  全改成 relative。canvas 一旦掉进 flex 流就会占 96px 高、还跑到顶部去。必须写成
  `:not(.sheet-tools):not(.spectrum)` 把它排除。
- 音谱要和歌词同层但不挡字：`z-index:1` + DOM 放在 `.lyrics-layout` **之前**。同层时
  后绘制的在下面，歌词和封面自然压在音谱上，音谱只当背景纹理。

绘制逻辑不用改：`drawSpectrum()` 按 `canvas.width` 算条数，变宽后条数自动从 ~148 根
涨到 ~208 根（间距仍是 5 CSS px），`resizeSpectrum()` 在面板打开时重新量。

**窗口尺寸自愈**（2.1.106）

macOS 恢复上次窗口 frame 时偶尔给一个 104×101 的残值——比 `tauri.conf.json` 里的
`minWidth: 880` 还小，整个界面缩成一小块没法操作，只能手动拖回来（这轮又踩了一次）。
`boot()` 里加 `healWindowSize()`：量 `innerSize()/scaleFactor()`，逻辑尺寸小于 300×200
就 `setSize(1040×680)` 并居中。正常窗口（包括用户自己调小的）不插手。

实测：弹幕第一行落在工具条下方不重叠；音谱红条从 x=0 铺到 x=1040，左侧封面下方也有，
贴面板底、被歌词文字压住。

## 2.1.103 ~ 2.1.104：大歌单不再「点一下卡几秒」

点一个一千多首的歌单，页面要等好几秒才有反应，看着像点漏了。两层原因叠在一起：

1. **切页被接口挡住**：四个入口（排行榜卡片、排行榜的播放键、搜索结果里的歌单、
   我的歌单卡片）都是 `await mb.playlist(id)` 拿到数据之后才 `showCollection()`。
   抓 1109 首详情本来就慢，这段时间界面还停在上一页，用户完全不知道点中了没有。
2. **回来后又一次性建 DOM**：上千行 `trackRow()` 同步塞进容器，主线程被钉住，
   即使页面切过去了也要再等一会儿才能动。

**进场先渲染，取数后置**（2.1.104）

把「开页」和「取数」拆成两个函数：

```js
openCollection(info, from, opts)   // 只用手上的卡片信息铺页：标题 + 转圈 + 返回
  └─ setTimeout(() => loadCollectionTracks(id, seq, opts), 0)
       └─ mb.playlist(id) → renderTrackList(...)
```

- `openCollection` 里没有任何接口调用，点下去立刻切到详情页：标题、`正在加载歌曲…`、
  列表区居中的「歌单加载中…」转圈、右上角两个按钮先禁用。
- 请求用 `setTimeout(..., 0)` 延后一拍：先让浏览器把详情页首帧画出来再发请求，
  免得接口调用挤掉绘制。
- `collectionSeq` 每次开页递增，请求回来时比对：不匹配就丢弃。这样「点 A 又点 B」
  只有 B 生效，「点进去马上返回」也不会被慢响应拽回详情页。返回、切导航、发起新
  搜索都会 `collectionSeq++`。
- 失败时列表区显示原因 + 「重试」，重试沿用同一 `seq`，期间换页结果同样作废。

**列表分块渲染**（2.1.103）

`renderTrackList()` 先铺 `LIST_CHUNK = 40` 行，末尾放哨兵，用 `IntersectionObserver`
在滚到底时按帧续铺，底部显示 `已加载 40 / 1109`。容器是复用的（搜索/详情共用
`#searchList`），重渲染前要 `disconnect()` 旧观察器，`appendChunk` 里还要确认哨兵
仍在容器中 —— 否则旧回调会往新列表里塞行。

实测：点 1109 首的歌单，第一帧就已经是详情页（标题 + 转圈），约 5 秒后列表回填、
「播放全部 (1109)」恢复可点；进详情后立刻返回，6 秒后仍稳定停在列表页。

## 2.1.102：加载中播放键必须是「暂停」

切歌的几秒里按钮会闪回三角（看着像没点动），根因是 `stopAudio()` 里的 `audio.pause()`
派发的 `pause` 事件是**异步**的：`playCurrent()` 先把图标改暂停、再 `setTrackLoading(true)`，
随后那条 pause 才跑到，旧代码在里面无条件 `setTrackLoading(false)` + 把图标写回三角，
于是加载态和暂停图标一起被撤掉。

改法是给播放键一个唯一出口，不再各处手改 `innerHTML`：

```js
function renderPlayIcon() {
  icon.innerHTML = trackLoading || !audio.paused ? ICON_PAUSE : ICON_PLAY
}
```

- `setTrackLoading()` 末尾自动调它 → 进/出加载态时图标跟着走；
- `pause` 回调里 `if (trackLoading) return` → 加载中那次 pause 直接忽略（既不撤加载态，
  也不改图标），真出声（`playing`）才收掉加载态；
- 桌面歌词浮层同步：主窗 `overlaySend` 带上 `loading`，`paintPlay()` 用
  `playing || loading` 判断，浮层的播放键在加载时也是暂停；
- 加载中再点播放键 = 撤掉这次加载（`playToken++`，在飞的下载回来发现自己过期会回收 blob）。

实测：切歌后连拍 8 帧（约 0.3s 一帧），8 帧全是「暂停 + 封面上旋转的亮弧」，
亮弧角度逐帧变化，出声后才切成转唱片。

## 2.1.94 ~ 2.1.101：图标线性化 / 弹幕分行速 / 加载态

**图标统一成线性描边**（2.1.94）：CSS 里一条 `svg { fill: none; stroke: currentColor; stroke-width: 1.8 }`
就是全部画法，问题是还有一堆地方用实心形状或字符图标，逐个换掉：

- 播放/暂停、上一首/下一首从实心三角改成「竖条 + 空心三角」；
- 搜索框的放大镜原来是 CSS 画圆 + 伪元素，换成内联 SVG；
- 皮肤卡的清除按钮原来是「×」字符（11px 实心笔画），换成描边叉；`＋新建歌单` 同理；
- 卡片悬停的播放按钮、`播放全部`、收藏心、桌面歌词浮层的按钮全部去 `fill`；
- 收藏态（2.1.95）不再靠填充区分，只换描边色 —— 之前 `style.fill = var(--accent)`
  会在收藏后把心填实，跟其余线性图标打架。

**弹幕两行不同速**（2.1.96）：`laneSpeedFactor = [1, 0.78, 0.9]`，`speedFor(lane)` 取
基准速度 × 该行系数。两行同速时永远平行平移、同一批评论还会一直上下对齐，很假。
系数必须按行固定：同一行内两条速度不同必然追尾。

实测（连拍两帧 1s，像素相关对齐）：上行 102px/s、下行 80px/s，比值 0.78，与系数一致。

**跟随系统也用自定义图**（2.1.96）：`usesUserImg = state.skinImage && (skin === 'custom' || skin === 'system')`。
以前用户图只挂在 `custom` 上，切到「跟随系统」图就没了 —— 传过图的人其实想要那张图，
明暗只该决定其余配色。皮肤卡缩略图同步换（`syncCustomCard` 里顺带写 `--sk-img`）。
配套改了老数据迁移：原来「有图但不是 custom → 强制改成 custom」，现在放过 `system`，
否则选完跟随系统一刷新又被弹回自定义。

**加载态**（2.1.97 ~ 2.1.100）：静止的「加载中…」看不出在不在动，网络卡住时跟死掉一样。

```js
const SPIN_ICON = '<svg class="loading-spin" viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 0 9 9"/></svg>'
function loadingHTML(text = '加载中…') { return `<span class="loading">${SPIN_ICON}${text}</span>` }
```

用在：歌词占位（`歌词加载中…`）、评论列表/评论页脚、歌单列表、搜索中的提示。
类名不能叫 `.spin` —— 播放条封面正在播放时用 `.np-cover.spin` 转唱片，会撞（宽度被改成 14px）。

曲目加载另做一路：封面压 42% 暗罩 + 顶部留一段亮弧的转圈（`.np-cover.is-loading`），
`playing` 事件才收——`play` 只是「想放」，blob 还没解出来时它照样触发，拿它收会出现
「转圈没了但没声音」的空窗。加载期间按钮保持「暂停」图标：`playCurrent()` 里
`stopAudio()` 触发的 pause 事件会异步把图标改回三角，得用 `trackLoading` 挡一下。

## 2.1.93：弹幕悬停改成「按行暂停」

悬停的语义最终定为**以行为单位**：鼠标压在某条弹幕上，停住它所在的那一整行，
其它行照常滚；离开就恢复。

为什么不是「只定格那一条」：弹幕只有固定几条泳道，同行后面的弹幕没有绕行空间，
定格单条的话几秒后后来者必然追尾，两条文字叠成一团（截图里那种 `[大笑]wǒ bù` 糊在一起）。

为什么不是「整层暂停」：上下两行是彼此独立的，看上面那条时下面该继续跑，
整层停会让整个弹幕条死住。

实现（`renderer/barrage.js` · `advance()`）：

```js
const held = this.hoverPiece && this.hoverPiece.piece
const holdLane = held && this.pieces.includes(held) ? held.lane : -1
this.spawnIfNeeded(holdLane)          // 这一行停止生成新弹幕，否则新来的照样追尾
for (const p of this.pieces) if (p.lane !== holdLane) p.x -= this.speed * dt
```

配套几处（2.1.89 ~ 2.1.92 累积）：

- **层级**：悬停那条最后画（排到绘制序列末尾），保证它压在同行其它弹幕上面；
  命中检测改成从后往前找（`topAt`），叠在一起时命中的是视觉上最上层那条。
- **胶囊底色**：原来只铺 12% 的强调色，几乎是透明的，穿过它的弹幕文字会透上来，
  看着像叠字；改成先铺 `--bg-solid` 92% 再叠 14% 强调色，底下的字被完全压住。
- **悬停态不失效**：`setComments` 换歌/刷新评论会整批重建 `pieces`，旧 `hoverPiece`
  指向的矩形已经没了；现在重置时清空悬停态，并用最后的光标位置补一次命中
  （`pendingRehit`），鼠标没动也能继续停在同一行的新弹幕上。

验证方式：Safari 里加载一个只引用 `barrage.js` 的测试页（mock 评论），悬停后连拍两帧做
像素分段比对 —— 悬停行的文字段两帧完全一致（静止），另一行整体左移 144px（继续）。
主窗口同样测法：悬停行一致、未悬停行左移 113px。

## 2.1.88：修弹幕悬停后那条直接消失

2.1.87 把「悬停整片暂停」改成「只定格一条」时，`advance()` 里把两个条件写进了同一个
`filter`：

```js
this.pieces = this.pieces.filter((p) => p !== hold && p.x + p.width > -10)
```

`p !== hold` 本意是「悬停那条不动」，但这里是**回收数组**，结果把悬停的那条从 `pieces`
里删掉了 —— 不再参与绘制，鼠标一放上去整条评论就凭空消失，鼠标移开也不回来（要等下一轮
`spawn`）。

改成只按「是否出屏」回收，悬停的那条保留：

```js
this.pieces = this.pieces.filter((p) => p === hold || p.x + p.width > -10)
```

冻结靠 `advance()` 里跳过位移，不靠从数组里删。实机验证：悬停「十几岁时候听过的一首dj」
1.5 秒内该条 x 不变、同屏其它条左移约 130px，移开鼠标后该条继续走。

## 2.1.87：自定义并入皮肤，新增主题色

**1. 「自定义」变成皮肤列表里的一项**

原来皮肤网格下面单独一行「自定义 / 上传图片 / 清除」，跟皮肤是两套逻辑：自定义图是
全局覆盖，选任何皮肤都被它盖住。现在：

```
绯红 / 靛蓝 / 青碧 / 暗黑 / 跟随系统 / 自定义
```

- 点自定义卡片 = 选中 custom 皮肤（`SKINS.custom.bg` 直接取 `state.skinImage`）
- 还没上传过图时，**单击就弹文件选择**；已有图时单击只是选中，双击换图
- 卡片右上角 × 清掉图（`e.stopPropagation()`，否则会顺带触发卡片选中）
- 图片跟着 custom 皮肤走，切到绯红不会再用用户图覆盖

老数据迁移：`skinImage` 非空且 `skin !== 'custom'` 的，直接切成 custom，并把原皮肤的
accent 落成显式 `state.accent`，观感不变。

**2. 去掉紫色皮肤（暮紫）**

卡片、`SKINS.violet`、`assets/skins/violet.jpg` 一起删。存档里是 violet 的按
`violet → indigo` 迁移（就近落到靛蓝）。

**3. 主题色：预设 + 应用内取色面板**

新 `state.accent`（`#rrggbb`，空 = 沿用皮肤自带 accent）。色板 9 个预设 + 最后一个
彩虹块（`conic-gradient`）。取色面板是自己画的，没用 `<input type="color">`——
WKWebView 会拉出系统的 NSColorPanel，一个灰色大浮窗，跟深色皮肤完全不搭，也塞不进
「跟随皮肤」这种入口：

```
.ap-sv    SV 方块：底色 hsl(h,100%,50%)，横轴盖白→透明、纵轴盖黑→透明
.ap-hue   色相条
.ap-foot  #RRGGBB + 跟随皮肤
```

拖动 `pointerdown` + `setPointerCapture`，实时改 `--accent`，松手才 `save()`。
面板挂 body 上（抽屉是 transform + 内部滚动，绝对定位面板会被裁），超出窗口就往
上/往左挪。

**换皮肤会把主题色重置回该皮肤的默认色**——皮肤是一整套配色，主题色是它之上的临时覆盖；
点同一张卡不算切换，不会把用户调好的色冲掉。

**4. 弹幕：悬停只定格那一条**

原来 `mousemove` 命中任意一条就 `this.paused = true`，整片弹幕全停。现在改成按条：
`advance()` 里把命中那条 `continue` 掉，其它照常走，`mouseleave` 自然恢复。

顺手修掉一个老 bug：`mousemove` 里存的是 `hit.piece`（piece 对象），而 `draw()` 判断
悬停用的是 `this.hoverPiece.piece === p`，永远不相等——所以之前悬停高亮（那条评论的
圆角底 + 点赞块高亮）从来没生效过，只有「整片暂停」看起来是对的。现在统一存矩形本身。

## 2.1.86：每个皮肤自带壁纸

原来皮肤只改颜色变量（`--accent` + 两团 radial glow），换皮肤时背景几乎没变化。
现在每个预设都配一张 1400×900 的暗调抽象壁纸，放在 `renderer/assets/skins/`：

| 皮肤 | 文件 | 画面 |
|---|---|---|
| 绯红 | crimson.jpg | 暗红绸缎褶皱 |
| 靛蓝 | indigo.jpg | 极光竖条纹 |
| 青碧 | teal.jpg | 水下焦散光斑 |
| 暮紫 | violet.jpg | 星云薄雾 |
| 暗黑 | dark.jpg | 近黑烟纹 |
| 跟随系统 | system-dark / system-light.jpg | 冷灰 / 米白 |

**1. 数据源**

`SKINS[x].bg` 存相对路径；跟随系统的 `bg` 是个 `{dark, light}` 表，`applySkin()` 按
`resolvedBase()` 取对应那张，所以系统切明暗时会跟着换图（原来只有 glow 会重算）。

**2. 一条渲染路径，两种罩色**

用户上传图和皮肤壁纸都走 `.skin-bg.has-image`，区别只在罩色：

```
自带壁纸   --skin-veil-soft  暗色 0.18 / 浅色 0.40   ← 图本身已经压暗（平均亮度 60）
用户上传图 --skin-veil       暗色 0.58 / 浅色 0.62   ← 照片明暗不可控，得压狠一点
```

用 `.is-custom` 区分。第一版给壁纸也套了 0.58，结果整窗一片黑、皮肤色完全看不出来；
反过来按原图（生成时平均亮度只有 18~35）配 0.18 也还是黑，所以导出时统一做了
gamma 0.85 + 增益、把平均亮度拉到 60 上下，再配 0.18 的罩。

**3. 毛玻璃只在用户图上拿掉**

`body.has-custom-img`（不是 `has-skin-img`）才把标题栏/播放条改成透明无模糊：
照片不可控、必须铺满整窗；自带壁纸是设计过的暗调图，毛玻璃压在上面反而更好看。

**4. 皮肤卡片即壁纸缩略图**

卡片不再只是纯色块，改成两层 `background-image`：

```css
background-image: linear-gradient(135deg, var(--sk1a), var(--sk2a)), var(--sk-img);
```

渐变写在 `background-image` 里而不是伪元素——同一层叠里的渐变天然压在图上面，
文字又天然压在两者上面，不用给文字加 `z-index`。`--sk1a/--sk2a` 是半透明版色值
（`--sk1/--sk2` 仍是实色，兜底 `background-color`）。「跟随系统」卡片没有内联图，
由 `body.theme-dark/light .skin-card[data-skin="system"]` 给 `--sk-img`，跟着明暗换。

**5. 优先级**

`state.skinImage`（用户上传）> `SKINS[skin].bg`。所以上传过图的用户换皮肤时背景不变，
点「自定义 → 清除」才回到该皮肤的自带壁纸。

素材处理：生成的 PNG 有水印，统一裁掉底部 10%，再缩到 1400×900、JPEG q86，
7 张合计 532KB。原始 PNG 留在 `/tmp/skinraw/`，不进包。

## 2.1.85：选中描边改成整数像素

用户反馈「上边框更粗」。量像素确认：选中卡片上边白线 3px，左右下边都是 2px。

原因不是四条边写了不同值，而是 `inset 0 0 0 2.5px` 里的半像素：内阴影的扩散值
在 1x 屏上按边落到物理像素网格，上/左的 2.5 进位成 3px，下/右舍成 2px。
（同一条 `box-shadow` 在 2x 屏上是 5 个物理像素，四条边均匀，所以只有在
缩放比非整数或 1x 屏上才看得出来。）

改法是把所有扩散值取整，顺带把整体调细：

```
.skin-card.active   inset 0 0 0 2px #fff, inset 0 0 0 3px rgba(0,0,0,.22)   // 原 2.5 / 4
.swatches button.active  inset 0 0 0 2px #fff, inset 0 0 0 3px rgba(0,0,0,.45) // 原 2 / 3.5
```

白线从 3px 收到 2px，内侧那圈暗边正好 1px，四边实测一致。
以后给选中态加描边，扩散值只用整数，别写 `.5`。

## 2.1.81：低频下限再抬到 560Hz

320Hz 起画，左端前 10% 仍是鼓/贝斯的宽包络，看着像一个小丘、起伏不够。抬到 **560Hz**，
左端第一根就有正常的峰谷变化。代价是贝斯基频彻底不出现在音谱上，只保留中高频的音乐性起伏。

数值依据（三首歌 × 8 个时间点，测左端前 12% 的平均相邻高度差）：

| SPEC_FMIN | 起伏 | 高度跨度 |
|---|---|---|
| 320Hz | 0.036 | 0.376 |
| 420Hz | 0.049 | 0.494 |
| 560Hz | 0.050 | 0.505 |
| 800Hz | 0.058 | 0.523 |

420 之后收益就很平了，选 560 是为了留一点低频权重，不至于整条图都变成中高频的碎峰。

## 2.1.79 ~ 2.1.80：音谱左右两端淡出

音谱铺满整宽，两端齐刷刷截断，看着像贴了张图。给左右各加 10% 的 alpha 渐隐：

```js
ctx.globalCompositeOperation = 'destination-in'
const fade = ctx.createLinearGradient(0, 0, w, 0)
fade.addColorStop(0, 'rgba(0,0,0,0)')
fade.addColorStop(0.1, 'rgba(0,0,0,1)')
fade.addColorStop(0.9, 'rgba(0,0,0,1)')
fade.addColorStop(1, 'rgba(0,0,0,0)')
ctx.fillRect(0, 0, w, h)
```

**为什么不用 CSS mask**：`.spectrum` 上已经有一层垂直方向的 mask（顶端淡出），
再叠水平方向要靠 `mask-composite: intersect` 求交，WKWebView 各版本对这个属性
的支持不一致。canvas 里用 `destination-in` 只擦 alpha，行为确定，成本也就一次
全画布填充。

第一版淡出宽度 5.5%，实测最外侧那根条仍有实感、过渡太陡，加到 10% 才自然。

## 2.1.78：切歌后立刻停掉上一首

点下一首/上一首时，`playCurrent()` 只改了 `audio.src`，而新歌要先经 Rust 下载整首
再拼 blob，这几秒里**旧音频仍在播放**——切歌后听到的还是上一首。

修法：`playCurrent()` 第一件事调 `stopAudio()`：

- `audio.pause()` → 声音立刻停；
- `audio.removeAttribute('src')` + `audio.load()` → 清空媒体管线（不带 src 的 load 是标准停止法，不会触发 error）；
- `revokeObjectURL` 掉旧 blob、清 `resumeAt`（否则回退直连时会 seek 到上一首的位置）；
- 进度条与 `curTime` 归零。

另外补了一个泄漏：`loadTrackBlob` 下载期间如果已经切歌，`token` 校验会直接 return，
但那个刚建好的 blob URL 没人回收 —— 现在先 `revokeObjectURL` 再返回。

## 2.1.70 ~ 2.1.73：音谱改回柱状（按频率排列，不再镜像）

对称那条线摆得再顺，也不是真实频谱的样子。这轮回到**柱状 + 左低右高真实排列**：

- **不做镜像**：第 0 根是最低频、最后一根是最高频，`k = i`，左右两半不再相同。
- **频段 160Hz~8kHz**（对数分频）：160 以下只有 DC 泄漏和底噪、8k 以上基本没能量，
  这两段画出来是一排齐平的矮条 —— 就是上一轮说的"无效采样"，掐掉不画。
- **动态范围铺满**：`freqData` 的 byte 本来就是 dB 线性映射，音乐能量几乎全挤在
  0.45~1.0 这一段，直接画整排一样高等于没采样。按本帧 **3/97 分位**铺满：
  `v = 0.08 + 0.92 * norm^0.72`，再乘整体响度 `(hi-0.40)/0.26`（下限 0.45）。
  - 下限取 3 分位而不是 8 分位：取高了低频那段整片压到 0.08，看着就是一排等高的死条。
  - gamma 从 0.55 提到 0.72：0.55 会把弱段抬太高，整条变成一条厚度均匀的带子，
    反而没有音乐的高低层次。
- **高频倾斜补偿 `1 + 0.85t`**：音乐能量往高频掉，不补的话右半截趴着；
  补 0.85 后右端既有衰减又保留波峰，不会退化成一条平线。
- 绘制回到竖条：`step 5px`、`barW 2.2px`、`baseY = h-2`、`maxH = h*0.7`，
  柔光仍是"加粗 2.6× + alpha 0.14"两遍描边（不用 `shadowBlur`）。

中间试过一版"局部平均对比度均衡"（把每根条和邻域均值比），结果整条变成
高度均匀的噪声带、丢了频谱轮廓，弃掉。

### 2.1.74 ~ 2.1.76

- 低频下限 160Hz → **320Hz**：160~320 这一段是鼓/贝斯的宽包络，在图上表现为十几根
  连成一体的平缓斜坡（"起伏变化不大"），砍掉后左端第一根就有正常起伏。
- **未播放时看不见时长**：进度条右侧原来靠 `audio.duration`，而那要等整首 blob 下载完
  才有值，所以切歌后、暂停时一律显示 `00:00`。现在 `setNowPlaying` 先用接口返回的
  `duration`（毫秒）填上，`loadedmetadata` / `tickLoop` 拿到真实值再覆盖；
  顺带把 `curTime` 和进度条归零，不再残留上一首的位置。
- 去掉启动时重复调用两次 `setNowPlaying` 的冗余。

## 2.1.69：音谱改成正态包络的平滑曲线

竖条版虽然对称了，但「最高点」落在哪里由频谱自己决定（150Hz 处常常是个低谷），
看起来是两个驼峰夹一个凹口。这版改成**形状由包络保证**：

- 半幅取 150Hz~9kHz 的 FFT → 沿频率轴做 3 遍 `[0.25,0.5,0.25]` 平滑（曲线不能一个 bin 一个锯齿）
  → 乘高斯包络 `exp(-0.5*(t/0.34)^2)`，再按 `env*(0.62 + 0.38*spectrum)` 混合。
  0.62 的包络权重是关键：任何频段的起伏都盖不过中线，**最高点永远在中线**，
  向两边按正态衰减到 0。包络权重给小了（≤0.5）峰值就会跑到 ±15% 处。
- 数值按本帧峰值归一后**再乘整体响度**（`max*1.2` 封顶），安静段落整条曲线会矮下去，
  不会出现"没声音也顶满"。
- 绘制从"几百根竖条"换成**一条 Catmull-Rom 转贝塞尔的平滑曲线**：
  曲线下方用 `createLinearGradient` 填充（顶部 0.55 → 底部 0.06），
  曲线本体 1.6px 描边 + 6px/12% 的柔光描边（仍然不用 `shadowBlur`）。
- `.spectrum` 的遮罩从 45% 收到 22%，否则会把峰顶那条描边一起淡掉。
- 实测：曲线 x 范围 690~1449，峰值在 1065（中心 1069），高度剖面
  `0 / 3 / 9 / 25 / 38 / 55 / 39 / 25 / 10 / 3 / 0`，标准钟形。

## 2.1.68：音谱只取有效频段 + 中线镜像对称

原来 FFT 铺的是 40Hz~15kHz 全频段，结果两头各躺着一截「无效采样」：40Hz 以下只有 DC 泄漏和底噪，
9kHz 以上几乎没有能量，映射出来就是一条齐刷刷的矮条，看着像坏掉。

- **频段收窄到 150Hz~9kHz**（`SPEC_FMIN` / `SPEC_FMAX`），只画真正承载音乐的那一段。
- **排布改成以中线为轴镜像**：第 i 根条取 `k = half-1-min(i, n-1-i)`，
  中间是最低频、越往两侧频率越高，左右两半**数值完全一致**，怎么动都对称。
  → 中间低频段最高、两端高频段自然收窄，是一条完整音浪，而不是左边一截平的。
- `fftSize` 1024 → 2048（分辨率 ~21Hz）：原来低频段几根条共用一个 bin，画出来是一排等高条。
- 倾斜补偿从 `0.62+0.7t` 放到 `1+0.35t`：原来的补偿在幂 2.4 下被放大成 8 倍差，
  低频被压得比高频还矮，镜像之后中线会塌成一个凹口。
- 自动增益封顶 3.2 → 1.6，并加软限幅 `x/(1+0.3x)`：响的段落不再整排拍平成一堵墙。
- 兜底模拟波形也走同一套镜像映射，取不到真实数据时不会突然变成半边图形状。

## 2.1.55 ~ 2.1.67：音谱换成真实频谱（WebAudio FFT）

原来那条音谱是拿正弦叠出来的模拟波形，好看但和音乐无关。现在接的是**真实采集数据**。

**链路**：Rust 把整首歌下到本地缓存 → 前端按 256KB 分片取回拼成 `Uint8Array` → `Blob URL`
→ `<audio src=blob>` → `createMediaElementSource` → `AnalyserNode` → `destination`，
每帧 `getByteFrequencyData` 取 1024 点 FFT。

**为什么要绕这一圈**（都是踩出来的）：
- 跨域直链接进 WebAudio 会被 WebKit 判成「污染源」：`AnalyserNode` 永远是 0，声音还会被静音。
  给 `<audio>` 加 `crossOrigin="anonymous"` 也不行 —— 网易云 CDN 的媒体请求过不了 CORS，
  直接 `NotSupportedError`。只有本地 blob（同源）才干净。
- Tauri 的 IPC 传二进制只走 JSON：`ipc::Response` 包在 `Result` 里会退化成数字数组，
  一首 8.8MB 的歌变成三十多兆字符串，渲染进程当场爆内存。所以改成
  `audio_prepare`（下载+落盘缓存，按歌曲 id 命名）+ `audio_chunk`（256KB base64 分片），
  前端 `atob` 拼回去。
- `AudioContext` 必须在**同步的用户手势**里建：放在 `playCurrent` 的 Promise 链里建，
  上下文会一直 `suspended`，既没声音也没频谱。现在挂一个 `document.click` 捕获监听来建+resume。

**绘制**：
- 对数分频（40Hz~15kHz）取每段峰值 → 频谱倾斜补偿（高频能量天然低）→ 幂 2.4 拉对比
  → 按本帧 95 分位做自动增益 → 上快落慢（`max(v, prev*0.84)`）的回落。
- 画 150 多根细竖条：先粗 2.6 倍、16% 透明描一遍当柔光，再描本体。
  **不能用 `ctx.shadowBlur`** —— WKWebView 里对一百多条线做阴影会把渲染进程拖死
  （实测开歌词面板 2 秒内进程消失，无崩溃日志）。
- 拿不到本地缓存时自动退回直连 + 模拟波形，保证歌能放。

**代价**：每首歌开始播之前要整首下完（320k 约 8MB，本机 1~2 秒），之后同曲重播直接读缓存。

## 2.1.54：音谱改成细竖条风格（贴底、100% 宽）

照参考图重做底部音谱，不再是平滑镜像音波，改成**一排等宽等距的细竖条**：

- 条距 5px、条宽 2.2px、圆头端点；条数按画布宽度铺满（`n = floor(w / step)`），
  两端各留半个条距，保证视觉上 100% 贯通。
- 所有竖条踩同一条底线往上长，底线 `h - 2px`，即贴着面板最底；画布高度 118 → **96px**，
  单条最高 ≈ 50px，不压歌词正文。
- 高度用多峰包络（5 组正弦叠出峰群 × `sin(πt)^0.75` 把两端收到接近 0），
  再在 t≈0.52 处叠一根窄主峰（σ=0.028），做出参考图那种「一根高尖 + 几簇小峰」的层次。
- 颜色仍取 `--accent`，上亮下淡的纵向渐变 + 4px 柔光；静止时整体降到 42% 高度、透明度减半。

## 2.1.52：我的歌单里进去显示「已收藏」

`playlist/detail` 返回的 `subscribed` 只对**别人**的歌单有效：自己建的和「我喜欢的音乐」永远是
`false`，所以从「我的歌单」点进去，右上角还写着「收藏歌单」——点下去网易云只会报错。

改成三处判断（`collectionSubState()`）：
- `info.creatorId === profile.userId` 或 `specialType === 5` → 自己的歌单，直接显示「已收藏」，
  按钮 `disabled`（点了也没用，取消收藏接口不认自己的歌单）。
- 来源是「我的歌单」(`collectionFrom === 'playlists'`) → 一定在收藏里，也显示「已收藏」。
- 其余看接口的 `subscribed`；用户手动点过取消后写 `info.subOverride`，状态以这次操作为准，
  不会被来源兜回去。

配套：`netease.rs` 的 `playlist_detail` 补了 `creatorId` / `specialType` 两个字段；
`.ghost-btn.on:disabled` 单独放宽到 opacity .9，别让「已收藏」被普通 disabled 淡成灰。

## 2.1.50 ~ 2.1.51：账号菜单精简 / 搜索视图复位 / 音谱与桌面歌词

**账号菜单**：去掉「VIP会员 / 实名认证」；「个人设置」不再开本地设置抽屉，改为直开
`music.163.com/#/user/update`。本地设置仍由标题栏齿轮按钮打开。

**点侧栏「搜索」要从歌单详情退出来**：歌单/榜单详情是借搜索视图渲染的，之前点「搜索」只会
`switchView('search')`，`currentCollection` 没清，页面停在详情。现在侧栏点击先判断：有关键词就
`doSearch()`（内部会清当前歌单、恢复 tabs），没关键词就清掉详情、收掉返回按钮、回到热搜空态。

**底部音谱改酷我样式**：不再是「一座单峰」，改成横贯全宽的中线镜像音波 —— 上下对称，
多阶正弦叠出不规则波峰（6.3/11.7/19.4/29.1 四个频率）再乘高斯包络收边，中线处最亮、
上下两端渐隐，上下两条波峰各描一条细亮线。中线压到画布 72% 处，站在歌词行下面，
不压字；`.spectrum` 的 opacity 0.34 → 0.62，mask 改成中间实、上下淡。

**桌面歌词浮层**
- 播放控件从左上角改到浮层顶部**水平居中**（`left:50%; translateX(-50%)`）。
- 浮层窗口 860×172 → **860×120**，内边距 30/24/8，两行行高 1.3 → 1.22、行间 gap 2 → 0。
- 初始位置改用 `monitor.work_area()`（已排除菜单栏和 Dock），贴工作区底部上方 14pt；
  如果主面板正好压在这块区域，就把歌词让到主面板下沿 8pt 之下（放得下才让），
  所以默认位置既不盖播放器也不盖 Dock。
- 浮层窗口不是 key window 时不派发 mouseMoved，`:hover` 根本不会触发 —— 播放控件改成常显
  （opacity 0.72，悬停 1），不然鼠标移上去也看不到。

## 2.1.43 ~ 2.1.49：弹框点外关闭 / 评论翻页 / 单行高亮

**点击外面关闭**（逐个检查过所有浮层）
- 播放列表 `.queue-sheet`：点内容区、标题栏都收起（`footer.player` 除外，否则调音量/拖进度会顺手关掉）。
- 歌词面板：铺满内容区，只有顶部标题栏算「外面」；沿用顶部横杠、X、Esc。
- 登录二维码弹窗 `#qrLogin`：点遮罩（`e.target === root`）关闭，之前只能点 X。
- 设置抽屉有遮罩、账号菜单有 document 监听，本来就行。

**播放列表与歌词面板改为单向**：开歌词 → 收起列表；开列表 → **不**收歌词，列表 z-index 29 盖在歌词 27 上（抽屉遮罩 28 / 设置 30 之间）。

**评论翻页**：`ne_comments` 加 `offset`，`fetchComments()` 维护 `commentOffset/commentEnded`，
列表上滑到离底 180px 自动拉下一页，一屏没撑满会主动再拉一页；页脚显示
「继续上滑加载更多 / 加载中… / 没有更多了」，热门页脚提示「热门评论就这些 · 切到「最新」看更多」。
网易的 `hotComments` 只有第一页，所以热门页只拉一页；评论太少时 hot 为空，会自动落到「最新」。
重绘时保留 `scrollTop`，弹幕那批数据不再覆盖评论页的分页状态。

**搜索高亮只能有一个**：`highlightPlaying()` 原来按标题文字比对，搜「晴天」时同名的一排全亮；
改成按 `dataset.tid` 认 id，并在每个列表里 `dedupePlaying()` 只留第一行。

**账号菜单直开网页**：新增 `open_url` 命令（macOS `open` / Windows `start` / Linux `xdg-open`），
「我的主页 / 我的消息 / 我的等级 / 个人设置」直接开对应 music.163.com 页面，不再弹「请在网易云 App 中查看」。
2.1.50 起菜单去掉「VIP会员 / 实名认证」两项，「个人设置」也从本地设置抽屉改为直开
`music.163.com/#/user/update`；本地设置仍由标题栏齿轮按钮打开。

**搜索空态**：`index.html` 的搜索提示文案清空、`.search-tabs` 默认 `display:none`，避免首帧闪一下 tabs 和说明。

## 2.1.37 ~ 2.1.42：播放列表改右侧抽屉 / 未播放直接显示歌词

**播放列表面板**
- 层级：`.queue-sheet` z-index 25 < `.lyrics-sheet` 27 < 抽屉遮罩 28 < 抽屉/Toast 40，歌词永远盖在列表上。
- 互斥：`setLyricsOpen(true)` 会 `setQueueOpen(false)`，反之亦然，不会再出现两个面板叠在一起。
- 形态：从整屏底部抽屉改成右侧窄栏（`top:52 right:10 bottom:84 width:360`，圆角 14，向左投影，`translateX` 滑入），列表从 `auto-fill` 多列改成单列。
- 播放条上的列表按钮从控制区移到音量条右边（`#queueBtn` 挪到 `.progress-row` 末尾），徽标仍在。

**歌词面板**
- 没播放也不再显示「点击播放开始」：`fetchLyricLines()` 抽出来共用，`previewLyrics()` 在启动/打开面板时直接把当前曲目的歌词铺满，并把第一句点亮。
- 逐字层空格丢失的修复：`makeFillSpan()`（面板）和 `makeWord()`（桌面歌词）里把空格换成 `\u00A0` —— inline-block 会吃掉行末空格，英文歌词原本会粘成 `Babywasgoodtome`。

## 2.1.36：歌词去重

网易的 `lrc` 和 `yrc` 是两份数据，同一句的时间常差 0.35~1s（例：《因为爱情》76.00 vs 76.40）。
`build()` 原来只按 `|Δt| < 0.35` 判断「已有」，对不齐就把 lrc 整句再补一遍，于是歌词出现上下两行一模一样。

- 合并条件改成 `Δt < 0.6 || (Δt < 8 && 归一化文字相同)`；`normText()` 去掉空白和标点，`因为爱情 怎么会有沧桑` 与 `因为爱情怎么会有沧桑` 视为同一句。
- 合并后再跑一遍 `dedupe()`：同一句在 3 秒内重复只留一条，优先留带逐字时间的（yrc）。
- 顺带跳过 lrc 里的空行，避免补出孤零零一行「♪」。

实测《因为爱情》：50 行 → 32 行，重复 11 处全部消掉，逐字时间保留；《晴天》《起风了》《冬天又来临》等只有 lrc 的歌行数不变（没有误删）。

## 2.1.35：弹幕行距统一

原来 `y = lane * (h/laneCount) + (laneH - AVATAR)/2` 是按行数平分高度：2 行时上下留白 18/24、行间 42，
一头大一头小。改成 `layoutLanes()` / `laneY()`：每行固定 `AVATAR + 2`，剩余空白按 `行数 + 1` 均分，
上 / 行间 / 下完全一致（84px 两行 → 留白各 ≈14.7，行距 ≈35）。1 行自动垂直居中，3 行也均匀分配。

## 2.1.31 ~ 2.1.34：歌词点跳、滚动限位、搜索空态收拾

- 歌词行可点击：`Renderer.onPick(i, line)` → `audio.currentTime = line.time`，跳完自动重新居中并 toast 时间。
- 滚轮滚动有边界：`scrollRange()` = 内容高 - 可视高，`clampUserScroll()` 把 `baseOffset + userOffset` 卡在 `[0, range]`，
  滚到首行贴顶 / 末行贴底就停，不会滚出大片空白。
- 手动滚过 4 秒内暂停自动跟随（`manualUntil`），否则一边滚一边被 `scrollTo()` 顶回去，看着像滚不动；静默期结束自动回到当前行并清掉手动偏移。
- 搜索空态：`resetSearchEmpty()` 顺手隐藏「单曲/歌单/歌词」tabs、清空标题右侧说明；boot 时如果停在搜索页也按空态渲染一次（不然会带着上次的 tabs）。

## 2.1.27 ~ 2.1.30：搜索分类 / 歌词下载 / 歌词时差 / 音谱

**搜索页空态**：进搜索页或清空输入时 `resetSearchEmpty()` 清掉旧列表，只显示热搜词。
新增「单曲 / 歌单 / 歌词」分类（`searchKind` = 1 / 1000 / 1006）；歌单结果点开走 `showCollection(..., 'search')`，
歌词结果显示歌名/歌手/命中片段并带「下载歌词」按钮。原始搜索走 `ne_search_raw`（注意返回是
`{ code, result: { songs/playlists } }`，不是平铺），歌词下载走 `download_lyric` 写 `~/Downloads/*.lrc`。

**歌词面板**：右上角新增 `−0.5s / +0.5s / 导入 / 重置 / 定位`。
- 时差（`lyricOffsets[trackId]`）只平移歌词的 `time` 和逐字 `t`，不动播放进度；桌面歌词也跟着变。
- 导入本地 LRC（`lyricImports[trackId]`）优先于网络歌词；重置只重拉歌词（`reloadLyrics()`），不打断播放。
- 歌词区滚轮滚动用 `Renderer.userOffset`，自动切行时保留；「定位」回到当前行。

**音谱**：歌词面板底部 canvas，先做成一根根方块柱（太丑），改成参考酷狗的**平滑正态分布音波** ——
高斯包络 × 两层缓慢起伏，二次曲线连成面 + 顶缘细线柔光，渐变化到透明；垫在歌词下面不挡字。
设置里「音谱 关/开」持久化到 state（`spectrum`），关闭时 canvas 隐藏且停止绘制。

## 2.1.26：歌单详情定位回来源菜单

歌单/榜单详情借用 `#view-search` 渲染，之前 `showCollection()` 一律 `switchView('search')`，
导致从「我的歌单」点进去，侧栏却高亮在「搜索」，返回也跑回排行榜。
现在 `showCollection(info, tracks, from)` 带来源：`charts` / `playlists`，
详情显示时把 `.rail-item.active` 强行切到来源项，`← 返回` 也回 `collectionFrom`。
切到别的视图时清掉 `currentCollection`、返回按钮和右上角两个歌单按钮。

## 2.1.25：账号菜单 + 设置面板外点击收起

- 设置抽屉里的「退出登录」按钮去掉了；退出挪到头像菜单最后一项。原 `logoutBtn` 的监听删掉，
  登录态清理由 `doLogout()` 统一做。
- 设置面板外点击收起：`drawer-mask` 的 z-index 从 20 提到 28（高于歌词面板 27、播放列表 26），
  再加 document click 兜底，点到面板外一律 `closeDrawer()`。
- 点头像 / 昵称弹出网易云风格的深色菜单（我的主页、我的消息带 3 角标、我的等级、VIP会员、
  个人设置、实名认证、退出），线性 SVG 图标。菜单挂在 `body` 上而不是 `.titlebar` 里 ——
  放标题栏内会被拖动区吃掉点击；打开时按头像按钮的 `getBoundingClientRect()` 定位。
  点击外面 / Esc 收起。「个人设置」开抽屉、「退出」登出，其余项暂时提示去 App 里看（没有对应接口）。

## 2.1.23：大歌单只显示 20 首

网易云 `/api/v6/playlist/detail` 对大歌单只回**前 20 首 `tracks`**，但 `trackIds` 是完整的
（「大唐江流儿喜欢的音乐」：`trackCount=1109`、`tracks=20`、`trackIds=1109`）。
`n=1000` / `n=100000` 都没用，`/api/playlist/track/all` 这个网关是 404。

修法：`playlist_detail` 发现 `trackIds` 比 `tracks` 多时，用 `song_detail` 每批 100 个 id
把整张歌单补齐（接口一次给 300 个会漏歌），按 `trackIds` 原顺序拼回去；灰色/版权失效的
歌曲取不到详情就跳过。标题的数量改用 `info.count`（歌单标称总数），不再用实际加载条数。

实测：1109 首的歌单现在详情和「播放全部」都显示 1109，队列也装得下。

## 2.1.22：播放模式图标化 + 桌面歌词快捷入口

- **播放模式**（原来显示「列表 / 单曲 / 随机」文字）改成线性 SVG 图标：
  列表 = 三行 + 播放三角，单曲 = 循环箭头 + 1，随机 = 交叉箭头；状态靠 `title` 说明。
  `updateModeLabel()` 不再写 `textContent`，改为换 `innerHTML` 里的 path。
- **播放条新增 `#lyricsBtn`**（字幕样式的线性图标，在播放列表按钮右边）：一点直接开关桌面歌词，
  复用 `setOverlay(!state.overlay)`；开启时按钮吃强调色底色，`updateOverlayUI()` 同步高亮和 title。
  设置抽屉里的开关仍在，两处共用同一个 state。

## 2.1.20：主面板旁白重影

网易云的 `yrc` 把制作信息也当逐字行推回来（`[0,1000](0,1000,0) 作词 : …`），
`Lyrics.build()` 直接收下了。主面板以前只在桌面歌词那边 `isNarration()` 过滤，
面板里照显不误；而单个 word 的底色层是 `white-space: normal`、填充层是 `pre`，
WebKit 下两层算出来的字宽不一样，红色高亮走满时就压在灰字上错开半格 —— 看着就是重影。

- `drawLyrics()` 里 build 完立刻 `filter(!isNarration)`，和浮层用同一套角色白名单。
  拿「Until You」的真实 `yrc` 验证：66 行里 7 行制作信息/空行被剔掉，首行变成正文。
- 纯 LRC 行的**渐进填充保留**（2.1.20 曾擅自改成整行换色，2.1.21 已恢复）。
  真正的重影原因是两层排版规则不一致：底色 `normal`、填充层 `pre`。现在两层统一
  `white-space: nowrap; letter-spacing: inherit`，字宽算出来一样，渐进填充时红字正好压住灰字。
- 踩坑：试图把 `.lw-fill` 单独改成 `normal` 去对齐 —— 填充层宽度是 `--p`（一个字宽的百分比），
  单字直接换行，红字整列掉到灰字下面，比原来更糟。必须两层一起改。

## 2.1.17：标题栏可拖 + 桌面歌词左上角遥控器

**主窗拖动**：无边框窗口不能靠 CSS 拖，标题栏 mousedown 直接调 `win_control('drag')`
→ `window.start_dragging()`（系统原生拖动，光标和窗口 1:1）。按钮 / 输入框 / 搜索框排除了，
不然会抢点击。之前只有 `.brand` 上挂 `data-tauri-drag-region`，实际点标题栏空白处拖不动。

**桌面歌词左上角控件**（鼠标移入才出现，`.ptools`，绝对定位不占行）：
- 上一首 / 播放暂停 / 下一首：图标随主窗推来的 `playing` 变，点击走 `overlay_control`
  → 主窗 `emit` 事件 `overlay-control` → `#playBtn` / `nextTrack` / `prevTrack`。
- 调色：下拉 6 个推荐色（和设置里的色卡同一套），选中后 `setOverlayAccent` 落盘。
- 收藏：主窗推 `fav`（`isFav(current)`），点心走 `toggleFavorite`，收藏状态下一帧回填。
- 浮层只是遥控器，所有状态都在主窗；为给控件腾位置，`.overlay` 的 `padding-top` 从 20px 加到 34px。
- 拖动/双击复位都排除 `.ptools` / `.tools`，免得点控件被当成拖窗口。

## 2.1.15：歌单详情加「播放全部 / 收藏歌单」，单曲点击改成加入队列

**右上角两个按钮**（`showCollection` 打开歌单/榜单时渲染到 `#collectionActions`）：
- **播放全部 (N)**：沿用原来的 `playFrom(tracks, 0)` —— 替换整个播放列表并从第一首开始。
- **收藏歌单**：`mb.subscribe(id, 1)` 订阅，收藏后按钮变强调色「已收藏」。
  初始状态来自 `playlist_detail` 新增的 `subscribed` 字段（以前只回 name/cover/count）。
  鉴权失败时网易云 HTTP 仍是 200，要看 body 里的 `code`（301 / -447 都是没登录）。
  **取消收藏不稳**：`/api/playlist/subscribe` 传 `t=0` 实测会拿到 `501`（操作失败）或
  `405`（操作过于频繁），订阅 `t=1` 是好的；weapi 加密通道返回空包，换
  `interface*.music.163.com`、改 Referer、加 `os=pc` 都一样。UI 按 code 分别提示
  「操作过于频繁，稍后再试」/「网易云拒绝了这次操作」，不要误报成没登录。

**单曲点击语义**（`trackRow`）：
- 单击 → 追加到播放列表末尾（`enqueue`），不替换队列；队伍本来是空的话顺手开始播。
  已在队列里就提示「已在播放列表中」，不重复加。
- 双击 → 仍是旧的「用当前列表替换队列、从这首开播」。
- 单击动作延后 200ms 执行：双击会先触发两次 click，不加延时就会出现「刚提示已在播放列表，
  紧接着 playFrom 把整个队列换掉」的诡异提示。

返回按钮、重新搜索都会把 `currentCollection` 清空，右上角按钮跟着收起来。

## 2.1.13 / 2.1.14：面板左右居中 + 收起动画

- **左右留白对称**：留白统一放在 `.lyrics-layout` 上（`padding: 0 26px`），左栏 200px、
  `.lyrics-side { align-items: center; text-align: center }` —— 封面和歌名在左栏里水平居中，
  右侧歌词居中，整块看起来是左右均衡的，不再是「封面贴左、歌词飘右」。
- **收起也有动画**：原来靠 `display: none` 切，关掉是瞬时的。现在 `.lyrics-panel` 用
  `transform: translateY(100%)` + `transition: transform .26s`，打开时先 `display:block` 再 rAF 加 `.open`
  （强迫浏览器先画一帧收起态，transition 才播），收起时移除 `.open`、等 300ms 再 `display:none`。
- **横杠热区**：`.queue-grip` 从 `padding: 7px 0 0`（只有 4px 的线可点）加到 `9px 0 5px`，
  高度 14px，鼠标变手型。

## 2.1.11：歌词面板改毛玻璃背景

- **背景 = 当前封面**：`.lyrics-panel::before` 铺 `--np-cover`（切歌时 `setNowPlaying` 写进去，取 500×500 图），
  `filter: blur(48px) saturate(150%)` + `scale(1.12)` 盖住模糊边缘；`::after` 再压一层 76% 的 `--bg-solid`，
  深/浅主题下文字对比度都够。
- **左栏垂直居中**：`.lyrics-side { justify-content: center }`，封面 + 歌名作为一个整体居中，不再顶在上边。
- **弹幕铺满底部**：`.barrage-wrap` 从 `.lyrics-main` 里挪到面板最底部（直接子元素），`width: 100%`，
  横跨整个面板而不是只有歌词区宽。
- **删掉底部评论条**：`#commentStrip` 和 `renderCommentStrip()` 一起去掉；「评论」按钮还在，点了看完整评论页。

## 2.1.10：弹框铺满内容区 + 点横杠收起

- **logo 左对齐**：`.titlebar` 的左右内边距原来是 12px（macOS 16px），改成左 10px，logo 贴边。
- **歌词面板铺满内容区**：`.lyrics-sheet` 从 `top: 0` 改成 `top: 52px`（标题栏高度），
  `.lyrics-panel` 从固定 500px 高改成 `inset: 0` —— 面板正好卡在标题栏和播放条之间。
  圆角保留，顶边露出一角内容，看着像浮起的卡片。
- **收起方式**：顶部横杠（`.queue-grip`，鼠标变手型）点一下收起、面板外留白点击收起、× 收起、Esc 收起。
  播放列表弹框（`#queuePanel`）同步：也改成 `top: 52px; bottom: 76px` 铺满内容区、去掉 460px 上限，横杠也能点。
- **弹幕 / 评论按钮挪到右上角**：`.sheet-tools` 绝对定位在面板右上，和 × 排成一行；
  左侧栏只剩封面和歌名，干净很多。

## 2.1.9：歌词改成底部面板 + 左封面右歌词

**入口**：侧栏的「歌词」项去掉了。现在点播放条左侧那块「封面 + 歌名」弹出歌词面板，
从底部升起盖住内容区（播放条留着，可以随时再点一下收起）；右上角 × 或 Esc 也能收。
`#npBlock` 的 click 里排除按钮（点收藏心不弹面板）。

**布局**：左栏 226px（封面 → 歌名/歌手 → 弹幕、评论按钮），右侧歌词滚动区（`.lyrics-scroll` 复用原来的
逐字渲染和居中逻辑），底部一条 44px 的评论带（`renderCommentStrip()` 把 `__commentCache` 铺成气泡，
横向滚动，点「评论」看完整列表）。

**踩坑**：`.lyrics-panel` 一开始想用 `transform: translateY(calc(100% + 76px))` 藏在屏幕外，
结果面板直接漏在内容区上面（同写法在队列抽屉上是好的）。改成 `.lyrics-sheet { display: none }` +
JS 切 `display`，展开时用 `@keyframes sheetUp` 播入场动画 —— 不再依赖 transform 做隐藏。
面板平时 `display:none`，里面尺寸全是 0，所以打开后要 rAF + 320ms 各 `scrollTo` / `barrage.resize()` 一次。

**logo**：`.brand` 里的 logo 是纯色渐变方块，浏览器一压缩就看不见。现在 `flex: 0 0 auto` 防止被挤，
里面塞了个音符 SVG（白色描边），一眼能认出是音乐 app。

## 2.1.8：预备点改成真实圆点 + 开唱倒计时

原来的「•••」是字符，字号放大后点本身还是很小（bullet 字形只占字宽一小块）。
现在 `.dots` 里放三个 `<i>`，`border-radius: 50%` 画实心圆，直径 `0.2 × 字号`
（36px 字号 → 7.2px），间距 `0.13 × 字号`，外圈加 1px 深色描边保证亮背景上不糊。

倒计时：开唱前最后 3 秒**每秒熄灭一个点**（3 → 2 → 1 → 0），
`updateDots()` 每帧按 `ceil(remain)` 算剩余点数，熄灭用 `opacity + scale` 过渡，
点留在原位（不重排），不会让剩下的点跟着挪。

## 2.1.7：桌面歌词样式（字号 / 高亮色 / 纯文字阴影）

**不要背景阴影**：浮层的 `:hover` 原来是给整块加 `rgba(20,20,24,0.42)` 底色，
看着像文字后面拖了一块矩形。现在窗口永远全透明，靠文字自身压住画面：
四向 1px 硬描边勾字边 + 一层柔投影（`text-shadow`），亮背景上也读得清。

**新增「桌面歌词样式」**（设置抽屉里）：
- **字号**：默认跟随上面「字号」×2（19→38），单独拖过就固定。旧版本存的独立值会一次性作废
  （`overlaySizeSet` 标记区分），免得出现"主字号 18、桌面歌词 27"这种看着像两个设置的情况。
- **高亮色**：6 个预设色卡（4 组渐变 + 纯红 + 纯白）+ 两个取色器自定义。
  两色相同就是纯色；不同就是**从上到下的垂直渐变**。

**渐变怎么画的**（踩过两次坑，别再用别的写法）：
- 先试过「按词插值」——每个词取一个中间色，用户看到的是"两色中和"，不是渐变。
- 再试 `background-clip: text` —— 和按百分比宽度裁切的 `overflow: hidden` 叠在一起时整段不显示。
- 最终：填充层拆成 `.w-a`（起始色）+ `.w-b`（结束色 + `-webkit-mask-image: linear-gradient(to bottom, transparent, #000)`），
  两层字形完全重合，上层按垂直方向渐隐，视觉上就是"字从上到下由 from 渐变到 to"。
  mask 不支持时退化成纯结束色，不会变成色块。

## 2.1.2：桌面歌词可拖动 + 两句一组的交替高亮

**歌词挡住界面**：原来浮层只能贴屏幕底部居中，压住播放条和列表。现在整块歌词可拖，
位置记在 `overlay_pos.json`，双击或「复位」回到默认位置；主窗标题栏（含 logo、标题文字）
整条都能拖，配合浮层让位。（实现细节见上文「桌面歌词」的两个坑。）

**两行歌词：两句一组，上下交替高亮**（改了四次才对，结论写死在这）：

- 歌词按**两句一组**显示：0-1、2-3、4-5…。组内上行先唱（逐字高亮），接着下行唱（继续高亮），
  **两句都唱完，整块才换成下一组**。这样高亮在上下两行之间交替，不会出现"上面永远是残留红字"。
- 主窗只推当前这一组的两句（`from = current - current % 2`），浮层不再自己算下标 ——
  前面两次翻车都是因为浮层拿数组下标当"第几句"，`current` 一动就提前换行。
- 浮层收到新组后，要等**这一组第一句真的开唱**（`t >= lines[0].start - 0.02`）才换，
  另加拖动进度条回退的兜底（`t < shown[0].start - 0.5` 立即换）。主窗 `current` 偶尔抢一秒也不会跳。
- 每句的时长、最后一个词的结束时间都裁到下一句开始（`Math.min(dur, gap)`）：
  yrc 的逐字时间有时越过下一句，高亮没走完就被换行的锅在这里。
- 对齐：上行左对齐、下行右对齐；两行同字号，上行 700、下行 600。

**过滤旁白/制作信息**：作词 : 张三、编曲 : 李四、出品：网易云上 这些行带时间戳但没人唱。
`isNarration()` 按「冒号前的角色词」过滤（`CREDIT_ROLES` 白名单），另外把纯中文的括号注释
（旁白）（间奏）也当旁白丢掉；`原文：译文` 这种正常的歌词不会命中。

**开唱前的预备**：还没到第一句时，第一行上方浮出三个点（`.dots`，呼吸动画）。
是绝对定位的小标记，**不占行** —— 歌词本身仍然是正常的两行（上行第一句、下行第二句）。
只在「当前这一组的第一句还没开始」时出现，中途的间奏不会闪。

**一条歌词只占一行**：双语歌词会把翻译拼进 `text`（`原文\n译文`），浮层上就变成
"一条歌词两行、两行变四行"。现在推送前 `oneLine()` 只取第一段，CSS 再兜一层
`white-space: nowrap` + 省略号。

**歌词对齐点击没反应**：设置里那三个按钮只改了 `state.overlayAlign`，`applySettingsUI()`
没刷新按钮高亮（只在 `applyTheme()` 里刷），而且这个值根本没被任何地方消费。
现在 `applySettingsUI()` 一起刷新按钮 + 给 `#lyricsLines` 打 `data-align`，**只作用于主面板的歌词视图**。
桌面歌词的对齐是固定的：上行左对齐、下行右对齐（用户明确要的样子），不吃这个设置。

**设置里的「Electron」**：那是前端写死的模板字符串（`版本 x · Electron y`），`app_info`
从来没返回过 `electron` 字段，所以一直显示 `-`。现在显示 `版本 · Tauri <ver> · Rust`。

**主窗首点丢失**：macOS 上非激活窗口会吞掉第一次点击（点播放/设置要点两下）。
主窗补了 `acceptFirstMouse: true`，浮层本来就有 `.accept_first_mouse(true)`。

## 2.0.6：热搜、弹幕点赞尺寸、桌面歌词两行

**搜索页热搜榜**：进应用即展示网易云实时热搜 20 条（`/api/hotsearchlist/get`）。每条显示排名、
关键词、`热` 标记和热度（`19.3万` 这种紧凑写法），点击直接填入搜索框并搜索。有搜索结果、浏览歌单
时自动隐藏；把搜索框清空会回到热搜页。Rust 侧是 `Ne::hot_search()` + `ne_hot_search` 命令。

**弹幕点赞**：大拇指从 12px 放大到 14px，数字 11px → 12.5px，两者中线与头像/正文严格对齐
（都用 `y + AVATAR/2`）。图标改成按墨迹包围盒归一化（`k = size / 16.6`），`size` 就等于肉眼看到的宽度，
不再出现"图标看着比数字小一半"的问题；悬停高亮胶囊也跟着放大到 `ICON + 8` 高。

**设置图标**：原来的齿轮路径左右不对称（右半边多一个凸起），换成 8 向放射式（圆环 + 四正四斜的短齿），
`18x18` 渲染，两边完全对称。

**桌面歌词两行**：下一行原来是 16px，和 30px 的当前行差一倍。现在两行共用 `--size` 变量（同一个字号），
都是 `width: 100%` 的居中块，左右边缘完全对齐；下一行只降透明度（0.5）和字重（600）做层级。
浮层窗口高度 150 → 172，容得下两行 30px。

## 图片加载（封面 / 头像）

网易云接口给的图有两个坑，都在后端统一处理：

1. **搜索接口的 `album` 只有 `picId`，没有 `picUrl`** → 搜索结果封面为空。`search()` 会挑出缺封面的
   歌曲，用一次 `/api/song/detail` 批量补齐。
2. **歌单曲目封面在 `al.picUrl`，且常常是 `http://`**，而 CSP 只放行 `https:` → 图被静默拦掉。
   `song_of()` 按 `album.picUrl → al.picUrl → picUrl` 取值，再统一把 `http://` 升级成 `https://`
   （CDN 两种协议都支持）。评论头像、用户资料头像走同一条 `normalize_cover`。

前端 `imgUrl()` 负责拼接尺寸参数：升级协议 + 合并已有 `param`（幂等，不会叠成 `?param=200y200?param=80y80`）。

**Canvas 弹幕头像**：网易 CDN 不返回 `Access-Control-Allow-Origin`，所以 `barrage.js` **不能**设
`img.crossOrigin`（设了图片直接加载失败）。这里只用 `drawImage` 不读像素，画布被污染无所谓。

自检方式：启动后日志会打一行
`[web] img ok 200x200 130ms https://...jpg?param=200y200`；
`cargo test covers` 断言搜索封面 10/10、歌单封面 200/200 均为 https。

## 封面渲染的坑（2.0.3）

**不要用 HTML 属性拼 `background-image`**：

```html
<!-- 错：URL 里的双引号提前闭合了 style 属性，背景图整体失效 -->
<div class="row-cover" style="background-image:url("https://p1.music.126.net/x.jpg")"></div>
```

`cover()` 返回的是 `url("...")`，塞进 `style="..."` 会因为双引号冲突被 HTML 解析器截断，
结果是**静默失效**——不报错、不发请求、只有一块灰底。正确做法是 DOM 建好后用 JS 赋值：

```js
el.querySelector('.row-cover').style.backgroundImage = cover(track.cover)
```

列表行、榜单卡片、我的歌单卡片、评论头像全部改成这种方式。

## 登录说明

- **扫码登录**：`/api/login/qrcode/unikey` 拿 key → Rust 用 `qrcode` 生成 SVG → 轮询
  `/api/login/qrcode/client/login`，803 即成功，`Set-Cookie` 由自管 cookie 仓接住并落盘。
- **Cookie 粘贴**：登录浮层下方可粘贴 `MUSIC_U=...; __csrf=...`。
  这是 WebView 路线拿不到 HttpOnly cookie 时的兜底，三平台通用。
- cookie 落盘在系统应用数据目录的 `cookies.json`。

## 已验证

```
cargo test          # 5 passed
  search_returns_songs      真实搜索结果（周杰伦 → 50 首）
  lyric_has_lrc_and_word_level   lrc 2011 bytes
  playlist_and_comments     热歌榜 200 首 + 评论 hot 15 / latest 20 / total 5899
  qr_start_gives_svg        unikey + 12.6KB SVG，轮询返回 801
  song_url_shape            取链（该曲目 VIP 返回 null，符合预期）
```

前端启动链路：`app_info → ne_account → ne_charts` 三次 IPC 全部命中 Rust。

## 遗留

- 产物体积：`.app` 5.8MB / zip 5.1MB（对比 Electron 版 ~90MB），差异来自复用系统 WebView。
- 当前 bundle 是 **arm64 单架构**。要通用包：
  ```bash
  rustup target add x86_64-apple-darwin
  npx tauri build --target universal-apple-darwin --bundles dmg
  ```
- 本机沙箱里 `hdiutil` 无法创建 dmg（挂载卷需要系统权限），`.dmg` 请在普通终端里跑
  `npm run build:mac`；Windows / Linux 包走 CI，不要在本机交叉编译（Tauri 不支持）。
- 切换技术栈前写的 Electron 骨架已移到 `/Volumes/数据/workbuddy/.legacy-electron`，仅作参考。
