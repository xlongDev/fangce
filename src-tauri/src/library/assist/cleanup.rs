//! AI 书库整理：把脏书名拆成「干净书名 + 作者」，只出建议。
//!
//! 书架上不少书名是从文件名或 PDF 元数据直接落下来的，作者被夹在括号里
//! （「为父则刚-杨雨坤 (杨雨坤) (z-library.…)」）。模型只做**拆分**，不编造：
//! 看不出来作者就留空。写库要读者在预览里逐条确认，走 `update_metadata` +
//! `ops::record_before`，与手改信息同一条路径、同一个撤销入口。
//!
//! 三个边界是刻意的（同 `tagging`）：
//!
//! - **只碰没有作者的书。** 已有作者的书跳过，写库时也再挡一次——读者手填
//!   的作者不该被模型猜的覆盖。
//! - **一轮最多 [`RUN_LIMIT`] 本、每批 [`BATCH`] 本。** 一批回答坏掉不带走
//!   整轮建议。
//! - **模型给的 id 必须在这批书里。**

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::ai::AiConfig;
use crate::ai::chat::{self, ChatMessage, Role, StreamEvent};
use crate::db::Library;
use crate::error::{AppError, AppResult};
use crate::library::repository::{self, BookSummary};
use crate::library::{authors, ops};

/// 每批送进提示词的书。
pub const BATCH: usize = 20;
/// 一轮最多处理的书。
pub const RUN_LIMIT: usize = 60;
/// 干净书名最长字符数；更长的多半是模型把简介也塞进来了，丢掉这个书名建议。
const TITLE_CHARS: usize = 200;
/// 一本书最多接受几个作者。
const AUTHORS_PER_BOOK: usize = 8;
/// 单个作者名最长字符数。
const AUTHOR_CHARS: usize = 60;

pub const PROMPT: &str = "\
下面是一位读者书架上的书，每本给出编号和当前书名。这些书名多是从文件名或 PDF 元数据直接落下来的，\
可能夹带作者名、译者、国籍标记（如 [法]、【美】）、「著/编/绘/译」字样、丛书名、括号里的版本说明，\
以及 z-library 之类的下载站尾缀。请把每本的书名拆成两样：干净的书名、作者名。

规则：
- 只做拆分，不要改写、不要翻译、不要补全你不知道的信息；书名保持原文。
- 作者只从书名文字里能看出来的才写：去掉国籍标记和「著/编/译/绘」等角色词，多人分开列出。
- 书名里看不出来作者，就返回空数组，不要猜、不要凭书名联想作者。
- 书名本来就干净（没有夹带作者或杂讯）的，书名原样返回，作者返回空数组。
- 拆不出干净书名的，书名返回空字符串。

只输出 JSON 数组，不要代码块，不要解释，不要开场白。每一项形如：\
{\"id\":\"<编号>\",\"title\":\"<干净书名>\",\"authors\":[\"作者1\",\"作者2\"]}。";

/// 单本识别：除了书名与作者，还拆副标题。当前作者可能已经是错的（不是空），
/// 所以这里明确允许按书名原文给出新作者；看不出来就留空保留现有作者。
pub const PROMPT_ONE: &str = "\
下面是一本书的当前书名、副标题（可能为空）和作者（可能为空或不对）。当前书名多是从文件名或 PDF 元数据直接落下来的，\
可能夹带作者名、译者、国籍标记（如 [法]、【美】）、「著/编/绘/译」字样、丛书名、括号里的版本说明，\
以及 z-library 之类的下载站尾缀。请把它拆成：干净的书名、副标题、作者。

规则：
- 只做拆分，不要改写、不要翻译、不要补全你不知道的信息；文字保持原文。
- 副标题是书名里破折号、冒号或等号后面的说明部分（如「编码——隐匿在计算机软硬件背后的语言」→ 书名「编码」、\
副标题「隐匿在计算机软硬件背后的语言」）；没有就给空字符串。
- 作者只从书名文字里能看出来的才写：去掉国籍标记和「著/编/译/绘」等角色词，多人分开列出。\
当前作者字段看起来正确、书名里也没有出现别的作者时，authors 返回空数组（保留现有作者）；\
当前作者明显不对（与书名里的作者不符，或是占位词）时，按书名原文给出作者。
- 书名里看不出来作者就返回空数组，不要凭书名联想作者。
- 书名本来就干净、副标题与作者也不需要改的，书名原样返回、副标题与作者返回空。

只输出 JSON 数组（只含这一本），不要代码块，不要解释，不要开场白。形如：\
{\"id\":\"<编号>\",\"title\":\"<干净书名>\",\"subtitle\":\"<副标题或空字符串>\",\"authors\":[\"作者1\"]}。";

/// 一条建议：当前书名、拆出来的干净书名、副标题与作者。
///
/// `clean_title` 等于当前书名表示「标题不用改」；空字符串表示「没拆出书名」。
/// `subtitle` 空字符串表示「副标题不用改」（批量流程不用它，只有单本识别拆副标题）。
#[derive(specta::Type, Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupSuggestion {
    pub book_id: String,
    pub title: String,
    pub clean_title: String,
    pub subtitle: String,
    pub authors: Vec<String>,
}

/// 读者确认之后要写进去的一行。
///
/// `title` 为 `Some` 才改标题（预览里逐条勾选，默认不勾）；`authors` 只在
/// 当前没有作者时写——写库时再挡一次，不靠前端守规矩。
#[derive(specta::Type, Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupApply {
    pub book_id: String,
    pub title: Option<String>,
    pub authors: Option<Vec<String>>,
}

