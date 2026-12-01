//! 网易云接口层（对应原 MusicBox 的 API.swift / NetEaseAuth.swift）
//! 全部走明文接口，cookie 自管并落盘，跨平台无原生依赖。

use reqwest::cookie::CookieStore as CookieStoreTrait;
use reqwest::header::HeaderValue;
use reqwest::{Client, Method, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

pub const BASE: &str = "https://music.163.com";
const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Cookie {
    pub name: String,
    pub value: String,
    pub domain: String,
}

/// 自管 cookie 仓：reqwest 的 Set-Cookie 会进来，按域名匹配出请求头，落盘到 cookies.json
#[derive(Clone)]
pub struct Store {
    path: PathBuf,
    inner: Arc<RwLock<Vec<Cookie>>>,
}

impl Store {
    pub fn new(path: PathBuf) -> Self {
        let list = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<Cookie>>(&s).ok())
            .unwrap_or_default();
        Self {
            path,
            inner: Arc::new(RwLock::new(list)),
        }
    }

    fn persist(&self) {
        if let Ok(list) = self.inner.read() {
            if let Ok(s) = serde_json::to_string_pretty(&*list) {
                let _ = std::fs::write(&self.path, s);
            }
        }
    }

    pub fn upsert(&self, cookies: Vec<Cookie>) {
        if let Ok(mut list) = self.inner.write() {
            for c in cookies {
                list.retain(|x| !(x.name == c.name && x.domain == c.domain));
                list.push(c);
            }
        }
        self.persist();
    }

    pub fn clear(&self) {
        if let Ok(mut list) = self.inner.write() {
            list.clear();
        }
        self.persist();
    }

    pub fn all(&self) -> Vec<Cookie> {
        self.inner.read().map(|l| l.clone()).unwrap_or_default()
    }

    fn cookies_for(&self, host: &str) -> Vec<Cookie> {
        self.inner
            .read()
            .map(|l| {
                l.iter()
                    .filter(|c| domain_matches(&c.domain, host) && !c.value.is_empty())
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }

    /// 手动粘贴 cookie 字符串："MUSIC_U=xxx; __csrf=yyy"
    pub fn parse_raw(&self, raw: &str) -> usize {
        let mut out = Vec::new();
        for part in raw.split(';') {
            let part = part.trim();
            if part.is_empty() {
                continue;
            }
            let mut it = part.splitn(2, '=');
            let name = it.next().unwrap_or("").trim().to_string();
            let value = it.next().unwrap_or("").trim().to_string();
            if name.is_empty() || value.is_empty() {
                continue;
            }
            out.push(Cookie {
                name,
                value,
                domain: "music.163.com".into(),
            });
        }
        let n = out.len();
        self.upsert(out);
        n
    }
}

fn domain_matches(cookie_domain: &str, host: &str) -> bool {
    let d = cookie_domain.trim_start_matches('.');
    host == d || host.ends_with(&format!(".{d}"))
}

/// 接口级错误：网易云很多接口出错时 HTTP 仍是 200，只在 body 里给 code/msg。
/// 这类响应如果被当成「0 条结果」，用户看到的就是「没有找到，换个关键词试试」。
fn api_error(v: &Value) -> Option<String> {
    let code = v.get("code").and_then(|c| c.as_i64()).unwrap_or(200);
    if code == 0 || code == 200 {
        return None;
    }
    let msg = v
        .get("msg")
        .or_else(|| v.get("message"))
        .and_then(|m| m.as_str())
        .unwrap_or("接口返回异常");
    Some(format!("{msg}（{code}）"))
}

impl CookieStoreTrait for Store {
    fn set_cookies(&self, cookie_headers: &mut dyn Iterator<Item = &HeaderValue>, url: &Url) {
        let host = url.host_str().unwrap_or("").to_string();
        let mut new_cookies = Vec::new();
        for hv in cookie_headers {
            let raw = match hv.to_str() {
                Ok(s) => s,
                Err(_) => continue,
            };
            let mut segs = raw.split(';');
            let first = match segs.next() {
                Some(f) => f,
                None => continue,
            };
            let mut kv = first.splitn(2, '=');
            let name = kv.next().unwrap_or("").trim().to_string();
            let value = kv.next().unwrap_or("").trim().to_string();
            if name.is_empty() {
                continue;
            }
            let mut domain = host.clone();
            for seg in segs {
                let seg = seg.trim();
                if let Some(d) = seg
                    .strip_prefix("Domain=")
                    .or_else(|| seg.strip_prefix("domain="))
                {
                    domain = d.trim().trim_start_matches('.').to_string();
                }
            }
            new_cookies.push(Cookie {
                name,
                value,
                domain,
            });
        }
        if !new_cookies.is_empty() {
            self.upsert(new_cookies);
        }
    }

    fn cookies(&self, url: &Url) -> Option<HeaderValue> {
        let host = url.host_str().unwrap_or("");
        let list = self.cookies_for(host);
        if list.is_empty() {
            return None;
        }
        let joined = list
            .iter()
            .map(|c| format!("{}={}", c.name, c.value))
            .collect::<Vec<_>>()
            .join("; ");
        HeaderValue::from_str(&joined).ok()
    }
}

pub struct Ne {
    pub http: Client,
    /// 不带 cookie 的同一套请求参数，用于风控（405 操作频繁）时回退
    pub anon: Client,
    /// 音频下载专用：只限制建连，不设总时限（见 fetch_audio_to）
    pub media: Client,
    pub store: Store,
}

impl Ne {
    pub fn new(store: Store) -> Self {
        let http = Client::builder()
            .cookie_provider(Arc::new(store.clone()))
            .user_agent(UA)
            .redirect(reqwest::redirect::Policy::limited(8))
            .timeout(std::time::Duration::from_secs(20))
            .build()
            .expect("build http client");
        // 匿名客户端（不带 cookie）：登录态的搜索接口常被风控成 405「操作频繁」，
        // 而搜索本身不需要登录，退回匿名请求能直接拿到结果
        let anon = Client::builder()
            .user_agent(UA)
            .redirect(reqwest::redirect::Policy::limited(8))
            .timeout(std::time::Duration::from_secs(20))
            .build()
            .expect("build anon http client");
        // 音频下载单独一个客户端：reqwest 的 timeout 是「从建连到读完整个 body」的总时限，
        // 20 秒对一首 10MB 的歌等于要求 500KB/s —— 稍慢一点就被判失败，接着退回直链流播，
        // 那才是「一卡一卡、还会跳段」的真正来源。这里只卡建连，读数据靠逐块空闲超时。
        let media = Client::builder()
            .user_agent(UA)
            .redirect(reqwest::redirect::Policy::limited(8))
            .connect_timeout(std::time::Duration::from_secs(20))
            .build()
            .expect("build media http client");
        Self { http, anon, media, store }
    }

    async fn req(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, String)],
        form: Option<Vec<(String, String)>>,
    ) -> Result<Value, String> {
        self.req_with(&self.http, method, path, query, form).await
    }

    async fn req_with(
        &self,
        client: &Client,
        method: Method,
        path: &str,
        query: &[(&str, String)],
        form: Option<Vec<(String, String)>>,
    ) -> Result<Value, String> {
        let url = if path.starts_with("http") {
            path.to_string()
        } else {
            format!("{BASE}{path}")
        };
        let mut rb = client
            .request(method, &url)
            .header("Referer", BASE)
            .header("Origin", BASE)
            .header(
                "Accept-Language",
                "zh-CN,zh;q=0.9",
            )
            .query(query);
        if let Some(f) = form {
            rb = rb.form(&f);
        }
        let resp = rb.send().await.map_err(|e| e.to_string())?;
        let status = resp.status();
        let text = resp.text().await.map_err(|e| e.to_string())?;
        if text.is_empty() {
            return Ok(json!({ "code": status.as_u16() }));
        }
        serde_json::from_str(&text).map_err(|_| format!("HTTP {} 非 JSON：{}", status, &text[..text.len().min(200)]))
    }

    async fn get(&self, path: &str, query: &[(&str, String)]) -> Result<Value, String> {
        self.req(Method::GET, path, query, None).await
    }

    async fn post(
        &self,
        path: &str,
        query: &[(&str, String)],
        form: Vec<(String, String)>,
    ) -> Result<Value, String> {
        self.req(Method::POST, path, query, Some(form)).await
    }

    pub async fn csrf(&self) -> String {
        self.store
            .all()
            .into_iter()
            .find(|c| c.name == "__csrf")
            .map(|c| c.value)
            .unwrap_or_default()
    }

    pub async fn account(&self) -> Result<Option<Value>, String> {
        let v = self.get("/api/nuser/account/get", &[]).await?;
        Ok(v.get("profile")
            .filter(|p| !p.is_null())
            .map(|p| {
                json!({
                    "userId": p.get("userId").cloned().unwrap_or(Value::Null),
                    "nickname": p.get("nickname").cloned().unwrap_or(Value::Null),
                    "avatarUrl": p
                        .get("avatarUrl")
                        .and_then(|a| a.as_str())
                        .map(normalize_cover)
                        .map(Value::String)
                        .unwrap_or(Value::Null),
                    "vipType": v.get("account").and_then(|a| a.get("vipType")).cloned().unwrap_or(json!(0)),
                })
            }))
    }

    pub async fn logout(&self) -> Result<Value, String> {
        let csrf = self.csrf().await;
        let r = self
            .post("/api/logout", &[], vec![("csrf_token".into(), csrf)])
            .await?;
        self.store.clear();
        Ok(r)
    }

    /// 搜索接口统一入口：登录态被风控成 405「操作频繁」时自动退回匿名请求。
    /// 搜索不需要登录态，与其让用户看到「没有找到」，不如换个身份再问一次。
    async fn search_api(
        &self,
        keyword: &str,
        kind: u32,
        limit: u32,
        offset: u32,
    ) -> Result<Value, String> {
        let q = [
            ("s", keyword.to_string()),
            ("type", kind.to_string()),
            ("limit", limit.to_string()),
            ("offset", offset.to_string()),
        ];
        let v = self.get("/api/search/get", &q).await?;
        if api_error(&v).is_none() && v.get("result").is_some() {
            return Ok(v);
        }
        let anon = self
            .req_with(&self.anon, Method::GET, "/api/search/get", &q, None)
            .await?;
        if api_error(&anon).is_none() {
            return Ok(anon);
        }
        // 两次都失败：把接口原话抛上去（如「操作频繁，请稍候再试」），
        // 别让前端把它当成「0 条结果」
        Err(api_error(&v)
            .or_else(|| api_error(&anon))
            .unwrap_or_else(|| "搜索失败".into()))
    }

    /// 搜索原始结果：歌单(type=1000) / 歌词(type=1006) 用，单曲仍走 search() 做封面补齐。
    /// 专辑(type=10) 在这里顺手过一遍 album_card：原始结果里是 `picUrl`（http）、
    /// 歌手是嵌套对象，前端只认 `cover` / `artist` / `artistId`，不归一化就没封面。
    pub async fn search_raw(
        &self,
        keyword: &str,
        kind: u32,
        limit: u32,
        offset: u32,
    ) -> Result<Value, String> {
        let mut v = self.search_api(keyword, kind, limit, offset).await?;
        if kind == 10 {
            let cards: Vec<Value> = v
                .pointer("/result/albums")
                .and_then(|a| a.as_array())
                .map(|a| a.iter().map(album_card).collect())
                .unwrap_or_default();
            if let Some(slot) = v.pointer_mut("/result/albums") {
                *slot = json!(cards);
            }
        }
        Ok(v)
    }

    pub async fn search(&self, keyword: &str, limit: u32, offset: u32) -> Result<Vec<Value>, String> {
        let v = self.search_api(keyword, 1, limit, offset).await?;
        let songs = v
            .pointer("/result/songs")
            .and_then(|s| s.as_array())
            .cloned()
            .unwrap_or_default();
        let mut list: Vec<Value> = songs.iter().map(song_of).collect();

        // 搜索接口的 album 不含 picUrl（只有 picId），缺封面的用 song/detail 一次补齐
        let missing: Vec<u64> = list
            .iter()
            .filter(|t| t.get("cover").and_then(|c| c.as_str()).unwrap_or("").is_empty())
            .filter_map(|t| t.get("id").and_then(|i| i.as_u64()))
            .collect();
        if !missing.is_empty() {
            if let Ok(details) = self.song_detail(&missing).await {
                let map: std::collections::HashMap<u64, String> = details
                    .iter()
                    .filter_map(|d| {
                        let id = d.get("id")?.as_u64()?;
                        let c = d.get("cover")?.as_str()?.to_string();
                        if c.is_empty() { None } else { Some((id, c)) }
                    })
                    .collect();
                for t in list.iter_mut() {
                    let empty = t.get("cover").and_then(|c| c.as_str()).unwrap_or("").is_empty();
                    if empty {
                        if let Some(id) = t.get("id").and_then(|i| i.as_u64()) {
                            if let Some(c) = map.get(&id) {
                                t["cover"] = Value::String(c.clone());
                            }
                        }
                    }
                }
            }
        }
        Ok(list)
    }

    pub async fn song_detail(&self, ids: &[u64]) -> Result<Vec<Value>, String> {
        if ids.is_empty() {
            return Ok(vec![]);
        }
        let arr = serde_json::to_string(ids).unwrap_or_default();
        let v = self.get("/api/song/detail", &[("ids", arr)]).await?;
        Ok(v.get("songs")
            .and_then(|s| s.as_array())
            .map(|a| a.iter().map(song_of).collect())
            .unwrap_or_default())
    }

    pub async fn song_url(&self, id: u64, br: u32) -> Result<Option<Value>, String> {
        let v = self
            .get(
                "/api/song/enhance/player/url",
                &[("ids", format!("[{id}]")), ("br", br.to_string())],
            )
            .await?;
        let d = v.pointer("/data/0").cloned().unwrap_or(Value::Null);
        let url = d.get("url").and_then(|u| u.as_str()).map(to_https);
        if d.is_null() || url.as_deref().unwrap_or("").is_empty() {
            return Ok(None);
        }
        Ok(Some(json!({
            "url": url.unwrap_or_default(),
            "br": d.get("br").cloned().unwrap_or(json!(0)),
            "size": d.get("size").cloned().unwrap_or(json!(0)),
            "type": d.get("type").cloned().unwrap_or(Value::Null),
            "fee": d.get("fee").cloned().unwrap_or(json!(0)),
        })))
    }

    /// 把整首音频拉下来（服务端请求，没有浏览器的跨域限制）。
    /// 前端拿到字节后转成 blob URL 再播放：同源媒体才能接 WebAudio 取真实频谱。
    ///
    /// 流式落盘 + 整体超时：老版本 `resp.bytes()` 是「先攒完再一次性拿到」，
    /// 一首 10MB 的歌要等全部下载完才有第一块数据，前端那几秒完全是白等；
    /// 而且 reqwest 的 `timeout` 只管单次读写，源站一点点往外挤字节时能一直挂着不返回。
    /// 现在边收边写，再套一层总时长上限，卡住就干净地失败（前端会回退直连播放）。
    /// 把整首音频拉到本地缓存。
    ///
    /// 这里的取舍很关键：以前是「整首 90 秒总时限 + 请求 60 秒」，网速只要低于约
    /// 170KB/s 就必然超时。超时后前端会退回直链流播 —— 直接从网易 CDN 边下边放，
    /// 一旦缓冲断档，听感就是一卡一卡、位置还会往前跳。改成「建连超时 + 逐块空闲超时
    /// + 失败重试一次」，慢速网络下也大概率能把整首拿全，播放端始终是本地 blob，稳。
    pub async fn fetch_audio_to(&self, url: &str, dest: &std::path::Path) -> Result<u64, String> {
        let mut last = String::new();
        for attempt in 1..=2u32 {
            match self.fetch_audio_once(url, dest).await {
                Ok(n) => return Ok(n),
                Err(e) => {
                    last = e;
                    // 半截文件留着会让下次误判成「已有缓存」，先清掉
                    let _ = std::fs::remove_file(dest.with_extension("part"));
                    if attempt == 1 {
                        tokio::time::sleep(std::time::Duration::from_millis(600)).await;
                    }
                }
            }
        }
        Err(last)
    }

    async fn fetch_audio_once(&self, url: &str, dest: &std::path::Path) -> Result<u64, String> {
        use std::io::Write;
        let resp = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            self.media
                .get(url)
                .header("Referer", "https://music.163.com/")
                .send(),
        )
        .await
        .map_err(|_| "音源连接超时".to_string())?
        .map_err(|e| format!("下载音频失败: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("音源返回 HTTP {}", resp.status().as_u16()));
        }
        // 先写临时文件，收完整了再改名，避免半截文件被当成有效缓存
        let tmp = dest.with_extension("part");
        let mut f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        let mut resp = resp;
        let mut total: u64 = 0;
        loop {
            let chunk = tokio::time::timeout(std::time::Duration::from_secs(30), resp.chunk())
                .await
                .map_err(|_| "读取音频超时（30 秒没有新数据）".to_string())?
                .map_err(|e| format!("读取音频失败: {e}"))?;
            match chunk {
                Some(c) if !c.is_empty() => {
                    f.write_all(&c).map_err(|e| e.to_string())?;
                    total += c.len() as u64;
                }
                _ => break,
            }
        }
        f.flush().map_err(|e| e.to_string())?;
        drop(f);
        if total < 4096 {
            let _ = std::fs::remove_file(&tmp);
            return Err("音源内容异常".into());
        }
        std::fs::rename(&tmp, dest).map_err(|e| e.to_string())?;
        Ok(total)
    }

    pub async fn lyric(&self, id: u64) -> Result<Value, String> {
        let v = self
            .get(
                "/api/song/lyric",
                &[
                    ("id", id.to_string()),
                    ("lv", "-1".into()),
                    ("kv", "-1".into()),
                    ("tv", "-1".into()),
                    ("rv", "-1".into()),
                    ("yv", "-1".into()),
                    ("ytv", "-1".into()),
                    ("yrv", "-1".into()),
                ],
            )
            .await?;
        Ok(json!({
            "lrc": v.pointer("/lrc/lyric").and_then(|x| x.as_str()).unwrap_or(""),
            "yrc": v.pointer("/yrc/lyric").and_then(|x| x.as_str()).unwrap_or(""),
            "tlyric": v.pointer("/tlyric/lyric").and_then(|x| x.as_str()).unwrap_or(""),
        }))
    }

    pub async fn user_playlists(&self, uid: u64) -> Result<Vec<Value>, String> {
        let v = self
            .get(
                "/api/user/playlist",
                &[
                    ("uid", uid.to_string()),
                    ("limit", "1000".into()),
                    ("offset", "0".into()),
                ],
            )
            .await?;
        let list = v
            .get("playlist")
            .and_then(|p| p.as_array())
            .cloned()
            .unwrap_or_default();
        Ok(list
            .iter()
            .map(|p| {
                json!({
                    "id": p.get("id").cloned().unwrap_or(Value::Null),
                    "name": p.get("name").cloned().unwrap_or(Value::Null),
                    "cover": p
                        .get("coverImgUrl")
                        .and_then(|c| c.as_str())
                        .map(normalize_cover)
                        .map(Value::String)
                        .unwrap_or(Value::Null),
                    "count": p.get("trackCount").cloned().unwrap_or(json!(0)),
                    "special": p.get("specialType").and_then(|s| s.as_u64()) == Some(5),
                    "subscribed": p.get("subscribed").cloned().unwrap_or(json!(false)),
                })
            })
            .collect())
    }

    pub async fn liked_playlist(&self, uid: u64) -> Result<Option<u64>, String> {
        let v = self
            .get(
                "/api/user/playlist",
                &[
                    ("uid", uid.to_string()),
                    ("limit", "1000".into()),
                    ("offset", "0".into()),
                ],
            )
            .await?;
        let list = v
            .get("playlist")
            .and_then(|p| p.as_array())
            .cloned()
            .unwrap_or_default();
        Ok(list
            .iter()
            .find(|p| p.get("specialType").and_then(|s| s.as_u64()) == Some(5))
            .and_then(|p| p.get("id"))
            .and_then(|i| i.as_u64()))
    }

    pub async fn playlist_detail(&self, id: u64) -> Result<Value, String> {
        let v = self
            .get(
                "/api/v6/playlist/detail",
                &[("id", id.to_string()), ("n", "1000".into()), ("s", "8".into())],
            )
            .await?;
        let p = match v.get("playlist") {
            Some(p) if !p.is_null() => p,
            _ => return Ok(Value::Null),
        };
        let preview: Vec<Value> = p
            .get("tracks")
            .and_then(|t| t.as_array())
            .map(|a| a.iter().map(song_of).collect())
            .unwrap_or_default();
        // 大歌单的坑：detail 只回前 20 首 tracks，但 trackIds 是完整的。
        // 用 trackIds 批量补歌（每批 100，接口再多会丢歌），按原顺序拼回去。
        let ids: Vec<u64> = p
            .get("trackIds")
            .and_then(|t| t.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.get("id").and_then(|v| v.as_u64()))
                    .collect()
            })
            .unwrap_or_default();
        let tracks: Vec<Value> = if ids.len() > preview.len() {
            let mut by_id = std::collections::HashMap::new();
            for chunk in ids.chunks(100) {
                if let Ok(batch) = self.song_detail(chunk).await {
                    for song in batch {
                        if let Some(song_id) = song.get("id").and_then(|v| v.as_u64()) {
                            by_id.insert(song_id, song);
                        }
                    }
                }
            }
            ids.iter().filter_map(|id| by_id.get(id).cloned()).collect()
        } else {
            preview
        };
        Ok(json!({
            "info": {
                "id": p.get("id").cloned().unwrap_or(Value::Null),
                "name": p.get("name").cloned().unwrap_or(Value::Null),
                "cover": p
                    .get("coverImgUrl")
                    .and_then(|c| c.as_str())
                    .map(normalize_cover)
                    .map(Value::String)
                    .unwrap_or(Value::Null),
                "count": p.get("trackCount").cloned().unwrap_or(json!(0)),
                // 是否已收藏：详情页右上角那个「收藏歌单」按钮的初始状态
                "subscribed": p.get("subscribed").cloned().unwrap_or(json!(false)),
                // 歌单作者 + 歌单类型：自己建的和「我喜欢的音乐」不能收藏/取消，按钮要显示成已收藏且不可点
                "creatorId": p.pointer("/creator/userId").cloned().unwrap_or(Value::Null),
                "specialType": p.get("specialType").cloned().unwrap_or(json!(0)),
            },
            "tracks": tracks,
        }))
    }

    pub async fn create_playlist(&self, name: &str) -> Result<Value, String> {
        let csrf = self.csrf().await;
        self.post(
            "/api/playlist/create",
            &[],
            vec![
                ("name".into(), name.into()),
                ("privacy".into(), "0".into()),
                ("type".into(), "NORMAL".into()),
                ("csrf_token".into(), csrf),
            ],
        )
        .await
    }

    pub async fn delete_playlist(&self, id: u64) -> Result<Value, String> {
        let csrf = self.csrf().await;
        // 删除走的是 /api/playlist/remove（weapi 原名），参数是 ids 的数组字符串，
        // 不是 /api/playlist/delete + id —— 后者会返回 400/风险校验
        self.post(
            "/api/playlist/remove",
            &[],
            vec![
                ("ids".into(), format!("[{}]", id)),
                ("csrf_token".into(), csrf),
            ],
        )
        .await
    }

    pub async fn manipulate_tracks(
        &self,
        pid: u64,
        ids: &[u64],
        add: bool,
    ) -> Result<Value, String> {
        let csrf = self.csrf().await;
        self.post(
            "/api/playlist/manipulate/tracks",
            &[],
            vec![
                ("op".into(), if add { "add".into() } else { "del".into() }),
                ("pid".into(), pid.to_string()),
                ("trackIds".into(), serde_json::to_string(ids).unwrap_or_default()),
                ("imme".into(), "true".into()),
                ("csrf_token".into(), csrf),
            ],
        )
        .await
    }

    pub async fn subscribe_playlist(&self, id: u64, on: bool) -> Result<Value, String> {
        let csrf = self.csrf().await;
        self.post(
            "/api/playlist/subscribe",
            &[],
            vec![
                ("id".into(), id.to_string()),
                ("t".into(), if on { "1".into() } else { "0".into() }),
                ("csrf_token".into(), csrf),
            ],
        )
        .await
    }

    pub async fn like_song(&self, id: u64, like: bool) -> Result<Value, String> {
        let csrf = self.csrf().await;
        self.post(
            "/api/song/like",
            &[],
            vec![
                ("trackId".into(), id.to_string()),
                ("like".into(), like.to_string()),
                ("csrf_token".into(), csrf),
            ],
        )
        .await
    }

    pub async fn comments(&self, song_id: u64, limit: u32, offset: u32) -> Result<Value, String> {
        let v = self
            .get(
                &format!("/api/v1/resource/comments/R_SO_4_{song_id}"),
                &[
                    ("limit", limit.to_string()),
                    ("offset", offset.to_string()),
                ],
            )
            .await?;
        let hot: Vec<Value> = v
            .get("hotComments")
            .and_then(|c| c.as_array())
            .map(|a| a.iter().map(comment_of).collect())
            .unwrap_or_default();
        let latest: Vec<Value> = v
            .get("comments")
            .and_then(|c| c.as_array())
            .map(|a| a.iter().map(comment_of).collect())
            .unwrap_or_default();
        Ok(json!({
            "hot": hot,
            "latest": latest,
            "total": v.get("total").cloned().unwrap_or(json!(0)),
        }))
    }

    pub async fn like_comment(
        &self,
        song_id: u64,
        comment_id: u64,
        like: bool,
    ) -> Result<Value, String> {
        let csrf = self.csrf().await;
        let path = if like {
            "/api/v1/comment/like"
        } else {
            "/api/v1/comment/unlike"
        };
        self.post(
            path,
            &[],
            vec![
                ("threadId".into(), format!("R_SO_4_{song_id}")),
                ("commentId".into(), comment_id.to_string()),
                ("csrf_token".into(), csrf),
            ],
        )
        .await
    }

    /// 热门专辑（网易云「新碟上架」按热度排，按语区分类，支持分页）
    /// area: ALL / ZH（华语）/ EA（欧美）/ KR / JP
    pub async fn hot_albums(&self, area: &str, offset: u32, limit: u32) -> Result<Value, String> {
        let area = match area {
            "ZH" | "EA" | "KR" | "JP" => area,
            _ => "ALL",
        };
        let v = self
            .get(
                "/api/album/new",
                &[
                    ("area".into(), area.to_string()),
                    ("total".into(), "true".into()),
                    ("limit".into(), limit.to_string()),
                    ("offset".into(), offset.to_string()),
                ],
            )
            .await?;
        let total = v.get("total").and_then(|t| t.as_u64()).unwrap_or(0) as u32;
        let list = v
            .get("albums")
            .and_then(|a| a.as_array())
            .cloned()
            .unwrap_or_default();
        let cards: Vec<Value> = list.iter().map(album_card).collect();
        Ok(json!({
            "list": cards,
            "more": offset + limit < total,
            "total": total,
        }))
    }

    /// 专辑详情：/api/v1/album/{id} 是少数还能直出歌曲列表的裸接口，
    /// /api/album/{id} 已被网易要求手机号验证（code -462），不要用。
    pub async fn album(&self, id: u64) -> Result<Value, String> {
        let v = self.get(&format!("/api/v1/album/{id}"), &[]).await?;
        let a = v.get("album").cloned().unwrap_or(json!({}));
        let songs = v
            .get("songs")
            .and_then(|s| s.as_array())
            .cloned()
            .unwrap_or_default();
        let tracks: Vec<Value> = songs.iter().map(song_of).collect();
        let artist = a.get("artist").cloned().unwrap_or(json!({}));
        let info = json!({
            "id": a.get("id").cloned().unwrap_or(json!(id)),
            "name": a.get("name").cloned().unwrap_or(Value::Null),
            "cover": a.get("picUrl").and_then(|p| p.as_str()).map(normalize_cover)
                .map(Value::String).unwrap_or(Value::Null),
            "artist": artist.get("name").cloned().unwrap_or(Value::Null),
            "artistId": artist.get("id").cloned().unwrap_or(Value::Null),
            "publishTime": a.get("publishTime").cloned().unwrap_or(json!(0)),
            "company": a.get("company").cloned().unwrap_or(Value::Null),
            "description": a.get("description").cloned().unwrap_or(Value::Null),
            "count": tracks.len(),
        });
        Ok(json!({ "info": info, "tracks": tracks }))
    }

    /// 歌手详情：艺人信息 + 热门歌曲 + 该歌手的专辑。
    /// /api/artist/{id} 现在只回 hotSongs，不再带 hotAlbums；
    /// 专辑列表改用按歌手名搜 type=10，再按 artist.id 过滤，避免混入同名翻唱。
    pub async fn artist(&self, id: u64) -> Result<Value, String> {
        let v = self.get(&format!("/api/artist/{id}"), &[]).await?;
        let a = v.get("artist").cloned().unwrap_or(json!({}));
        let name = a.get("name").and_then(|n| n.as_str()).unwrap_or("").to_string();
        let songs = v
            .get("hotSongs")
            .and_then(|s| s.as_array())
            .cloned()
            .unwrap_or_default();
        let tracks: Vec<Value> = songs.iter().map(song_of).collect();

        let mut albums: Vec<Value> = Vec::new();
        if !name.is_empty() {
            if let Ok(r) = self
                .get(
                    "/api/search/get",
                    &[
                        ("s".into(), name.clone()),
                        ("type".into(), "10".into()),
                        ("limit".into(), "60".into()),
                        ("offset".into(), "0".into()),
                    ],
                )
                .await
            {
                let hits = r
                    .pointer("/result/albums")
                    .and_then(|x| x.as_array())
                    .cloned()
                    .unwrap_or_default();
                albums = hits
                    .iter()
                    .filter(|x| {
                        let aid = x
                            .get("artist")
                            .and_then(|ar| ar.get("id"))
                            .and_then(|i| i.as_u64());
                        aid.map(|v| v == id).unwrap_or(false)
                    })
                    .map(album_card)
                    .collect();
            }
        }
        let info = json!({
            "id": a.get("id").cloned().unwrap_or(json!(id)),
            "name": a.get("name").cloned().unwrap_or(Value::Null),
            "cover": a.get("picUrl").and_then(|p| p.as_str()).map(normalize_cover)
                .map(Value::String).unwrap_or(Value::Null),
            "desc": a.get("briefDesc").cloned().unwrap_or(Value::Null),
            "albumSize": a.get("albumSize").cloned().unwrap_or(json!(0)),
            "musicSize": a.get("musicSize").cloned().unwrap_or(json!(0)),
        });
        Ok(json!({ "info": info, "tracks": tracks, "albums": albums }))
    }

    /// 首页 banner（PC 端 type=0）：活动 / 歌单 / 专辑推广位。
    /// 正确路径是 /api/banner/get（/api/banner 直接 404），图片字段叫 pic。
    pub async fn banners(&self) -> Result<Vec<Value>, String> {
        let v = self
            .get("/api/banner/get", &[("type", "0".to_string())])
            .await?;
        let list = v
            .get("banners")
            .or_else(|| v.get("data"))
            .and_then(|b| b.as_array())
            .cloned()
            .unwrap_or_default();
        Ok(list
            .iter()
            .filter_map(|b| {
                // 只挡广告位（targetType 3000 / 角标文案「广告」）；
                // 歌单(1000)、专辑(10)、专栏(1005)、新碟首发等都留着
                let target_type = b.get("targetType").and_then(|t| t.as_i64()).unwrap_or(0);
                let title = b.get("typeTitle").and_then(|t| t.as_str()).unwrap_or("");
                if target_type == 3000 || title == "广告" {
                    return None;
                }
                let img = b
                    .get("pic")
                    .or_else(|| b.get("imageUrl"))
                    .and_then(|i| i.as_str())?
                    .trim();
                if img.is_empty() {
                    return None;
                }
                Some(json!({
                    "image": normalize_cover(img),
                    "title": b.get("typeTitle").cloned().unwrap_or(Value::Null),
                    // 角标配色也跟着接口走：red / blue
                    "tone": b.get("titleColor").cloned().unwrap_or(Value::Null),
                    "url": b.get("url").cloned().unwrap_or(Value::Null),
                    "targetType": json!(target_type),
                    "targetId": b.get("targetId").cloned().unwrap_or(json!(0)),
                }))
            })
            .collect())
    }

    /// 每日推荐：登录态先走「每日歌曲推荐」的歌单版（/api/recommend/resource），
    /// 拿不到（未登录 / 风控）再退回公开的个性化歌单，保证这块永远有内容
    pub async fn daily_recommend(&self, limit: u32) -> Result<Vec<Value>, String> {
        let mut out: Vec<Value> = Vec::new();
        if let Ok(v) = self.get("/api/recommend/resource", &[]).await {
            if let Some(list) = v.get("recommend").and_then(|r| r.as_array()) {
                for p in list.iter().take(limit as usize) {
                    out.push(playlist_card(p));
                }
            }
        }
        if out.is_empty() {
            let v = self
                .get(
                    "/api/personalized/playlist",
                    &[("limit", limit.to_string())],
                )
                .await?;
            if let Some(list) = v.get("result").and_then(|r| r.as_array()) {
                for p in list.iter().take(limit as usize) {
                    out.push(playlist_card(p));
                }
            }
        }
        Ok(out)
    }

    /// 卡片悬停预览：歌单 / 专辑的简介 + 前三首曲名。
    /// 只按 n=3 拿前几首，不走 playlist_detail 那套「用 trackIds 补齐全部歌曲」的逻辑
    /// —— 悬停只是为了给个大概印象，把几百首拉回来纯属浪费。
    pub async fn peek(&self, kind: &str, id: u64) -> Result<Value, String> {
        if kind == "album" {
            let v = self.get(&format!("/api/v1/album/{id}"), &[]).await?;
            let a = v.get("album").cloned().unwrap_or(json!({}));
            let names: Vec<Value> = v
                .get("songs")
                .and_then(|s| s.as_array())
                .map(|arr| {
                    arr.iter()
                        .take(3)
                        .map(|s| s.get("name").cloned().unwrap_or(Value::Null))
                        .collect()
                })
                .unwrap_or_default();
            return Ok(json!({
                "name": a.get("name").cloned().unwrap_or(Value::Null),
                "desc": a.get("description").cloned().unwrap_or(Value::Null),
                "count": v.get("songs").and_then(|s| s.as_array()).map(|a| a.len()).unwrap_or(0),
                "tracks": names,
            }));
        }
        let v = self
            .get(
                "/api/v6/playlist/detail",
                &[("id", id.to_string()), ("n", "3".to_string())],
            )
            .await?;
        let p = match v.get("playlist") {
            Some(p) if !p.is_null() => p,
            _ => return Ok(Value::Null),
        };
        let mut desc = p
            .get("description")
            .and_then(|d| d.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        // 没写简介的歌单（排行榜基本都没有）退化成标签，总比留空强
        if desc.is_empty() {
            if let Some(tags) = p.get("tags").and_then(|t| t.as_array()) {
                desc = tags
                    .iter()
                    .filter_map(|t| t.as_str())
                    .filter(|t| !t.is_empty())
                    .collect::<Vec<_>>()
                    .join(" / ");
            }
        }
        let names: Vec<Value> = p
            .get("tracks")
            .and_then(|t| t.as_array())
            .map(|arr| {
                arr.iter()
                    .take(3)
                    .map(|s| s.get("name").cloned().unwrap_or(Value::Null))
                    .collect()
            })
            .unwrap_or_default();
        Ok(json!({
            "name": p.get("name").cloned().unwrap_or(Value::Null),
            "desc": desc,
            "count": p.get("trackCount").cloned().unwrap_or(json!(0)),
            "tracks": names,
        }))
    }

    /// 每日推荐歌曲（需登录）：网易云按口味每天更新的那一批，返回归一化后的歌曲。
    /// 旧的 /api/recommend/songs 已经 404，现在是 /api/v3/discovery/recommend/songs
    pub async fn daily_songs(&self) -> Result<Vec<Value>, String> {
        let v = self
            .get(
                "/api/v3/discovery/recommend/songs",
                &[("limit", "50".to_string())],
            )
            .await?;
        let code = v.get("code").and_then(|c| c.as_i64()).unwrap_or(200);
        if code != 200 {
            return Err("登录后才能收听每日推荐".to_string());
        }
        let list = v
            .get("data")
            .and_then(|d| d.get("dailySongs"))
            .and_then(|s| s.as_array())
            .cloned()
            .unwrap_or_default();
        Ok(list.iter().map(song_of).collect())
    }

    /// 热搜榜（20 条，带热度分数）
    pub async fn hot_search(&self) -> Result<Vec<Value>, String> {
        let v = self.get("/api/hotsearchlist/get", &[]).await?;
        let list = v
            .get("data")
            .and_then(|d| d.as_array())
            .cloned()
            .unwrap_or_default();
        Ok(list
            .iter()
            .filter_map(|x| {
                let word = x.get("searchWord").and_then(|w| w.as_str())?.trim();
                if word.is_empty() {
                    return None;
                }
                Some(json!({
                    "word": word,
                    "score": x.get("score").and_then(|s| s.as_u64()).unwrap_or(0),
                    "hot": x.get("iconType").and_then(|t| t.as_u64()).map(|t| t == 4).unwrap_or(false),
                }))
            })
            .collect())
    }

    /// 全部榜单（一次请求带封面）
    pub async fn toplist(&self) -> Result<Vec<Value>, String> {
        let v = self.get("/api/toplist/detail", &[]).await?;
        let list = v
            .get("list")
            .and_then(|l| l.as_array())
            .cloned()
            .unwrap_or_default();
        Ok(list
            .iter()
            .map(|x| {
                json!({
                    "id": x.get("id").cloned().unwrap_or(Value::Null),
                    "name": x.get("name").cloned().unwrap_or(Value::Null),
                    "cover": x
                        .get("coverImgUrl")
                        .and_then(|c| c.as_str())
                        .map(normalize_cover)
                        .unwrap_or_default(),
                    "updateFrequency": x.get("updateFrequency").cloned().unwrap_or(Value::Null),
                    "count": x.get("trackCount").cloned().unwrap_or(json!(0)),
                })
            })
            .collect())
    }

    /// 推荐歌单顶部分类：全部歌单 + 全部子分类（顺序沿用官方，热门在前）。
    /// cat 就是 /api/playlist/list 的 cat 参数；「全部歌单」的 cat 为空串。
    pub async fn playlist_catalogue(&self) -> Result<Vec<Value>, String> {
        let v = self.get("/api/playlist/catalogue", &[]).await?;
        let mut out: Vec<Value> = Vec::new();
        out.push(json!({ "name": "全部歌单", "cat": "" }));
        if let Some(subs) = v.get("sub").and_then(|s| s.as_array()) {
            for s in subs {
                if let Some(name) = s.get("name").and_then(|n| n.as_str()) {
                    if name.is_empty() { continue; }
                    out.push(json!({ "name": name, "cat": name }));
                }
            }
        }
        Ok(out)
    }

    /// 某个分类下的推荐歌单，按最热排序，分页由 more/total 驱动。
    pub async fn recommend_playlists(
        &self,
        cat: &str,
        offset: u32,
        limit: u32,
    ) -> Result<Value, String> {
        let v = self
            .get(
                "/api/playlist/list",
                &[
                    ("cat", cat.to_string()),
                    ("order", "hot".into()),
                    ("limit", limit.to_string()),
                    ("offset", offset.to_string()),
                ],
            )
            .await?;
        let list = v
            .get("playlists")
            .and_then(|p| p.as_array())
            .cloned()
            .unwrap_or_default();
        let cards: Vec<Value> = list
            .iter()
            .map(|p| {
                json!({
                    "id": p.get("id").cloned().unwrap_or(Value::Null),
                    "name": p.get("name").cloned().unwrap_or(Value::Null),
                    "cover": p
                        .get("coverImgUrl")
                        .and_then(|c| c.as_str())
                        .map(normalize_cover)
                        .map(Value::String)
                        .unwrap_or(Value::Null),
                    "count": p.get("trackCount").cloned().unwrap_or(json!(0)),
                    "playCount": p.get("playCount").cloned().unwrap_or(json!(0)),
                })
            })
            .collect();
        Ok(json!({
            "list": cards,
            "more": v.get("more").cloned().unwrap_or(json!(false)),
            "total": v.get("total").cloned().unwrap_or(json!(0)),
        }))
    }

    /// 扫码登录第一步：拿 unikey 并生成二维码 SVG
    pub async fn qr_start(&self) -> Result<Value, String> {
        let v = self
            .get("/api/login/qrcode/unikey", &[("type", "1".into())])
            .await?;
        let key = v
            .get("unikey")
            .and_then(|k| k.as_str())
            .ok_or_else(|| "获取 unikey 失败".to_string())?
            .to_string();
        let content = format!("https://music.163.com/login?codekey={key}");
        let svg = render_qr(&content)?;
        Ok(json!({ "key": key, "svg": svg }))
    }

    /// 扫码登录第二步：轮询。code 800 等待 / 801 已扫 / 802 过期 / 803 成功
    pub async fn qr_poll(&self, key: &str) -> Result<Value, String> {
        let v = self
            .post(
                "/api/login/qrcode/client/login",
                &[("key", key.to_string()), ("type", "1".into())],
                vec![],
            )
            .await?;
        let code = v.get("code").and_then(|c| c.as_i64()).unwrap_or(0);
        Ok(json!({
            "code": code,
            "message": v.get("message").cloned().unwrap_or(Value::Null),
        }))
    }
}

