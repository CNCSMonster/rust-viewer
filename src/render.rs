use pulldown_cmark::{html, Event, Options, Parser, Tag, TagEnd};
use std::collections::HashMap;

#[path = "slugger_ranges.rs"]
mod slugger_ranges;

fn heading_slug(text: &str, occurrences: &mut HashMap<String, usize>) -> String {
    let base: String = text.to_lowercase().chars().filter_map(|ch| {
        let code = ch as u32;
        let ranges = slugger_ranges::EXCLUDED;
        let index = ranges.partition_point(|&(_, end)| end < code);
        if index < ranges.len() && ranges[index].0 <= code { None }
        else if ch == ' ' { Some('-') } else { Some(ch) }
    }).collect();
    let mut result = base.clone();
    while occurrences.contains_key(&result) {
        let count = occurrences.entry(base.clone()).or_default();
        *count += 1;
        result = format!("{base}-{count}");
    }
    occurrences.insert(result.clone(), 0);
    result
}

fn add_heading_ids<'a>(events: impl Iterator<Item = Event<'a>>) -> Vec<Event<'a>> {
    let mut output = Vec::new();
    let mut occurrences = HashMap::new();
    let mut events = events.peekable();
    while let Some(event) = events.next() {
        if let Event::Start(Tag::Heading { level, id, classes, attrs }) = event {
            let mut contents = Vec::new();
            let mut text = String::new();
            let mut image_depth = 0usize;
            for event in events.by_ref() {
                if matches!(event, Event::End(TagEnd::Heading(_))) { break; }
                match &event {
                    Event::Start(Tag::Image { .. }) => image_depth += 1,
                    Event::End(TagEnd::Image) => image_depth = image_depth.saturating_sub(1),
                    Event::Text(value) | Event::Code(value) | Event::InlineMath(value) | Event::DisplayMath(value) if image_depth == 0 => text.push_str(value),
                    Event::SoftBreak | Event::HardBreak if image_depth == 0 => text.push('\n'),
                    _ => {}
                }
                contents.push(event);
            }
            let id = id.or_else(|| Some(heading_slug(&text, &mut occurrences).into()));
            output.push(Event::Start(Tag::Heading { level, id, classes, attrs }));
            output.extend(contents);
            output.push(Event::End(TagEnd::Heading(level)));
        } else {
            output.push(event);
        }
    }
    output
}
use syntect::highlighting::ThemeSet;
use syntect::html::highlighted_html_for_string;
use syntect::parsing::SyntaxSet;
use once_cell::sync::Lazy;

static SYNTAX_SET: Lazy<SyntaxSet> = Lazy::new(SyntaxSet::load_defaults_newlines);
static THEME_SET: Lazy<ThemeSet> = Lazy::new(ThemeSet::load_defaults);

#[cfg(test)]
pub fn render_markdown(md: &str) -> String {
    render_markdown_with_base(md, None)
}

#[cfg(test)]
pub fn render_markdown_with_base(md: &str, asset_base: Option<&str>) -> String {
    render_markdown_for_note(md, asset_base, asset_base.is_some())
}

/// Splits a leading YAML frontmatter block off the document: the block's text
/// and the body that follows it. Only a block that starts on the very first
/// line, is closed by `---` or `...` on its own line, and looks like a YAML
/// mapping is recognised. That last condition keeps `---\n正文\n---` (a rule,
/// text, then a setext underline) literal instead of silently deleting the text.
fn split_frontmatter(md: &str) -> Option<(&str, &str)> {
    let body = md.strip_prefix('\u{feff}').unwrap_or(md);
    let after_open = body.strip_prefix("---")?;
    let rest = after_open.trim_start_matches([' ', '\t']);
    let after_open = rest.strip_prefix("\r\n").or_else(|| rest.strip_prefix('\n'))?;
    let mut end = 0usize;
    for line in after_open.split_inclusive('\n') {
        let content = line.trim_end_matches(['\n', '\r']).trim_end_matches([' ', '\t']);
        if content == "---" || content == "..." {
            let block = &after_open[..end];
            if looks_like_frontmatter(block) { return Some((block, &after_open[end + line.len()..])); }
            return None;
        }
        end += line.len();
    }
    None
}

/// Drops the leading frontmatter block. The BOM-free input is returned even when
/// nothing is stripped, so callers that take a title from the first line do not
/// miss it.
pub fn strip_frontmatter(md: &str) -> &str {
    match split_frontmatter(md) {
        Some((_, rest)) => rest,
        None => md.strip_prefix('\u{feff}').unwrap_or(md),
    }
}

