'use strict'

// 锁定态的小浮窗只有一个职责：把「解锁」点击转成一条 IPC，剩下的
// （恢复穿透、通知歌词窗、隐藏自己）都在 Rust 的 overlay_unlock_click 里做。
;(function () {
  const btn = document.getElementById('unlockBtn')
  if (!btn || !window.__TAURI__) return

  btn.addEventListener('click', () => {
    window.__TAURI__.core.invoke('overlay_unlock_click').catch(() => {})
  })
})()