fn render_qr(content: &str) -> Result<String, String> {
    use qrcode::render::svg;
    let code = qrcode::QrCode::new(content.as_bytes()).map_err(|e| e.to_string())?;
    let img = code
        .render::<svg::Color>()
        .min_dimensions(220, 220)
        .quiet_zone(true)
        .dark_color(svg::Color("#16161a"))
        .light_color(svg::Color("#ffffff"))
        .build();
    Ok(img)
}

/// 网易的回包大量使用 http://，而 macOS WKWebView 的 ATS 会拦掉明文媒体请求
/// （音频表现为 NotSupportedError: "The operation is not supported."），
/// CDN 本身两种协议都支持，统一强制 https。
pub fn to_https(u: &str) -> String {
    if u.is_empty() {
        return String::new();
    }
    u.replacen("http://", "https://", 1)
}

fn normalize_cover(u: &str) -> String {
    to_https(u)
}

/// 歌单卡片（banner 右侧推荐位用）：只留前端要用的四个字段
fn playlist_card(p: &Value) -> Value {
    json!({
        "id": p.get("id").cloned().unwrap_or(Value::Null),
        "name": p.get("name").cloned().unwrap_or(Value::Null),
        "cover": p
            .get("coverImgUrl")
            .or_else(|| p.get("picUrl"))
            .and_then(|c| c.as_str())
            .map(normalize_cover)
            .map(Value::String)
            .unwrap_or(Value::Null),
        "count": p.get("trackCount").cloned().unwrap_or(json!(0)),
        "playCount": p.get("playCount").cloned().unwrap_or(json!(0)),
    })
}

