//! 版本检查与安装包下载
//!
//! 走 github.com 的 releases.atom 而不是 api.github.com：
//! 后者在不少网络环境（含本机代理）会被 301 到 github.com/repos/... 再 404，
//! 而且匿名访问有 60 次/小时限流。Atom 源是静态 XML，稳定且够用。
//! 安装包链接从 /releases/expanded_assets/{tag} 里抠，取不到就退回「打开 release 页」。

use reqwest::Client;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;

const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

struct Entry {
    tag: String,
    version: String,
    title: String,
    date: String,
    page: String,
    notes: String,
}

fn client_with(proxy: Option<&str>) -> Result<Client, String> {
    let mut b = Client::builder()
        .user_agent(UA)
        .timeout(Duration::from_secs(25))
        .redirect(reqwest::redirect::Policy::limited(8));
    match proxy {
        Some(p) => {
            let px = reqwest::Proxy::all(p).map_err(|e| format!("代理地址无效：{e}"))?;
            b = b.proxy(px);
        }
        None => b = b.no_proxy(),
    }
    b.build().map_err(|e| format!("初始化网络客户端失败：{e}"))
}

/// 本机可用的代理，按优先级排：环境变量 → macOS 系统代理。
/// reqwest 关掉默认特性后不会读系统代理，而这类桌面软件基本靠代理软件访问 github.com。
fn candidates() -> Vec<Option<String>> {
    let mut out: Vec<Option<String>> = Vec::new();
    for key in ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] {
        if let Ok(v) = std::env::var(key) {
            let v = v.trim().to_string();
            if !v.is_empty() {
                out.push(Some(v));
                break;
            }
        }
    }
    if let Some(p) = system_proxy() {
        if !out.iter().any(|x| x.as_deref() == Some(p.as_str())) {
            out.push(Some(p));
        }
    }
    out.push(None); // 兜底：直连
    out
}

#[cfg(target_os = "macos")]
fn system_proxy() -> Option<String> {
    let out = std::process::Command::new("scutil")
        .arg("--proxy")
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let field = |key: &str| -> Option<String> {
        let needle = format!("{key} :");
        text.lines()
            .find(|l| l.trim_start().starts_with(&needle))
            .and_then(|l| l.split(':').nth(1))
            .map(|v| v.trim().to_string())
    };
    for scheme in ["HTTPS", "HTTP"] {
        if field(&format!("{scheme}Enable")).as_deref() != Some("1") {
            continue;
        }
        match (
            field(&format!("{scheme}Proxy")),
            field(&format!("{scheme}Port")),
        ) {
            (Some(h), Some(p)) if !h.is_empty() && !p.is_empty() => {
                return Some(format!("http://{h}:{p}"));
            }
            _ => continue,
        }
    }
    None
}

#[cfg(not(target_os = "macos"))]
fn system_proxy() -> Option<String> {
    None
}

/// 依次尝试各个代理、最后直连，任一成功就返回。
async fn get(url: &str, accept: Option<&str>) -> Result<reqwest::Response, String> {
    let mut last = String::from("未知错误");
    for cand in candidates() {
        let client = match client_with(cand.as_deref()) {
            Ok(c) => c,
            Err(e) => {
                last = e;
                continue;
            }
        };
        let mut req = client.get(url);
        if let Some(a) = accept {
            req = req.header("Accept", a);
        }
        match req.send().await {
            Ok(r) => return Ok(r),
            Err(e) => last = e.to_string(),
        }
    }
    Err(last)
}

