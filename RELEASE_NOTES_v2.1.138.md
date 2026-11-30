## MusicBox Cross 2.1.138

### 下载
- Linux ARM64：`MusicBox Cross_2.1.138_arm64.deb`
- Linux ARM64（免安装）：`MusicBox Cross_2.1.138_aarch64.AppImage`

### 白板的真正原因

你给的 `web.log` 把问题定死了：

```
webaudio: context 已建立 state=suspended
webaudio: resume 失败 InvalidStateError: Failed to start the audio device
...
audio src https://m701.music.126.net/...
audio blob 6802605/6802605B          ← 下载、分片、拼接全部正常
（日志到此为止，画面变白）
```

顺序很关键：**音频上下文先失败，然后才是点播放、变白板**。

失败的那个 `AudioContext` 处于 `suspended`，但代码照样用 `createMediaElementSource` 把 `<audio>` 接管了过去。WebAudio 图一接管，媒体元素就不再往系统音频管线送数据，而是等这个上下文给它时钟 —— 而它永远起不来。于是 `play()` 卡在等时钟，整条 GStreamer 管线跟着挂住，渲染进程被拖死，窗口就白板了。

换句话说：**下载和播放本身没问题，是"频谱分析"这条旁路把主播放链路掐死了。**

### 这次的改法

核心只有一条：**没真正跑起来的音频上下文，不准碰播放器。**

- `attachAnalyser()` 增加硬闸：`audioCtx.state !== 'running'` 直接返回，绝不接管媒体元素。
- `ensureAudioContext()` 改成返回 `Promise<boolean>`，只有上下文确认 running 才给 `true`。
- 打开音谱的流程改成「先等上下文跑起来 → 再接管元素」，两者顺序反了就是白板的成因。
- `resume()` 失败立刻判定设备不可用：关音谱、断开音频图、换回原生播放，并提示"系统没有可用的音频输出设备"。歌继续放（有声音就出声，没设备就是静的），不会卡。
- 启动时先探一次音频输出设备，没有就本次运行完全不碰 WebAudio。
- **渲染进程看门狗**：前端每秒发一次心跳，45 秒收不到就由 Rust 侧重新加载页面。真遇上别的原因把 WebProcess 弄死，白板能自己恢复，不用重启应用（上限两次，避免重载循环）。

### 这次是真的跑起来验证过了

之前的版本我只能靠代码推断，这次机器上有 X 显示环境，我把它跑起来一项项点过：

| 验证项 | 结果 |
|---|---|
| 冷启动、界面渲染 | 正常 |
| 点播放（10.3MB 曲目） | `audio blob 10303782/10303782B` → `audio playing t=0.94` |
| 连点三次切歌 | 三次都正常换源，无卡顿、无白板 |
| 打开实时音谱 | `context 已建立 suspended` → `resumed running` → `已接入实时频谱`，播放不中断 |
| 强杀 WebProcess 模拟崩溃 | 45 秒后自动 `重新加载页面`，进程重建，界面完整恢复 |
| 恢复后再播放 | `audio playing t=1.04`，正常 |

白板那一项是人工 `kill -9` 渲染进程验证的 —— 这正是原来白板的形态，现在能自己救回来。

### 如果你机器上确实没有声卡

播放不会有声音，但进度条、歌词、自动下一首都正常。这属于环境限制，不是播放器的问题。有物理声卡或蓝牙耳机的机器不受影响。

### 看日志

```bash
cat ~/.local/share/org.boycot.musicbox.cross/logs/web.log
```

几个关键行：

```
audio playing t=0.94                             ← 解码和管线都通了
webaudio: resumed running                        ← 音频图起来了
音频设备不可用，切换到无声模式：...              ← 设备起不来，已自动降级
渲染进程已 45 秒无心跳，尝试重新加载              ← 白板自愈被触发
```

### 安装说明
```bash
sudo dpkg -i "MusicBox Cross_2.1.138_arm64.deb"
sudo apt-get -f install   # 如提示缺少依赖
```

```bash
chmod +x "MusicBox Cross_2.1.138_aarch64.AppImage"
./"MusicBox Cross_2.1.138_aarch64.AppImage"
```
