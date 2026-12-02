## MusicBox Cross 2.1.136

### 下载
- Linux ARM64：`MusicBox Cross_2.1.136_arm64.deb`
- Linux ARM64（免安装）：`MusicBox Cross_2.1.136_aarch64.AppImage`

### 本次更新
这是一次专门针对 **Linux 上点播放就卡死** 的修复版本。

- **媒体管线释放**：切换歌曲时不再用「清空 src 再 load()」把 GStreamer 管道拆到 NULL 状态。原写法会在歌曲刚起播、缓冲还在填的时候与解码线程互等，导致窗口僵住数秒甚至永久无响应。改为先停泵、再把音源置成一个 0 时长空音轨，走完整的状态回落。
- **音频读取不再堵主线程**：读取缓存的整首歌会阻塞渲染主线程，Linux 上尤其明显。文件 IO 已移出主线程，读大文件期间界面保持可响应。
- **一次取回整首**：原来是 256KB 一片、要发十几次 IPC 往返，每趟都要穿一遍主线程消息泵，切歌最容易在这里卡住。现在优先一次性取回，失败才退回分片。
- **下载改为流式 + 整体超时**：以前要先收完整个响应体再拿到数据，源站一点点挤字节时能一直挂着不返回，前端就一直在转圈。现在边收边写盘，并加 90 秒总时长上限，卡住会干净失败并回退直连播放。
- **WebAudio 接线顺序修正**：改为先接入音频图、再赋音源。之前是反过来，WebKitGTK 需要把已经跑起来的管道拆掉重连，表现为「有时间在走但没声音」。
- **音频节点不再泄漏**：退化到直连播放时会断开旧的音频节点，反复切歌不会累积一堆挂着的解码管线。
- **音谱计算降开销**：分位数改用直方图近似，去掉每帧的排序和数组分配。在软件渲染的 Linux 上，这部分与 canvas 绘制叠加会明显占帧预算。
- **Linux 关闭 WebKitGTK 的 DMABuf 渲染**：该路径在无独显、虚拟机、远程桌面和部分 Mesa 驱动上会卡住整条管线。启动时自动关闭，退回普通内存拷贝。
- 另修复：加载占位音源会误把进度条右侧时长冲成 00:00。

### 安装说明
DEB 包：
```bash
sudo dpkg -i "MusicBox Cross_2.1.136_arm64.deb"
sudo apt-get -f install   # 如提示缺少依赖
```

AppImage：
```bash
chmod +x "MusicBox Cross_2.1.136_aarch64.AppImage"
./"MusicBox Cross_2.1.136_aarch64.AppImage"
```

首次运行若提示缺少 GStreamer 解码器（播放无声、提示解码失败）：
```bash
sudo apt install gstreamer1.0-plugins-good gstreamer1.0-plugins-bad \
                 gstreamer1.0-plugins-ugly gstreamer1.0-libav
```
