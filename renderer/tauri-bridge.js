'use strict'

// Tauri 桥：把 Rust command 包装成和之前一致的 mb.* 形状，渲染层代码不用改
;(function () {
  const invoke = window.__TAURI__.core.invoke

  async function call(cmd, args) {
    try {
      const data = await invoke(cmd, args || {})
      return { ok: true, data }
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  }

  // ---------- 扫码登录浮层 ----------
  function buildLoginModal() {
    if (document.getElementById('qrLogin')) return document.getElementById('qrLogin')
    const root = document.createElement('div')
    root.id = 'qrLogin'
    root.className = 'modal-mask'
    root.innerHTML = `
      <div class="modal-card">
        <div class="modal-head">
          <h3>登录网易云音乐</h3>
          <button class="icon-btn" data-close><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
        </div>
        <div class="qr-box" id="qrBox"><div class="qr-hint">正在获取二维码…</div></div>
        <div class="qr-status" id="qrStatus">打开网易云 App › 扫一扫</div>
        <div class="modal-sep"><span>或粘贴 Cookie</span></div>
        <textarea id="cookieInput" placeholder="MUSIC_U=...; __csrf=...（浏览器 F12 → Application → Cookies → music.163.com 复制）"></textarea>
        <div class="modal-actions">
          <button class="ghost-btn" id="qrRefresh">刷新二维码</button>
          <button class="primary-btn" id="cookieSubmit">用 Cookie 登录</button>
        </div>
      </div>`
    document.body.appendChild(root)
    return root
  }

  function openLogin() {
    return new Promise((resolve) => {
      const root = buildLoginModal()
      root.classList.add('open')
      const qrBox = root.querySelector('#qrBox')
      const status = root.querySelector('#qrStatus')
      let key = null
      let timer = null
      let closed = false

      const finish = (ok, profile) => {
        if (closed) return
        closed = true
        clearInterval(timer)
        root.classList.remove('open')
        resolve({ ok: true, data: { ok, profile } })
      }

      root.querySelector('[data-close]').onclick = () => finish(false, null)
      // 点弹窗外面的遮罩也关闭（弹窗内部点击不冒泡到 here 之外）
      root.onclick = (e) => {
        if (e.target === root) finish(false, null)
      }

      const start = async () => {
        clearInterval(timer)
        qrBox.innerHTML = '<div class="qr-hint">正在获取二维码…</div>'
        status.textContent = '打开网易云 App › 扫一扫'
        const r = await call('qr_start')
        if (!r.ok) {
          qrBox.innerHTML = '<div class="qr-hint">二维码获取失败：' + r.error + '</div>'
          return
        }
        key = r.data.key
        qrBox.innerHTML = r.data.svg
        timer = setInterval(async () => {
          if (!key) return
          const p = await call('qr_poll', { key })
          if (!p.ok) return
          const code = p.data.code
          if (code === 801) status.textContent = '已扫描，请在手机上确认登录'
          else if (code === 802) {
            status.textContent = '二维码已过期，请刷新'
            clearInterval(timer)
          } else if (code === 803) {
            status.textContent = '登录成功'
            finish(true, p.data.profile)
          }
        }, 2000)
      }

      root.querySelector('#qrRefresh').onclick = start
      root.querySelector('#cookieSubmit').onclick = async () => {
        const raw = root.querySelector('#cookieInput').value.trim()
        if (!raw) return
        status.textContent = '校验中…'
        const r = await call('cookie_login', { raw })
        if (r.ok && r.data.profile) {
          status.textContent = '登录成功'
          finish(true, r.data.profile)
        } else {
          status.textContent = 'Cookie 无效或已过期'
        }
      }

      start()
    })
  }

  window.mb = {
    account: () => call('ne_account'),
    login: () => openLogin(),
    logout: () => call('ne_logout'),
    search: (q, opts) => call('ne_search', { q, limit: (opts && opts.limit) || 40 }),
    searchRaw: (q, kind, limit) => call('ne_search_raw', { q, kind, limit: limit || 30 }),
    hotAlbums: (area, offset, limit) => call('ne_hot_albums', { area: area || 'ALL', offset: offset || 0, limit: limit || 30 }),
    album: (id) => call('ne_album', { id }),
    artist: (id) => call('ne_artist', { id }),
    downloadLyric: (id, name) => call('download_lyric', { id, name }),
    openUrl: (url) => call('open_url', { url }),
    updateCheck: (repo) => call('update_check', { repo }),
    updateDownload: (url, name) => call('update_download', { url, name }),
    revealPath: (path) => call('reveal_path', { path }),
    songUrl: (id, br) => call('ne_song_url', { id, br: br || 320000 }),
    // 音频分片：Rust 把整首缓存到本地，前端按 256KB 取 base64 拼成 blob。
    // 不要改成「一次性取整首」：整首 base64 是 10MB 级字符串，前端光解析就堵死主线程，
    // WebKit 的 WebProcess 长时间不应答会被杀掉，表现为点播放直接白板。
    audioPrepare: (id, url) => call('audio_prepare', { id, url }),
    audioChunk: (id, offset, size) => call('audio_chunk', { id, offset, size }),
    lyric: (id) => call('ne_lyric', { id }),
    playlist: (id) => call('ne_playlist', { id }),
    peek: (kind, id) => call('ne_peek', { kind, id }),
    playlists: (uid) => call('ne_playlists', { uid }),
    likedPlaylist: (uid) => call('ne_liked_playlist', { uid }),
    charts: () => call('ne_charts'),
    playlistCatalogue: () => call('ne_playlist_catalogue'),
    recommendPlaylists: (cat, offset, limit) =>
      call('ne_recommend_playlists', { cat, offset: offset || 0, limit: limit || 30 }),
    hotSearch: () => call('ne_hot_search'),
    banners: () => call('ne_banners'),
    dailyRecommend: (limit) => call('ne_daily_recommend', { limit: limit || 3 }),
    dailySongs: () => call('ne_daily_songs'),
    comments: (id, opts) =>
      call('ne_comments', {
        id,
        limit: (opts && opts.limit) || 30,
        offset: (opts && opts.offset) || 0,
      }),
    likeComment: (songId, commentId, like) => call('ne_like_comment', { songId, commentId, like }),
    likeSong: (id, like) => call('ne_like_song', { id, like }),
    subscribe: (id, on) => call('ne_subscribe', { id, on }),
    createPlaylist: (name) => call('ne_create_playlist', { name }),
    deletePlaylist: (id) => call('ne_delete_playlist', { id }),
    addTracks: (pid, ids, add) => call('ne_add_tracks', { pid, ids, add }),
    songDetail: (ids) => call('ne_song_detail', { ids }),
    window: (action) => call('win_control', { action }),
    info: () => call('app_info'),
    // 平台能力（操作系统 / 是否支持实时音谱 / 是否直连流播 / 有无声卡）由宿主回答，
    // 不在前端靠 UA 猜 —— 猜错会让 Linux 走回 WebAudio + blob 那条卡顿的路
    platformInfo: () => call('platform_info'),
    overlayToggle: (open) => call('overlay_toggle', { open }),
    overlaySend: (payload) => call('overlay_send', { payload }),
    overlayLock: (locked) => call('overlay_lock', { locked }),
    log: (msg) => call('log_line', { msg: String(msg) }),
    // 存活心跳：主线程卡死或渲染进程崩掉时心跳会停，Rust 侧据此重载页面救回白板
    heartbeat: () => call('heartbeat'),
    // 系统是否有可用的音频输出设备（无头虚拟机 / 容器上通常没有）
    audioOutputAvailable: () => call('audio_output_available'),
  }
})()
