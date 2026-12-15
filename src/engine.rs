use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;
use tantivy::collector::{Count, TopDocs};
use tantivy::query::{BooleanQuery, BoostQuery, Occur, Query, QueryParser, TermQuery};
use tantivy::schema::{IndexRecordOption, Schema, TextFieldIndexing, TextOptions, STORED};
use tantivy::tokenizer::{LowerCaser, TextAnalyzer};
use tantivy::schema::Value;
use tantivy::{doc, Index, IndexReader, IndexWriter, TantivyDocument};
use tantivy_jieba::JiebaTokenizer;
use tantivy::query_grammar::{UserInputAst, UserInputLeaf};

fn references_internal_path(ast: &UserInputAst) -> bool {
    match ast {
        UserInputAst::Clause(children) => children.iter().any(|(_, child)| references_internal_path(child)),
        UserInputAst::Boost(child, _) => references_internal_path(child),
        UserInputAst::Leaf(leaf) => {
            let field = match leaf.as_ref() {
                UserInputLeaf::Literal(literal) => literal.field_name.as_deref(),
                UserInputLeaf::Range { field, .. } | UserInputLeaf::Set { field, .. }
                | UserInputLeaf::Regex { field, .. } => field.as_deref(),
                UserInputLeaf::Exists { field } => Some(field.as_str()),
                UserInputLeaf::All => None,
            };
            field.is_some_and(|name| name == "_relative_path_index" || name.starts_with("_relative_path_index."))
        }
    }
}

