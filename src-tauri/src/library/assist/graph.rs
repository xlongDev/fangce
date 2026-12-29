//! Book knowledge graph: LLM extraction over chapters, storage and lookup.
//!
//! Extraction reuses the streaming chat client — the answer is collected into
//! a string and parsed as JSON — instead of a second HTTP path for "structured
//! output". Storage is two plain tables and SQL joins, because a personal
//! library holds hundreds of nodes per book, not millions.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};

use futures_util::StreamExt as _;

use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use crate::ai::AiConfig;
use crate::ai::chat::{self, ChatMessage, Role, StreamEvent};
use crate::ai::usage::TokenUsage;
use crate::db::Library;
use crate::error::{AppError, AppResult};

/// Chapters shorter than this have nothing worth extracting; skipping them
/// saves an LLM call each.
const MIN_CHAPTER_CHARS: usize = 40;

/// How many chapters are extracted at once.
///
/// One call per chapter is the design — batching them into one prompt makes the
/// model blur two chapters together — but sequentially it is 76 calls in a row
/// for a normal book, which is minutes of a panel that looks stuck. Four at a
/// time is where the endpoint stops being the only thing happening, without
/// tripping the rate limits that the free endpoints enforce.
/// OC Ferry forwards at most four chats at once, and other clients (the
/// assistant, say) hold some of them. Four parallel extractions filled every
/// slot and sat there waiting — the progress bar froze at 0/N with no error.
/// Two leaves room for the others and still overlaps requests.
const CONCURRENCY: usize = 2;

/// A name longer than this is almost always the model pasting prose instead of
/// a name, so the merge step drops it.
const MAX_NAME_CHARS: usize = 30;

/// One extracted entity.
#[derive(specta::Type, Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphEntity {
    pub name: String,
    pub kind: String,
    pub mentions: usize,
}

/// One extracted relation, anchored to the chapter it first appeared in.
#[derive(specta::Type, Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphRelation {
    pub subject: String,
    pub relation: String,
    pub object: String,
    pub evidence: String,
    pub chapter_idx: usize,
}

/// What the frontend renders: all entities, or the neighborhood of one.
#[derive(specta::Type, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphView {
    /// All entities (top of the list by mentions) when `entity` is `None`.
    pub entities: Vec<GraphEntity>,
    /// Both directions of one entity's relations when `entity` is set.
    pub relations: Vec<GraphRelation>,
}

