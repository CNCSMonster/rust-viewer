//! 根据同目录文件名识别正文与验证文档的配对关系。
//!
//! 索引里的 ID 保留完整文件后缀（foo.md / foo.html）：配对只发生在 Markdown 之间，
//! 验证文档以 .verify.md 结尾，因此 foo.html 与 foo.html.md 互不干扰。

/// 验证文档：以 .verify.md 结尾（最后一个精确后缀）。
pub fn is_verify(id: &str) -> bool {
    id.ends_with(".verify.md")
}

/// 返回配对文档的 ID 和其用途；是否存在由调用者核实。HTML 不参与验证配对。
pub fn counterpart(id: &str) -> Option<(String, bool)> {
    if let Some(original) = id.strip_suffix(".verify.md") {
        Some((format!("{original}.md"), false))
    } else {
        id.strip_suffix(".md")
            .map(|original| (format!("{original}.verify.md"), true))
    }
}

/// 对路径分段编码，避免特殊字符改变 URL 的含义。始终返回路径形式。
pub fn path_url(id: &str) -> String {
    let mut out = String::from("/");
    for byte in id.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~' | b'/') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// 笔记的规范地址：语法前缀冲突的 id 走内部查询路由，其余为完整后缀路径。
pub fn note_url(id: &str) -> String {
    // 这些前缀与固定路由冲突（/static/*、/_rv/*），只能走内部查询路由。
    if id == "static" || id.starts_with("static/") || id.starts_with("_rv/") {
        return format!(
            "/note?id={}",
            path_url(id).trim_start_matches('/').replace('/', "%2F")
        );
    }
    path_url(id)
}

#[cfg(test)]
mod tests {
    use super::{counterpart, is_verify, note_url};

    #[test]
    fn url_encodes_special_characters_and_utf8() {
        assert_eq!(note_url("a/笔记 #1.verify.md"), "/a/%E7%AC%94%E8%AE%B0%20%231.verify.md");
        assert_eq!(note_url("目录/100% 完成.md"), "/%E7%9B%AE%E5%BD%95/100%25%20%E5%AE%8C%E6%88%90.md");
        assert_eq!(note_url("static/笔记.md"), "/note?id=static%2F%E7%AC%94%E8%AE%B0.md");
        assert_eq!(note_url("_rv/asset/x.md"), "/note?id=_rv%2Fasset%2Fx.md");
    }

    #[test]
    fn pairs_unicode_and_nested_names_in_both_directions() {
        let id = "WIP/方法/笔记方法论.md";
        assert_eq!(counterpart(id), Some(("WIP/方法/笔记方法论.verify.md".into(), true)));
        assert_eq!(counterpart("WIP/方法/笔记方法论.verify.md"), Some((id.into(), false)));
    }

    #[test]
    fn only_the_final_exact_suffix_marks_a_verify_document() {
        assert!(is_verify("目录/笔记.verify.md"));
        assert!(!is_verify("目录/verify方法.md"));
        assert!(!is_verify("目录/笔记.verify其他.md"));
        assert!(!is_verify("目录.verify/笔记.md"));
        assert!(!is_verify("目录/笔记.verify"));
    }

    #[test]
    fn html_documents_never_pair() {
        assert_eq!(counterpart("目录/演示.html"), None);
        assert_eq!(counterpart("目录/演示.html.md"), Some(("目录/演示.html.verify.md".into(), true)));
    }

    #[test]
    fn root_document_pairs_without_assuming_a_directory() {
        assert_eq!(counterpart("readme.md"), Some(("readme.verify.md".into(), true)));
        assert_eq!(counterpart("readme.verify.md"), Some(("readme.md".into(), false)));
    }
}