/// Maximum UTF-8 byte length of a decoded search query.
pub const MAX_SEARCH_QUERY_BYTES: usize = 4096;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Doc {
    pub id: String,
    pub title: String,
    pub url: String,
    pub category: String,
    pub content: String,
    /// 文件 mtime（UNIX 纪元起的毫秒数）。None = 不可读，排同组末尾。
    /// 符号链接跟随目标（fs::metadata）；不读 frontmatter。
    #[serde(default)]
    pub mtime: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SidebarDoc {
    pub id: String,
    pub title: String,
    pub url: String,
    pub category: String,
    #[serde(default)]
    pub mtime: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Hit {
    pub id: String,
    pub title: String,
    pub url: String,
    pub category: String,
    pub snippet: String,
    pub score: f64,
}

/// 搜索响应契约：total 与 hits 出自同一最终查询（含 verify 过滤），
/// terms 是服务端实际用于摘要的词表（已跳过紧跟 : 的字段前缀词）。
#[derive(Debug, Clone, Serialize)]
pub struct SearchResults {
    pub total: usize,
    pub hits: Vec<Hit>,
    pub terms: Vec<String>,
}

impl SearchResults {
    fn empty() -> Self { Self { total: 0, hits: Vec::new(), terms: Vec::new() } }
}

/// 基于 tantivy + tantivy-jieba 的搜索引擎。
/// BM25 / 倒排索引 / 增量删除 / 字段加权 / 中文分词全部由成熟库承担，
/// 本模块只负责：文档模型转换、字段 boost、snippet 生成、阈值重建。
pub struct SearchEngine {
    index: Index,
    reader: IndexReader,
    schema: Schema,
    fields: Fields,
    n_docs: usize,
    change_count: usize,
    rebuild_threshold: usize,
    root: std::path::PathBuf,
    exclusions: Vec<String>,
    /// 内容根内的文件链接：(链接路径, 解析后的真实路径)。目标变更时用它同步别名文档。
    linked: Vec<(std::path::PathBuf, std::path::PathBuf)>,
}

struct Fields {
    title: tantivy::schema::Field,
    category: tantivy::schema::Field,
    path: tantivy::schema::Field,
    content: tantivy::schema::Field,
    id: tantivy::schema::Field,
    data: tantivy::schema::Field,
    verify: tantivy::schema::Field,
}

impl SearchEngine {
    pub fn new() -> Self {
        let mut sb = Schema::builder();
        let tok = TextOptions::default()
            .set_indexing_options(
                TextFieldIndexing::default()
                    .set_tokenizer("jieba")
                    .set_index_option(IndexRecordOption::WithFreqsAndPositions),
            )
            .set_stored();
        let title = sb.add_text_field("title", tok.clone());
        let category = sb.add_text_field("category", tok.clone());
        let path = sb.add_text_field("_relative_path_index", tok.clone());
        // The stored JSON already contains the full text for snippets.
        let content = sb.add_text_field("content", TextOptions::default().set_indexing_options(
            TextFieldIndexing::default().set_tokenizer("jieba").set_index_option(IndexRecordOption::WithFreqsAndPositions),
        ));
        let id = sb.add_text_field("id", tantivy::schema::STRING | STORED);
        let data = sb.add_text_field("data", STORED);
        let verify = sb.add_text_field("verify", tantivy::schema::STRING);
        let schema = sb.build();

        let index = Index::create_in_ram(schema.clone());
        index
            .tokenizers()
            .register("jieba", TextAnalyzer::builder(JiebaTokenizer::new()).filter(LowerCaser).build());

        let reader = index.reader().expect("reader");
        Self {
            index,
            reader,
            schema,
            fields: Fields { title, category, path, content, id, data, verify },
            n_docs: 0,
            change_count: 0,
            rebuild_threshold: 2000,
            root: std::path::PathBuf::new(),
            exclusions: vec!["Private".to_string()],
            linked: Vec::new(),
        }
    }

    /// 收集内容根下的 Markdown 文件。
    ///
    /// 符号链接按内容根边界决定是否跟随：只有解析结果仍落在根内、且不跨过隐藏或
    /// 排除目录的链接才算内容（跨根挂载由内容根本身承担）。每个真实目录只遍历一次，
    /// 所以链接环不会无限递归，指向已遍历目录的链接也不会重复产出文档 id。
    /// 收集内容根下的 Markdown 文件，并返回根内文件链接的 (链接路径, 真实目标) 对。
    pub fn walk_with_links(dir: &Path, exclusions: &[String]) -> std::io::Result<(Vec<std::path::PathBuf>, Vec<(std::path::PathBuf, std::path::PathBuf)>)> {
        let mut out = Vec::new();
        let mut links = Vec::new();
        let root = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
        let mut visited: HashSet<std::path::PathBuf> = HashSet::new();
        // 链接是否可以被当作内容：解析后仍在根内，且不落在隐藏/排除目录里。
        fn link_target(path: &Path, root: &Path, ex: &[String]) -> Option<std::path::PathBuf> {
            let resolved = path.canonicalize().ok()?;
            let relative = resolved.strip_prefix(root).ok()?;
            let allowed = relative.components().all(|part| match part {
                std::path::Component::Normal(name) => {
                    let name = name.to_string_lossy();
                    !name.starts_with('.') && !ex.iter().any(|item| item.eq_ignore_ascii_case(&name))
                }
                _ => false,
            });
            allowed.then_some(resolved)
        }
        fn rec(
            dir: &Path,
            root: &Path,
            visited: &mut HashSet<std::path::PathBuf>,
            out: &mut Vec<std::path::PathBuf>,
            links: &mut Vec<(std::path::PathBuf, std::path::PathBuf)>,
            ex: &[String],
            root_level: bool,
        ) -> std::io::Result<()> {
            if !visited.insert(dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf())) { return Ok(()); }
            let entries = match std::fs::read_dir(dir) {
                Ok(entries) => entries,
                Err(e) if !root_level && e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(e) => return Err(e),
            };
            let mut items = Vec::new();
            for entry in entries {
                match entry {
                    Ok(entry) => items.push(entry),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(e) => return Err(e),
                }
            }
            // 真实条目排在链接之前：指向已遍历目录的链接不会抢走真实路径的 id。
            items.sort_by_key(|entry| (entry.file_type().map(|kind| kind.is_symlink()).unwrap_or(false), entry.file_name()));
            for e in items {
                let p = e.path();
                let name = e.file_name().to_string_lossy().to_lowercase();
                if name.starts_with('.') || ex.iter().any(|x| x.eq_ignore_ascii_case(&name)) { continue; }
                let link = e.file_type().map(|kind| kind.is_symlink()).unwrap_or(false);
                // 跟随链接看它指向什么；断链与不可读目标都不算内容。
                let target = match std::fs::metadata(&p) {
                    Ok(metadata) => metadata,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    // 断链、自环（ELOOP）、目标不可读：链接本身不是内容，跳过而不是
                    // 让整次扫描失败（否则一个环就能让服务起不来、重建永远失败）。
                    Err(_) if link => continue,
                    Err(e) => return Err(e),
                };
                if target.is_dir() {
                    if link && link_target(&p, root, ex).is_none() { continue; }
                    rec(&p, root, visited, out, links, ex, false)?;
                } else if target.is_file()
                    && p.extension()
                        .map(|x| x == "md" || x == "html")
                        .unwrap_or(false)
                {
                    if link {
                        match link_target(&p, root, ex) {
                            Some(resolved) => links.push((p.clone(), resolved)),
                            None => continue,
                        }
                    }
                    out.push(p);
                }
            }
            Ok(())
        }
        rec(dir, &root, &mut visited, &mut out, &mut links, exclusions, true)?;
        Ok((out, links))
    }

    pub fn doc_from_file(file: &Path, root: &Path) -> std::io::Result<Doc> {
        let raw = String::from_utf8(std::fs::read(file)?)
            .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
        let relative = file.strip_prefix(root).unwrap_or(file).to_string_lossy();
        // 规范 id 保留完整文件后缀：foo.md 与 foo.html 各自是独立文档，地址不再靠猜格式。
        let id = relative.replace('\\', "/");
        let fallback_title = file.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| id.clone());
        let (title, content) = if id.ends_with(".html") {
            let extracted = crate::html::extract(&raw, &fallback_title);
            (extracted.title, extracted.text)
        } else {
            // Frontmatter is metadata: keep it out of both the index and snippet text.
            let body = crate::render::strip_frontmatter(&raw);
            let title = body.lines().find_map(|l| l.strip_prefix("# ").map(|s| s.trim().replace("**", "")))
                .unwrap_or(fallback_title);
            (title, body.to_string())
        };
        let category = id.split('/').next().unwrap_or("概览").to_string();
        let url = crate::verify::note_url(&id);
        let mtime = Self::file_mtime(file);
        Ok(Doc { id, title, url, category, content, mtime })
    }

    /// 文件 mtime（UNIX 纪元起的毫秒数）。fs::metadata 跟随符号链接，取目标 mtime；
    /// 元数据不可读（或早于纪元）记为 None，排序时置于同组末尾，不 panic。
    fn file_mtime(file: &Path) -> Option<u64> {
        let modified = std::fs::metadata(file).ok()?.modified().ok()?;
        let since_epoch = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
        Some(since_epoch.as_millis() as u64)
    }

    fn make_document(&self, d: &Doc) -> TantivyDocument {
        let f = &self.fields;
        let json = serde_json::to_string(d).unwrap();
        doc!(
            f.title => d.title.as_str(),
            f.category => d.category.as_str(),
            f.path => d.id.as_str(),
            f.content => d.content.as_str(),
            f.id => d.id.as_str(),
            f.verify => if crate::verify::is_verify(&d.id) { "yes" } else { "no" },
            f.data => json.as_str()
        )
    }

    /// 从零构建（净减发生在这一层：磁盘文档全量重建干净索引）
    pub fn build_from_dir(&mut self, root: &Path, exclusions: &[String]) -> std::io::Result<usize> {
        self.root = root.to_path_buf();
        self.exclusions = exclusions.to_vec();

        // tantivy 的 RAM index 无法原地清空，重建即新建 Index/Reader/Writer
        let mut sb = Schema::builder();
        let tok = TextOptions::default()
            .set_indexing_options(
                TextFieldIndexing::default()
                    .set_tokenizer("jieba")
                    .set_index_option(IndexRecordOption::WithFreqsAndPositions),
            )
            .set_stored();
        let title = sb.add_text_field("title", tok.clone());
        let category = sb.add_text_field("category", tok.clone());
        let path = sb.add_text_field("_relative_path_index", tok.clone());
        // The stored JSON already contains the full text for snippets.
        let content = sb.add_text_field("content", TextOptions::default().set_indexing_options(
            TextFieldIndexing::default().set_tokenizer("jieba").set_index_option(IndexRecordOption::WithFreqsAndPositions),
        ));
        let id = sb.add_text_field("id", tantivy::schema::STRING | STORED);
        let data = sb.add_text_field("data", STORED);
        let verify = sb.add_text_field("verify", tantivy::schema::STRING);
        let schema = sb.build();
        let index = Index::create_in_ram(schema.clone());
        index.tokenizers().register("jieba", TextAnalyzer::builder(JiebaTokenizer::new()).filter(LowerCaser).build());

        let mut writer: IndexWriter = index.writer(200_000_000).map_err(std::io::Error::other)?;
        let mut n = 0;
        let (files, links) = Self::walk_with_links(root, exclusions)?;
        self.linked = links;
        for file in files {
            let d = match Self::doc_from_file(&file, root) {
                Ok(d) => d,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) if Self::is_invalid_utf8(&e) => {
                    eprintln!("[rv] warning: skipping invalid UTF-8 document {}: {e}", file.display());
                    continue;
                }
                Err(e) => return Err(e),
            };
            {
                let f = Fields { title, category, path, content, id, data, verify };
                let json = serde_json::to_string(&d).map_err(std::io::Error::other)?;
                writer.add_document(doc!(
                    f.title => d.title.as_str(),
                    f.category => d.category.as_str(),
                    f.path => d.id.as_str(),
                    f.content => d.content.as_str(),
                    f.id => d.id.as_str(),
                    f.verify => if crate::verify::is_verify(&d.id) { "yes" } else { "no" },
                    f.data => json.as_str()
                )).map_err(std::io::Error::other)?;
                n += 1;
            }
        }
        writer.commit().map_err(std::io::Error::other)?;
        let reader = index.reader().map_err(std::io::Error::other)?;

        self.index = index;
        self.reader = reader;
        self.schema = schema;
        self.fields = Fields { title, category, path, content, id, data, verify };
        self.n_docs = n;
        self.change_count = 0;
        Ok(n)
    }

    fn is_invalid_utf8(error: &std::io::Error) -> bool {
        error.get_ref().is_some_and(|cause| cause.is::<std::string::FromUtf8Error>())
    }

    /// 增量更新：tantivy 用 delete_term 精确删除（无墓碑残留到查询层）
    pub fn upsert(&mut self, file: &Path, root: &Path) -> Option<String> {
        let d = match Self::doc_from_file(file, root) {
            Ok(doc) => doc,
            Err(error) if Self::is_invalid_utf8(&error) => {
                eprintln!("[rv] warning: skipping invalid UTF-8 document {}: {error}", file.display());
                return self.remove_file(file, root);
            }
            Err(_) => return None,
        };
        self.track_link(file);
        let mut writer: IndexWriter<TantivyDocument> = self.index.writer(200_000_000).ok()?;
        let term = tantivy::Term::from_field_text(self.fields.id, &d.id);
        writer.delete_term(term);
        let document = self.make_document(&d);
        writer.add_document(document).ok()?;
        writer.commit().ok()?;
        self.reader.reload().ok()?;
        self.change_count += 1;
        Some(d.id)
    }

    pub fn remove_file(&mut self, file: &Path, root: &Path) -> Option<String> {
        // A deleted link must leave the registry too, otherwise the next change of
        // its ex-target keeps trying to refresh a document that no longer exists.
        self.linked.retain(|(link, _)| link != file);
        let relative = file.strip_prefix(root).unwrap_or(file).to_string_lossy();
        let id = relative.replace('\\', "/");
        let mut writer: IndexWriter<TantivyDocument> = self.index.writer(200_000_000).ok()?;
        writer.delete_term(tantivy::Term::from_field_text(self.fields.id, &id));
        writer.commit().ok()?;
        self.reader.reload().ok()?;
        self.change_count += 1;
        Some(id)
    }

    /// 增量索引时同步链接登记表：链接新增/改指向时记下它，普通文档覆盖同名登记。
    fn track_link(&mut self, file: &Path) {
        self.linked.retain(|(link, _)| link != file);
        let is_link = std::fs::symlink_metadata(file)
            .map(|meta| meta.file_type().is_symlink())
            .unwrap_or(false);
        if !is_link { return; }
        if let Ok(target) = file.canonicalize() {
            self.linked.push((file.to_path_buf(), target));
        }
    }

    /// 指向同一内容的链接文档：目标变更后据此同步别名，避免静默过期。
    pub fn linked_to(&self, file: &Path) -> Vec<std::path::PathBuf> {
        if self.linked.is_empty() { return Vec::new(); }
        let target = file.canonicalize().ok();
        self.linked.iter()
            .filter(|(_, resolved)| resolved == file || target.as_deref() == Some(resolved.as_path()))
            .map(|(link, _)| link.clone())
            .collect()
    }

    pub fn needs_rebuild(&self) -> bool {
        self.change_count > self.rebuild_threshold.max(self.n_docs / 4)
    }

    pub fn search(&self, term: &str, limit: usize, show_verify: bool) -> SearchResults {
        // Guard every caller before parsing, trimming, or tokenizing the query.
        if term.len() > MAX_SEARCH_QUERY_BYTES || term.trim().is_empty() { return SearchResults::empty(); }
        let searcher = self.reader.searcher();
        let mut parser = QueryParser::for_index(&self.index, vec![self.fields.title, self.fields.category, self.fields.path, self.fields.content]);
        parser.set_field_boost(self.fields.title, 5.0);
        parser.set_field_boost(self.fields.category, 2.0);
        parser.set_field_boost(self.fields.path, 1.0);
        parser.set_field_boost(self.fields.content, 1.0);
        let Some(mut analyzer) = self.index.tokenizers().get("jieba") else { return SearchResults::empty() };
        let mut stream = analyzer.token_stream(term.trim());
        let mut snippet_terms: Vec<String> = Vec::new();
        let mut fallback_terms: Vec<String> = Vec::new();
        while stream.advance() {
            let token = &stream.token().text;
            if !token.chars().any(char::is_alphanumeric)
                || matches!(token.as_str(), "and" | "or" | "not") { continue; }
            if !fallback_terms.contains(token) { fallback_terms.push(token.clone()); }
            if !term.trim().get(stream.token().offset_to..).is_some_and(|rest| rest.starts_with(':'))
                && !snippet_terms.contains(token) { snippet_terms.push(token.clone()); }
            if fallback_terms.len() == 64 { break; }
        }
        let query = match tantivy::query_grammar::parse_query(term.trim()).ok()
            .filter(|ast| !references_internal_path(ast))
            .and_then(|_| parser.parse_query(term.trim()).ok()) {
            Some(query) => query,
            None => {
                // Search terms can be private; never include them in logs.
                tracing::warn!("search query syntax is invalid; using analyzed terms");
                let mut clauses: Vec<(Occur, Box<dyn Query>)> = Vec::new();
                for token in &fallback_terms {
                    for (field, boost) in [(self.fields.title, 5.0), (self.fields.category, 2.0), (self.fields.path, 1.0), (self.fields.content, 1.0)] {
                        let term = tantivy::Term::from_field_text(field, token);
                        let query = TermQuery::new(term, IndexRecordOption::WithFreqs);
                        clauses.push((Occur::Should, Box::new(BoostQuery::new(Box::new(query), boost))));
                    }
                }
                if clauses.is_empty() { return SearchResults::empty(); }
                Box::new(BooleanQuery::new(clauses))
            }
        };
        if limit == 0 { return SearchResults::empty(); }
        // Exclude verify documents in the query, before collecting scored hits.
        let query: Box<dyn Query> = if show_verify { query } else {
            let verify = TermQuery::new(tantivy::Term::from_field_text(self.fields.verify, "yes"), IndexRecordOption::Basic);
            Box::new(BooleanQuery::new(vec![(Occur::Must, query), (Occur::MustNot, Box::new(verify))]))
        };
        let Ok(top) = searcher.search(&query, &TopDocs::with_limit(limit).order_by_score()) else { return SearchResults::empty(); };
        // 总数与命中同口径：对同一最终查询（含 verify 过滤）计数，不为计数放宽语义。
        let total = searcher.search(&query, &Count).unwrap_or(0);
        let hits = top.into_iter()
            .filter_map(|(score, addr)| {
                let d: TantivyDocument = searcher.doc(addr).ok()?;
                let json = d.get_first(self.fields.data)?.as_str()?;
                let doc: Doc = serde_json::from_str(json).ok()?;
                if !show_verify && crate::verify::is_verify(&doc.id) { return None; }
                Some(Hit {
                    id: doc.id.clone(),
                    title: doc.title,
                    url: doc.url,
                    category: doc.category,
                    snippet: make_snippet_terms(&doc.content, &snippet_terms),
                    score: score as f64,
                })
            })
            .take(limit)
            .collect();
        SearchResults { total, hits, terms: snippet_terms }
    }

    pub fn doc_count(&self) -> usize {
        self.reader.searcher().num_docs() as usize
    }
    /// Counts verification documents without building sidebar payloads or
    /// taking the index lock again — safe to call while already holding it.
    pub fn verify_count(&self) -> usize {
        let searcher = self.reader.searcher();
        let mut count = 0;
        for (seg_ord, segment) in searcher.segment_readers().iter().enumerate() {
            for doc_id in 0..segment.max_doc() {
                if segment.is_deleted(doc_id) { continue; }
                let addr = tantivy::DocAddress::new(seg_ord as u32, doc_id);
                if let Ok(doc) = searcher.doc::<TantivyDocument>(addr) {
                    if let Some(id) = doc.get_first(self.fields.id).and_then(|value| value.as_str()) {
                        if crate::verify::is_verify(id) { count += 1; }
                    }
                }
            }
        }
        count
    }

    pub fn all_docs(&self) -> Vec<SidebarDoc> {
        let searcher = self.reader.searcher();
        let mut out = Vec::new();
        // 遍历所有 segment（增量写入会产生多个 segment，不能只读 segment 0）
        for (seg_ord, seg_reader) in searcher.segment_readers().iter().enumerate() {
            let seg_ord = seg_ord as u32;
            for doc_id in 0..seg_reader.max_doc() {
                if seg_reader.is_deleted(doc_id) { continue; }
                let addr = tantivy::DocAddress::new(seg_ord, doc_id);
                if let Ok(d) = searcher.doc::<TantivyDocument>(addr) {
                    if let Some(json) = d.get_first(self.fields.data).and_then(|v| v.as_str()) {
                        if let Ok(doc) = serde_json::from_str::<SidebarDoc>(json) { out.push(doc); }
                    }
                }
            }
        }
        // 分类内按 mtime 倒序；None（不可读）排同组末尾；同 mtime 回退标题升序保证确定性。
        // 分类间顺序由 sidebar_handler 的固定分组决定，这里只定组内顺序。
        out.sort_by(|a, b| b.mtime.cmp(&a.mtime).then_with(|| a.title.cmp(&b.title)));
        out
    }
}

