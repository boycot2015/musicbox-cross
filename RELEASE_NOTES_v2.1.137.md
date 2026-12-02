## MusicBox Cross 2.1.137

### 下载
- Linux ARM64：`MusicBox Cross_2.1.137_arm64.deb`
- Linux ARM64（免安装）：`MusicBox Cross_2.1.137_aarch64.AppImage`

### 本次更新

这是针对 **2.1.136 上点播放直接变白板** 的修正版。

**白板的原因**：2.1.136 为了减少 IPC 往返，把整首音频改成一次取回。一首 8MB 的歌在 IPC 里是 11MB 的 base64 字符串，前端要先 `JSON.parse`、再 `atob`、再逐字节写进 `Uint8Array` 八百多万次 —— 全部压在主线程。ARM 设备上这能连着堵好几秒，WebKit 的渲染进程长时间不应答 UI 进程就会被系统杀掉，用户看到的就是白板。

- **音频恢复分片读取**：仍按 256KB 一片，每片之间显式让出一帧，加载动画不会再冻住。8MB 的歌 32 片，实测拼接结果与原文逐字节一致。
- **音谱默认关闭，且关闭时完全不碰 WebAudio**：不创建 `AudioContext`、不建 `MediaElementAudioSourceNode`、不连 `AnalyserNode`。播放直接走原生 GStreamer 管线，不存在「音频图与播放管线互锁」这条路径。需要实时频谱时在设置里手动打开，打开/关闭都是即时生效的。
- **切歌不再改动音源地址**：之前切歌会用 `removeAttribute('src') + load()` 或塞一个空音源，都会让 GStreamer 在主线程同步把管线拆到 NULL。现在只 `pause()`，等新歌数据就绪一次性替换 `src`。
- **新增起播看门狗**：赋了音源 9 秒还没出声，会自动绕开频谱分析换元素重播一次，不再无限转圈。
- **错误日志落盘**：播放错误和未捕获的 JS 异常会写进 `web.log`，不再只有「白了」这一个信息。

### 如果还有问题

请把这两个文件发我，能直接定位到具体环节：

```bash
cat ~/.local/share/org.boycot.musicbox.cross/logs/web.log
# 找不到就全盘搜一下
find ~ -name web.log -path '*musicbox*' 2>/dev/null
```

终端里直接跑也会打印，`[web]` 开头的行就是：

```bash
./"MusicBox Cross_2.1.137_aarch64.AppImage"
```

### 安装说明
DEB 包：
```bash
sudo dpkg -i "MusicBox Cross_2.1.137_arm64.deb"
sudo apt-get -f install   # 如提示缺少依赖
```

AppImage：
```bash
chmod +x "MusicBox Cross_2.1.137_aarch64.AppImage"
./"MusicBox Cross_2.1.137_aarch64.AppImage"
```

首次运行若播放无声、提示解码失败，是缺 GStreamer 解码器：
```bash
sudo apt install gstreamer1.0-plugins-good gstreamer1.0-plugins-bad \
                 gstreamer1.0-plugins-ugly gstreamer1.0-libav
```
