//! MusicBox — Tauri 宿主（Windows / Linux / macOS）
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod netease;
mod update;

use netease::{Ne, Store};
use serde::Serialize;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, Window,
};

struct App {
    ne: Arc<Ne>,
    overlay_locked: std::sync::atomic::AtomicBool,
}

type R<T> = Result<T, String>;

#[derive(Serialize)]
struct AppInfo {
    version: String,
    platform: String,
    tauri: String,
}

#[tauri::command]
async fn ne_account(app: State<'_, App>) -> R<Option<serde_json::Value>> {
    #[cfg(debug_assertions)]
    println!("[cmd] ne_account");
    app.ne.account().await
}

#[tauri::command]
async fn ne_logout(app: State<'_, App>) -> R<serde_json::Value> {
    app.ne.logout().await
}

#[tauri::command]
async fn ne_search(app: State<'_, App>, q: String, limit: Option<u32>) -> R<Vec<serde_json::Value>> {
    app.ne.search(&q, limit.unwrap_or(40), 0).await
}

#[tauri::command]
async fn ne_search_raw(
    app: State<'_, App>,
    q: String,
    kind: u32,
    limit: Option<u32>,
) -> R<serde_json::Value> {
    app.ne.search_raw(&q, kind, limit.unwrap_or(30), 0).await
}

#[tauri::command]
async fn ne_hot_albums(
    app: State<'_, App>,
    area: Option<String>,
    offset: Option<u32>,
    limit: Option<u32>,
) -> R<serde_json::Value> {
    app.ne
        .hot_albums(area.as_deref().unwrap_or("ALL"), offset.unwrap_or(0), limit.unwrap_or(30))
        .await
}

#[tauri::command]
async fn ne_album(app: State<'_, App>, id: u64) -> R<serde_json::Value> {
    app.ne.album(id).await
}

#[tauri::command]
async fn ne_artist(app: State<'_, App>, id: u64) -> R<serde_json::Value> {
    app.ne.artist(id).await
}