/// The books among `ids` that carry no author yet. Read-only.
pub fn missing_authors(conn: &Connection, ids: &[String]) -> AppResult<Vec<BookSummary>> {
    let mut books = Vec::new();
    for id in ids {
        // A stale id is not an error here — the reader may have deleted the book
        // from another window between selecting and pressing the button.
        if let Some(book) = repository::get(conn, id)?
            && book.authors.is_empty()
        {
            books.push(book);
        }
    }
    Ok(books)
}

/// The list of books and the shape asked for, as one prompt.
pub fn prompt_for(books: &[BookSummary]) -> String {
    let mut out = String::from(PROMPT);
    out.push_str("\n\n--- 书单 ---\n");
    for (index, book) in books.iter().enumerate() {
        out.push_str(&format!("\n{}. id={} 《{}》\n", index + 1, book.id, book.title));
    }
    out
}

/// Trimmed, deduplicated, short and few — placeholders and roles the model
/// echoed back are dropped rather than written as authors.
fn clean_authors(list: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for name in list {
        let name = name.trim();
        if name.is_empty()
            || name.chars().count() > AUTHOR_CHARS
            || authors::is_placeholder(name)
            || name == "等"
        {
            continue;
        }
        if !out.iter().any(|seen| seen == name) {
            out.push(name.to_string());
        }
        if out.len() == AUTHORS_PER_BOOK {
            break;
        }
    }
    out
}

/// What one model answer is allowed to become. A trust boundary: the text is
/// generated, so it can name a book outside the batch, repeat one, or wrap the
/// JSON in a fence with an apology in front of it.
pub fn parse(text: &str, books: &[BookSummary]) -> Vec<CleanupSuggestion> {
    let Some(start) = text.find('[') else { return Vec::new() };
    let Some(end) = text.rfind(']') else { return Vec::new() };
    if end <= start {
        return Vec::new();
    }
    let Ok(raw) = serde_json::from_str::<Vec<RawSuggestion>>(&text[start..=end]) else {
        return Vec::new();
    };

    let mut out: Vec<CleanupSuggestion> = Vec::new();
    for item in raw {
        let Some(book) = books.iter().find(|book| book.id == item.id) else { continue };
        if out.iter().any(|seen| seen.book_id == book.id) {
            continue;
        }
        let mut clean_title = item.title.trim().to_string();
        if clean_title.chars().count() > TITLE_CHARS {
            clean_title.clear();
        }
        let mut subtitle = item.subtitle.trim().to_string();
        if subtitle.chars().count() > TITLE_CHARS
            || subtitle == book.subtitle.as_deref().unwrap_or("").trim()
        {
            subtitle.clear();
        }
        let found = clean_authors(&item.authors);
        // Nothing the reader could confirm: same title, no subtitle, no author.
        if clean_title == book.title && subtitle.is_empty() && found.is_empty() {
            continue;
        }
        out.push(CleanupSuggestion {
            book_id: book.id.clone(),
            title: book.title.clone(),
            clean_title,
            subtitle,
            authors: found,
        });
    }
    out
}

