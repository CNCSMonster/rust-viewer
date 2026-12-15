//! HTML 笔记：静态文本提取、标题/大纲、响应副本加工（CSP 适配与适配脚本注入）。
//!
//! 解析使用 html5ever（经 scraper 暴露的 DOM），不手写 HTML 语法；作者文件永不修改，
//! 所有加工只作用于响应副本。

use scraper::{Html, Selector};
use std::collections::HashSet;
use std::sync::OnceLock;

/// 适配脚本：注入正文响应副本。字节必须稳定（作者 CSP 的精确 hash 许可依赖它），
/// 动态上下文（代次、路径、锚点）一律经 postMessage 传递，不烧进脚本文本。
pub const ADAPTER_SCRIPT: &str = r##"(function () {
  "use strict";
  if (window === window.parent) return;
  // 可观测标记：证明适配脚本确实执行（作者 CSP script-src 'none' 时尤其重要）。
  document.documentElement.setAttribute("data-rv-adapter", "1");
  function send(message) {
    try { window.parent.postMessage(Object.assign({ rvNote: 1 }, message), "*"); } catch (_) {}
  }
  var failedResources = new Set();
  function reportResourceFailure(url) { send({ type: "resource-failed", url: url }); }
  document.addEventListener("error", function (event) {
    var element = event.target;
    var address;
    if (element.localName === "img") address = element.currentSrc || element.src;
    if (element.localName === "link" && element.rel.toLowerCase().split(/[\t\n\f\r ]+/).includes("stylesheet")) address = element.href;
    if (!address) return;
    var url;
    try { url = new URL(address, location.href); } catch (_) { return; }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin === location.origin) return;
    url.username = url.password = "";
    if (failedResources.has(url.href)) return;
    failedResources.add(url.href);
    reportResourceFailure(url.href);
  }, true);
  document.addEventListener("click", function (event) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    var anchor = event.target && event.target.closest ? event.target.closest("a[href]") : null;
    if (!anchor) return;
    var href = anchor.getAttribute("href") || "";
    if (href.slice(0, 1) === "#") { send({ type: "hash", hash: href }); return; }
    var url;
    try { url = new URL(href, location.href); } catch (_) { return; }
    if (url.pathname.indexOf("/_rv/site/") === 0) {
      event.preventDefault();
      send({ type: "navigate", path: url.pathname.slice("/_rv/site".length) + url.search + url.hash });
      return;
    }
    if (url.protocol === "http:" || url.protocol === "https:") {
      event.preventDefault();
      send({ type: "external", url: url.href });
      return;
    }
    event.preventDefault();
    send({ type: "unsupported", url: href });
  }, true);
  document.addEventListener("keydown", function (event) {
    if ((event.ctrlKey || event.metaKey) && String(event.key).toLowerCase() === "k") {
      event.preventDefault();
      send({ type: "search" });
    }
  }, true);
  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || data.rvNote !== 2 || typeof data.type !== "string") return;
    if (data.type === "ping") { failedResources.forEach(reportResourceFailure); sent = false; ready(); return; }
    if (data.type === "scroll" && typeof data.anchor === "string" && data.anchor) {
      var target = null;
      try { target = document.getElementById(data.anchor); } catch (_) {}
      if (target && target.scrollIntoView) target.scrollIntoView();
    }
  });
  var sent = false;
  function ready() {
    if (sent || document.readyState === "loading") return;
    sent = true;
    send({ type: "ready", title: document.title || "", scrollY: window.scrollY || 0 });
  }
  if (document.readyState === "complete" || document.readyState === "interactive") ready();
  else document.addEventListener("DOMContentLoaded", ready);
  window.addEventListener("load", ready);
  send({ type: "hello" });
})();"##;

/// 适配脚本的 CSP sha256 许可值（形如 sha256-...，不含引号）。
pub fn adapter_csp_hash() -> &'static str {
    static HASH: OnceLock<String> = OnceLock::new();
    HASH.get_or_init(|| {
        let digest = sha256(ADAPTER_SCRIPT.as_bytes());
        format!("sha256-{}", base64(&digest))
    })
}