fn song_of(s: &Value) -> Value {
    let artists = s
        .get("artists")
        .or_else(|| s.get("ar"))
        .or_else(|| s.get("artist").map(|_| s.get("artist").unwrap()))
        .and_then(|a| a.as_array())
        .cloned()
        .unwrap_or_default();
    let artist = artists
        .iter()
        .filter_map(|a| a.get("name").and_then(|n| n.as_str()))
        .collect::<Vec<_>>()
        .join(" / ");
    let album = s.get("album").or_else(|| s.get("al")).cloned().unwrap_or(Value::Null);
    let cover = s
        .pointer("/album/picUrl")
        .or_else(|| s.pointer("/al/picUrl"))
        .or_else(|| s.get("picUrl"))
        .and_then(|p| p.as_str())
        .map(normalize_cover)
        .unwrap_or_default();
    json!({
        "id": s.get("id").cloned().unwrap_or(Value::Null),
        "name": s.get("name").cloned().unwrap_or(Value::Null),
        "artist": artist,
        "album": album.get("name").and_then(|n| n.as_str()).unwrap_or(""),
        "cover": cover,
        "duration": s.get("duration").or_else(|| s.get("dt")).cloned().unwrap_or(json!(0)),
        "fee": s.get("fee").cloned().unwrap_or(json!(0)),
        "platform": "netease",
    })
}