/// 把歌词搜索结果 / 当前播放歌词存成 .lrc 到下载目录
#[tauri::command]
async fn download_lyric(app: AppHandle, id: u64, name: String) -> R<String> {
    let ne = app.state::<App>().ne.clone();
    let data = ne.lyric(id).await?;
    let lrc = data.get("lrc").and_then(|x| x.as_str()).unwrap_or("");
    if lrc.trim().is_empty() {
        return Err("这首歌没有可下载的歌词".into());
    }
    let dir = app.path().download_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).ok();
    let safe: String = name
        .chars()
        .filter(|c| !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect();
    let path = dir.join(format!("{safe}.lrc"));
    std::fs::write(&path, lrc).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
async fn ne_song_url(app: State<'_, App>, id: u64, br: Option<u32>) -> R<Option<serde_json::Value>> {
    app.ne.song_url(id, br.unwrap_or(320000)).await
}

/// 取整首音频字节：带磁盘缓存（按歌曲 id 命名），前端转 blob 播放，WebAudio 才有真实频谱
fn audio_cache_dir(app: &AppHandle) -> std::path::PathBuf {
    let dir = app
        .path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("audio");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// 把整首歌下载到本地缓存（有缓存就直接用），返回字节数
#[tauri::command]
async fn audio_prepare(app: AppHandle, id: u64, url: String) -> R<u64> {
    let path = audio_cache_dir(&app).join(format!("{id}.mp3"));
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() > 4096 {
            return Ok(meta.len());
        }
    }
    // 上一轮失败留下的半截文件（.part）清掉，别让它占着名字
    let _ = std::fs::remove_file(path.with_extension("part"));
    let ne = app.state::<App>().ne.clone();
    #[cfg(debug_assertions)]
    let ts = std::time::Instant::now();
    let n = ne.fetch_audio_to(&url, &path).await?;
    #[cfg(debug_assertions)]
    println!("[audio] 下载完成 id={id} {n}B 用时{:?}", ts.elapsed());
    Ok(n)
}

/// 分片读缓存文件，base64 回传。Tauri 的 IPC 对二进制只走 JSON，
/// 一次甩 8MB 会把渲染进程顶爆，所以按 256KB 切片，前端拼回 Uint8Array。
///
/// 标成 async 的命令默认跑在主线程上，文件 IO 必须丢进 spawn_blocking，
/// 否则一次 8MB 的读 + base64 会直接把窗口冻住（Linux 上尤其明显）。
#[tauri::command]
async fn audio_chunk(app: AppHandle, id: u64, offset: u64, size: Option<u32>) -> R<String> {
    let path = audio_cache_dir(&app).join(format!("{id}.mp3"));
    tauri::async_runtime::spawn_blocking(move || {
        use base64::Engine as _;
        use std::io::{Read, Seek, SeekFrom};
        let mut file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
        let total = file.metadata().map_err(|e| e.to_string())?.len();
        if offset >= total {
            return Ok(String::new());
        }
        let want = size.unwrap_or(256 * 1024) as u64;
        let len = want.min(total - offset);
        let mut buf = vec![0u8; len as usize];
        file.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
        file.read_exact(&mut buf).map_err(|e| e.to_string())?;
        Ok(base64::engine::general_purpose::STANDARD.encode(buf))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn ne_lyric(app: State<'_, App>, id: u64) -> R<serde_json::Value> {
    app.ne.lyric(id).await
}

#[tauri::command]
async fn ne_playlist(app: State<'_, App>, id: u64) -> R<serde_json::Value> {
    app.ne.playlist_detail(id).await
}

/// 卡片悬停预览（简介 + 前三首）
#[tauri::command]
async fn ne_peek(app: State<'_, App>, kind: String, id: u64) -> R<serde_json::Value> {
    app.ne.peek(&kind, id).await
}

#[tauri::command]
async fn ne_playlists(app: State<'_, App>, uid: u64) -> R<Vec<serde_json::Value>> {
    app.ne.user_playlists(uid).await
}

#[tauri::command]
async fn ne_liked_playlist(app: State<'_, App>, uid: u64) -> R<Option<u64>> {
    app.ne.liked_playlist(uid).await
}

#[tauri::command]
async fn ne_song_detail(app: State<'_, App>, ids: Vec<u64>) -> R<Vec<serde_json::Value>> {
    app.ne.song_detail(&ids).await
}

#[tauri::command]
async fn ne_hot_search(app: State<'_, App>) -> R<Vec<serde_json::Value>> {
    app.ne.hot_search().await
}

#[tauri::command]
async fn ne_banners(app: State<'_, App>) -> R<Vec<serde_json::Value>> {
    app.ne.banners().await
}

#[tauri::command]
async fn ne_daily_recommend(
    app: State<'_, App>,
    limit: Option<u32>,
) -> R<Vec<serde_json::Value>> {
    app.ne.daily_recommend(limit.unwrap_or(4)).await
}

#[tauri::command]
async fn ne_daily_songs(app: State<'_, App>) -> R<Vec<serde_json::Value>> {
    app.ne.daily_songs().await
}

#[tauri::command]
async fn ne_charts(app: State<'_, App>) -> R<Vec<serde_json::Value>> {
    #[cfg(debug_assertions)]
    println!("[cmd] ne_charts");
    app.ne.toplist().await
}

#[tauri::command]
async fn ne_playlist_catalogue(app: State<'_, App>) -> R<Vec<serde_json::Value>> {
    app.ne.playlist_catalogue().await
}

#[tauri::command]
async fn ne_recommend_playlists(
    app: State<'_, App>,
    cat: String,
    offset: Option<u32>,
    limit: Option<u32>,
) -> R<serde_json::Value> {
    app.ne
        .recommend_playlists(&cat, offset.unwrap_or(0), limit.unwrap_or(30))
        .await
}

#[tauri::command]
async fn ne_comments(
    app: State<'_, App>,
    id: u64,
    limit: Option<u32>,
    offset: Option<u32>,
) -> R<serde_json::Value> {
    // offset 用来翻页：热门评论只有第一页，最新评论按 offset 续拉
    app.ne
        .comments(id, limit.unwrap_or(30), offset.unwrap_or(0))
        .await
}

#[tauri::command]
async fn ne_like_comment(
    app: State<'_, App>,
    song_id: u64,
    comment_id: u64,
    like: bool,
) -> R<serde_json::Value> {
    app.ne.like_comment(song_id, comment_id, like).await
}

#[tauri::command]
async fn ne_like_song(app: State<'_, App>, id: u64, like: bool) -> R<serde_json::Value> {
    app.ne.like_song(id, like).await
}

#[tauri::command]
async fn ne_subscribe(app: State<'_, App>, id: u64, on: bool) -> R<serde_json::Value> {
    app.ne.subscribe_playlist(id, on).await
}

#[tauri::command]
async fn ne_create_playlist(app: State<'_, App>, name: String) -> R<serde_json::Value> {
    app.ne.create_playlist(&name).await
}

#[tauri::command]
async fn ne_delete_playlist(app: State<'_, App>, id: u64) -> R<serde_json::Value> {
    app.ne.delete_playlist(id).await
}

#[tauri::command]
async fn ne_add_tracks(
    app: State<'_, App>,
    pid: u64,
    ids: Vec<u64>,
    add: Option<bool>,
) -> R<serde_json::Value> {
    app.ne.manipulate_tracks(pid, &ids, add.unwrap_or(true)).await
}

#[tauri::command]
async fn qr_start(app: State<'_, App>) -> R<serde_json::Value> {
    app.ne.qr_start().await
}

#[tauri::command]
async fn qr_poll(app: State<'_, App>, key: String) -> R<serde_json::Value> {
    let r = app.ne.qr_poll(&key).await?;
    if r.get("code").and_then(|c| c.as_i64()).unwrap_or(0) == 803 {
        let profile = app.ne.account().await?;
        return Ok(serde_json::json!({ "code": 803, "profile": profile }));
    }
    Ok(r)
}

/// 手动粘贴 cookie 登录（webview 拿不到 HttpOnly 时的兜底）
#[tauri::command]
async fn cookie_login(app: State<'_, App>, raw: String) -> R<serde_json::Value> {
    let n = app.ne.store.parse_raw(&raw);
    let profile = app.ne.account().await?;
    Ok(serde_json::json!({ "count": n, "profile": profile }))
}

/// 版本检查：拉 GitHub Releases，返回版本 / 更新说明 / 各平台安装包
#[tauri::command]
async fn update_check(repo: String) -> R<serde_json::Value> {
    update::check(&repo).await
}

/// 下载安装包到「下载」目录
#[tauri::command]
async fn update_download(url: String, name: String) -> R<String> {
    update::download(&url, &name).await
}

#[tauri::command]
fn reveal_path(path: String) -> R<()> {
    update::reveal(&path)
}

#[tauri::command]
async fn app_info(app: tauri::AppHandle) -> R<AppInfo> {
    #[cfg(debug_assertions)]
    println!("[cmd] app_info");
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        other => other,
    }
    .to_string();
    Ok(AppInfo {
        version: app.package_info().version.to_string(),
        platform,
        tauri: tauri::VERSION.to_string(),
    })
}

#[tauri::command]
fn win_control(window: Window, action: String) -> R<Option<bool>> {
    match action.as_str() {
        "minimize" => {
            let _ = window.minimize();
            Ok(None)
        }
        "maximize" => {
            if window.is_maximized().unwrap_or(false) {
                let _ = window.unmaximize();
            } else {
                let _ = window.maximize();
            }
            Ok(None)
        }
        "close" => {
            // 常驻托盘：关闭 = 收进托盘，真要退出走托盘菜单
            let _ = window.hide();
            Ok(None)
        }
        "hide" => {
            let _ = window.hide();
            Ok(None)
        }
        "pin" => {
            let on = !window.is_always_on_top().unwrap_or(false);
            let _ = window.set_always_on_top(on);
            Ok(Some(on))
        }
        // 无边框窗口靠这条走系统原生拖动：光标和窗口 1:1，不会抖
        "drag" => {
            let _ = window.start_dragging();
            Ok(None)
        }
        // macOS 恢复窗口时会把 frame 写成 104×99 的残值，前端巡检调这条把尺寸扶正。
        // 走 Rust 侧 set_size 比前端 JS API 可靠（前端 LogicalSize 构造经常拿不到）
        "heal-size" => {
            let _ = window.set_size(LogicalSize { width: 1040.0, height: 680.0 });
            let _ = window.center();
            Ok(None)
        }
        _ => Ok(None),
    }
}

#[tauri::command]
fn open_external(url: String) -> R<()> {
    let _ = url;
    Ok(())
}

// ---------- 托盘 ----------

const TRAY_ID: &str = "musicbox-tray";
const OVERLAY_LABEL: &str = "lyrics";
// 锁定态专用的「解锁」小窗。mac 的 ignoresMouseEvents 只能整窗生效，
// 想让歌词整体真穿透、又保留一个可点的解锁入口，只能把它拆成独立窗口。
const UNLOCK_LABEL: &str = "lyrics-unlock";

// ---------- 渲染进程存活探测 ----------
// WebKitGTK 的 WebProcess 一旦崩掉（内存吃紧、媒体管线死锁…），窗口会变成一片白板，
// 而宿主进程还活着、日志也停了 —— 用户只能看到白屏，什么线索都没有。
// 前端每秒打一次心跳，这里超过阈值没收到就当渲染进程已经死了，重新导航一次把
// WebProcess 拉起来。上限两次，避免真出问题时陷入重载循环。
static LAST_BEAT: AtomicU64 = AtomicU64::new(0);
static WEB_RESTARTS: AtomicU32 = AtomicU32::new(0);

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "显示面板", true, None::<&str>)?;
    let play = MenuItem::with_id(app, "play", "播放 / 暂停", true, None::<&str>)?;
    let prev = MenuItem::with_id(app, "prev", "上一首", true, None::<&str>)?;
    let next = MenuItem::with_id(app, "next", "下一首", true, None::<&str>)?;
    let overlay = MenuItem::with_id(app, "overlay", "桌面歌词", true, None::<&str>)?;
    let lock = MenuItem::with_id(app, "lock", "锁定歌词（点击穿透）", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出 MusicBox", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &show,
            &PredefinedMenuItem::separator(app)?,
            &play,
            &prev,
            &next,
            &PredefinedMenuItem::separator(app)?,
            &overlay,
            &lock,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("MusicBox")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_main(app),
            "play" | "prev" | "next" => {
                let action = event.id().as_ref().to_string();
                let _ = app.emit_to("main", "tray", serde_json::json!({ "action": action }));
            }
            "overlay" => {
                let _ = toggle_overlay(app, None);
            }
            "lock" => {
                use std::sync::atomic::Ordering;
                let st = app.state::<App>();
                let next = !st.overlay_locked.load(Ordering::Relaxed);
                if let Some(w) = app.get_webview_window(OVERLAY_LABEL) {
                    match w.set_ignore_cursor_events(next) {
                        Ok(_) => {
                            st.overlay_locked.store(next, Ordering::Relaxed);
                            let _ = app.emit_to(
                                OVERLAY_LABEL,
                                "overlay-lock",
                                serde_json::json!({ "locked": next }),
                            );
                            let _ = app.emit_to(
                                "main",
                                "tray",
                                serde_json::json!({ "action": "lock-changed", "locked": next }),
                            );
                        }
                        Err(e) => eprintln!("点击穿透不可用：{e}"),
                    }
                } else {
                    let _ = app.emit_to(
                        "main",
                        "tray",
                        serde_json::json!({ "action": "overlay-hint" }),
                    );
                }
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            // Linux 的 appindicator 不回传点击事件，这里只在 macOS / Windows 生效
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

// ---------- 桌面歌词浮层 ----------

fn place_bottom_center(app: &AppHandle, w: &WebviewWindow) {
    let Ok(Some(mon)) = app.primary_monitor() else {
        return;
    };
    // 用工作区（已排除菜单栏和 Dock）而不是整块屏幕：贴底也不会压到 Dock
    let area = mon.work_area();
    let scale = mon.scale_factor();
    let wsize = w
        .outer_size()
        .unwrap_or(tauri::PhysicalSize::new(860, 120));
    let x = area.position.x + (area.size.width as i32 - wsize.width as i32) / 2;
    let gap = (14.0 * scale) as i32;
    let area_bottom = area.position.y + area.size.height as i32;
    let mut y = area_bottom - wsize.height as i32 - gap;
    // 主面板如果正好压在下面这块区域上，就把歌词让到面板下沿之下（放得下才让）
    if let Some(main) = app.get_webview_window("main") {
        if let (Ok(pos), Ok(size)) = (main.outer_position(), main.outer_size()) {
            let main_bottom = pos.y + size.height as i32;
            if main_bottom + 8 > y && main_bottom + 8 + wsize.height as i32 <= area_bottom {
                y = main_bottom + 8;
            }
        }
    }
    let _ = w.set_position(PhysicalPosition::new(x.max(0), y.max(0)));
}

fn toggle_overlay(app: &AppHandle, open: Option<bool>) -> R<Option<bool>> {
    let existing = app.get_webview_window(OVERLAY_LABEL);
    let want = open.unwrap_or(existing.is_none());
    if !want {
        hide_unlock_fab(app);
        if let Some(w) = existing {
            let _ = w.close();
        }
        return Ok(Some(false));
    }
    if existing.is_some() {
        return Ok(Some(true));
    }
    let w = WebviewWindowBuilder::new(app, OVERLAY_LABEL, WebviewUrl::App("overlay.html".into()))
        .title("MusicBox 桌面歌词")
        .inner_size(860.0, 120.0)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        // macOS：非激活浮层默认会吞掉第一次点击，这里让它直接接收
        .accept_first_mouse(true)
        .visible(true)
        .build()
        .map_err(|e| format!("创建歌词窗口失败：{e}"))?;
    // 用户拖过就回到拖到的位置，没拖过就贴屏幕底部居中
    match load_pos(app) {
        Some((x, y)) => {
            let _ = w.set_position(tauri::LogicalPosition::new(x, y));
        }
        None => place_bottom_center(app, &w),
    }
    Ok(Some(true))
}

// ---------- 桌面歌词位置记忆 ----------

fn pos_file(app: &AppHandle) -> std::path::PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("musicbox"))
        .join("overlay_pos.json")
}

fn load_pos(app: &AppHandle) -> Option<(f64, f64)> {
    let raw = std::fs::read_to_string(pos_file(app)).ok()?;
    let v: serde_json::Value = serde_json::from_str(&raw).ok()?;
    Some((v.get("x")?.as_f64()?, v.get("y")?.as_f64()?))
}

fn save_pos(app: &AppHandle, x: f64, y: f64) {
    let p = pos_file(app);
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).ok();
    }
    std::fs::write(p, format!("{{\"x\":{x:.1},\"y\":{y:.1}}}")).ok();
}