pub async fn check(repo: &str) -> Result<Value, String> {
    let repo = repo
        .trim()
        .trim_end_matches('/')
        .trim_start_matches("https://github.com/")
        .trim_start_matches("http://github.com/")
        .to_string();
    let parts: Vec<&str> = repo.split('/').collect();
    if parts.len() != 2 || parts[0].is_empty() || parts[1].is_empty() {
        return Err("更新源要写成 owner/repo".into());
    }

    let url = format!("https://github.com/{repo}/releases.atom");
    let resp = get(&url, Some("application/atom+xml, text/xml;q=0.9, */*;q=0.8"))
        .await
        .map_err(|e| format!("连不上 GitHub：{e}"))?;
    let status = resp.status();
    if status.as_u16() == 404 {
        return Err("找不到这个仓库，可能是私有仓库或名字写错了".into());
    }
    if !status.is_success() {
        return Err(format!("GitHub 返回 {}", status.as_u16()));
    }
    let xml = resp
        .text()
        .await
        .map_err(|e| format!("读取发布列表失败：{e}"))?;
    let entries = parse_atom(&xml);
    if entries.is_empty() {
        return Ok(json!({ "repo": repo, "releases": [] }));
    }

    let mut releases = Vec::new();
    for (i, e) in entries.iter().enumerate() {
        // 只有最新那条值得多花一次请求去捞安装包
        let assets = if i == 0 {
            assets_for(&repo, &e.tag).await.unwrap_or_default()
        } else {
            Vec::new()
        };
        releases.push(json!({
            "version": e.version,
            "tag": e.tag,
            "name": e.title,
            "notes": e.notes,
            "date": e.date,
            "page": e.page,
            "prerelease": e.version.contains('-'),
            "assets": assets,
        }));
    }
    Ok(json!({ "repo": repo, "releases": releases }))
}

fn between<'a>(s: &'a str, pre: &str, post: &str) -> Option<&'a str> {
    let i = s.find(pre)? + pre.len();
    let rest = &s[i..];
    let j = rest.find(post)?;
    Some(&rest[..j])
}

fn version_of(tag_or_id: &str) -> String {
    let t = tag_or_id.rsplit('/').next().unwrap_or(tag_or_id);
    if let Some(i) = t.rfind('v') {
        let cand = &t[i + 1..];
        if cand
            .chars()
            .next()
            .map(|c| c.is_ascii_digit())
            .unwrap_or(false)
        {
            return cand.to_string();
        }
    }
    t.trim_start_matches('v').to_string()
}

fn parse_atom(xml: &str) -> Vec<Entry> {
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find("<entry>") {
        let body = &rest[start + 7..];
        let end = body.find("</entry>").unwrap_or(body.len());
        let e = &body[..end];
        rest = &body[end..];

        let id = between(e, "<id>", "</id>").unwrap_or("").trim().to_string();
        let title = between(e, "<title>", "</title>")
            .unwrap_or("")
            .trim()
            .to_string();
        let date: String = between(e, "<updated>", "</updated>")
            .unwrap_or("")
            .chars()
            .take(10)
            .collect();
        let page = e
            .find("rel=\"alternate\"")
            .and_then(|i| between(&e[i..], "href=\"", "\""))
            .unwrap_or("")
            .to_string();
        // content 开标签可能带属性，先找到它的 '>'
        let notes = e
            .find("<content")
            .and_then(|i| e[i..].find('>').map(|j| i + j + 1))
            .and_then(|i| between(&e[i..], "", "</content>"))
            .map(html_to_text)
            .unwrap_or_default();
        let tag = id.rsplit('/').next().unwrap_or("").to_string();
        if tag.is_empty() {
            continue;
        }
        out.push(Entry {
            version: version_of(&tag),
            tag,
            title,
            date,
            page,
            notes,
        });
    }
    out
}