/// 注入脚本标签。脚本内容固定（作者 CSP 的精确 hash 依赖它），不带动态属性。
pub fn adapter_script_tag() -> String {
    format!("<script>{}</script>", ADAPTER_SCRIPT)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Heading {
    pub level: usize,
    pub id: String,
    pub text: String,
}

#[derive(Debug, Clone, Default)]
pub struct Extracted {
    pub title: String,
    pub text: String,
    pub headings: Vec<Heading>,
}

/// 提取标题、可搜索正文与大纲。正文含正文文字、链接文字与内联 SVG 文本节点；
/// script/style/noscript/template 与其属性源码全部剔除；不执行脚本、不请求外链。
pub fn extract(raw: &str, fallback_name: &str) -> Extracted {
    let document = Html::parse_document(raw);
    let headings = headings_of(&document);
    let title = title_of(&document)
        .or_else(|| headings.iter().find(|heading| heading.level == 1).map(|heading| heading.text.clone()))
        .unwrap_or_else(|| fallback_name.to_string());
    let body = body_of(&document);
    let mut text = String::new();
    if let Some(body) = body {
        collect_text(body, &mut text);
    }
    let text = normalize(&text);
    Extracted { title, text, headings }
}

/// 加工响应副本：把适配脚本的精确 hash 追加到作者 CSP，给缺 id 的标题补锚点，
/// 在 head 注入适配脚本，以便尽早捕获资源失败。
pub fn prepare(raw: &str) -> String {
    let mut document = Html::parse_document(raw);
    let hash = adapter_csp_hash();
    add_csp_hash_to_metas(&mut document, hash);
    inject_heading_ids(&mut document);
    let head_id = document.select(&Selector::parse("head").unwrap()).next().unwrap().id();
    let adapter = Html::parse_fragment(&adapter_script_tag());
    let node = adapter.select(&Selector::parse("script").unwrap()).next().unwrap();
    // Author markup stays in place. Install the listener before any resource
    // can fail while a later author script blocks the parser.
    let mut head = document.tree.get_mut(head_id).unwrap();
    let mut injected = head.prepend(scraper::Node::Element(node.value().clone()));
    for child in node.children() {
        injected.append(child.value().clone());
    }
    document.html()
}

fn title_of(document: &Html) -> Option<String> {
    let selector = Selector::parse("title").ok()?;
    for element in document.select(&selector) {
        let text = normalize(&element.text().collect::<String>());
        if !text.is_empty() {
            return Some(text);
        }
    }
    None
}

fn body_of(document: &Html) -> Option<scraper::ElementRef<'_>> {
    let selector = Selector::parse("body").ok()?;
    document.select(&selector).next()
}