fn overlay_window(window: &WebviewWindow) -> R<()> {
    if window.label() == OVERLAY_LABEL {
        Ok(())
    } else {
        Err("不是桌面歌词窗口".into())
    }
}

/// 原生窗口拖动（macOS 走系统 performWindowDrag，最跟手）
#[tauri::command]
fn overlay_drag(window: WebviewWindow) -> R<()> {
    overlay_window(&window)?;
    window.start_dragging().map_err(|e| e.to_string())
}

/// 当前浮层位置（逻辑坐标，和 CSS 像素同一套单位）
#[tauri::command]
fn overlay_pos(window: WebviewWindow) -> R<(f64, f64)> {
    overlay_window(&window)?;
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let p = window.outer_position().map_err(|e| e.to_string())?;
    Ok((p.x as f64 / scale, p.y as f64 / scale))
}

/// 拖动时前端按增量算好绝对逻辑坐标，这里只负责落位
#[tauri::command]
fn overlay_move(window: WebviewWindow, x: f64, y: f64) -> R<()> {
    overlay_window(&window)?;
    window
        .set_position(tauri::LogicalPosition::new(x, y))
        .map_err(|e| e.to_string())
}

/// 复位到屏幕底部居中，并清掉记忆
#[tauri::command]
fn overlay_reset_pos(app: AppHandle, window: WebviewWindow) -> R<()> {
    overlay_window(&window)?;
    place_bottom_center(&app, &window);
    std::fs::remove_file(pos_file(&app)).ok();
    Ok(())
}