/// Frontmatter fields the reader sees above the article. Only `date`,
/// `updated`, `status` and `tags` are surfaced: `title` would duplicate the
/// document heading, and any other field has no reading value yet.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct NoteMeta {
    pub date: Option<String>,
    pub updated: Option<String>,
    pub status: Option<String>,
    pub tags: Vec<String>,
}

impl NoteMeta {
    fn is_empty(&self) -> bool {
        self.date.is_none() && self.updated.is_none() && self.status.is_none() && self.tags.is_empty()
    }
}

/// Reads the displayable fields out of the frontmatter. Values are kept as the
/// author wrote them (quotes stripped); a field absent from the file stays
/// absent instead of turning into an empty chip. Nested and multi-line YAML is
/// ignored rather than guessed at.
pub fn parse_meta(md: &str) -> NoteMeta {
    let mut meta = NoteMeta::default();
    let Some((block, _)) = split_frontmatter(md) else { return meta; };
    for line in block.lines() {
        let line = line.trim_end();
        if line.is_empty() || line.starts_with([' ', '\t']) || line.starts_with('#') { continue; }
        let Some((key, value)) = line.split_once(':') else { continue; };
        let value = value.trim();
        if value.is_empty() { continue; }
        match key.trim() {
            "date" => meta.date = scalar(value),
            "updated" => meta.updated = scalar(value),
            "status" => meta.status = scalar(value),
            "tags" => meta.tags = parse_tags(value),
            _ => {}
        }
    }
    meta
}

/// A scalar field that is present but empty (`updated: ""`) is treated as
/// absent: an empty chip with only the label would tell the reader nothing.
fn scalar(value: &str) -> Option<String> {
    let value = unquote(value);
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_string())
}

fn unquote(value: &str) -> String {
    let bytes = value.as_bytes();
    if bytes.len() >= 2
        && ((bytes[0] == b'"' && bytes[bytes.len() - 1] == b'"') || (bytes[0] == b'\'' && bytes[bytes.len() - 1] == b'\''))
    {
        return value[1..value.len() - 1].to_string();
    }
    value.to_string()
}

fn parse_tags(value: &str) -> Vec<String> {
    // Only a YAML flow list is understood. A bare scalar (tags: a, b) is not a
    // list in YAML, and splitting it by commas would invent tags the file does
    // not declare, so it is ignored rather than guessed at.
    let Some(inner) = value.strip_prefix('[').and_then(|rest| rest.strip_suffix(']')) else { return Vec::new(); };
    inner.split(',').filter_map(|tag| {
        let tag = unquote(tag.trim());
        let tag = tag.trim();
        (!tag.is_empty()).then(|| tag.to_string())
    }).collect()
}

/// Renders the metadata section. Returns an empty string when the file has none
/// of the displayable fields, so a page without frontmatter is untouched.
pub fn metadata_html(meta: &NoteMeta) -> String {
    if meta.is_empty() { return String::new(); }
    fn labelled(label: &str, value: &str) -> String {
        format!("<span class=\"meta-chip\"><span class=\"meta-key\">{label}</span>{}</span>", escape_html(value))
    }
    let mut chips = Vec::new();
    if let Some(date) = &meta.date { chips.push(labelled("日期", date)); }
    if let Some(updated) = &meta.updated { chips.push(labelled("更新", updated)); }
    if let Some(status) = &meta.status { chips.push(labelled("状态", status)); }
    for tag in &meta.tags { chips.push(format!("<span class=\"meta-chip meta-tag\">#{}</span>", escape_html(tag))); }
    // `open` is in the markup so the section is visible before app.js runs;
    // the client only collapses it when the reader has turned it off.
    format!("<details class=\"note-meta\" data-rv-meta open><summary>文档信息</summary><div class=\"meta-chips\">{}</div></details>", chips.join(""))
}

/// Puts the metadata section right under the article heading. A document that
/// starts with prose keeps the section above the prose rather than searching
/// for a heading deeper in the article.
pub fn insert_metadata(body: &str, meta_html: &str) -> String {
    if meta_html.is_empty() { return body.to_string(); }
    let trimmed = body.trim_start();
    if !trimmed.starts_with("<h1") { return format!("{meta_html}{body}"); }
    match body.find("</h1>") {
        Some(end) => {
            let end = end + "</h1>".len();
            format!("{}{meta_html}{}", &body[..end], &body[end..])
        }
        None => format!("{meta_html}{body}"),
    }
}