fn normalize(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn collect_text(element: scraper::ElementRef<'_>, out: &mut String) {
    for node in element.descendants() {
        if let scraper::Node::Text(text) = node.value() {
            let hidden = node.ancestors().any(|ancestor| {
                matches!(
                    ancestor.value(),
                    scraper::Node::Element(element)
                        if matches!(element.name(), "script" | "style" | "noscript" | "template")
                )
            });
            if hidden {
                continue;
            }
            out.push_str(&text.text);
            out.push(' ');
        }
    }
}

fn text_without_scripts(element: scraper::ElementRef<'_>) -> String {
    let mut out = String::new();
    collect_text(element, &mut out);
    normalize(&out)
}

fn headings_of(document: &Html) -> Vec<Heading> {
    let Ok(selector) = Selector::parse("h1, h2, h3, h4, h5, h6") else {
        return Vec::new();
    };
    let mut existing = HashSet::new();
    let all_ids = Selector::parse("[id]").ok();
    if let Some(all_ids) = &all_ids {
        for element in document.select(all_ids) {
            if let Some(id) = element.value().attr("id") {
                existing.insert(id.to_string());
            }
        }
    }
    let mut headings = Vec::new();
    let mut next_generated = 0usize;
    for element in document.select(&selector) {
        let text = text_without_scripts(element);
        if text.is_empty() {
            continue;
        }
        let level = element
            .value()
            .name()
            .trim_start_matches('h')
            .parse::<usize>()
            .unwrap_or(1);
        let id = match element.value().attr("id") {
            Some(id) if !id.is_empty() => id.to_string(),
            _ => {
                let mut candidate;
                loop {
                    next_generated += 1;
                    candidate = format!("rv-h-{next_generated}");
                    if !existing.contains(&candidate) {
                        break;
                    }
                }
                existing.insert(candidate.clone());
                candidate
            }
        };
        headings.push(Heading { level, id, text });
    }
    headings
}

/// 给缺少 id 的标题补锚点：只改响应副本，不写源文件；同一文档里生成的 id 稳定。
fn inject_heading_ids(document: &mut Html) {
    let Ok(selector) = Selector::parse("h1, h2, h3, h4, h5, h6") else {
        return;
    };
    let mut existing = HashSet::new();
    let all_ids = Selector::parse("[id]").ok();
    if let Some(all_ids) = &all_ids {
        for element in document.select(all_ids) {
            if let Some(id) = element.value().attr("id") {
                existing.insert(id.to_string());
            }
        }
    }
    let mut targets: Vec<(_, String)> = Vec::new();
    let mut next_generated = 0usize;
    for element in document.select(&selector) {
        if element.value().attr("id").is_none() {
            let mut candidate;
            loop {
                next_generated += 1;
                candidate = format!("rv-h-{next_generated}");
                if !existing.contains(&candidate) {
                    break;
                }
            }
            existing.insert(candidate.clone());
            targets.push((element.id(), candidate));
        }
    }
    for (node_id, id) in targets {
        let Some(mut node) = document.tree.get_mut(node_id) else { continue };
        if let scraper::Node::Element(element) = node.value() {
            element.attrs.push((
                html5ever::QualName::new(None, html5ever::ns!(), html5ever::local_name!("id")),
                id.into(),
            ));
            // 非 deterministic 特性下属性表按 QualName 排序，查找走二分。
            element.attrs.sort_unstable_by(|left, right| left.0.cmp(&right.0));
        }
    }
}

fn add_csp_hash_to_metas(document: &mut Html, hash: &str) {
    let Ok(selector) = Selector::parse("meta[http-equiv]") else {
        return;
    };
    let mut targets = Vec::new();
    for element in document.select(&selector) {
        let value = element.value();
        let Some(equiv) = value.attr("http-equiv") else { continue };
        if !equiv.eq_ignore_ascii_case("content-security-policy") {
            continue;
        }
        let Some(content) = value.attr("content") else { continue };
        if let Some(updated) = add_hash_to_policy_list(content, hash) {
            targets.push((element.id(), updated));
        }
    }
    for (node_id, content) in targets {
        let Some(mut node) = document.tree.get_mut(node_id) else { continue };
        if let scraper::Node::Element(element) = node.value() {
            if let Some(entry) = element
                .attrs
                .iter_mut()
                .find(|(name, _)| name.local.as_str() == "content")
            {
                entry.1 = content.into();
            }
        }
    }
}

/// 多策略 CSP 逐条保留，只给适配脚本增加精确 hash 许可。
/// 已含 'unsafe-inline' 时不追加：CSP 规范中 hash/nonce 与 unsafe-inline 同时出现会让后者失效。
pub fn add_hash_to_policy_list(content: &str, hash: &str) -> Option<String> {
    let policies = split_quoted(content, ',');
    let mut changed = false;
    let mut out = Vec::new();
    for policy in policies {
        let updated = add_hash_to_policy(policy.trim(), hash);
        if updated != policy.trim() {
            changed = true;
        }
        out.push(updated);
    }
    changed.then(|| out.join(", "))
}

fn add_hash_to_policy(policy: &str, hash: &str) -> String {
    let hash_source = format!("'{hash}'");
    let mut directives: Vec<(String, Vec<String>)> = Vec::new();
    for directive in split_quoted(policy, ';') {
        let directive = directive.trim();
        if directive.is_empty() {
            continue;
        }
        let mut parts = directive.split_whitespace();
        let Some(name) = parts.next() else { continue };
        directives.push((name.to_ascii_lowercase(), parts.map(str::to_string).collect()));
    }
    let target = ["script-src-elem", "script-src", "default-src"]
        .iter()
        .find(|name| directives.iter().any(|(directive, _)| directive == *name));
    let Some(target) = target else {
        // 没有任何脚本来源限制：适配脚本本来就被允许，无需追加。
        return policy.to_string();
    };
    let mut changed = false;
    for (name, values) in directives.iter_mut() {
        if name != target {
            continue;
        }
        if values.iter().any(|value| value == &hash_source) {
            return policy.to_string();
        }
        if values.iter().any(|value| value.eq_ignore_ascii_case("'unsafe-inline'")) {
            return policy.to_string();
        }
        // 'none' 与其它来源同时出现会被浏览器忽略并告警；这里是"仅允许适配脚本"的最小集合。
        values.retain(|value| !value.eq_ignore_ascii_case("'none'"));
        values.push(hash_source.clone());
        changed = true;
    }
    if !changed {
        return policy.to_string();
    }
    directives
        .iter()
        .map(|(name, values)| {
            if values.is_empty() {
                name.clone()
            } else {
                format!("{} {}", name, values.join(" "))
            }
        })
        .collect::<Vec<_>>()
        .join("; ")
}

/// 按分隔符切分，但不在引号内切分（CSP 的来源表达式可含引号）。
fn split_quoted(input: &str, separator: char) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    for ch in input.chars() {
        if let Some(active) = quote {
            current.push(ch);
            if ch == active {
                quote = None;
            }
            continue;
        }
        if ch == '\'' || ch == '"' {
            quote = Some(ch);
            current.push(ch);
            continue;
        }
        if ch == separator {
            out.push(current.clone());
            current.clear();
            continue;
        }
        current.push(ch);
    }
    out.push(current);
    out
}

// ---------- sha256 / base64：CSP hash 只需摘要，不引入新依赖 ----------