#[tauri::command]
fn overlay_toggle(app: AppHandle, open: Option<bool>) -> R<Option<bool>> {
    toggle_overlay(&app, open)
}

#[tauri::command]
fn overlay_send(app: AppHandle, payload: serde_json::Value) -> R<()> {
    let _ = app.emit_to(OVERLAY_LABEL, "overlay", payload);
    Ok(())
}

#[tauri::command]
fn overlay_lock(app: AppHandle, locked: bool, passthrough: Option<bool>) -> R<bool> {
    use std::sync::atomic::Ordering;
    let Some(w) = app.get_webview_window(OVERLAY_LABEL) else {
        return Ok(false);
    };
    // 锁定就是真穿透：歌词窗把鼠标事件全放给底下的窗口，光标也跟着透传。
    // 解锁入口不靠这扇窗 —— 由独立的 unlock 小窗浮在右上角接管点击。
    let _ = passthrough; // 参数保留只为兼容旧调用方，现在是锁定即穿透
    w.set_ignore_cursor_events(locked)
        .map_err(|e| format!("当前平台不支持点击穿透：{e}"))?;
    app.state::<App>()
        .overlay_locked
        .store(locked, Ordering::Relaxed);
    if locked {
        // 解锁小窗起不来就退回不穿透：宁可牺牲穿透，也不能让用户彻底解不了锁
        if !show_unlock_fab(&app) {
            let _ = w.set_ignore_cursor_events(false);
            app.state::<App>().overlay_locked.store(false, Ordering::Relaxed);
            return Ok(false);
        }
    } else {
        hide_unlock_fab(&app);
    }
    Ok(true)
}

