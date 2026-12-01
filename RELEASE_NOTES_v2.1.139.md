## MusicBox Cross 2.1.139

### 下载
- Linux ARM64：`MusicBox Cross_2.1.139_arm64.deb`
- Linux ARM64（免安装）：`MusicBox Cross_2.1.139_aarch64.AppImage`

### Linux 版改为直连流播：不再等整首下完，也不再「一卡一卡」

之前 Linux 上播放走的是「Rust 把整首音频抓下来 → 前端分片拼成 Blob → 交给 `<audio>`」。这条路当初只有一个目的：让 `<audio>` 与页面同源，WebAudio 的 `AnalyserNode` 才能拿到频谱数据。代价有两笔：

1. **必须等整首下完才能出声**。一首 8MB 的歌，网速一般时要十几秒，点下去就是「没反应」。
2. **播放期间的数据要靠 IPC 从 WebProcess 喂给 GStreamer**。喂不上就 underrun：听到的是「一卡一卡」，缓冲欠载后管线追赶又变成「跳段」。

这一版 Linux 直接把音源地址交给 GStreamer，让它自己的 HTTP 源边下边放（源站支持 range，拖动进度条照常可用）。实测：

| 场景 | 2.1.138（blob） | 2.1.139（直连） |
|---|---|---|
| 起播耗时 | 首次要等整首下完 | 0.6–2.4 秒 |
| 30 秒采样 Δt | 受喂数据节奏影响 | 30.0–30.1 秒，与墙钟 1:1 |
| 连切三首 | 偶发跳段 | 每首独立起播，无卡顿 |

Windows / macOS 保持原样（音谱还在，仍走 blob）。

### Linux 版不再提供实时音谱

音谱功能从 Linux 构建里**移除**了（设置里的「音谱」、歌词面板那颗切换按钮、底部画布全部撤掉），不是默认关闭，是真没有了。

实时频谱只有一种做法 —— 用 `createMediaElementSource` 把 `<audio>` 接管进 WebAudio 图。一旦接管，声音就不再走系统默认输出，而是由 `AudioContext` 的渲染线程定时供给。WebKitGTK + GStreamer 在 ARM 上这条路的缓冲很薄，音频线程一饿就整段丢样本：丢掉的采样不会补回来，但媒体元素的时钟（`currentTime`）照常往前走 —— 歌词按 `currentTime` 走，于是越唱越对不上，误差一路累积。

关掉音谱 = 不建 `AudioContext`、不接 `analyser`、不碰 WebAudio 任何节点。

### 平台判断改由宿主回答

`navigator.userAgent` 在这台机器上是 `Mozilla/5.0 (Linux; Ubuntu; like Android 4.4) …`，`/android/i` 一匹配就把 Linux 判成了「非 Linux」，于是音谱开关、取源方式全走错分支。现在新增 `platform_info` 命令，由 Rust 直接告诉前端：操作系统、是否支持音谱、是否直连取源、有无声卡。能由宿主回答的事，不在前端猜。

### 「歌从中间开始」是个真 bug

日志里抓到过 `audio playing t=94.01` —— 新歌起播位置继承了**上一首**播到 94 秒的位置。原因是取音频失败回退直链时 `resetPlainAudio()` 无条件把旧元素的 `currentTime` 当续播点，可这里换的是另一首歌。

现在续播位置改成显式参数：回退一律传 0（从头），只有「同一首起播超时重试」才传当前位置，并且**只重试一次**（重试两次仍起不来就明确提示，不再让人干等）。顺带补上「元数据没到就设 `currentTime` 会被忽略」的坑（等 `loadedmetadata` 再定位）。

### 慢网不再退化成半截文件

整首下载原来是「90 秒总时限 + 请求 60 秒」，等于要求 170KB/s 以上，稍慢就超时。现在改成：建连单独 20 秒超时、收数据后按「30 秒没有新数据」判空闲超时、失败自动重试一次并清掉半截 `.part`。

### 其它

- 进度条与歌词刷新从 60fps 降到 20fps：原来每 16ms 就改一次进度条宽度、游标位置、两个时间文本，外加当前行每个字的填充比例，软件渲染的 WebKitGTK 上等于一直在强制排版
- 窗口被遮挡/最小化时 WebKit 会停掉 `requestAnimationFrame`，进度和歌词会冻在原地、窗口回来时「唰」地跳到当前句。现在用 `timeupdate` 兜底，rAF 停摆超过 400ms 就自己补一帧
- 进度条只有 4px 高，鼠标很难点中；加了上下各 6px 的不可见命中区，视觉不变、手感正常
- 新增播放健康度日志：`waiting` / `stalled` / `ended` / `emptied` / `seeking` / `seeked` / `ratechange` 全部落盘，外加起播耗时与每 30 秒一条 `audio t=… dur=… wall=…`。位置和单调时钟一比就知道有没有丢样本，以后再遇到卡顿，`web.log` 里有据可查

### 安装说明
```bash
sudo dpkg -i "MusicBox Cross_2.1.139_arm64.deb"
sudo apt-get -f install   # 如提示缺少依赖
```

```bash
chmod +x "MusicBox Cross_2.1.139_aarch64.AppImage"
./"MusicBox Cross_2.1.139_aarch64.AppImage"
```