pub fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut message = data.to_vec();
    let bit_len = (data.len() as u64).wrapping_mul(8);
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_len.to_be_bytes());
    for block in message.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (index, chunk) in block.chunks_exact(4).enumerate() {
            w[index] = u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        }
        for index in 16..64 {
            let s0 = w[index - 15].rotate_right(7)
                ^ w[index - 15].rotate_right(18)
                ^ (w[index - 15] >> 3);
            let s1 = w[index - 2].rotate_right(17)
                ^ w[index - 2].rotate_right(19)
                ^ (w[index - 2] >> 10);
            w[index] = w[index - 16]
                .wrapping_add(s0)
                .wrapping_add(w[index - 7])
                .wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h) = (
            state[0], state[1], state[2], state[3], state[4], state[5], state[6], state[7],
        );
        for index in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[index])
                .wrapping_add(w[index]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }
    let mut out = [0u8; 32];
    for (index, word) in state.iter().enumerate() {
        out[index * 4..index * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

pub fn base64(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let combined = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[(combined >> 18) as usize & 63] as char);
        out.push(TABLE[(combined >> 12) as usize & 63] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(combined >> 6) as usize & 63] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[combined as usize & 63] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_known_vectors() {
        assert_eq!(
            base64(&sha256(b"")),
            "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU="
        );
        assert_eq!(
            base64(&sha256(b"abc")),
            "ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0="
        );
    }

    #[test]
    fn extracts_title_text_and_headings_without_script_source() {
        let raw = r#"<!doctype html><html><head><title>演示页</title></head>
<body><h1 id="intro">简介</h1><script>var secret = "ScriptOnlyWord";</script>
<p>正文 <a href="/x">链接文字</a></p><svg><text>SVG 文本</text></svg><style>.x{color:red}</style>
<h2>细节</h2></body></html>"#;
        let extracted = extract(raw, "fallback");
        assert_eq!(extracted.title, "演示页");
        assert!(extracted.text.contains("正文"));
        assert!(extracted.text.contains("链接文字"));
        assert!(extracted.text.contains("SVG 文本"));
        assert!(!extracted.text.contains("ScriptOnlyWord"));
        assert!(!extracted.text.contains("color:red"));
        assert_eq!(extracted.headings.len(), 2);
        assert_eq!(extracted.headings[0].id, "intro");
        assert_eq!(extracted.headings[1].level, 2);
        assert_eq!(extracted.headings[1].id, "rv-h-1");
    }

    #[test]
    fn falls_back_to_first_h1_then_filename() {
        let raw = "<html><body><h1>真正的标题</h1></body></html>";
        assert_eq!(extract(raw, "x.html").title, "真正的标题");
        let raw = "<html><body><p>只有正文</p></body></html>";
        assert_eq!(extract(raw, "x.html").title, "x.html");
    }

    #[test]
    fn csp_hash_is_added_to_the_effective_script_directive() {
        let hash = "sha256-abc";
        assert_eq!(
            add_hash_to_policy_list("default-src 'self'; script-src 'none'", hash).unwrap(),
            "default-src 'self'; script-src 'sha256-abc'"
        );
        // 没有 script-src 时落在 default-src，不新增放宽其他资源的指令。
        assert_eq!(
            add_hash_to_policy_list("default-src 'self'; img-src *", hash).unwrap(),
            "default-src 'self' 'sha256-abc'; img-src *"
        );
        // unsafe-inline 与 hash 同时出现会让前者失效，不追加。
        assert_eq!(
            add_hash_to_policy_list("script-src 'unsafe-inline'", hash),
            None
        );
        // 完全没有脚本限制：无需追加。
        assert_eq!(add_hash_to_policy_list("img-src *", hash), None);
        // 多条策略逐条处理。
        assert_eq!(
            add_hash_to_policy_list("script-src 'none', default-src 'self'", hash).unwrap(),
            "script-src 'sha256-abc', default-src 'self' 'sha256-abc'"
        );
    }

    #[test]
    fn prepare_injects_hash_ids_script_and_leaves_author_csp_otherwise_intact() {
        let raw = r#"<html><head><link rel="StyleSheet" href="missing.css"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'none'"><title>T</title></head><body><h2>标题</h2></body></html>"#;
        let out = prepare(raw);
        let hash = adapter_csp_hash();
        assert!(out.contains(&format!("script-src '{hash}'")));
        assert!(out.contains("id=\"rv-h-1\""));
        assert!(out.contains(ADAPTER_SCRIPT));
        assert!(out.find(ADAPTER_SCRIPT).unwrap() < out.find("<link").unwrap());
        assert!(out.find("<link").unwrap() < out.find("<meta").unwrap());
        assert!(out.contains("<title>T</title>"));
    }
}