/// 锁定态的「解锁」小窗：贴歌词窗右上角，歌词窗做真穿透后它是唯一能接点击的地方。
/// 返回 false 表示窗口没起来，调用方要退回不穿透。
fn show_unlock_fab(app: &AppHandle) -> bool {
    let Some(lyric) = app.get_webview_window(OVERLAY_LABEL) else {
        return false;
    };
    let win = match app.get_webview_window(UNLOCK_LABEL) {
        Some(w) => w,
        None => {
            let built = WebviewWindowBuilder::new(
                app,
                UNLOCK_LABEL,
                WebviewUrl::App("unlock.html".into()),
            )
            .title("解锁桌面歌词")
            .inner_size(26.0, 26.0)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .focused(false)
            .accept_first_mouse(true)
            .visible(false)
            .build();
            match built {
                Ok(w) => w,
                Err(e) => {
                    eprintln!("创建解锁按钮窗口失败：{e}");
                    return false;
                }
            }
        }
    };
    // 位置用物理坐标算，跟歌词窗右上角那排控件对齐：
    // 按钮 24×24 + 1px 内边距 → 外边距右 35pt、上 5pt（tools 是 right:10px / top:6px）
    let sf = lyric.scale_factor().unwrap_or(1.0);
    if let (Ok(pos), Ok(size)) = (lyric.outer_position(), lyric.outer_size()) {
        let x = pos.x + size.width as i32 - (35.0 * sf) as i32;
        let y = pos.y + (5.0 * sf) as i32;
        let _ = win.set_position(PhysicalPosition::new(x, y));
    }
    let _ = win.set_always_on_top(true);
    win.show().is_ok()
}