/// 专辑卡片（热门专辑页 / 歌手页 / 搜索专辑 tab 共用一套字段）
fn album_card(a: &Value) -> Value {
    let cover = a
        .get("picUrl")
        .or_else(|| a.get("coverImgUrl"))
        .or_else(|| a.get("blurPicUrl"))
        .and_then(|p| p.as_str())
        .map(normalize_cover)
        .unwrap_or_default();
    let artist = a
        .get("artist")
        .or_else(|| a.get("artists").and_then(|x| x.as_array()).and_then(|x| x.first()))
        .cloned()
        .unwrap_or(json!({}));
    json!({
        "id": a.get("id").cloned().unwrap_or(Value::Null),
        "name": a.get("name").cloned().unwrap_or(Value::Null),
        "cover": cover,
        "artist": artist.get("name").cloned().unwrap_or(Value::Null),
        "artistId": artist.get("id").cloned().unwrap_or(Value::Null),
        "publishTime": a.get("publishTime").cloned().unwrap_or(json!(0)),
        "size": a.get("size").cloned().unwrap_or(json!(0)),
        "alias": a.get("alias").cloned().unwrap_or(Value::Null),
    })
}

fn comment_of(c: &Value) -> Value {
    json!({
        "id": c.get("commentId").cloned().unwrap_or(Value::Null),
        "user": c.pointer("/user/nickname").and_then(|n| n.as_str()).unwrap_or(""),
        "avatar": c
            .pointer("/user/avatarUrl")
            .and_then(|n| n.as_str())
            .map(normalize_cover)
            .unwrap_or_default(),
        "content": c.get("content").and_then(|n| n.as_str()).unwrap_or(""),
        "time": c.get("time").cloned().unwrap_or(json!(0)),
        "likedCount": c.get("likedCount").cloned().unwrap_or(json!(0)),
        "liked": c.get("liked").cloned().unwrap_or(json!(false)),
        "replied": c.pointer("/beReplied/0/content").and_then(|n| n.as_str()).unwrap_or(""),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make() -> Ne {
        let path = std::env::temp_dir().join("mb-test-cookies.json");
        Ne::new(Store::new(path))
    }

    #[tokio::test]
    async fn search_returns_songs() {
        let ne = make();
        let list = ne.search("周杰伦", 10, 0).await.expect("search");
        assert!(!list.is_empty(), "搜索结果为空");
        let first = &list[0];
        println!("first = {}", first);
        assert!(first.get("name").and_then(|n| n.as_str()).unwrap_or("").len() > 0);
        assert!(first.get("id").and_then(|i| i.as_u64()).is_some());
    }

    #[tokio::test]
    async fn lyric_has_lrc_and_word_level() {
        let ne = make();
        let v = ne.lyric(347230).await.expect("lyric");
        let lrc = v.get("lrc").and_then(|x| x.as_str()).unwrap_or("");
        let yrc = v.get("yrc").and_then(|x| x.as_str()).unwrap_or("");
        println!("lrc={}bytes yrc={}bytes", lrc.len(), yrc.len());
        assert!(!lrc.is_empty());
    }

    #[tokio::test]
    async fn playlist_and_comments() {
        let ne = make();
        let p = ne.playlist_detail(3778678).await.expect("playlist");
        let tracks = p.get("tracks").and_then(|t| t.as_array()).cloned().unwrap_or_default();
        println!("热歌榜 tracks={}", tracks.len());
        assert!(tracks.len() > 10);

        let song_id = tracks[0].get("id").and_then(|i| i.as_u64()).unwrap();
        let c = ne.comments(song_id, 20, 0).await.expect("comments");
        let latest = c.get("latest").and_then(|l| l.as_array()).cloned().unwrap_or_default();
        let hot = c.get("hot").and_then(|l| l.as_array()).cloned().unwrap_or_default();
        println!(
            "song={} hot={} latest={} total={:?}",
            song_id,
            hot.len(),
            latest.len(),
            c.get("total")
        );
        assert!(!latest.is_empty());
    }

    #[tokio::test]
    async fn qr_start_gives_svg() {
        let ne = make();
        let v = ne.qr_start().await.expect("qr_start");
        let key = v.get("key").and_then(|k| k.as_str()).unwrap_or("");
        let svg = v.get("svg").and_then(|s| s.as_str()).unwrap_or("");
        println!("key={key} svg={}bytes", svg.len());
        assert!(!key.is_empty() && svg.contains("<svg"));
        let poll = ne.qr_poll(key).await.expect("qr_poll");
        println!("poll={poll}");
        assert!(poll.get("code").is_some());
    }

    #[tokio::test]
    async fn covers_are_https_and_complete() {
        let ne = make();
        let list = ne.search("周杰伦", 10, 0).await.expect("search");
        let with_cover = list
            .iter()
            .filter(|t| !t.get("cover").and_then(|c| c.as_str()).unwrap_or("").is_empty())
            .count();
        println!(
            "搜索封面 {}/{}，首条 = {:?}",
            with_cover,
            list.len(),
            list.first().map(|t| t.get("cover"))
        );
        assert_eq!(with_cover, list.len(), "搜索有歌曲缺封面");
        assert!(
            list.iter().all(|t| t
                .get("cover")
                .and_then(|c| c.as_str())
                .map(|c| c.starts_with("https://"))
                .unwrap_or(false)),
            "存在非 https 封面"
        );

        let p = ne.playlist_detail(3778678).await.expect("playlist");
        let tracks = p.get("tracks").and_then(|t| t.as_array()).cloned().unwrap_or_default();
        let ok = tracks
            .iter()
            .filter(|t| {
                t.get("cover")
                    .and_then(|c| c.as_str())
                    .map(|c| c.starts_with("https://") && !c.is_empty())
                    .unwrap_or(false)
            })
            .count();
        println!("歌单封面 https {}/{}，样本 = {:?}", ok, tracks.len(), tracks.first().map(|t| t.get("cover")));
        assert_eq!(ok, tracks.len(), "歌单曲目有缺封面或 http 封面");

        let song_id = tracks[0].get("id").and_then(|i| i.as_u64()).unwrap();
        let c = ne.comments(song_id, 5, 0).await.expect("comments");
        let avatar = c
            .pointer("/latest/0/avatar")
            .and_then(|a| a.as_str())
            .unwrap_or("");
        println!("评论头像 = {avatar}");
        assert!(avatar.starts_with("https://"));
    }

    #[tokio::test]
    async fn hot_search_returns_words() {
        let ne = make();
        let list = ne.hot_search().await.expect("hot_search");
        println!("热搜 {} 条，前 3 = {:?}", list.len(), &list[..list.len().min(3)]);
        assert!(list.len() >= 10, "热搜条数太少");
        assert!(list
            .iter()
            .all(|h| !h.get("word").and_then(|w| w.as_str()).unwrap_or("").is_empty()));
    }

    #[tokio::test]
    async fn toplist_has_covers() {
        let ne = make();
        let list = ne.toplist().await.expect("toplist");
        let with_cover = list
            .iter()
            .filter(|c| {
                c.get("cover")
                    .and_then(|v| v.as_str())
                    .map(|v| v.starts_with("https://"))
                    .unwrap_or(false)
            })
            .count();
        println!("榜单 {} 个，带封面 {} 个，首个 = {:?}", list.len(), with_cover, list.first());
        assert!(list.len() > 10, "榜单数量太少");
        assert_eq!(with_cover, list.len(), "有榜单缺封面");
    }

    #[tokio::test]
    async fn song_url_is_https_and_playable() {
        let ne = make();
        // 3342319503 = 明知故犯 (Max李玄)，截图里报 NotSupportedError 的那首
        let r = ne.song_url(3342319503, 320000).await.expect("url");
        let v = r.expect("取链为空");
        let url = v.get("url").and_then(|u| u.as_str()).unwrap_or("");
        println!("url = {}", &url[..url.len().min(80)]);
        assert!(url.starts_with("https://"), "播放地址不是 https：{url}");

        // 真下载前 64KB，确认为音频流
        let resp = reqwest::Client::new()
            .get(url)
            .header("Range", "bytes=0-65535")
            .header("Referer", "https://music.163.com")
            .send()
            .await
            .expect("下载失败");
        println!("status = {} type = {:?}", resp.status(), resp.headers().get("content-type"));
        assert!(resp.status().is_success(), "音频地址不可下载：{}", resp.status());
    }
}