fn html_to_text(html: &str) -> String {
    // GitHub 的 atom 里正文是「转义过的 HTML」（&lt;p&gt;…）：
    // 必须先还原实体再去标签，否则 &lt;li&gt; 会原样漏到界面上。
    let mut s = html
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ");
    // 标题前面补「## 」，renderer 会当小节标题排版，而不是普通条目
    for n in 1..=6 {
        let open = format!("<h{n}");
        while let Some(i) = s.find(&open) {
            let tail = &s[i + open.len()..];
            let is_heading = tail.starts_with('>') || tail.starts_with(' ') || tail.starts_with('\t');
            if !is_heading {
                break;
            }
            match s[i..].find('>') {
                Some(j) => s.replace_range(i..i + j + 1, "\n## "),
                None => break,
            }
        }
        s = s.replace(&format!("</h{n}>"), "\n");
    }
    for t in [
        "<br>", "<br/>", "<br />", "</p>", "</li>", "</div>", "</ul>", "</ol>",
    ] {
        s = s.replace(t, "\n");
    }
    // 去掉剩余所有标签
    while let Some(i) = s.find('<') {
        match s[i..].find('>') {
            Some(j) => s.replace_range(i..i + j + 1, ""),
            None => {
                s.truncate(i);
                break;
            }
        }
    }
    // GitHub 会把正文里的 & 转义两层（&amp;amp;），所以这里还原两次
    let s = s.replace("&amp;", "&").replace("&amp;", "&");
    s.lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

async fn assets_for(repo: &str, tag: &str) -> Option<Vec<Value>> {
    let url = format!("https://github.com/{repo}/releases/expanded_assets/{tag}");
    let resp = get(&url, None).await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let html = resp.text().await.ok()?;
    let needle = format!("/{repo}/releases/download/{tag}/");
    let mut paths: Vec<String> = Vec::new();
    let mut rest = html.as_str();
    while let Some(i) = rest.find(&needle) {
        let after = &rest[i..];
        let end = after
            .find(|c: char| c == '"' || c == '\'')
            .unwrap_or(after.len());
        let path = &after[..end];
        if !paths.iter().any(|p| p == path) {
            paths.push(path.to_string());
        }
        rest = &after[end.max(1)..];
    }
    let out = paths
        .into_iter()
        .map(|p| {
            let name = p.rsplit('/').next().unwrap_or("download").to_string();
            json!({
                "name": name,
                "url": format!("https://github.com{p}"),
                "size": 0,
            })
        })
        .collect();
    Some(out)
}

/// 下载到系统「下载」目录，返回绝对路径。
pub async fn download(url: &str, name: &str) -> Result<String, String> {
    if !url.starts_with("https://") {
        return Err("只支持 https 下载链接".into());
    }
    let safe: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let file = if safe.trim_matches('_').is_empty() {
        "musicbox-update.bin".to_string()
    } else {
        safe
    };
    let dir = downloads_dir()?;
    std::fs::create_dir_all(&dir).ok();

    let resp = get(url, None)
        .await
        .map_err(|e| format!("下载失败：{e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("下载失败：HTTP {}", status.as_u16()));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("读取安装包失败：{e}"))?;
    if bytes.len() < 1024 {
        return Err("安装包异常，下载内容太小".into());
    }
    let path = dir.join(&file);
    std::fs::write(&path, &bytes).map_err(|e| format!("写入失败：{e}"))?;
    Ok(path.to_string_lossy().to_string())
}

fn downloads_dir() -> Result<PathBuf, String> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .map_err(|_| "找不到用户目录".to_string())?;
    Ok(PathBuf::from(home).join("Downloads"))
}

/// 在文件管理器里定位刚下载的文件
pub fn reveal(path: &str) -> Result<(), String> {
    let p = PathBuf::from(path);
    if !p.exists() {
        return Err("文件不存在了".into());
    }
    #[cfg(target_os = "macos")]
    let out = std::process::Command::new("open").arg("-R").arg(&p).spawn();
    #[cfg(target_os = "windows")]
    let out = std::process::Command::new("explorer")
        .arg(format!("/select,{}", p.display()))
        .spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let out = {
        let dir = p.parent().map(|x| x.to_path_buf()).unwrap_or(p.clone());
        std::process::Command::new("xdg-open").arg(dir).spawn()
    };
    out.map(|_| ()).map_err(|e| format!("打开文件夹失败：{e}"))
}

#[cfg(test)]
mod tests {
    use super::html_to_text;

    #[test]
    fn atom_html_unescaped_before_strip() {
        let raw = "&lt;p&gt;MusicBox Cross 2.1.135&lt;/p&gt;\n&lt;h3&gt;本次更新&lt;/h3&gt;\n&lt;ul&gt;\n&lt;li&gt;修复 A &amp;amp; B&lt;/li&gt;\n&lt;li&gt;新增 C&lt;/li&gt;\n&lt;/ul&gt;";
        let out = html_to_text(raw);
        println!("---\n{out}\n---");
        assert!(!out.contains('<'), "不应残留标签：{out}");
        assert!(out.contains("## 本次更新"), "标题要带小节标记：{out}");
        assert!(out.contains("修复 A & B"), "实体要还原：{out}");
        assert!(out.contains("新增 C"), "列表项要保留：{out}");
    }
}