/// Frontmatter is a YAML mapping: a flow mapping (`{title: ...}`), a `key:` line,
/// or nothing at all. Prose that merely sits between two `---` rules fails here.
fn looks_like_frontmatter(block: &str) -> bool {
    for line in block.split_inclusive('\n') {
        let line = line.trim_end_matches(['\r', '\n']);
        let line = line.trim_start();
        if line.is_empty() || line.starts_with('#') { continue; }
        if line.starts_with('{') { return true; }
        let mut chars = line.chars();
        match chars.next() {
            Some(first) if first.is_ascii_alphabetic() || first == '_' => {}
            _ => return false,
        }
        for ch in chars {
            match ch {
                ':' => return true,
                c if c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.' || c == ' ' => {}
                _ => return false,
            }
        }
        return false;
    }
    true
}

pub fn render_markdown_for_note(md: &str, note_id: Option<&str>, reserved: bool) -> String {
    let md = strip_frontmatter(md);
    let mut opts = Options::empty();
    opts.insert(Options::ENABLE_TABLES);
    opts.insert(Options::ENABLE_STRIKETHROUGH);
    opts.insert(Options::ENABLE_TASKLISTS);
    opts.insert(Options::ENABLE_HEADING_ATTRIBUTES);

    opts.insert(Options::ENABLE_MATH);
    let parser = add_heading_ids(Parser::new_ext(md, opts)).into_iter().map(|event| match event {
        Event::InlineMath(text) => Event::Html(format!("<span class=\"math-inline\">${}$</span>", escape_html(&text)).into()),
        Event::DisplayMath(text) => Event::Html(format!("<span class=\"math-block\">$${}$$</span>", escape_html(&text)).into()),
        Event::Start(pulldown_cmark::Tag::Image { link_type, dest_url, title, id }) => {
            let url = note_id.filter(|_| reserved).and_then(|base| crate::reserved_relative_url(base, &dest_url, true));
            Event::Start(pulldown_cmark::Tag::Image { link_type, dest_url: url.map(Into::into).unwrap_or(dest_url), title, id })
        }
        Event::Start(pulldown_cmark::Tag::Link { link_type, dest_url, title, id }) => {
            let path = dest_url.split(['?', '#']).next().unwrap_or("");
            let markdown = crate::percent_decode(path).ends_with(".md");
            let url = note_id.filter(|_| reserved || markdown).and_then(|base| crate::reserved_relative_url(base, &dest_url, false));
            Event::Start(pulldown_cmark::Tag::Link { link_type, dest_url: url.map(Into::into).unwrap_or(dest_url), title, id })
        }
        other => other,
    });
    let mut html_out = String::new();
    html::push_html(&mut html_out, parser);
    highlight_code_blocks(&html_out)
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[cfg(test)]
mod tests {
    use super::render_markdown;

    #[test]
    fn heading_ids_follow_github_slugger_and_preserve_explicit_ids() {
        let html = render_markdown("# Hello `World` *now*!\n\n## 中文 标题\n\n### Hello `World` *now*!\n\n#### hello world now-1\n\n##### 😀\n\n###### 显式 {#custom}\n");
        for expected in ["<h1 id=\"hello-world-now\">", "<h2 id=\"中文-标题\">", "<h3 id=\"hello-world-now-1\">", "<h4 id=\"hello-world-now-1-1\">", "<h5 id=\"\">", "<h6 id=\"custom\">"] {
            assert!(html.contains(expected), "missing {expected}: {html}");
        }
    }

    #[test]
    fn heading_ids_match_astro_satteri_regressions() {
        // Expected IDs from the installed Astro Satteri Markdown processor.
        let cases = [
            ("Fish &amp; Chips", "fish--chips"),
            ("[Link *Label*](https://example.com)", "link-label"),
            ("before <b>Bold</b> after", "before-bold-after"),
            ("Use `a&b` now", "use-ab-now"),
            ("Emoji 😀 world", "emoji--world"),
            ("Repeat", "repeat"),
            ("REPEAT", "repeat-1"),
            ("repeat-1", "repeat-1-1"),
            ("Repeat", "repeat-2"),
            ("A <br> B", "a--b"),
            ("X <!-- hidden --> Y", "x--y"),
        ];
        let markdown = cases.iter().map(|(heading, _)| format!("# {heading}\n\n")).collect::<String>();
        let html = render_markdown(&markdown);
        let actual: Vec<_> = html.split("<h1 id=\"").skip(1)
            .map(|rest| rest.split('"').next().unwrap()).collect();
        let expected: Vec<_> = cases.iter().map(|(_, id)| *id).collect();
        assert_eq!(actual, expected, "heading IDs differ: {html}");
    }

    #[test]
    fn heading_math_and_images_match_starlight_text_extraction() {
        // Expected IDs checked against the local Astro Satteri Markdown processor.
        let html = render_markdown("## before $x+y$ after\n\n## ![alt text](a.png)\n\n## text ![image](a.png) end\n");
        for expected in ["<h2 id=\"before-xy-after\">", "<h2 id=\"\">", "<h2 id=\"text--end\">"] {
            assert!(html.contains(expected), "missing {expected}: {html}");
        }
    }

    #[test]
    fn heading_slugger_unicode_collisions_and_document_reset() {
        let md = "# İ ABC\n\n# é é\n\n# A—B\n\n# Same {#custom}\n\n# Same\n\n# Same\n\n# 😀\n\n# !@#\n";
        let html = render_markdown(md);
        for expected in ["id=\"i̇-abc\"", "id=\"é-é\"", "id=\"ab\"", "id=\"custom\"", "id=\"same\"", "id=\"same-1\"", "id=\"\"", "id=\"-1\""] {
            assert!(html.contains(expected), "missing {expected}: {html}");
        }
        assert!(render_markdown("# Same").contains("id=\"same\""));
    }

    #[test]
    fn reserved_note_relative_markdown_destinations_are_routed() {
        let html = super::render_markdown_with_base(
            "[next](../static/page?x=1&y=2#part) [svg](图.svg#shape) [anchor](#here) [query](?x=1#here) [external](https://example.com/a) ![image](图.svg)",
            Some("api/search.md"),
        );
        for expected in ["href=\"/note?id=static%2Fpage&amp;x=1&amp;y=2#part\"", "href=\"/_rv/asset/api/%E5%9B%BE.svg#shape\"", "href=\"#here\"", "href=\"/note?id=api%2Fsearch.md&amp;x=1#here\"", "href=\"https://example.com/a\"", "src=\"/_rv/asset/api/%E5%9B%BE.svg\""] {
            assert!(html.contains(expected), "missing {expected}: {html}");
        }
        let html = super::render_markdown_with_base("[md](../static/page.md?id=other#x) [encoded](..%2Fstatic%2Fpage.md) [svg-note](diagram.svg?view=note#x) [svg-md](diagram.svg.md?q=1#f)", Some("api/search.md"));
        for expected in ["href=\"/note?id=static%2Fpage.md&amp;id=other#x\"", "href=\"/note?id=static%2Fpage.md\"", "href=\"/_rv/asset/api/diagram.svg?view=note#x\"", "href=\"/api/diagram.svg.md?q=1#f\""] {
            assert!(html.contains(expected), "missing {expected}: {html}");
        }
        let normal = super::render_markdown_with_base("[next](../static/page)", None);
        assert!(normal.contains("href=\"../static/page\""), "{normal}");
        let html = super::render_markdown_with_base(
            "[up](../../ordinary?q=1#f) [escaped](%2FPrivate/secret) [absolute](/api/search) [scheme](mailto:a@example.com) [network](//example.com/x) <a href=\"child\">raw</a>",
            Some("api/search"),
        );
        for expected in ["href=\"/ordinary?q=1#f\"", "href=\"#\"", "href=\"/api/search\"", "href=\"mailto:a@example.com\"", "href=\"//example.com/x\"", "<a href=\"child\">raw</a>"] {
            assert!(html.contains(expected), "missing {expected}: {html}");
        }
    }

    #[test]
    fn code_html_escaping_round_trips_literal_entities() {
        let raw = "\"single ' &quot; &#39; &lt; &amp; < >\"";
        let html = render_markdown(&format!("```unknownlanguage\n{raw}\n```\n"));
        assert!(html.contains("&amp;quot;"), "{html}");
        assert!(html.contains("&amp;#39;"), "{html}");
        assert!(html.contains("&amp;lt;"), "{html}");
        assert!(html.contains("&amp;amp;"), "{html}");
    }

    #[test]
    fn code_blocks_keep_entities_and_indentation() {
        let html = render_markdown("```rust\n    let x = \"&quot; & < >\";\n```\n");
        assert!(html.contains("&amp;quot;"), "literal entity must remain literal: {html}");
        assert!(html.contains("    "), "indentation must survive: {html}");
    }

    #[test]
    fn common_languages_are_rendered_as_code_frames() {
        for lang in ["rust", "python", "javascript", "json", "bash", "yaml"] {
            let markdown = format!("```{lang}\nexample <x> & value\n```\n");
            let html = render_markdown(&markdown);
            assert!(html.contains("class=\"code-frame\""), "missing frame for {lang}: {html}");
            assert!(html.contains("<pre"), "missing code for {lang}: {html}");
            assert!(html.contains("&lt;") && html.contains("&gt;") && html.contains("&amp;"), "unsafe text for {lang}: {html}");
        }
    }

    #[test]
    fn dollar_prices_are_not_math() {
        let html = render_markdown("价格从 $10 到 $20。\n");
        assert!(!html.contains("math-inline"), "prices misread as math: {html}");
        assert!(html.contains("$10") && html.contains("$20"), "{html}");
    }

    #[test]
    fn math_events_preserve_inline_display_and_inline_code() {
        let html = render_markdown("行内 $a < b$。\n\n$$x^2 + y^2$$\n\n`$HOME and $USER`\n");
        assert!(html.contains("<span class=\"math-inline\">$a &lt; b$</span>"), "{html}");
        assert!(html.contains("<span class=\"math-block\">$$x^2 + y^2$$</span>"), "{html}");
        assert!(html.contains("<code>$HOME and $USER</code>"), "{html}");
    }

    #[test]
    fn multiline_display_math_preserves_tex_and_escapes_html() {
        let html = render_markdown("$$\n\\begin{aligned}\na &< b \\\\\nc &= d\n\\end{aligned}\n$$\n");
        assert!(html.contains("class=\"math-block\""), "{html}");
        assert!(html.contains("\\begin{aligned}"), "{html}");
        assert!(html.contains("&amp;&lt;"), "{html}");
        assert!(html.contains("\\end{aligned}"), "{html}");
    }

    #[test]
    fn math_delimiters_in_code_remain_literal() {
        let html = render_markdown("```bash\necho $HOME and $USER\n```\n");
        assert!(html.contains("HOME") && html.contains("USER"), "shell variables changed: {html}");
        assert_eq!(html.matches('$').count(), 2, "dollar signs changed: {html}");
        assert!(!html.contains("math-inline"), "code mistaken for math: {html}");
    }

    #[test]
    fn common_language_tags_resolve_to_real_syntaxes() {
        for lang in ["rust", "python", "javascript", "json", "bash", "yaml"] {
            let syntax = super::SYNTAX_SET.find_syntax_by_token(lang)
                .or_else(|| super::SYNTAX_SET.find_syntax_by_extension(lang));
            assert!(syntax.is_some(), "language tag not recognized: {lang}");
        }
    }

    #[test]
    fn unknown_language_falls_back_to_readable_text() {
        let html = render_markdown("```unknownlanguage\nhello <world>\n```\n");
        assert!(html.contains("hello"));
        assert!(html.contains("&lt;world&gt;"));
        assert!(html.contains("unknownlanguage"));
    }

    #[test]
    fn mermaid_remains_diagram_source() {
        let html = render_markdown("```mermaid\ngraph LR\nA-->B\n```\n");
        assert!(html.contains("class=\"mermaid\""));
        assert!(html.contains("A--&gt;B"));
    }

    #[test]
    fn yaml_frontmatter_is_metadata_not_body() {
        let html = render_markdown("---\ntitle: 示例\ndate: 2026-11-17\ntags: [a, b]\n---\n\n# 正文标题\n\n正文段落\n");
        assert!(!html.contains("title: 示例"), "frontmatter leaked into body: {html}");
        assert!(!html.contains("<h2>"), "frontmatter became a heading: {html}");
        assert!(html.contains("<h1 id=\"正文标题\">正文标题</h1>"), "{html}");
        assert!(html.contains("<p>正文段落</p>"), "{html}");
    }

    #[test]
    fn frontmatter_stripping_is_conservative() {
        let html = render_markdown("---\n\n普通段落\n");
        assert!(html.contains("<hr />") && html.contains("普通段落"), "{html}");
        let html = render_markdown("---\r\ntitle: x\r\n...\r\n# H\r\n");
        assert!(!html.contains("title: x") && html.contains("<h1 id=\"h\">H</h1>"), "{html}");
        let html = render_markdown("前言\n\n---\ntitle: x\n---\n");
        assert!(html.contains("title: x"), "middle block must not be stripped: {html}");
        // Trailing blanks after the opening fence are still a fence.
        let html = render_markdown("---  \ntitle: x\n---\n# H\n");
        assert!(!html.contains("title: x") && html.contains("<h1 id=\"h\">H</h1>"), "{html}");
        // Two rules around prose are not metadata: the prose must survive.
        let html = render_markdown("---\nfoo\n---\n");
        assert!(html.contains("foo") && html.contains("<hr />"), "prose was swallowed: {html}");
        // Flow mappings and comments are valid YAML frontmatter.
        for md in ["---\n{title: x, date: y}\n---\n# H\n", "---\n# 说明\ntitle: x\n---\n# H\n"] {
            let html = render_markdown(md);
            assert!(!html.contains("title: x") && html.contains("<h1 id=\"h\">H</h1>"), "not stripped: {html}");
        }
        // An empty metadata block is still metadata.
        assert_eq!(render_markdown("---\n---\n"), "");
    }

    #[test]
    fn frontmatter_metadata_is_parsed_for_display_only() {
        let md = "---\ntitle: \"示例\"\ndate: 2026-11-01\nupdated: 2026-11-20\nstatus: wip\ntags: [rust, 笔记]\n---\n\n# 正文标题\n";
        let meta = super::parse_meta(md);
        assert_eq!(meta.date.as_deref(), Some("2026-11-01"));
        assert_eq!(meta.updated.as_deref(), Some("2026-11-20"));
        assert_eq!(meta.status.as_deref(), Some("wip"));
        assert_eq!(meta.tags, vec!["rust", "笔记"]);
        let html = super::metadata_html(&meta);
        for expected in ["class=\"note-meta\"", "日期", "2026-11-01", "更新", "2026-11-20", "状态", "wip", "#rust", "#笔记"] {
            assert!(html.contains(expected), "missing {expected}: {html}");
        }
        // The heading keeps its place: metadata is inserted right after it.
        let body = super::render_markdown(md);
        let merged = super::insert_metadata(&body, &html);
        let heading_end = merged.find("</h1>").expect("heading");
        let meta_at = merged.find("class=\"note-meta\"").expect("metadata");
        assert!(meta_at > heading_end, "metadata must follow the heading: {merged}");
        assert!(!merged.contains("title: 示例"), "frontmatter leaked: {merged}");
        assert!(merged.contains("<h1 id=\"正文标题\">正文标题</h1>"), "heading lost: {merged}");
        assert!(merged.contains("</h1><details class=\"note-meta\"") || merged.contains("</h1>\n<details class=\"note-meta\""), "metadata must sit directly under the heading: {merged}");
    }

    #[test]
    fn missing_metadata_fields_produce_no_empty_chips() {
        let meta = super::parse_meta("---\ndate: 2026-10-25\n---\n# H\n");
        let html = super::metadata_html(&meta);
        assert!(html.contains("2026-10-25"));
        for absent in [">更新<", ">状态<", "meta-tag"] { assert!(!html.contains(absent), "empty chip {absent}: {html}"); }
        // No displayable field at all: the page must be untouched.
        for md in ["# H\n\n正文\n", "---\ntitle: x\n---\n# H\n", "---\ndescription: y\n---\n# H\n"] {
            let meta = super::parse_meta(md);
            assert!(member_is_empty(&meta), "unexpected metadata for {md}");
            assert_eq!(super::metadata_html(&meta), "");
            assert_eq!(super::insert_metadata("<h1>H</h1>", ""), "<h1>H</h1>");
        }
        // A multi-line YAML list is ignored rather than guessed at.
        let meta = super::parse_meta("---\ntags:\n  - a\n  - b\n---\n");
        assert!(meta.tags.is_empty(), "block list must not become tags: {meta:?}");
        // An empty tag list adds nothing.
        let meta = super::parse_meta("---\ntags: []\n---\n");
        assert!(meta.tags.is_empty());
        assert_eq!(super::metadata_html(&meta), "");
        // A bare scalar is not a YAML list: do not invent tags by splitting commas.
        for bare in ["---\ntags: a, b\n---\n", "---\ntags: rust\n---\n"] {
            assert!(super::parse_meta(bare).tags.is_empty(), "bare tags must be ignored: {bare}");
        }
        // Present-but-empty scalars must not become label-only chips either.
        let meta = super::parse_meta("---\ndate: 2026-01-01\nupdated: \"\"\nstatus: \"   \"\ntags: [\"\"]\n---\n# H\n");
        let html = super::metadata_html(&meta);
        assert!(html.contains("2026-01-01"), "{html}");
        for empty in [">更新<", ">状态<", "meta-tag"] { assert!(!html.contains(empty), "empty value rendered as {empty}: {html}"); }
    }

    #[test]
    fn metadata_values_are_escaped_and_never_rendered_as_body() {
        let meta = super::parse_meta("---\ndate: \"<b>2026-01-01</b>\"\nstatus: a & b\ntags: [\"x<y\", \"z&w\"]\n---\n# H\n");
        let html = super::metadata_html(&meta);
        for unsafe_fragment in ["<b>", "a & b", "x<y", "z&w"] {
            assert!(!html.contains(unsafe_fragment), "unescaped {unsafe_fragment}: {html}");
        }
        for expected in ["&lt;b&gt;2026-01-01&lt;/b&gt;", "a &amp; b", "x&lt;y", "z&amp;w"] {
            assert!(html.contains(expected), "missing {expected}: {html}");
        }
        // Metadata must never add a heading of its own.
        assert!(!html.contains("<h1") && !html.contains("<h2"));
    }

    fn member_is_empty(meta: &super::NoteMeta) -> bool {
        meta.date.is_none() && meta.updated.is_none() && meta.status.is_none() && meta.tags.is_empty()
    }

    #[test]
    fn byte_order_mark_never_reaches_the_body_or_the_title() {
        let html = render_markdown("\u{feff}# 标题\n\n正文\n");
        assert!(html.contains("<h1 id=\"标题\">标题</h1>"), "{html}");
        let html = render_markdown("\u{feff}---\ntitle: x\n---\n# 标题\n");
        assert!(!html.contains("title: x") && html.contains("<h1 id=\"标题\">"), "{html}");
    }
}

fn highlight_code_blocks(html: &str) -> String {
    // 逐段扫描 <pre><code class="language-LANG">...</code></pre>
    let mut out = String::new();
    let mut rest = html;
    const START: &str = "<pre><code class=\"language-";
    while let Some(pos) = rest.find(START) {
        out.push_str(&rest[..pos]);
        let after = &rest[pos + START.len()..];
        let Some(q) = after.find('"') else {
            out.push_str(&rest[pos..]);
            return out;
        };
        let lang = &after[..q];
        let Some(code_start) = after[q..].find('>') else {
            out.push_str(&rest[pos..]);
            return out;
        };
        let code_start = q + code_start + 1;
        let Some(code_end) = after[code_start..].find("</code></pre>") else {
            out.push_str(&rest[pos..]);
            return out;
        };
        let code = &after[code_start..code_start + code_end];
        let code = code.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&");

        // mermaid 代码块：交给前端 mermaid.js 渲染，不做 syntect 高亮
        if lang.eq_ignore_ascii_case("mermaid") {
            out.push_str("<div class=\"mermaid\">");
            out.push_str(&escape_html(&code));
            out.push_str("</div>");
            rest = &after[code_start + code_end + "</code></pre>".len()..];
            continue;
        }

        let theme = &THEME_SET.themes["base16-ocean.dark"];
        let syntax = SYNTAX_SET
            .find_syntax_by_token(lang)
            .or_else(|| SYNTAX_SET.find_syntax_by_extension(lang))
            .unwrap_or_else(|| SYNTAX_SET.find_syntax_plain_text());
        let highlighted = highlighted_html_for_string(&code, &SYNTAX_SET, syntax, theme)
            .unwrap_or_else(|_| format!("<pre>{}</pre>", escape_html(&code)));
        out.push_str("<div class=\"code-frame\">");
        out.push_str(&format!("<div class=\"code-lang\">{}</div>", escape_html(lang)));
        out.push_str(&highlighted);
        out.push_str("</div>");

        rest = &after[code_start + code_end + "</code></pre>".len()..];
    }
    out.push_str(rest);
    out
}