#[cfg(test)]
mod tests {
    use super::SearchEngine;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn search_indexes_relative_paths_through_rebuild_and_updates() {
        let dir = std::env::temp_dir().join(format!("rust-viewer-path-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        let root = dir.as_path();
        let nested = root.join("notes/deepkeyword");
        fs::create_dir_all(&nested).unwrap();
        let file = nested.join("webui.md");
        fs::write(&file, "# Ordinary title\nOrdinary content").unwrap();
        let html = nested.join("htmlkeyword.html");
        fs::write(&html, "<title>Ordinary</title><p>Content</p>").unwrap();
        let mut engine = SearchEngine::new();
        engine.build_from_dir(root, &[]).unwrap();
        assert_eq!(engine.search("WEBUI", 10, false).hits[0].id, "notes/deepkeyword/webui.md");
        let html_hit = engine.search("htmlkeyword", 10, false).hits.remove(0);
        assert_eq!(html_hit.id, "notes/deepkeyword/htmlkeyword.html");
        assert_eq!(html_hit.url, crate::verify::note_url(&html_hit.id));
        assert_eq!(engine.search("deepkeyword", 10, false).total, 2);
        assert_eq!(engine.search("\"webui", 10, false).total, 1);
        let content_file = nested.join("ordinary.md");
        fs::write(&content_file, "# Ordinary title\nwebui").unwrap();
        engine.upsert(&content_file, root).unwrap();
        assert_eq!(engine.search("webui", 10, false).total, 2);
        assert_eq!(engine.search("content:webui", 10, false).total, 1);
        assert_eq!(engine.search("path:webui", 10, false).total, 2);
        assert_eq!(engine.search("_relative_path_index:webui", 10, false).total, 2);
        assert_eq!(engine.search("_relative_path_index : webui", 10, false).total, 2);
        assert_eq!(engine.search("_relative_path_index:(webui)", 10, false).total, 2);
        assert!(engine.search("_relative_path_index:*", 10, false).hits.is_empty());
        for query in ["_relative_path_index:[webui TO webui]", "_relative_path_index: IN [webui]", "_relative_path_index.extra:webui"] {
            let hits = engine.search(query, 10, false).hits;
            assert!(hits.iter().any(|hit| hit.id.ends_with("ordinary.md")), "query {query}");
        }
        assert!(engine.search("_relative_path_index:webui OR content:webui", 10, false).hits.iter().any(|hit| hit.id.ends_with("ordinary.md")));
        assert_eq!(engine.search("title:webui", 10, false).total, 0);
        assert_eq!(engine.search("+webui +ordinary", 10, false).total, 2);
        assert_eq!(engine.search("\"webui\"", 10, false).total, 2);
        assert_eq!(engine.search("_relative_path_index\\:webui", 10, false).total, 0);
        fs::remove_file(&content_file).unwrap();
        engine.remove_file(&content_file, root).unwrap();
        let added = nested.join("newkeyword.md");
        fs::write(&added, "# Ordinary title\nOrdinary content").unwrap();
        engine.upsert(&added, root).unwrap();
        assert_eq!(engine.search("newkeyword", 10, false).total, 1);
        let renamed = nested.join("renamedkeyword.md");
        fs::rename(&added, &renamed).unwrap();
        engine.remove_file(&added, root).unwrap();
        engine.upsert(&renamed, root).unwrap();
        assert_eq!(engine.search("newkeyword", 10, false).total, 0);
        assert_eq!(engine.search("renamedkeyword", 10, false).total, 1);
        fs::remove_file(&file).unwrap();
        engine.remove_file(&file, root).unwrap();
        assert_eq!(engine.search("webui", 10, false).total, 0);
        let verify = nested.join("webui.verify.md");
        fs::write(&verify, "# Ordinary title\nOrdinary content").unwrap();
        engine.upsert(&verify, root).unwrap();
        assert_eq!(engine.search("webui", 10, false).total, 0);
        assert_eq!(engine.search("webui", 10, true).total, 1);
        engine.build_from_dir(root, &[]).unwrap();
        assert_eq!(engine.search("newkeyword", 10, false).total, 0);
        assert_eq!(engine.search("renamedkeyword", 10, false).total, 1);
        assert_eq!(engine.search("webui", 10, true).total, 1);
        assert_eq!(engine.search("webui", 10, false).total, 0);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn malformed_queries_fall_back_to_analyzed_terms() {
        use tantivy::{IndexWriter, TantivyDocument};
        let engine = SearchEngine::new();
        let mut writer: IndexWriter<TantivyDocument> = engine.index.writer_with_num_threads(1, 50_000_000).unwrap();
        for (id, content) in [("normal", "RustAlpha 并发控制 C++"), ("normal.verify", "RustAlpha 并发控制 C++"), ("other", "RustBeta")] {
            let doc = super::Doc { id: id.into(), title: "example".into(), url: format!("/{id}"), category: "test".into(), content: content.into(), mtime: None };
            writer.add_document(engine.make_document(&doc)).unwrap();
        }
        writer.commit().unwrap();
        engine.reader.reload().unwrap();
        for query in ["\"RustAlpha", "(RustAlpha", "RustAlpha)", "\"并发控制", "\"C++", "\"RUSTALPHA", "\"RustAlpha AND"] {
            let hits = engine.search(query, 1, false).hits;
            assert_eq!(hits.len(), 1, "query {query:?}");
            assert_eq!(hits[0].id, "normal", "query {query:?}");
            assert_eq!(engine.search(query, 10, true).hits.len(), 2, "query {query:?}");
        }
        assert!(engine.search("\"", 10, true).hits.is_empty());
        assert!(engine.search("\" AND OR NOT", 10, true).hits.is_empty());
        assert!(engine.search("\"NoSuchWord AND", 10, true).hits.is_empty());
        let long = super::Doc { id: "long".into(), title: "example".into(), url: "/long".into(), category: "test".into(), content: format!("{} SnippetTarget", "padding ".repeat(40)), mtime: None };
        writer.add_document(engine.make_document(&long)).unwrap();
        writer.commit().unwrap();
        engine.reader.reload().unwrap();
        assert!(engine.search("\"SnippetTarget", 10, true).hits[0].snippet.contains("SnippetTarget"));
        let repeated = format!("\"{}", "RustAlpha ".repeat(400));
        assert_eq!(engine.search(&repeated, 10, true).hits.len(), 2);
        let oversized = format!("\"{}", "RustAlpha ".repeat(10_000));
        assert!(engine.search(&oversized, 10, true).hits.is_empty());
        assert!(engine.search("RustAlpha AND RustBeta", 10, true).hits.is_empty());
        assert_eq!(engine.search("RustAlpha OR RustBeta", 10, true).hits.len(), 3);
    }

    #[test]
    fn invalid_data_io_error_is_not_mistaken_for_utf8_decode_failure() {
        let io_error = std::io::Error::new(std::io::ErrorKind::InvalidData, "unrelated I/O error");
        assert!(!SearchEngine::is_invalid_utf8(&io_error));
        let utf8_error = String::from_utf8(vec![0xff]).unwrap_err();
        let decode_error = std::io::Error::new(std::io::ErrorKind::InvalidData, utf8_error);
        assert!(SearchEngine::is_invalid_utf8(&decode_error));
    }

    #[test]
    fn deleted_documents_disappear_from_sidebar_and_search() {
        let root = std::env::temp_dir().join(format!("rust-viewer-delete-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&root).unwrap();
        let first = root.join("first.md");
        let second = root.join("second.md");
        fs::write(&first, "# UniqueFirst").unwrap();
        fs::write(&second, "# UniqueSecond").unwrap();
        let mut engine = SearchEngine::new();
        engine.build_from_dir(&root, &[]).unwrap();
        fs::remove_file(&first).unwrap();
        engine.remove_file(&first, &root).unwrap();
        let ids: Vec<_> = engine.all_docs().into_iter().map(|d| d.id).collect();
        assert_eq!(ids, vec!["second.md"]);
        assert!(engine.search("UniqueFirst", 10, true).hits.is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn sidebar_skips_deleted_ids_without_losing_later_documents() {
        use tantivy::{schema::Value, DocAddress, IndexWriter, TantivyDocument};
        let engine = SearchEngine::new();
        let mut writer: IndexWriter<TantivyDocument> = engine.index.writer_with_num_threads(1, 50_000_000).unwrap();
        for id in ["first", "middle", "last"] {
            let d = super::Doc { id: id.into(), title: id.into(), url: format!("/{id}"), category: id.into(), content: id.into(), mtime: None };
            writer.add_document(engine.make_document(&d)).unwrap();
        }
        writer.commit().unwrap();
        engine.reader.reload().unwrap();
        writer.delete_term(tantivy::Term::from_field_text(engine.fields.id, "middle"));
        writer.commit().unwrap();
        engine.reader.reload().unwrap();
        let searcher = engine.reader.searcher();
        assert_eq!(searcher.segment_readers().len(), 1);
        let segment = &searcher.segment_readers()[0];
        assert_eq!(segment.max_doc(), 3);
        let ids: Vec<String> = (0..segment.max_doc()).filter(|&i| !segment.is_deleted(i)).map(|i| {
            let d: TantivyDocument = searcher.doc(DocAddress::new(0, i)).unwrap();
            d.get_first(engine.fields.id).unwrap().as_str().unwrap().to_string()
        }).collect();
        assert_eq!(ids.len(), 2);
        let mut actual: Vec<_> = engine.all_docs().into_iter().map(|d| d.id).collect();
        actual.sort();
        assert_eq!(actual, vec!["first", "last"]);
    }

    #[test]
    fn concurrent_search_and_updates_finish_with_latest_content() {
        use std::sync::{Arc, RwLock, mpsc};
        use std::time::Duration;
        let root = std::env::temp_dir().join(format!("rust-viewer-concurrent-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&root).unwrap();
        let file = root.join("note.md");
        fs::write(&file, "# Initial\nInitial content").unwrap();
        let mut engine = SearchEngine::new();
        engine.build_from_dir(&root, &[]).unwrap();
        let engine = Arc::new(RwLock::new(engine));
        let (tx, rx) = mpsc::channel();
        for _ in 0..3 {
            let engine = engine.clone();
            let tx = tx.clone();
            std::thread::spawn(move || {
                for _ in 0..30 { let _ = engine.read().unwrap().search("content", 10, false); }
                tx.send(()).unwrap();
            });
        }
        let worker_engine = engine.clone();
        let worker_file = file.clone();
        let worker_root = root.clone();
        let worker_tx = tx.clone();
        std::thread::spawn(move || {
            for n in 0..5 {
                fs::write(&worker_file, format!("# Latest\ncontent iteration {n}")).unwrap();
                assert!(worker_engine.write().unwrap().upsert(&worker_file, &worker_root).is_some());
            }
            worker_tx.send(()).unwrap();
        });
        drop(tx);
        for _ in 0..4 { rx.recv_timeout(Duration::from_secs(30)).expect("concurrent task stalled"); }
        let hits = engine.read().unwrap().search("Latest", 10, false).hits;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "note.md");
        drop(engine);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn valid_boolean_and_multiword_queries_show_matched_content_in_snippets() {
        use tantivy::{IndexWriter, TantivyDocument};
        let engine = SearchEngine::new();
        let mut writer: IndexWriter<TantivyDocument> = engine.index.writer_with_num_threads(1, 50_000_000).unwrap();
        let doc = super::Doc { id: "long".into(), title: "example".into(), url: "/long".into(), category: "test".into(), content: format!("{} 中文检索 RustAlpha RustBeta", "padding ".repeat(50)), mtime: None };
        writer.add_document(engine.make_document(&doc)).unwrap();
        writer.commit().unwrap();
        engine.reader.reload().unwrap();
        for query in ["RustAlpha AND RustBeta", "RustAlpha RustBeta", "中文检索 OR RustAlpha"] {
            let hits = engine.search(query, 10, true).hits;
            assert_eq!(hits.len(), 1, "{query}");
            assert!(hits[0].snippet.contains("RustAlpha") || hits[0].snippet.contains("中文检索"), "{query}: {}", hits[0].snippet);
        }
    }

    #[test]
    fn snippet_skips_field_names_and_ascii_substrings() {
        use tantivy::{IndexWriter, TantivyDocument};
        let engine = SearchEngine::new();
        let mut writer: IndexWriter<TantivyDocument> = engine.index.writer_with_num_threads(1, 50_000_000).unwrap();
        let doc = super::Doc { id: "doc".into(), title: "Needle".into(), url: "/doc".into(), category: "test".into(), content: format!("title trustworthy {} rust needle", "padding ".repeat(40)), mtime: None };
        writer.add_document(engine.make_document(&doc)).unwrap();
        writer.commit().unwrap();
        engine.reader.reload().unwrap();
        for query in ["rust", "title:needle"] {
            let hits = engine.search(query, 10, true).hits;
            assert_eq!(hits.len(), 1);
            assert!(hits[0].snippet.contains("rust needle"), "{query}: {}", hits[0].snippet);
        }
    }

    // Historical implementation, retained as a benchmark and equivalence baseline.
    // It can match a prefix of one character's lowercase expansion.
    fn reference_snippet(content: &str, terms: &[String]) -> String {
        let pos = content.char_indices().enumerate().find_map(|(pos, (byte, ch))| {
            let first = ch.to_lowercase().next()?;
            terms.iter().filter(|term| !term.is_empty() && term.starts_with(first)).any(|term| {
                let word = term.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
                if word && content[..byte].chars().next_back().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_') { return false; }
                let mut folded = content[byte..].chars().flat_map(char::to_lowercase);
                term.chars().all(|c| folded.next() == Some(c)) && (!word || !folded.next().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_'))
            }).then_some(pos)
        }).unwrap_or(0);
        let start = pos.saturating_sub(40);
        let mut snippet: String = content.chars().skip(start).take(pos - start + 80).collect();
        snippet = snippet.replace(['\n', '\r'], " ");
        if start > 0 { snippet.insert_str(0, "..."); }
        snippet
    }

    #[test]
    fn snippets_match_reference_for_boundaries_and_unicode() {
        let contents = [
            format!("{} xneedle needle_ needle! tail", "前İ😀".repeat(80)),
            format!("{} İSTANBUL 中文检索\r\nend", "abc_ ".repeat(70)),
            "short 😀 text".to_string(), String::new(),
        ];
        let term_sets: &[&[&str]] = &[
            &["needle", "中文"], &["i\u{307}stanbul", "end"], &["istanbul", "中文"],
            &["", "missing"], &["abc", "text"], &["😀", "needle"], &[],
        ];
        for content in &contents {
            for terms in term_sets {
                let terms: Vec<String> = terms.iter().map(|s| s.to_string()).collect();
                assert_eq!(super::make_snippet_terms(content, &terms), reference_snippet(content, &terms), "{terms:?}");
            }
        }
    }

    #[test]
    fn snippet_rejects_match_ending_inside_lowercase_expansion() {
        let content = format!("{} İ rest", "前".repeat(100));
        let partial = vec!["i".to_string()];
        let complete = vec!["i\u{307}".to_string()];
        assert!(reference_snippet(&content, &partial).starts_with("..."));
        assert!(!super::make_snippet_terms(&content, &partial).starts_with("..."));
        let matched = super::make_snippet_terms(&content, &complete);
        assert!(matched.starts_with("..."));
        assert!(matched.contains('İ'));
    }

    #[test]
    #[ignore = "manual release-mode synthetic comparison"]
    fn benchmark_snippet_long_content_multiple_terms() {
        use std::{hint::black_box, time::Instant};
        let content = format!("{} NeedleEnd", "ordinary 中文 text with words ".repeat(50_000));
        let terms: Vec<String> = (0..48).map(|i| format!("missing{i}")).chain(["needleend".to_string()]).collect();
        for (name, function) in [("reference", reference_snippet as fn(&str, &[String]) -> String), ("optimized", super::make_snippet_terms)] {
            let start = Instant::now();
            for _ in 0..10 { black_box(function(black_box(&content), black_box(&terms))); }
            eprintln!("{name}: {:?} for 10 iterations, {} bytes, {} terms", start.elapsed(), content.len(), terms.len());
        }
    }

    #[test]
    fn snippet_maps_unicode_case_expansion_to_original_positions() {
        let text = format!("{} MARKER", "İ".repeat(100));
        let snippet = super::make_snippet(&text, "marker");
        assert!(snippet.contains("MARKER"), "{snippet}");
    }

    #[test]
    fn search_finds_terms_after_fifteen_thousand_characters() {
        let root = std::env::temp_dir().join(format!("rust-viewer-long-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("long.md"), format!("# 长文\n{}\nLongTailSearchToken", "文".repeat(15050))).unwrap();
        let mut engine = SearchEngine::new();
        engine.build_from_dir(&root, &[]).unwrap();
        let hits = engine.search("LongTailSearchToken", 10, false).hits;
        assert_eq!(hits.len(), 1);
        assert!(hits[0].snippet.contains("LongTailSearchToken"));
        fs::remove_dir_all(root).unwrap();
    }


    #[test]
    fn html_documents_are_indexed_with_static_text_and_keep_their_suffix() {
        let root = std::env::temp_dir().join(format!("rust-viewer-html-index-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("演示.html"), r#"<!doctype html><html><head><title>演示页</title></head><body><h1>概览</h1><script>var secret="ScriptSecretWord";</script><p>可搜索正文 <a href="/x">链接文字</a></p><svg><text>SVG文本</text></svg><style>.x{color:red}</style></body></html>"#).unwrap();
        fs::write(root.join("演示.html.md"), "# 同名 Markdown\n\n独立正文\n").unwrap();
        let mut engine = SearchEngine::new();
        assert_eq!(engine.build_from_dir(&root, &[]).unwrap(), 2, "HTML and .html.md are separate documents");
        let docs = engine.all_docs();
        let html = docs.iter().find(|doc| doc.id == "演示.html").unwrap();
        assert_eq!(html.title, "演示页");
        assert_eq!(html.url, "/%E6%BC%94%E7%A4%BA.html");
        assert!(engine.search("SVG文本", 10, false).hits.iter().any(|hit| hit.id == "演示.html"));
        assert!(engine.search("链接文字", 10, false).hits.iter().any(|hit| hit.id == "演示.html"));
        assert!(engine.search("ScriptSecretWord", 10, false).hits.is_empty(), "script source must stay out of the index");
        assert!(engine.search("color:red", 10, false).hits.is_empty(), "style source must stay out of the index");
        let markdown = docs.iter().find(|doc| doc.id == "演示.html.md").unwrap();
        assert_eq!(markdown.title, "同名 Markdown");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn filenames_with_repeated_extension_have_distinct_ids() {
        let root = std::env::temp_dir().join(format!("rust-viewer-suffix-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("note.md"), "# FirstToken").unwrap();
        fs::write(root.join("note.md.md"), "# SecondToken").unwrap();
        let mut engine = SearchEngine::new();
        engine.build_from_dir(&root, &[]).unwrap();
        assert_eq!(engine.search("FirstToken", 10, false).hits[0].id, "note.md");
        assert_eq!(engine.search("SecondToken", 10, false).hits[0].id, "note.md.md");
        engine.remove_file(&root.join("note.md.md"), &root).unwrap();
        assert_eq!(engine.search("FirstToken", 10, false).hits.len(), 1);
        assert!(engine.search("SecondToken", 10, false).hits.is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn frontmatter_stays_out_of_search_index_and_titles() {
        let root = std::env::temp_dir().join(format!("rust-viewer-frontmatter-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("note.md"), "---\ntitle: 隐藏元数据\nsecretmeta: 独特标记\n---\n\n# 真正的标题\n\n正文里的可搜索词\n").unwrap();
        let mut engine = SearchEngine::new();
        engine.build_from_dir(&root, &[]).unwrap();
        let hits = engine.search("可搜索词", 10, false).hits;
        assert_eq!(hits[0].title, "真正的标题");
        assert!(engine.search("独特标记", 10, false).hits.is_empty(), "frontmatter leaked into the index");
        // A byte order mark must not hide the H1 from the title extractor.
        fs::write(root.join("bom.md"), "\u{feff}# 有 BOM 的标题\n\n正文\n").unwrap();
        engine.upsert(&root.join("bom.md"), &root).unwrap();
        assert_eq!(engine.search("有 BOM 的标题", 10, false).hits[0].title, "有 BOM 的标题");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn initial_scan_excludes_hidden_markdown() {
        let root = std::env::temp_dir().join(format!("rust-viewer-hidden-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join(".draft.md"), "# hidden").unwrap();
        fs::write(root.join("visible.md"), "# visible").unwrap();
        let files = SearchEngine::walk_with_links(&root, &[]).unwrap().0;
        assert_eq!(files, vec![root.join("visible.md")]);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn initial_scan_does_not_follow_excluded_directory_symlink() {
        let root = std::env::temp_dir().join(format!("rust-viewer-symlink-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(root.join("Private")).unwrap();
        fs::write(root.join("Private/secret.md"), "# hidden").unwrap();
        std::os::unix::fs::symlink(root.join("Private"), root.join("alias")).unwrap();
        let files = SearchEngine::walk_with_links(&root, &["Private".into()]).unwrap().0;
        assert!(files.is_empty(), "excluded symlink was followed: {files:?}");
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn initial_scan_indexes_symlinked_markdown_inside_the_root() {
        let root = std::env::temp_dir().join(format!("rust-viewer-link-file-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(root.join("real")).unwrap();
        fs::write(root.join("real/note.md"), "# 别名正文").unwrap();
        std::os::unix::fs::symlink(root.join("real/note.md"), root.join("alias.md")).unwrap();
        let mut files = SearchEngine::walk_with_links(&root, &[]).unwrap().0;
        files.sort();
        assert_eq!(files, vec![root.join("alias.md"), root.join("real/note.md")], "a symlinked document is content");
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn initial_scan_skips_symlinks_that_escape_the_root() {
        let root = std::env::temp_dir().join(format!("rust-viewer-link-escape-scan-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        let outside = std::env::temp_dir().join(format!("rust-viewer-link-escape-out-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.md"), "# 越界内容").unwrap();
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("inside.md"), "# 根内内容").unwrap();
        std::os::unix::fs::symlink(outside.join("secret.md"), root.join("leak.md")).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("leak-dir")).unwrap();
        let files = SearchEngine::walk_with_links(&root, &[]).unwrap().0;
        assert_eq!(files, vec![root.join("inside.md")], "links leaving the content root must stay out of the index");
        fs::remove_dir_all(&root).unwrap();
        fs::remove_dir_all(&outside).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn initial_scan_survives_symlink_cycles() {
        let root = std::env::temp_dir().join(format!("rust-viewer-link-cycle-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(root.join("nested")).unwrap();
        fs::write(root.join("note.md"), "# 环内文档").unwrap();
        std::os::unix::fs::symlink(&root, root.join("loop")).unwrap();
        std::os::unix::fs::symlink(&root, root.join("nested/up")).unwrap();
        let files = SearchEngine::walk_with_links(&root, &[]).unwrap().0;
        assert_eq!(files, vec![root.join("note.md")], "a link cycle must not duplicate or hang: {files:?}");
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn initial_scan_tolerates_broken_and_looping_file_links() {
        let root = std::env::temp_dir().join(format!("rust-viewer-link-broken-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("good.md"), "# 正常").unwrap();
        std::os::unix::fs::symlink(root.join("self.md"), root.join("self.md")).unwrap();
        std::os::unix::fs::symlink(root.join("b.md"), root.join("a.md")).unwrap();
        std::os::unix::fs::symlink(root.join("a.md"), root.join("b.md")).unwrap();
        std::os::unix::fs::symlink(root.join("nowhere.md"), root.join("dangling.md")).unwrap();
        let files = SearchEngine::walk_with_links(&root, &[]).unwrap().0;
        assert_eq!(files, vec![root.join("good.md")], "a broken or looping link must not fail the scan: {files:?}");
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn initial_scan_skips_links_whose_target_is_unreadable() {
        let root = std::env::temp_dir().join(format!("rust-viewer-link-perm-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(root.join("Private")).unwrap();
        fs::write(root.join("Private/secret.md"), "# 私有").unwrap();
        fs::write(root.join("ok.md"), "# 可读").unwrap();
        std::os::unix::fs::symlink(root.join("Private/secret.md"), root.join("priv.md")).unwrap();
        let mut perms = fs::metadata(root.join("Private")).unwrap().permissions();
        std::os::unix::fs::PermissionsExt::set_mode(&mut perms, 0o000);
        fs::set_permissions(root.join("Private"), perms).unwrap();
        let files = SearchEngine::walk_with_links(&root, &["Private".into()]).unwrap().0;
        assert_eq!(files, vec![root.join("ok.md")], "an unreadable link target must be skipped: {files:?}");
        let mut perms = fs::metadata(root.join("Private")).unwrap().permissions();
        std::os::unix::fs::PermissionsExt::set_mode(&mut perms, 0o755);
        fs::set_permissions(root.join("Private"), perms).unwrap();
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn initial_scan_does_not_duplicate_content_reached_through_a_link() {
        let root = std::env::temp_dir().join(format!("rust-viewer-link-dup-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(root.join("real")).unwrap();
        fs::write(root.join("real/note.md"), "# 去重正文").unwrap();
        std::os::unix::fs::symlink(root.join("real"), root.join("alias")).unwrap();
        let files = SearchEngine::walk_with_links(&root, &[]).unwrap().0;
        assert_eq!(files, vec![root.join("real/note.md")], "the real path wins over a link to the same directory");
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn linked_documents_are_reported_for_their_target() {
        let root = std::env::temp_dir().join(format!("rust-viewer-link-registry-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(root.join("real")).unwrap();
        let target = root.join("real/note.md");
        fs::write(&target, "# 目标正文").unwrap();
        std::os::unix::fs::symlink(&target, root.join("alias.md")).unwrap();
        let mut engine = SearchEngine::new();
        engine.build_from_dir(&root, &[]).unwrap();
        assert_eq!(engine.linked_to(&target), vec![root.join("alias.md")], "the alias must be reachable from its target");
        assert!(engine.linked_to(&root.join("real/missing.md")).is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn hidden_verify_filter_returns_nonverify_hits_at_scale() {
        let root = std::env::temp_dir().join(format!("rust-viewer-scale-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&root).unwrap();
        for n in 0..400 {
            fs::write(root.join(format!("note{n}.md")), "# 搜索示例\n搜索测试内容").unwrap();
            fs::write(root.join(format!("note{n}.verify.md")), "# 搜索验证\n搜索测试内容").unwrap();
        }
        let mut engine = SearchEngine::new();
        assert_eq!(engine.build_from_dir(&root, &[]).unwrap(), 800);
        let start = std::time::Instant::now();
        for _ in 0..10 {
            let hits = engine.search("搜索", 15, false).hits;
            assert_eq!(hits.len(), 15);
            assert!(hits.iter().all(|hit| !crate::verify::is_verify(&hit.id)));
        }
        eprintln!("10 queries in {:?}", start.elapsed());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn chinese_search_respects_verify_visibility_after_updates() {
        let root = std::env::temp_dir().join(format!("rust-viewer-chinese-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(root.join("知识")).unwrap();
        let note = root.join("知识/检索.md");
        let verify = root.join("知识/检索.verify.md");
        fs::write(&note, "# 中文检索\n这里介绍并发控制和索引更新。").unwrap();
        fs::write(&verify, "# 中文检索验证\n并发控制测试。").unwrap();
        let mut engine = SearchEngine::new();
        engine.build_from_dir(&root, &[]).unwrap();
        let hidden = engine.search("并发控制", 10, false).hits;
        assert_eq!(hidden.len(), 1);
        assert_eq!(hidden[0].id, "知识/检索.md");
        assert_eq!(engine.search("并发控制", 10, true).hits.len(), 2);
        fs::write(&note, "# 中文检索\n更新后的事务隔离内容。").unwrap();
        engine.upsert(&note, &root).unwrap();
        assert_eq!(engine.search("事务隔离", 10, false).hits[0].id, "知识/检索.md");
        assert!(engine.search("并发控制", 10, false).hits.is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn searches_are_case_insensitive_and_verify_filter_precedes_limit() {
        let root = std::env::temp_dir().join(format!("rust-viewer-test-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("normal.md"), "# Lazy\nLazy search example").unwrap();
        fs::write(root.join("normal.verify.md"), "# Lazy Lazy Lazy\nLazy Lazy Lazy").unwrap();
        let mut engine = SearchEngine::new();
        assert_eq!(engine.build_from_dir(&root, &[]).unwrap(), 2);
        for query in ["lazy", "Lazy", "LAZY"] {
            let hidden = engine.search(query, 1, false).hits;
            assert_eq!(hidden.len(), 1);
            assert_eq!(hidden[0].id, "normal.md");
            assert_eq!(engine.search(query, 10, true).hits.len(), 2);
        }
        assert!(engine.search("lazy", 0, false).hits.is_empty());
        assert!(engine.search("unmatchedtoken", 10, false).hits.is_empty());
        assert!(engine.search("unmatchedtoken", 10, true).hits.is_empty());
        assert!(engine.search("", 10, false).hits.is_empty());
        let all = engine.search("lazy", 10, true).hits;
        assert!(all.iter().any(|hit| hit.id == "normal.verify.md"));
        let new_verify = root.join("new.verify.md");
        fs::write(&new_verify, "# IncrementalToken").unwrap();
        engine.upsert(&new_verify, &root).unwrap();
        assert!(engine.search("IncrementalToken", 10, false).hits.is_empty());
        assert_eq!(engine.search("IncrementalToken", 10, true).hits[0].id, "new.verify.md");
        let normal = root.join("new.md");
        fs::write(&normal, "# IncrementalToken").unwrap();
        engine.upsert(&normal, &root).unwrap();
        assert_eq!(engine.search("IncrementalToken", 10, false).hits[0].id, "new.md");
        fs::write(&new_verify, "# IncrementalToken IncrementalToken IncrementalToken\nIncrementalToken IncrementalToken").unwrap();
        engine.upsert(&new_verify, &root).unwrap();
        assert_eq!(engine.search("IncrementalToken", 1, false).hits[0].id, "new.md");
        engine.build_from_dir(&root, &[]).unwrap();
        assert_eq!(engine.search("IncrementalToken", 1, false).hits[0].id, "new.md");
        assert!(engine.search("IncrementalToken", 10, true).hits.iter().any(|hit| hit.id == "new.verify.md"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn search_response_total_shares_verify_filter_and_terms_skip_field_prefix() {
        let root = std::env::temp_dir().join(format!("rust-viewer-contract-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&root).unwrap();
        for n in 0..20 {
            fs::write(root.join(format!("note{n}.md")), "# Lazy\nLazy search content").unwrap();
        }
        for n in 0..5 {
            fs::write(root.join(format!("verify{n}.verify.md")), "# Lazy\nLazy verify content").unwrap();
        }
        let mut engine = SearchEngine::new();
        assert_eq!(engine.build_from_dir(&root, &[]).unwrap(), 25);
        // total 与 verify 过滤同口径：隐藏时不含 verify 篇，且与 limit 无关。
        let hidden = engine.search("lazy", 15, false);
        assert_eq!(hidden.total, 20);
        assert_eq!(hidden.hits.len(), 15);
        assert!(hidden.hits.iter().all(|hit| !crate::verify::is_verify(&hit.id)));
        let shown = engine.search("lazy", 15, true);
        assert_eq!(shown.total, 25);
        assert_eq!(shown.hits.len(), 15);
        assert_eq!(engine.search("lazy", 1, false).total, 20);
        assert_eq!(engine.search("lazy", 1, false).hits.len(), 1);
        // 守卫行为不变：空查询 / limit 0 / 超长查询均为空结果。
        for results in [engine.search("", 10, false), engine.search("lazy", 0, false)] {
            assert_eq!(results.total, 0);
            assert!(results.hits.is_empty());
            assert!(results.terms.is_empty());
        }
        let oversized = "x".repeat(super::MAX_SEARCH_QUERY_BYTES + 1);
        let over = engine.search(&oversized, 10, false);
        assert_eq!(over.total, 0);
        assert!(over.hits.is_empty());
        assert!(over.terms.is_empty());
        // terms 跳过紧跟 : 的字段前缀词。
        let fielded = engine.search("title:lazy", 10, false);
        assert!(!fielded.terms.iter().any(|t| t == "title"));
        assert!(fielded.terms.contains(&"lazy".to_string()));
        // 无空格中文查询也产出可高亮词表。
        let zh = root.join("中文.md");
        fs::write(&zh, "# 代理配置\n代理与配置的说明").unwrap();
        engine.upsert(&zh, &root).unwrap();
        let chinese = engine.search("代理配置", 10, false);
        assert!(chinese.total >= 1);
        assert!(chinese.terms.contains(&"代理".to_string()), "terms: {:?}", chinese.terms);
        assert!(chinese.terms.contains(&"配置".to_string()), "terms: {:?}", chinese.terms);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn sidebar_orders_documents_by_mtime_descending() {
        let root = std::env::temp_dir().join(format!("rust-viewer-mtime-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(root.join("Dev")).unwrap();
        // 标题码位顺序（a<b<c）与 mtime 顺序刻意相反，证明排序键是 mtime 而非标题。
        for (name, title, secs) in [("a", "A 标题", 1_700_000_000u64), ("b", "B 标题", 1_750_000_000), ("c", "C 标题", 1_800_000_000)] {
            let path = root.join(format!("Dev/{name}.md"));
            fs::write(&path, format!("# {title}\n正文")).unwrap();
            fs::File::options().write(true).open(&path).unwrap()
                .set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(secs)).unwrap();
        }
        let mut engine = SearchEngine::new();
        engine.build_from_dir(&root, &[]).unwrap();
        let ids: Vec<_> = engine.all_docs().into_iter().map(|d| d.id).collect();
        assert_eq!(ids, vec!["Dev/c.md", "Dev/b.md", "Dev/a.md"], "sidebar must sort by mtime descending, not title");
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn symlink_document_sorts_at_target_mtime_position() {
        let root = std::env::temp_dir().join(format!("rust-viewer-mtime-link-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(root.join("real")).unwrap();
        let set_mtime = |path: &std::path::Path, secs: u64| {
            fs::File::options().write(true).open(path).unwrap()
                .set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(secs)).unwrap();
        };
        let target = root.join("real/target.md");
        fs::write(&target, "# 目标笔记\n正文").unwrap();
        set_mtime(&target, 1_700_000_000);
        fs::write(root.join("mid.md"), "# 中间笔记\n正文").unwrap();
        set_mtime(&root.join("mid.md"), 1_750_000_000);
        fs::write(root.join("top.md"), "# 最新笔记\n正文").unwrap();
        set_mtime(&root.join("top.md"), 1_800_000_000);
        // 链接自身的 mtime 是创建时刻（最新）；排序必须用目标文件的 mtime。
        std::os::unix::fs::symlink(&target, root.join("alias.md")).unwrap();
        let mut engine = SearchEngine::new();
        engine.build_from_dir(&root, &[]).unwrap();
        let ids: Vec<_> = engine.all_docs().into_iter().map(|d| d.id).collect();
        let pos = |id: &str| ids.iter().position(|i| i == id).unwrap_or_else(|| panic!("{id} missing from {ids:?}"));
        assert!(pos("top.md") < pos("mid.md"), "mtime order must beat title order: {ids:?}");
        assert!(pos("mid.md") < pos("alias.md"), "alias must sort at its target's mtime, not the link's: {ids:?}");
        assert!(pos("mid.md") < pos("real/target.md"), "target itself sorts by its own mtime: {ids:?}");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unreadable_mtime_sorts_last_in_its_group_without_panic() {
        // metadata 失败场景：路径不存在 → mtime 缺失，不得 panic。
        let missing = std::env::temp_dir().join(format!("rust-viewer-no-such-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        assert_eq!(SearchEngine::file_mtime(&missing), None);
        let engine = SearchEngine::new();
        let mut writer: tantivy::IndexWriter<tantivy::TantivyDocument> = engine.index.writer_with_num_threads(1, 50_000_000).unwrap();
        for (id, mtime) in [("cat/new", Some(1_800_000_000_000u64)), ("cat/broken", None), ("cat/old", Some(1_700_000_000_000))] {
            let d = super::Doc { id: id.into(), title: id.into(), url: format!("/{id}"), category: "cat".into(), content: id.into(), mtime };
            writer.add_document(engine.make_document(&d)).unwrap();
        }
        writer.commit().unwrap();
        engine.reader.reload().unwrap();
        let ids: Vec<_> = engine.all_docs().into_iter().map(|d| d.id).collect();
        assert_eq!(ids, vec!["cat/new", "cat/old", "cat/broken"], "missing mtime must sort last in its group");
    }

    #[cfg(unix)]
    #[test]
    fn symlink_document_mtime_equals_target_mtime() {
        let root = std::env::temp_dir().join(format!("rust-viewer-link-mtime-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(root.join("real")).unwrap();
        let target = root.join("real/note.md");
        fs::write(&target, "# 目标笔记\n正文").unwrap();
        let past = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        fs::File::options().write(true).open(&target).unwrap().set_modified(past).unwrap();
        let alias = root.join("alias.md");
        std::os::unix::fs::symlink(&target, &alias).unwrap();
        // 链接自身 mtime 是创建时刻，必须不等于目标 mtime，测试才有判别力。
        assert_ne!(fs::symlink_metadata(&alias).unwrap().modified().unwrap(), past);
        let target_doc = SearchEngine::doc_from_file(&target, &root).unwrap();
        let alias_doc = SearchEngine::doc_from_file(&alias, &root).unwrap();
        assert_eq!(alias_doc.mtime, target_doc.mtime, "symlink must sort by its target's mtime");
        assert_eq!(alias_doc.mtime, Some(1_700_000_000_000));
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn pre_epoch_mtime_is_missing_and_sorts_last_after_real_scan() {
        let root = std::env::temp_dir().join(format!("rust-viewer-ancient-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(root.join("Dev")).unwrap();
        fs::write(root.join("Dev/normal.md"), "# 正常笔记\n正文").unwrap();
        let ancient = root.join("Dev/ancient.md");
        fs::write(&ancient, "# 远古笔记\n正文").unwrap();
        // 早于纪元的 mtime 无法表示为纪元毫秒 → 按缺失处理，排同组末尾。
        let epoch_minus = SystemTime::UNIX_EPOCH - std::time::Duration::from_secs(1_000_000);
        let set = fs::File::options().write(true).open(&ancient).unwrap().set_modified(epoch_minus);
        if set.is_err() {
            // 文件系统不支持纪元前时间戳时跳过本场景（缺失路径场景另有测试覆盖）。
            fs::remove_dir_all(root).unwrap();
            return;
        }
        let mut engine = SearchEngine::new();
        engine.build_from_dir(&root, &[]).unwrap();
        let ids: Vec<_> = engine.all_docs().into_iter().map(|d| d.id).collect();
        assert_eq!(ids, vec!["Dev/normal.md", "Dev/ancient.md"], "unrepresentable mtime must sort last, not panic");
        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
fn make_snippet(content: &str, term: &str) -> String {
    make_snippet_terms(content, &[term.to_lowercase()])
}

fn make_snippet_terms(content: &str, terms: &[String]) -> String {
    // Index by the first folded scalar so unrelated terms are not checked at
    // every character. Storage depends on query terms, not document length.
    let mut by_first = std::collections::HashMap::<char, Vec<(&str, bool)>>::new();
    for term in terms {
        if let Some(first) = term.chars().next() {
            let word = term.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
            by_first.entry(first).or_default().push((term, word));
        }
    }
    let mut previous_word = false;
    let pos = content.char_indices().enumerate().find_map(|(pos, (byte, ch))| {
        let first = if ch.is_ascii() { ch.to_ascii_lowercase() } else { ch.to_lowercase().next()? };
        let matched = by_first.get(&first).is_some_and(|candidates| candidates.iter().any(|&(term, word)| {
            // ASCII word tokens must not anchor within a different ASCII word.
            if word && previous_word { return false; }
            let mut wanted = term.chars();
            let mut rest = content[byte..].chars();
            loop {
                let Some(source) = rest.next() else { return false };
                let mut folded = source.to_lowercase();
                while let Some(c) = folded.next() {
                    if wanted.next() != Some(c) { return false; }
                    if wanted.as_str().is_empty() {
                        return folded.next().is_none() && (!word || !rest.next().and_then(|c| c.to_lowercase().next()).is_some_and(|c| c.is_ascii_alphanumeric() || c == '_'));
                    }
                }
            }
        }));
        previous_word = ch.is_ascii_alphanumeric() || ch == '_';
        matched.then_some(pos)
    }).unwrap_or(0);
    let start = pos.saturating_sub(40);
    let mut s: String = content.chars().skip(start).take(pos - start + 80).collect();
    s = s.replace(['\n', '\r'], " ");
    if start > 0 { s.insert_str(0, "..."); }
    s
}