/// Raw extraction payload as the model returns it.
#[derive(Debug, Default, Clone, Deserialize, Serialize)]
struct RawExtract {
    entities: Vec<RawEntity>,
    relations: Vec<RawRelation>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
struct RawEntity {
    name: String,
    #[serde(default)]
    kind: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
struct RawRelation {
    subject: String,
    relation: String,
    object: String,
    #[serde(default)]
    evidence: String,
}

/// Extraction instructions. The reply is demanded as bare JSON so the parser
/// never has to strip markdown fences — models that add them anyway are
/// handled by taking the first `{` to the last `}`.
fn build_prompt(content: &str) -> String {
    format!(
        "从下面的文本中抽取实体与关系。只输出一个 JSON 对象，格式：\n\
         {{\"entities\":[{{\"name\":\"名字\",\"kind\":\"人物|地点|组织|物品|概念\"}}],\
         \"relations\":[{{\"subject\":\"A\",\"relation\":\"关系短语\",\"object\":\"B\",\
         \"evidence\":\"原文依据\"}}]}}\n\
         只抽取文本明确出现的实体和关系，不要推断编造；关系短语不超过十个字。\n\n文本：\n{content}"
    )
}

/// Pulls the outermost JSON object out of a reply that may carry prose or
/// markdown fences around it.
fn parse_extract(text: &str) -> Option<RawExtract> {
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    if end < start {
        return None;
    }
    serde_json::from_str(&text[start..=end]).ok()
}

/// Folds one chapter's extraction into the running totals. Mentions add up;
/// relations dedupe on (subject, relation, object) and keep the first
/// evidence, which is as good as any.
fn merge(
    entities: &mut HashMap<String, (String, usize)>,
    relations: &mut HashMap<(String, String, String), (String, usize)>,
    extracted: RawExtract,
    chapter_idx: usize,
) {
    for entity in extracted.entities {
        let name = entity.name.trim();
        if name.is_empty() || name.chars().count() > MAX_NAME_CHARS {
            continue;
        }
        let kind = match entity.kind.trim() {
            "" => "其他",
            other => other,
        };
        let entry = entities.entry(name.to_string()).or_insert_with(|| (kind.to_string(), 0));
        entry.1 += 1;
    }
    for relation in extracted.relations {
        let key = (
            relation.subject.trim().to_string(),
            relation.relation.trim().to_string(),
            relation.object.trim().to_string(),
        );
        if key.0.is_empty() || key.1.is_empty() || key.2.is_empty() {
            continue;
        }
        if key.0.chars().count() > MAX_NAME_CHARS || key.2.chars().count() > MAX_NAME_CHARS {
            continue;
        }
        relations.entry(key).or_insert_with(|| (relation.evidence.trim().to_string(), chapter_idx));
    }
}

/// Asks the model to extract one chapter, parses the reply and keeps whatever
/// token counts the provider sent on the last SSE frame.
async fn extract_chapter(
    client: &reqwest::Client,
    config: &AiConfig,
    content: &str,
    cancelled: &AtomicBool,
) -> AppResult<(RawExtract, Option<TokenUsage>)> {
    let mut reply = String::new();
    let mut usage = None;
    chat::stream_chat(
        client,
        config,
        vec![ChatMessage::new(Role::User, build_prompt(content))],
        None,
        &mut |event| {
            // Returning false drops the response, which closes the connection.
            // A half-written JSON document is useless, so a stopped chapter is
            // simply not cached — the next build retries it.
            if cancelled.load(Ordering::Relaxed) {
                return false;
            }
            match event {
                StreamEvent::Delta(delta) => reply.push_str(&delta),
                StreamEvent::Usage(counts) => usage = Some(counts),
                _ => {}
            }
            true
        },
    )
    .await?;
    if cancelled.load(Ordering::Relaxed) {
        return Err(AppError::Message("已停止抽取".into()));
    }
    let raw = parse_extract(&reply).ok_or_else(|| {
        AppError::Message("模型没有返回可解析的 JSON，换一个更擅长指令跟随的模型再试".into())
    })?;
    Ok((raw, usage))
}

/// Reads the cached extraction of every chapter whose text still matches.
///
/// `chars` and `model` are the invalidation keys, the same pair `chapter_summaries`
/// uses. A row whose chapter has since been re-parsed or whose model changed is
/// simply absent here and gets extracted again on this build.
fn cached(library: &Library, book_id: &str, model: &str) -> AppResult<HashMap<usize, RawExtract>> {
    library.with(|conn| {
        let mut stmt = conn.prepare(
            "SELECT e.idx, e.payload FROM graph_extractions e \
              JOIN chapters c ON c.book_id = e.book_id AND c.idx = e.idx \
              WHERE e.book_id = ?1 AND e.model = ?2 AND e.chars = c.chars",
        )?;
        let mut rows = stmt.query(params![book_id, model])?;
        let mut out = HashMap::new();
        while let Some(row) = rows.next()? {
            let idx = row.get::<_, i64>(0)? as usize;
            let payload: String = row.get(1)?;
            // A malformed cache row is a miss, not a reason to fail the build.
            if let Ok(raw) = serde_json::from_str(&payload) {
                out.insert(idx, raw);
            }
        }
        Ok(out)
    })
}

/// Saves one chapter's raw extraction under the text/model pair that produced
/// it. A later build with the same pair reuses it instead of paying for a call.
fn store(
    library: &Library,
    book_id: &str,
    idx: usize,
    chars: usize,
    model: &str,
    raw: &RawExtract,
) -> AppResult<()> {
    let payload = serde_json::to_string(raw)?;
    library.with(|conn| {
        conn.execute(
            "INSERT INTO graph_extractions (book_id, idx, chars, model, payload) \
             VALUES (?1, ?2, ?3, ?4, ?5) \
             ON CONFLICT (book_id, idx) DO UPDATE SET chars = excluded.chars, \
             model = excluded.model, payload = excluded.payload",
            params![book_id, idx as i64, chars as i64, model, payload],
        )?;
        Ok(())
    })
}

/// Replaces the whole graph of one book inside a transaction.
fn replace(
    library: &Library,
    book_id: &str,
    entities: &[GraphEntity],
    relations: &[GraphRelation],
) -> AppResult<()> {
    library.with_tx(|tx| {
        tx.execute("DELETE FROM entities WHERE book_id = ?1", params![book_id])?;
        tx.execute("DELETE FROM entity_relations WHERE book_id = ?1", params![book_id])?;
        for entity in entities {
            tx.execute(
                "INSERT INTO entities (book_id, name, kind, mentions) VALUES (?1, ?2, ?3, ?4)",
                params![book_id, entity.name, entity.kind, entity.mentions as i64],
            )?;
        }
        for relation in relations {
            tx.execute(
                "INSERT INTO entity_relations (book_id, subject, relation, object, evidence, \
                 chapter_idx) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    book_id,
                    relation.subject,
                    relation.relation,
                    relation.object,
                    relation.evidence,
                    relation.chapter_idx as i64
                ],
            )?;
        }
        Ok(())
    })
}

/// Live state of one build, emitted after each chapter settles.
///
/// `done/total` count chapters, not entities. With four chapters in flight a
/// finishing chapter is not a sequential cursor, so the UI says "已完成 N/M 章"
/// rather than implying the reader walks the book in order.
#[derive(specta::Type, Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphProgress {
    pub done: usize,
    pub total: usize,
    pub chapter_idx: Option<usize>,
    /// Cached chapters folded in without a model call — no token cost.
    pub reused: usize,
    /// Provider-reported totals so far; `None` must not become a row of zeros.
    pub usage: Option<TokenUsage>,
}

/// What one build produced. A chapter that fails is counted and skipped rather
/// than aborting the build, so one bad reply cannot throw away every chapter
/// that already succeeded.
#[derive(specta::Type, Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphBuildReport {
    pub entities: usize,
    pub relations: usize,
    /// Chapters whose reply could not be parsed. Non-zero means the graph is
    /// thinner than the book for those chapters — worth saying out loud rather
    /// than shipping a quietly incomplete graph.
    pub skipped: usize,
    pub chapters: usize,
    /// Chapters answered from the local cache — no model call, no token cost.
    pub reused: usize,
    /// Chapters that actually went to the model this time.
    pub fetched: usize,
    /// Sum of what the provider reported. `None` when it reports nothing; the
    /// frontend must not turn that into a row of zeros.
    pub usage: Option<TokenUsage>,
    /// The reader stopped the run. Nothing was written over the stored graph;
    /// chapters that finished are cached and need no second call.
    pub cancelled: bool,
}