#[derive(Deserialize)]
struct RawSuggestion {
    #[serde(default)]
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    subtitle: String,
    #[serde(default)]
    authors: Vec<String>,
}

/// One batch of books, one model call.
pub async fn suggest(
    client: &reqwest::Client,
    config: &AiConfig,
    books: &[BookSummary],
) -> AppResult<Vec<CleanupSuggestion>> {
    let mut text = String::new();
    chat::stream_chat(
        client,
        config,
        vec![ChatMessage::new(Role::User, prompt_for(books))],
        None,
        &mut |event| {
            if let StreamEvent::Delta(delta) = event {
                text.push_str(&delta);
            }
            true
        },
    )
    .await?;

    if text.trim().is_empty() {
        return Err(AppError::Message("模型没有返回整理建议".into()));
    }
    if crate::library::summary::looks_like_refusal(&text) {
        return Err(AppError::Message(
            "模型回答的不是整理结果，换一个更擅长照格式输出的模型再试".into(),
        ));
    }
    let found = parse(&text, books);
    if found.is_empty() {
        return Err(AppError::Message("模型没有按书单的格式回答，换一个模型或再试一次".into()));
    }
    Ok(found)
}

/// One book's prompt for the metadata sheet: current title, subtitle and
/// authors, so the model can tell a wrong author from a missing one.
pub fn prompt_for_one(book: &BookSummary) -> String {
    let subtitle = book.subtitle.as_deref().unwrap_or("").trim();
    let authors = book.authors.join("、");
    format!(
        "{PROMPT_ONE}\n\n--- 这本书 ---\nid={}\n书名：{}\n副标题：{}\n作者：{}\n",
        book.id,
        book.title,
        if subtitle.is_empty() { "（无）" } else { subtitle },
        if authors.is_empty() { "（无）" } else { &authors },
    )
}

/// One book, asked explicitly from the edit sheet. Unlike the batch this does
/// not require the book to have no author: the reader is asking to fix one
/// that is wrong. Nothing is written here — the suggestion fills the form.
pub async fn suggest_one(
    client: &reqwest::Client,
    config: &AiConfig,
    book: &BookSummary,
) -> AppResult<CleanupSuggestion> {
    let mut text = String::new();
    chat::stream_chat(
        client,
        config,
        vec![ChatMessage::new(Role::User, prompt_for_one(book))],
        None,
        &mut |event| {
            if let StreamEvent::Delta(delta) = event {
                text.push_str(&delta);
            }
            true
        },
    )
    .await?;

    if text.trim().is_empty() {
        return Err(AppError::Message("模型没有返回识别结果".into()));
    }
    if crate::library::summary::looks_like_refusal(&text) {
        return Err(AppError::Message(
            "模型回答的不是识别结果，换一个更擅长照格式输出的模型再试".into(),
        ));
    }
    let books = std::slice::from_ref(book);
    parse(&text, books)
        .into_iter()
        .next()
        .ok_or_else(|| AppError::Message("模型没有识别出需要改动的内容".into()))
}