fn hide_unlock_fab(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(UNLOCK_LABEL) {
        let _ = w.hide();
    }
}

/// 解锁小窗被点：恢复歌词窗的鼠标交互，再把自己收起来
#[tauri::command]
fn overlay_unlock_click(app: AppHandle) -> R<()> {
    use std::sync::atomic::Ordering;
    if let Some(w) = app.get_webview_window(OVERLAY_LABEL) {
        w.set_ignore_cursor_events(false)
            .map_err(|e| format!("恢复鼠标交互失败：{e}"))?;
        let _ = app.emit_to(
            OVERLAY_LABEL,
            "overlay-lock",
            serde_json::json!({ "locked": false }),
        );
    }
    app.state::<App>()
        .overlay_locked
        .store(false, Ordering::Relaxed);
    let _ = app.emit_to(
        "main",
        "tray",
        serde_json::json!({ "action": "lock-changed", "locked": false }),
    );
    hide_unlock_fab(&app);
    Ok(())
}

/// 桌面歌词上的播放控件/收藏/配色：统一转成事件发给主窗去执行
#[tauri::command]
fn overlay_control(app: AppHandle, action: String, value: Option<serde_json::Value>) -> R<()> {
    let _ = app.emit_to(
        "main",
        "overlay-control",
        serde_json::json!({ "action": action, "value": value }),
    );
    Ok(())
}

#[tauri::command]
fn overlay_closed(app: AppHandle) -> R<()> {
    let _ = app.emit_to("main", "overlay-closed", ());
    Ok(())
}

#[tauri::command]
fn overlay_available() -> bool {
    true
}

/// 用系统默认浏览器打开外链（账号菜单里的「我的主页 / 我的消息 / VIP会员」等）
#[tauri::command]
fn open_url(url: String) -> R<()> {
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("只支持 http(s) 链接".into());
    }
    #[cfg(target_os = "macos")]
    let spawned = std::process::Command::new("open").arg(&url).spawn();
    #[cfg(target_os = "windows")]
    let spawned = std::process::Command::new("cmd")
        .args(["/C", "start", "", &url])
        .spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let spawned = std::process::Command::new("xdg-open").arg(&url).spawn();
    spawned.map_err(|e| e.to_string())?;
    Ok(())
}

/// 有没有可用的音频输出设备。
/// 无头虚拟机、容器、精简 Linux 上常常连 /dev/snd 都没有；这类环境里 GStreamer 原生
/// 播放能靠虚拟 sink 走下去（声卡探测失败也不会卡），但 WebAudio 的 AudioContext 会直接
/// 报 "Failed to start the audio device"，接进图里会把播放时钟一起拖停。
/// 前端拿到 false 就彻底不碰 WebAudio。
#[tauri::command]
fn audio_output_available() -> bool {
    #[cfg(target_os = "linux")]
    {
        std::path::Path::new("/dev/snd").exists()
    }
    #[cfg(not(target_os = "linux"))]
    {
        true
    }
}

/// 前端每秒一次的存活心跳，只用来更新上面的时间戳
#[tauri::command]
fn heartbeat() {
    LAST_BEAT.store(now_secs(), Ordering::Relaxed);
}