pub async fn build(
    library: &Library,
    client: &reqwest::Client,
    config: &AiConfig,
    book_id: &str,
    cancelled: &AtomicBool,
    on_progress: &(dyn Fn(GraphProgress) + Send + Sync),
) -> AppResult<GraphBuildReport> {
    if !crate::ai::is_ready(config) {
        return Err(AppError::InvalidArgument(
            "还没有配置 AI 模型，先到设置里填写接口地址与模型名称".into(),
        ));
    }
    // The graph extracts entities out of chapter *text*, so the deferred
    // extraction has to be paid here: on a freshly imported PDF the chapters
    // exist but are empty, and a graph over nothing is an empty graph.
    crate::library::chapters::ensure_text(library, book_id)?;

    let chapters: Vec<(usize, String, usize)> = library.with(|conn| {
        let mut stmt = conn
            .prepare("SELECT idx, content, chars FROM chapters WHERE book_id = ?1 ORDER BY idx")?;
        let mut rows = stmt.query(params![book_id])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push((
                row.get::<_, i64>(0)? as usize,
                crate::db::text::text_of(row, 1)?,
                row.get::<_, i64>(2)? as usize,
            ));
        }
        Ok(out)
    })?;
    if chapters.is_empty() {
        return Err(AppError::InvalidArgument("这本书没有正文，无法抽取".into()));
    }

    let model = config.model.trim().to_string();
    let reuse = cached(library, book_id, &model)?;
    let total = chapters.len();
    let mut entity_totals: HashMap<String, (String, usize)> = HashMap::new();
    let mut relation_totals: HashMap<(String, String, String), (String, usize)> = HashMap::new();

    // One bad reply used to abort the build, throwing away every chapter that
    // had already been extracted — which is why a 76-chapter book never got
    // past chapter 2. A chapter that fails is now counted and skipped, and the
    // report says how many. A chapter already cached under this model and this
    // exact text is folded in without a call.
    let mut stream = futures_util::stream::iter(chapters)
        .map(|(idx, content, chars)| {
            let cached_raw = reuse.get(&idx).cloned();
            async move {
                if content.trim().chars().count() < MIN_CHAPTER_CHARS {
                    return (idx, None);
                }
                if let Some(raw) = cached_raw {
                    return (idx, Some(Ok((idx, chars, raw, None, true))));
                }
                let outcome = extract_chapter(client, config, &content, cancelled)
                    .await
                    .map(|(raw, usage)| (idx, chars, raw, usage, false));
                (idx, Some(outcome))
            }
        })
        .buffer_unordered(CONCURRENCY);

    let mut extracted = 0usize;
    let mut skipped = 0usize;
    let mut last_error: Option<AppError> = None;
    // One object is both the accumulator and the event payload: the panel can
    // show cache hits and token cost as they happen instead of learning them
    // in a toast after the fact.
    let mut progress = GraphProgress { done: 0, total, chapter_idx: None, reused: 0, usage: None };
    // Say the chapter count up front. Otherwise the panel cannot show "0/N"
    // until the slowest of the first four concurrent replies has finished —
    // the exact stretch where a reader thinks nothing happened.
    on_progress(progress.clone());
    while let Some((_, result)) = stream.next().await {
        // The stop can land while four calls are in flight; once it is set no
        // further chapter is folded in and the loop ends after this result.
        if cancelled.load(Ordering::Relaxed) {
            break;
        }
        match result {
            None => {}
            Some(Ok((idx, chars, raw, counts, from_cache))) => {
                merge(&mut entity_totals, &mut relation_totals, raw.clone(), idx);
                if from_cache {
                    progress.reused += 1;
                } else {
                    extracted += 1;
                    if let Some(counts) = counts {
                        progress.usage = Some(match progress.usage {
                            Some(acc) => acc.merge(counts),
                            None => counts,
                        });
                    }
                    // A successful chapter is cached even if a later one fails,
                    // so the next build only pays for the ones that failed.
                    if let Err(err) = store(library, book_id, idx, chars, &model, &raw) {
                        tracing::warn!(idx, error = %err, "这一章的抽取结果没能缓存");
                    }
                }
                progress.chapter_idx = Some(idx);
            }
            Some(Err(err)) => {
                // A stopped chapter fails to parse by definition; do not
                // report it as a bad model reply.
                if cancelled.load(Ordering::Relaxed) {
                    break;
                }
                skipped += 1;
                tracing::warn!(error = %err, "这一章没抽出来，跳过");
                last_error = Some(err);
            }
        }
        progress.done += 1;
        on_progress(progress.clone());
    }

    // A stopped run must never write a partial graph over a good one. Chapters
    // that did finish are already cached, so the next build only pays for the
    // ones that were interrupted.
    if cancelled.load(Ordering::Relaxed) {
        return Ok(GraphBuildReport {
            entities: 0,
            relations: 0,
            skipped,
            chapters: total,
            reused: progress.reused,
            fetched: extracted,
            usage: progress.usage,
            cancelled: true,
        });
    }

    // Nothing at all came back: the endpoint is wrong, the key is wrong, or the
    // model cannot follow instructions. Writing an empty graph over a good one
    // would be the worst possible outcome, so this is an error.
    if extracted + progress.reused == 0 {
        return Err(last_error.unwrap_or_else(|| {
            AppError::Message("这本书没有可抽取的正文，检查章节是否已解析".into())
        }));
    }

    let mut entities: Vec<GraphEntity> = entity_totals
        .into_iter()
        .map(|(name, (kind, mentions))| GraphEntity { name, kind, mentions })
        .collect();
    entities.sort_by(|a, b| b.mentions.cmp(&a.mentions).then_with(|| a.name.cmp(&b.name)));
    let relations: Vec<GraphRelation> = relation_totals
        .into_iter()
        .map(|((subject, relation, object), (evidence, chapter_idx))| GraphRelation {
            subject,
            relation,
            object,
            evidence,
            chapter_idx,
        })
        .collect();

    replace(library, book_id, &entities, &relations)?;
    tracing::info!(
        book_id,
        entities = entities.len(),
        relations = relations.len(),
        skipped,
        "图谱已重建"
    );
    Ok(GraphBuildReport {
        entities: entities.len(),
        relations: relations.len(),
        skipped,
        chapters: total,
        reused: progress.reused,
        fetched: extracted,
        usage: progress.usage,
        cancelled: false,
    })
}