/// Writes the rows the reader kept, in one transaction, with one undoable log
/// entry recorded as `ai`.
///
/// Authors are only written when the book currently has none: the preview may
/// not send them for a book that has authors, and this checks again. The title
/// is written only when the reader asked for it.
pub fn apply(library: &Library, items: &[CleanupApply]) -> AppResult<usize> {
    if items.is_empty() {
        return Ok(0);
    }
    let mut written = 0usize;
    library.with_tx(|tx| {
        let mut befores = Vec::new();
        for item in items {
            let Some(book) = repository::get(tx, &item.book_id)? else { continue };
            let mut patch = repository::BookMetadataPatch::carry(&book);
            let mut title_changed = false;

            if let Some(title) =
                item.title.as_deref().map(str::trim).filter(|title| !title.is_empty())
                && title != book.title
            {
                patch.title = title.to_string();
                title_changed = true;
            }
            if book.authors.is_empty()
                && let Some(found) = item.authors.as_deref().map(clean_authors)
                && !found.is_empty()
            {
                patch.authors = found;
            }
            if !title_changed && patch.authors == book.authors {
                continue;
            }

            let mut before = ops::snapshot(tx, &book)?;
            if title_changed {
                before.title = Some(book.title.clone());
            }
            repository::update_metadata(tx, &item.book_id, &patch)?;
            befores.push(before);
            written += 1;
        }
        if !befores.is_empty() {
            let summary = format!("AI 整理书籍信息：{} 本", befores.len());
            ops::record_before(tx, ops::Source::Ai, "ai_clean_metadata", &befores, &summary)?;
        }
        Ok(())
    })?;
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::migrations;

    fn seeded() -> Connection {
        let mut conn = Connection::open_in_memory().expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;").expect("pragma");
        migrations::migrate(&mut conn).expect("migrate");
        conn.execute(
            "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, file_size, \
             added_at, updated_at) VALUES ('b1', '为父则刚-杨雨坤 (杨雨坤) (z-library)', 'x', 'pdf', 'h1', 'p1', 1, 1, 1)",
            [],
        )
        .expect("book");
        conn.execute(
            "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, file_size, \
             added_at, updated_at) VALUES ('b2', '冲问奇点的助跑', 'y', 'markdown', 'h2', 'p2', 1, 1, 1)",
            [],
        )
        .expect("book");
        conn
    }

    fn load(conn: &Connection, id: &str) -> BookSummary {
        repository::get(conn, id).expect("read").expect("book exists")
    }

    #[test]
    fn a_fenced_answer_parses_and_placeholders_are_not_authors() {
        let conn = seeded();
        let books = vec![load(&conn, "b1")];
        let text = "好的：\n```json\n[{\"id\":\"b1\",\"title\":\"为父则刚\",\"authors\":[\"杨雨坤\",\"Unknown\",\"等\"]}]\n```";
        let found = parse(text, &books);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].clean_title, "为父则刚");
        assert_eq!(found[0].authors, ["杨雨坤"]);
        assert_eq!(found[0].title, "为父则刚-杨雨坤 (杨雨坤) (z-library)");
    }

    #[test]
    fn an_id_outside_the_batch_is_dropped() {
        let conn = seeded();
        let books = vec![load(&conn, "b1")];
        let found = parse(
            r#"[{"id":"zzz","title":"别的","authors":["甲"]},{"id":"b1","title":"为父则刚","authors":["杨雨坤"]}]"#,
            &books,
        );
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].book_id, "b1");
    }

    #[test]
    fn an_unchanged_title_with_no_author_is_not_a_suggestion() {
        let conn = seeded();
        let books = vec![load(&conn, "b2")];
        let found = parse(r#"[{"id":"b2","title":"冲问奇点的助跑","authors":[]}]"#, &books);
        assert!(found.is_empty(), "没有可确认的改动就不出现在建议里");
    }

    #[test]
    fn garbage_is_an_empty_answer_not_a_panic() {
        let conn = seeded();
        let books = vec![load(&conn, "b1")];
        assert!(parse("我不方便处理这些书名。", &books).is_empty());
        assert!(parse("[{\"id\":", &books).is_empty());
    }

    #[test]
    fn the_prompt_carries_only_the_id_and_title() {
        let conn = seeded();
        let books = vec![load(&conn, "b1")];
        let prompt = prompt_for(&books);
        assert!(prompt.contains("id=b1 《为父则刚-杨雨坤 (杨雨坤) (z-library)》"), "{prompt}");
        assert!(!prompt.contains("冲问奇点"), "只送本批的书");
    }

    #[test]
    fn the_single_book_prompt_carries_current_fields_and_parses_subtitle() {
        let conn = seeded();
        conn.execute("UPDATE books SET subtitle = '旧副标题' WHERE id = 'b1'", []).unwrap();
        let book = load(&conn, "b1");
        let prompt = prompt_for_one(&book);
        assert!(prompt.contains("书名：为父则刚-杨雨坤 (杨雨坤) (z-library)"), "{prompt}");
        assert!(prompt.contains("副标题：旧副标题"), "{prompt}");
        assert!(prompt.contains("作者：（无）"), "{prompt}");

        let text =
            r#"[{"id":"b1","title":"为父则刚","subtitle":"一个新副标题","authors":["杨雨坤"]}]"#;
        let found = parse(text, std::slice::from_ref(&book));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].subtitle, "一个新副标题");

        // 副标题与库里相同不算改动；只剩它时整条建议丢掉。
        let same = r#"[{"id":"b1","title":"为父则刚-杨雨坤 (杨雨坤) (z-library)","subtitle":"旧副标题","authors":[]}]"#;
        assert!(parse(same, std::slice::from_ref(&book)).is_empty());
    }

    #[test]
    fn a_wrong_existing_author_can_still_be_replaced_by_the_single_book_flow() {
        // parse 不过滤已有作者的书：单本识别允许纠错（批量才守住「不覆盖」）。
        let conn = seeded();
        conn.execute(
            "INSERT INTO authors (id, name, sort_name) VALUES ('a1', '刘慈欣', '刘慈欣')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO book_authors (book_id, author_id, position) VALUES ('b1', 'a1', 0)",
            [],
        )
        .unwrap();
        let book = load(&conn, "b1");
        assert!(prompt_for_one(&book).contains("作者：刘慈欣"));
        let found = parse(
            r#"[{"id":"b1","title":"编码","subtitle":"隐匿在计算机软硬件背后的语言","authors":["Charles Petzold"]}]"#,
            std::slice::from_ref(&book),
        );
        assert_eq!(found[0].authors, ["Charles Petzold"]);
        assert_eq!(found[0].subtitle, "隐匿在计算机软硬件背后的语言");
    }

    #[test]
    fn only_authorless_books_are_offered() {
        let conn = seeded();
        conn.execute("INSERT INTO authors (id, name, sort_name) VALUES ('a1', '张三', '张三')", [])
            .expect("author");
        conn.execute(
            "INSERT INTO book_authors (book_id, author_id, position) VALUES ('b2', 'a1', 0)",
            [],
        )
        .expect("link");
        let offered =
            missing_authors(&conn, &["b1".into(), "b2".into(), "gone".into()]).expect("pick");
        assert_eq!(offered.len(), 1);
        assert_eq!(offered[0].id, "b1");
    }

    #[test]
    fn apply_writes_only_what_was_asked_and_undo_puts_it_back() {
        let store = Store::new("cleanup-apply");
        store
            .library
            .with_tx(|tx| {
                tx.execute(
                    "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, file_size, \
                     added_at, updated_at) VALUES ('b1', '旧书名', '旧书名', 'pdf', 'h1', 'p1', 1, 1, 1)",
                    [],
                )?;
                Ok(())
            })
            .expect("seed");
        let items = vec![CleanupApply {
            book_id: "b1".into(),
            title: Some("新书名".into()),
            authors: Some(vec!["杨雨坤".into(), "Unknown".into()]),
        }];
        assert_eq!(apply(&store.library, &items).expect("apply"), 1);
        let book = store.library.with(|c| repository::get(c, "b1")).expect("read").expect("book");
        assert_eq!(book.title, "新书名");
        assert_eq!(book.authors, ["杨雨坤"], "占位词不进作者表");

        // Authors are present now: an authors-only row is a no-op.
        let again = vec![CleanupApply {
            book_id: "b1".into(),
            title: None,
            authors: Some(vec!["别人".into()]),
        }];
        assert_eq!(apply(&store.library, &again).expect("apply"), 0);
        let book = store.library.with(|c| repository::get(c, "b1")).expect("read").expect("book");
        assert_eq!(book.authors, ["杨雨坤"], "已有作者不被覆盖");

        let listed = store.library.with(|c| ops::list(c, 10)).expect("list");
        let line = listed.first().expect("a log row");
        assert_eq!(line.source, "ai");
        assert_eq!(line.action, "ai_clean_metadata");
        assert!(line.undoable, "AI 整理必须能撤回");
        store
            .library
            .with_tx(|tx| ops::undo(tx, &line.call_id, &store.dir.join("covers")))
            .expect("undo");
        let restored =
            store.library.with(|c| repository::get(c, "b1")).expect("read").expect("book");
        assert_eq!(restored.title, "旧书名");
        assert!(restored.authors.is_empty());
    }

    struct Store {
        dir: std::path::PathBuf,
        library: Library,
    }

    impl Store {
        fn new(tag: &str) -> Self {
            let dir = crate::document::fixture::temp_dir(tag);
            let library = Library::open(&dir).expect("open library");
            Self { dir, library }
        }
    }

    impl Drop for Store {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.dir).ok();
        }
    }
}