/// 平台能力告知。前端不该靠 navigator.userAgent 猜自己在哪个系统上 ——
/// WebKitGTK 的 UA 在不同发行版/版本里写法不一，猜错就会走错分支
/// （比如 Linux 上仍然去开 AudioContext）。这里由 Rust 直接给结论。
#[tauri::command]
fn platform_info() -> serde_json::Value {
    let os = std::env::consts::OS;
    serde_json::json!({
        "os": os,
        // 实时音谱依赖 WebAudio 接管媒体元素，在 WebKitGTK + GStreamer 上会让播放卡顿、
        // 歌词越走越前；Linux 版直接不提供。
        "spectrum": os != "linux",
        // 直连流播：把 https 地址直接交给 GStreamer，边下边放。blob 模式在 Linux 上要等
        // 整首下完才出声，播放期间还得靠 IPC 喂数据，喂不上就 underrun。
        "directSource": os == "linux",
        "audioOutput": audio_output_available(),
    })
}

#[tauri::command]
fn log_line(app: AppHandle, msg: String) {
    println!("[web] {msg}");
    // 同时落盘。从桌面图标启动时进程的 stdout 是丢的，一旦出问题（比如窗口白板）
    // 用户除了「白了」之外给不出任何线索 —— 有这份日志才能定位到具体哪一步。
    if let Ok(dir) = app.path().app_log_dir() {
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("web.log");
        let too_big = std::fs::metadata(&path)
            .map(|m| m.len() > 2 * 1024 * 1024)
            .unwrap_or(false);
        if too_big {
            let _ = std::fs::rename(&path, dir.join("web.old.log"));
        }
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
        {
            use std::io::Write as _;
            let _ = writeln!(f, "{msg}");
        }
    }
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            // WebKitGTK 的媒体播放走 GStreamer，DMABuf 分配器在不少 Linux 环境
            // （无 GPU、虚拟机、远程桌面、部分 Mesa 驱动）上会卡住整条 pipeline：
            // 表现就是「点了播放，窗口没反应，过很久才出声或者干脆死掉」。
            // 这些开关必须赶在 webview 起来之前设进进程环境，晚了不生效。
            #[cfg(target_os = "linux")]
            {
                // 关掉 DMABuf 直通，退回普通内存拷贝路径
                std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
                // DMA-BUF 相关的第二个开关（老版本 WebKitGTK 只认这个）
                std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
                // 不要动 GST_AUDIO_SINK：没有 /dev/snd 的环境里 autoaudiosink 依然能
                // 通过 PipeWire / PulseAudio 的虚拟 sink 正常工作（实测 GstPulseSinkClock），
                // 强指 fakesink 反而会把蓝牙耳机、网络音频这类输出一起掐掉。
            }

            // 渲染进程看门狗：心跳停了就重新导航一次，把白板救回来
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || loop {
                    std::thread::sleep(std::time::Duration::from_secs(10));
                    let last = LAST_BEAT.load(Ordering::Relaxed);
                    if last == 0 {
                        continue; // 页面还没起来
                    }
                    let now = now_secs();
                    // 45s 阈值给足余量：冷启动、大量封面解码、切歌高峰都不至于误判
                    if now.saturating_sub(last) < 45 {
                        continue;
                    }
                    let n = WEB_RESTARTS.fetch_add(1, Ordering::Relaxed);
                    if n >= 2 {
                        continue; // 已经救过两次，再循环没意义
                    }
                    println!("[web] 渲染进程已 {} 秒无心跳，尝试重新加载", now.saturating_sub(last));
                    LAST_BEAT.store(now, Ordering::Relaxed);
                    if let Some(w) = handle.get_webview_window("main") {
                        // 用 reload() 而不是 navigate()：WebProcess 已经死掉时，
                        // navigate 只是改地址，拨不动一个没有进程的 webview；
                        // reload 会走 WebKit 自己的恢复路径，重新拉起一个进程。
                        match w.reload() {
                            Ok(_) => println!("[web] 已请求重新加载页面"),
                            Err(e) => println!("[web] 重新加载失败: {e}"),
                        }
                    }
                });
            }

            let dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("musicbox"));
            std::fs::create_dir_all(&dir).ok();
            let store = Store::new(dir.join("cookies.json"));
            app.manage(App {
                ne: Arc::new(Ne::new(store)),
                overlay_locked: std::sync::atomic::AtomicBool::new(false),
            });

            let handle = app.handle().clone();
            if let Err(e) = setup_tray(&handle) {
                eprintln!("托盘初始化失败（Linux 需 libayatana-appindicator3）：{e}");
            }

            // 歌词位置落盘：拖动时每帧写文件太重，这里定期比对窗口真实位置再写回磁盘
            let hp = handle.clone();
            std::thread::spawn(move || {
                let mut last: Option<(i64, i64)> = None;
                loop {
                    std::thread::sleep(std::time::Duration::from_millis(1200));
                    let Some(w) = hp.get_webview_window(OVERLAY_LABEL) else {
                        last = None;
                        continue;
                    };
                    let Ok(p) = w.outer_position() else { continue };
                    let scale = w.scale_factor().unwrap_or(1.0);
                    let cur = (
                        (p.x as f64 / scale).round() as i64,
                        (p.y as f64 / scale).round() as i64,
                    );
                    if last != Some(cur) {
                        save_pos(&hp, cur.0 as f64, cur.1 as f64);
                        last = Some(cur);
                    }
                }
            });

            // 自测：MUSICBOX_OVERLAY_SELFTEST=1 时自动弹出歌词浮层并推一条假数据
            if std::env::var("MUSICBOX_OVERLAY_SELFTEST").is_ok() {
                let h = handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(1200));
                    match toggle_overlay(&h, Some(true)) {
                        Ok(v) => println!("[selftest] overlay opened -> {v:?}"),
                        Err(e) => println!("[selftest] overlay failed: {e}"),
                    }
                    // 窗口创建到 webview 完成加载有延迟，事件发早了会丢
                    std::thread::sleep(std::time::Duration::from_millis(2500));
                    // 复刻主窗的真实推送：时间跟真实时钟走，每帧按「当前句 - 1」起头切 3 行，
                    // 这样才测得出「数组整体前移导致提前换行」这个 bug。
                    let tab: Vec<serde_json::Value> = vec![
                        serde_json::json!({
                            "text": "一个人",
                            "words": [
                                { "t": 6.0, "d": 0.8, "text": "一个" },
                                { "t": 6.8, "d": 1.2, "text": "人" }
                            ],
                            "start": 6.0,
                            "dur": 2.0
                        }),
                        serde_json::json!({
                            "text": "遇到个凡人",
                            "words": [
                                { "t": 8.5, "d": 1.0, "text": "遇到" },
                                { "t": 9.5, "d": 1.5, "text": "个凡人" }
                            ],
                            "start": 8.5,
                            "dur": 2.5
                        }),
                        serde_json::json!({ "text": "第三句验证上移", "start": 11.0, "dur": 2.0 }),
                        serde_json::json!({ "text": "第四句", "start": 13.5, "dur": 2.0 }),
                    ];
                    let t0 = std::time::Instant::now();
                    for _ in 0..160 {
                        let t = t0.elapsed().as_secs_f64();
                        let mut cur = 0usize;
                        for (k, l) in tab.iter().enumerate() {
                            if t >= l["start"].as_f64().unwrap_or(0.0) - 0.02 {
                                cur = k;
                            }
                        }
                        // 复刻主窗：两句一组（0-1、2-3），组内上行先唱、下行再唱
                        let group = (cur / 2) * 2;
                        let lines: Vec<serde_json::Value> =
                            tab.iter().skip(group).take(2).cloned().collect();
                        let _ = h.emit_to(
                            OVERLAY_LABEL,
                            "overlay",
                            serde_json::json!({
                                "type": "lines",
                                "lines": lines,
                                "time": t,
                                "playing": false,
                                "size": 30,
                                "accent": { "from": "#ff2d55", "to": "#ff8a3d" }
                            }),
                        );
                        std::thread::sleep(std::time::Duration::from_millis(120));
                    }
                    std::thread::sleep(std::time::Duration::from_millis(1500));
                    let wins: Vec<String> = h.webview_windows().keys().cloned().collect();
                    println!("[selftest] windows = {wins:?}");
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ne_account,
            ne_logout,
            open_url,
            ne_search,
            ne_search_raw,
            ne_hot_albums,
            ne_album,
            ne_artist,
            download_lyric,
            ne_song_url,
            audio_prepare,
            audio_chunk,
            ne_lyric,
            ne_playlist,
            ne_peek,
            ne_playlists,
            ne_liked_playlist,
            ne_song_detail,
            ne_hot_search,
            ne_banners,
            ne_daily_recommend,
            ne_daily_songs,
            ne_charts,
            ne_playlist_catalogue,
            ne_recommend_playlists,
            ne_comments,
            ne_like_comment,
            ne_like_song,
            ne_subscribe,
            ne_create_playlist,
            ne_delete_playlist,
            ne_add_tracks,
            qr_start,
            qr_poll,
            cookie_login,
            app_info,
            update_check,
            update_download,
            reveal_path,
            win_control,
            open_external,
            overlay_toggle,
            overlay_send,
            overlay_lock,
            overlay_unlock_click,
            overlay_drag,
            overlay_pos,
            overlay_move,
            overlay_reset_pos,
            overlay_control,
            overlay_closed,
            overlay_available,
            log_line,
            audio_output_available,
            platform_info,
            heartbeat,
        ])
        .run(tauri::generate_context!())
        .expect("error while running MusicBox");
}