/// Stored node and edge counts for one book.
pub fn counts(conn: &Connection, book_id: &str) -> AppResult<(usize, usize)> {
    let entities: i64 = conn.query_row(
        "SELECT COUNT(*) FROM entities WHERE book_id = ?1",
        params![book_id],
        |row| row.get(0),
    )?;
    let relations: i64 = conn.query_row(
        "SELECT COUNT(*) FROM entity_relations WHERE book_id = ?1",
        params![book_id],
        |row| row.get(0),
    )?;
    Ok((entities as usize, relations as usize))
}

/// The whole entity list, or the neighborhood of one entity.
/// One entity's own row, or `None` when the graph has never seen the name.
///
/// `query` returns either the whole list or one entity's relations; neither
/// carries a single entity's kind, and a card without one says nothing about
/// what it is.
pub fn entity(conn: &Connection, book_id: &str, name: &str) -> AppResult<Option<GraphEntity>> {
    let mut stmt =
        conn.prepare("SELECT name, kind, mentions FROM entities WHERE book_id = ?1 AND name = ?2")?;
    let mut rows = stmt.query(params![book_id, name])?;
    match rows.next()? {
        Some(row) => Ok(Some(GraphEntity {
            name: row.get(0)?,
            kind: row.get(1)?,
            mentions: row.get::<_, i64>(2)? as usize,
        })),
        None => Ok(None),
    }
}

/// The kind every character card carries. The extractor prompt above spells it
/// the same way, and the card wall filters on it, so the two must not drift.
pub const CHARACTER_KIND: &str = "人物";

/// The book's characters, most-mentioned first — the order the card wall shows.
pub fn characters(conn: &Connection, book_id: &str) -> AppResult<Vec<GraphEntity>> {
    let mut stmt = conn.prepare(
        "SELECT name, kind, mentions FROM entities
          WHERE book_id = ?1 AND kind = ?2
          ORDER BY mentions DESC, name",
    )?;
    let mut rows = stmt.query(params![book_id, CHARACTER_KIND])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        out.push(GraphEntity {
            name: row.get(0)?,
            kind: row.get(1)?,
            mentions: row.get::<_, i64>(2)? as usize,
        });
    }
    Ok(out)
}

/// Adds a character the extractor never found — the reader knows someone the
/// graph does not.
///
/// Idempotent: a name already in the graph is promoted to 人物 rather than
/// duplicated, because `entities` is unique on (book_id, name).
pub fn add_character(conn: &Connection, book_id: &str, name: &str) -> AppResult<GraphEntity> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::InvalidArgument("角色名不能为空".into()));
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(AppError::InvalidArgument(format!("名字太长了（上限 {MAX_NAME_CHARS} 字）")));
    }
    conn.execute(
        "INSERT INTO entities (book_id, name, kind, mentions) VALUES (?1, ?2, ?3, 0)
         ON CONFLICT (book_id, name) DO UPDATE SET kind = ?3",
        params![book_id, name, CHARACTER_KIND],
    )?;
    entity(conn, book_id, name)?.ok_or_else(|| AppError::Message("刚写入的角色读不回来".into()))
}

/// Removes every character card of one book, returning the names that went.
///
/// The relations that named them go too: a relation whose subject is gone would
/// keep the name alive in the graph panel as a dangling edge.
pub fn clear_characters(conn: &Connection, book_id: &str) -> AppResult<Vec<String>> {
    let names: Vec<String> = characters(conn, book_id)?.into_iter().map(|e| e.name).collect();
    if names.is_empty() {
        return Ok(names);
    }
    let tx = conn.unchecked_transaction()?;
    for name in &names {
        tx.execute(
            "DELETE FROM entity_relations WHERE book_id = ?1 AND (subject = ?2 OR object = ?2)",
            params![book_id, name],
        )?;
    }
    tx.execute(
        "DELETE FROM entities WHERE book_id = ?1 AND kind = ?2",
        params![book_id, CHARACTER_KIND],
    )?;
    tx.commit()?;
    Ok(names)
}

/// The whole entity list, or the neighborhood of one entity.
///
/// `max_chapter` keeps a spoiler-safe panel inside the reader's position: a
/// relation carries the chapter it was first seen in, and its `evidence` is a
/// line of that chapter's text. Only relations are filtered. An entity is a
/// name and a mention count, which says nothing about what happens later, and
/// hiding the names would leave a graph panel that looks empty at chapter one.
pub fn query(
    conn: &Connection,
    book_id: &str,
    entity: Option<&str>,
    max_chapter: Option<usize>,
) -> AppResult<GraphView> {
    let mut view = GraphView::default();
    match entity {
        None => {
            // Every stored entity comes back: the panel prints `counts` right
            // above this list, so a cap here would put two different totals on
            // screen and leave relation neighbours greyed out and unclickable.
            let mut stmt = conn.prepare(
                "SELECT name, kind, mentions FROM entities WHERE book_id = ?1
                  ORDER BY mentions DESC, name",
            )?;
            let mut rows = stmt.query(params![book_id])?;
            while let Some(row) = rows.next()? {
                view.entities.push(GraphEntity {
                    name: row.get(0)?,
                    kind: row.get(1)?,
                    mentions: row.get::<_, i64>(2)? as usize,
                });
            }
        }
        Some(name) => {
            let mut stmt = conn.prepare(
                "SELECT subject, relation, object, evidence, chapter_idx FROM entity_relations
                  WHERE book_id = ?1 AND (subject = ?2 OR object = ?2)
                    AND chapter_idx <= COALESCE(?3, chapter_idx)
                  ORDER BY chapter_idx LIMIT 100",
            )?;
            // NULL means "no limit": comparing a column with itself is always
            // true, so the reader who left 防剧透 off gets the whole graph
            // without a second prepared statement.
            let limit = max_chapter.map(|idx| idx as i64);
            let mut rows = stmt.query(params![book_id, name, limit])?;
            while let Some(row) = rows.next()? {
                view.relations.push(GraphRelation {
                    subject: row.get(0)?,
                    relation: row.get(1)?,
                    object: row.get(2)?,
                    evidence: row.get(3)?,
                    chapter_idx: row.get::<_, i64>(4)? as usize,
                });
            }
        }
    }
    Ok(view)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::test_support::{answer, direct_client, mock_chat, sse};
    use crate::db::Layout;
    use crate::document::fixture;

    struct Harness {
        dir: std::path::PathBuf,
        library: Library,
    }

    impl Harness {
        fn new(tag: &str) -> Self {
            let dir = fixture::temp_dir(tag);
            let layout = Layout::create(dir.clone()).expect("layout");
            let library = Library::open(&layout.data_dir).expect("open");
            library
                .with(|conn| {
                    conn.execute(
                        "INSERT INTO books (id, title, sort_title, format, content_hash, \
                         file_path, file_size, added_at, updated_at) \
                         VALUES ('b', 'T', 't', 'epub', 'h', 'p', 1, 1, 1)",
                        [],
                    )?;
                    Ok(())
                })
                .expect("insert book");
            Self { dir, library }
        }
    }

    impl Harness {
        fn add_chapter(&self, idx: usize, content: &str) {
            self.library
                .with(|conn| {
                    conn.execute(
                        "INSERT INTO chapters (book_id, idx, title, content, chars) \
                         VALUES ('b', ?1, ?2, ?3, ?4)",
                        params![
                            idx as i64,
                            format!("第 {idx} 章"),
                            content,
                            content.chars().count() as i64
                        ],
                    )?;
                    Ok(())
                })
                .expect("chapter");
        }
    }

    impl Drop for Harness {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.dir).ok();
        }
    }

    fn extraction(name: &str) -> String {
        format!("{{\"entities\":[{{\"name\":\"{name}\",\"kind\":\"人物\"}}],\"relations\":[]}}")
    }

    /// A streamed reply carrying both the extraction JSON and a usage frame,
    /// so the report's token counts can be asserted without a real provider.
    fn reply_with_usage(json: &str, input: u32, output: u32) -> String {
        sse(&[
            &serde_json::json!({"choices":[{"delta":{"content":json}}]}).to_string(),
            &serde_json::json!({"choices":[],"usage":{"prompt_tokens":input,"completion_tokens":output}})
                .to_string(),
        ])
    }

    fn build_with(harness: &Harness, config: &AiConfig) -> AppResult<GraphBuildReport> {
        let cancel = AtomicBool::new(false);
        let client = direct_client();
        tauri::async_runtime::block_on(build(
            &harness.library,
            &client,
            config,
            "b",
            &cancel,
            &|_| {},
        ))
    }

    /// Same run, but keeps the events the panel would paint while it waits.
    fn build_collecting(harness: &Harness, config: &AiConfig) -> AppResult<Vec<GraphProgress>> {
        let cancel = AtomicBool::new(false);
        let client = direct_client();
        let events = std::sync::Mutex::new(Vec::new());
        tauri::async_runtime::block_on(build(
            &harness.library,
            &client,
            config,
            "b",
            &cancel,
            &|p| {
                events.lock().expect("lock").push(p);
            },
        ))?;
        Ok(events.into_inner().expect("events"))
    }

    fn extract(text: &str) -> RawExtract {
        parse_extract(text).expect("extraction must parse")
    }

    #[test]
    fn a_bare_json_reply_parses() {
        let reply = r#"{"entities":[{"name":"林黛玉","kind":"人物"}],"relations":[]}"#;
        let extracted = extract(reply);
        assert_eq!(extracted.entities.len(), 1);
        assert_eq!(extracted.entities[0].name, "林黛玉");
    }

    #[test]
    fn prose_and_fences_around_the_json_are_tolerated() {
        let reply = "好的，以下是抽取结果：\n```json\n{\"entities\":[{\"name\":\"贾宝玉\",\
                     \"kind\":\"人物\"}],\"relations\":[]}\n```\n希望有帮助。";
        assert_eq!(extract(reply).entities[0].name, "贾宝玉");
    }

    #[test]
    fn unknown_fields_are_ignored_and_missing_ones_default() {
        let reply = r#"{"entities":[{"name":"大观园","kind":"地点","note":"x"}],
            "relations":[{"subject":"a","relation":"在","object":"b"}]}"#;
        let extracted = extract(reply);
        assert_eq!(extracted.entities[0].kind, "地点");
        assert_eq!(extracted.relations[0].evidence, "");
    }

    #[test]
    fn a_reply_without_json_is_rejected() {
        assert!(parse_extract("我做不到。").is_none());
        assert!(parse_extract("{oops").is_none());
    }

    #[test]
    fn merge_accumulates_mentions_and_dedupes_relations() {
        let mut entities = HashMap::new();
        let mut relations = HashMap::new();

        merge(
            &mut entities,
            &mut relations,
            extract(
                r#"{"entities":[{"name":"林黛玉","kind":"人物"},{"name":"贾宝玉","kind":"人物"}],
                "relations":[{"subject":"林黛玉","relation":"爱","object":"贾宝玉","evidence":"_e1"}]}"#,
            ),
            0,
        );
        // Same relation named again in a later chapter: mentions add up, the
        // first evidence stays.
        merge(
            &mut entities,
            &mut relations,
            extract(
                r#"{"entities":[{"name":"林黛玉","kind":"人物"}],
                "relations":[{"subject":"林黛玉","relation":"爱","object":"贾宝玉","evidence":"_e2"}]}"#,
            ),
            3,
        );

        assert_eq!(entities["林黛玉"].1, 2, "mentions 累加");
        assert_eq!(entities["贾宝玉"].1, 1);
        let (evidence, chapter) =
            relations.get(&("林黛玉".into(), "爱".into(), "贾宝玉".into())).expect("relation kept");
        assert_eq!((evidence.as_str(), chapter), ("_e1", &0));
    }

    #[test]
    fn merge_drops_junk_entries() {
        let mut entities = HashMap::new();
        let mut relations = HashMap::new();
        let long_name = "长".repeat(MAX_NAME_CHARS + 1);
        merge(
            &mut entities,
            &mut relations,
            extract(&format!(
                r#"{{"entities":[{{"name":"","kind":"人物"}},{{"name":"{long_name}","kind":"人物"}}],
                    "relations":[{{"subject":"","relation":"在","object":"b"}},{{"subject":"a","relation":"","object":"b"}}]}}"#
            )),
            0,
        );
        assert!(entities.is_empty(), "空名与超长名都丢弃");
        assert!(relations.is_empty(), "缺字段的丢弃");
    }

    #[test]
    fn a_rebuilt_graph_replaces_and_queries_back() {
        let harness = Harness::new("graph-roundtrip");
        let entities = vec![
            GraphEntity { name: "孙悟空".into(), kind: "人物".into(), mentions: 3 },
            GraphEntity { name: "花果山".into(), kind: "地点".into(), mentions: 1 },
        ];
        let relations = vec![GraphRelation {
            subject: "孙悟空".into(),
            relation: "出身于".into(),
            object: "花果山".into(),
            evidence: "花果山福地".into(),
            chapter_idx: 1,
        }];
        replace(&harness.library, "b", &entities, &relations).expect("replace");
        assert_eq!(harness.library.with(|conn| counts(conn, "b")).expect("counts"), (2, 1));

        let all = harness.library.with(|conn| query(conn, "b", None, None)).expect("query all");
        assert_eq!(all.entities.len(), 2);
        assert_eq!(all.entities[0].name, "孙悟空", "按 mentions 排序");
        assert!(all.relations.is_empty());

        let around =
            harness.library.with(|conn| query(conn, "b", Some("花果山"), None)).expect("query one");
        assert_eq!(around.relations.len(), 1, "object 方向也命中");
        assert_eq!(around.relations[0].subject, "孙悟空");

        // Rebuild with less data and nothing from the old graph survives.
        replace(&harness.library, "b", &entities[..1], &[]).expect("replace again");
        assert_eq!(harness.library.with(|conn| counts(conn, "b")).expect("counts"), (1, 0));
    }

    #[test]
    fn a_spoiler_safe_query_keeps_names_but_drops_later_relations() {
        let harness = Harness::new("graph-spoiler");
        let entities = vec![
            GraphEntity { name: "孙悟空".into(), kind: "人物".into(), mentions: 3 },
            GraphEntity { name: "花果山".into(), kind: "地点".into(), mentions: 1 },
        ];
        let relations = vec![
            GraphRelation {
                subject: "孙悟空".into(),
                relation: "出身于".into(),
                object: "花果山".into(),
                evidence: "花果山福地".into(),
                chapter_idx: 1,
            },
            GraphRelation {
                subject: "孙悟空".into(),
                relation: "大闹".into(),
                object: "花果山".into(),
                evidence: "后文才发生的事".into(),
                chapter_idx: 40,
            },
        ];
        replace(&harness.library, "b", &entities, &relations).expect("replace");

        let safe =
            harness.library.with(|conn| query(conn, "b", Some("孙悟空"), Some(2))).expect("query");
        assert_eq!(safe.relations.len(), 1, "读到第 2 章时不该看到第 40 章的证据");
        assert_eq!(safe.relations[0].chapter_idx, 1);

        // Entities are deliberately not filtered: a name is not a plot point,
        // and hiding them would leave the panel empty at chapter one.
        let all = harness.library.with(|conn| query(conn, "b", None, Some(2))).expect("query all");
        assert_eq!(all.entities.len(), 2);

        // No limit is the old behaviour, unchanged.
        let whole =
            harness.library.with(|conn| query(conn, "b", Some("孙悟空"), None)).expect("query");
        assert_eq!(whole.relations.len(), 2);
    }

    #[test]
    fn entity_list_matches_the_status_count_past_the_old_page_limit() {
        // The panel shows `counts` and this list side by side. A cap used to
        // leave 379 on top and 200 below, with the surplus neighbours dimmed.
        let harness = Harness::new("graph-all-entities");
        let entities: Vec<GraphEntity> = (0..205)
            .map(|i| GraphEntity { name: format!("实体{i}"), kind: "人物".into(), mentions: 1 })
            .collect();
        replace(&harness.library, "b", &entities, &[]).expect("replace");

        let (count, _) = harness.library.with(|conn| counts(conn, "b")).expect("counts");
        let view = harness.library.with(|conn| query(conn, "b", None, None)).expect("query");
        assert_eq!(count, 205);
        assert_eq!(view.entities.len(), count, "列表必须和顶部计数一致");
    }

    #[test]
    fn a_second_build_reuses_chapters_without_calling_the_model() {
        // Re-extracting an unchanged book used to pay for every chapter again.
        // The cached reply is folded in instead, and the report says so.
        let harness = Harness::new("graph-cache-hit");
        harness.add_chapter(0, &"林黛玉走进大观园。".repeat(20));
        harness.add_chapter(1, &"贾宝玉随后到来。".repeat(20));
        let mock = mock_chat(vec![
            reply_with_usage(&extraction("林黛玉"), 100, 20),
            reply_with_usage(&extraction("贾宝玉"), 100, 20),
        ]);
        let config = AiConfig { base_url: mock.base_url.clone(), ..AiConfig::default() };
        let first = build_with(&harness, &config).expect("first build");
        assert_eq!((first.fetched, first.reused), (2, 0));
        assert_eq!(first.usage, Some(TokenUsage { input: 200, cached: 0, output: 40 }));

        // The second build has no replies scripted at all: any model call here
        // would fail, so a clean result proves the cache was used.
        let second = build_with(&harness, &config).expect("second build");
        assert_eq!((second.fetched, second.reused), (0, 2));
        assert_eq!(second.usage, None, "命中缓存不该报 token");
        assert_eq!(second.entities, first.entities);
        assert_eq!(second.relations, first.relations);
    }

    #[test]
    fn progress_events_carry_running_reuse_and_token_counts() {
        // The panel used to learn only done/total. Cache hits and token cost
        // arrived in a toast after the run, so a 0→N jump looked like a bug.
        let harness = Harness::new("graph-progress");
        harness.add_chapter(0, &"林黛玉走进大观园。".repeat(20));
        harness.add_chapter(1, &"贾宝玉随后到来。".repeat(20));
        let mock = mock_chat(vec![
            reply_with_usage(&extraction("林黛玉"), 100, 20),
            reply_with_usage(&extraction("贾宝玉"), 200, 30),
        ]);
        let config = AiConfig { base_url: mock.base_url.clone(), ..AiConfig::default() };

        let first = build_collecting(&harness, &config).expect("first build");
        // One event before any call, then one per settled chapter.
        assert_eq!(first.len(), 3);
        assert_eq!((first[0].done, first[0].total), (0, 2));
        let last = first.last().expect("event");
        assert_eq!((last.done, last.total, last.reused), (2, 2, 0));
        assert_eq!(last.usage, Some(TokenUsage { input: 300, cached: 0, output: 50 }));
        assert!(first[1..].iter().all(|p| p.chapter_idx.is_some()));

        // Rebuild: every chapter is cached. The panel can say "复用 2 章"
        // before the run ends, and must not turn unknown cost into zeros.
        let second = build_collecting(&harness, &config).expect("second build");
        let last = second.last().expect("event");
        assert_eq!((last.done, last.total, last.reused), (2, 2, 2));
        assert_eq!(last.usage, None);
    }

    #[test]
    fn cancelling_keeps_the_old_graph_and_only_pays_for_unfinished_chapters() {
        // A stopped run used to be impossible; now it must not write a partial
        // graph over a good one, and must not throw away what already finished.
        let harness = Harness::new("graph-cancel");
        harness.add_chapter(0, &"林黛玉走进大观园。".repeat(20));
        harness.add_chapter(1, &"贾宝玉随后到来。".repeat(20));
        harness.add_chapter(2, &"薛宝钗也来了。".repeat(20));
        let script = || {
            mock_chat(vec![
                reply_with_usage(&extraction("林黛玉"), 100, 20),
                reply_with_usage(&extraction("贾宝玉"), 100, 20),
                reply_with_usage(&extraction("薛宝钗"), 100, 20),
            ])
        };
        let first = script();
        let config = AiConfig { base_url: first.base_url.clone(), ..AiConfig::default() };
        build_with(&harness, &config).expect("first build");
        let (before, _) = harness.library.with(|conn| counts(conn, "b")).expect("counts");
        assert!(before > 0);

        // Invalidate the cache so the stopped run really goes to the model.
        harness
            .library
            .with(|conn| {
                conn.execute("DELETE FROM graph_extractions WHERE book_id = 'b'", [])?;
                Ok(())
            })
            .expect("drop cache");

        let second = script();
        let config = AiConfig { base_url: second.base_url.clone(), ..AiConfig::default() };
        let cancel = std::sync::Arc::new(AtomicBool::new(false));
        let flag = std::sync::Arc::clone(&cancel);
        let client = direct_client();
        let stopped = tauri::async_runtime::block_on(build(
            &harness.library,
            &client,
            &config,
            "b",
            cancel.as_ref(),
            &|p| {
                if p.done == 1 {
                    flag.store(true, Ordering::Relaxed);
                }
            },
        ))
        .expect("stopped build");
        assert!(stopped.cancelled);
        let (after, _) = harness.library.with(|conn| counts(conn, "b")).expect("counts");
        assert_eq!(after, before, "被停掉的半截图谱不能覆盖旧图");

        let cached = harness
            .library
            .with(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM graph_extractions WHERE book_id = 'b'",
                    [],
                    |row| row.get::<_, i64>(0),
                )?)
            })
            .expect("cached chapters");
        assert!((1..3).contains(&cached), "完成的章留缓存，没跑的章不缓存：{cached}");

        // Resuming pays only for the chapters that were interrupted.
        let third = script();
        let config = AiConfig { base_url: third.base_url.clone(), ..AiConfig::default() };
        let resumed = build_with(&harness, &config).expect("resume");
        assert!(!resumed.cancelled);
        assert_eq!(resumed.reused as i64, cached, "下一轮只补没跑完的章");
    }

    #[test]
    fn a_failed_chapter_is_not_cached_and_is_retried_on_the_next_build() {
        // A chapter that failed used to stay failed forever unless the reader
        // forced a full rebuild and paid for every other chapter again.
        let harness = Harness::new("graph-cache-retry");
        harness.add_chapter(0, &"正文第一章，反复出现的人与事。".repeat(20));
        let bad = AiConfig {
            base_url: mock_chat(vec![answer("模型没听话")]).base_url.clone(),
            ..AiConfig::default()
        };
        let failed = build_with(&harness, &bad).expect_err("这一章应当解析失败");
        assert!(failed.to_string().contains("可解析"), "{failed}");

        let mock = mock_chat(vec![reply_with_usage(&extraction("辛克莱"), 50, 10)]);
        let good = AiConfig { base_url: mock.base_url.clone(), ..AiConfig::default() };
        let report = build_with(&harness, &good).expect("retry");
        assert_eq!((report.fetched, report.reused, report.skipped), (1, 0, 0));
        assert_eq!(mock.count(), 1);
    }

    #[test]
    fn changing_text_or_model_invalidates_the_cached_chapter() {
        // Both halves of the key matter: new text means old entities are stale,
        // and a new model would extract differently from the same text.
        let harness = Harness::new("graph-cache-invalidation");
        harness.add_chapter(0, &"旧版本的正文，人物在此登场。".repeat(20));
        let first_mock = mock_chat(vec![reply_with_usage(&extraction("旧人物"), 10, 5)]);
        let first_config = AiConfig {
            base_url: first_mock.base_url.clone(),
            model: "model-a".into(),
            ..AiConfig::default()
        };
        build_with(&harness, &first_config).expect("first build");

        harness
            .library
            .with(|conn| {
                conn.execute(
                    "UPDATE chapters SET content = ?1, chars = ?2 WHERE book_id = 'b' AND idx = 0",
                    params!["新版本的正文，另一个人物登场。".repeat(20), 800i64],
                )?;
                Ok(())
            })
            .expect("rewrite chapter");
        let text_mock = mock_chat(vec![reply_with_usage(&extraction("新人物"), 10, 5)]);
        let text_config = AiConfig {
            base_url: text_mock.base_url.clone(),
            model: "model-a".into(),
            ..AiConfig::default()
        };
        let changed = build_with(&harness, &text_config).expect("text changed");
        assert_eq!((changed.fetched, changed.reused), (1, 0), "正文变了必须重抽");

        let model_mock = mock_chat(vec![reply_with_usage(&extraction("另一模型"), 10, 5)]);
        let model_config = AiConfig {
            base_url: model_mock.base_url.clone(),
            model: "model-b".into(),
            ..AiConfig::default()
        };
        let switched = build_with(&harness, &model_config).expect("model changed");
        assert_eq!((switched.fetched, switched.reused), (1, 0), "换模型必须重抽");
    }

    #[test]
    fn a_manual_character_joins_the_wall_and_clearing_takes_its_edges() {
        let harness = Harness::new("graph-characters");
        let entities = vec![
            GraphEntity { name: "孙悟空".into(), kind: "人物".into(), mentions: 3 },
            GraphEntity { name: "花果山".into(), kind: "地点".into(), mentions: 1 },
        ];
        let relations = vec![GraphRelation {
            subject: "孙悟空".into(),
            relation: "出身于".into(),
            object: "花果山".into(),
            evidence: "花果山福地".into(),
            chapter_idx: 1,
        }];
        replace(&harness.library, "b", &entities, &relations).expect("replace");

        let wall = harness.library.with(|conn| characters(conn, "b")).expect("characters");
        assert_eq!(wall.len(), 1, "只有人物上墙：{wall:?}");
        assert_eq!(wall[0].name, "孙悟空");

        let added = harness.library.with(|conn| add_character(conn, "b", " 白骨精 ")).expect("add");
        assert_eq!(added.name, "白骨精", "名字去掉空白");
        assert_eq!(added.kind, CHARACTER_KIND);
        // The same name twice is one card, not two.
        harness.library.with(|conn| add_character(conn, "b", "白骨精")).expect("add twice");
        assert_eq!(harness.library.with(|conn| characters(conn, "b")).expect("wall").len(), 2);

        let removed = harness.library.with(|conn| clear_characters(conn, "b")).expect("clear");
        assert_eq!(removed.len(), 2);
        let (left, edges) = harness.library.with(|conn| counts(conn, "b")).expect("counts");
        assert_eq!((left, edges), (1, 0), "地点留着，人物的关系一并删掉");
    }
}
