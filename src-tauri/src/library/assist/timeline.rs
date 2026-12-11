//! The book's event timeline: what happened, in chapter order.
//!
//! A novel has no dates, so the axis is the chapter. The model is handed the
//! openings of a spread of chapters and asked for events, each naming the
//! chapter it was read from; the reader sees the chapter as a chip beside the
//! event rather than an invented calendar date.
//!
//! Bounded like the guide: [`SAMPLED_CHAPTERS`] openings of [`SAMPLE_CHARS`]
//! characters, so a 400-chapter book costs the same as a 20-chapter one. The
//! answer is JSON, validated here before it is stored — a timeline is rendered
//! as rows, and half a row is worse than a retry.

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::library::assist::guide;

/// Chapters whose opening goes into the prompt.
pub const SAMPLED_CHAPTERS: usize = 12;
/// Characters taken from the opening of each sampled chapter.
///
/// 500 produced one event per chapter on a real book: a chapter's first 500
/// characters usually hold the scene and none of what happens in it. 800 buys
/// roughly 60% more of each opening for 12 × 300 = 3.6k extra characters of
/// prompt, which is cheap next to the answer it produces.
pub const SAMPLE_CHARS: usize = 800;
/// Events kept. Beyond this the list stops being a timeline and becomes the book.
pub const MAX_EVENTS: usize = 40;
/// Details kept per event.
const MAX_DETAILS: usize = 4;
/// A "description" longer than this is the model pasting prose, not a detail.
const MAX_DETAIL_CHARS: usize = 300;

pub const PROMPT: &str = "\
你在为一位读者整理这本书的事件时间线。读者可能还没读完，所以只依据下面给出的章节开头，\
不要推测没给到的内容。用简体中文写。

只输出一个 JSON 对象，不要开场白、不要代码围栏、不要任何解释：
{\"events\":[{\"event\":\"一句话事件\",\"chapterRef\":\"这个事件出自哪一章，原样照抄下面的【】里的内容\",\"descriptions\":[\"细节1\",\"细节2\"]}]}

规则：
1. 按章节顺序排列，一章可以有多个事件。
2. event 是一句不超过 20 字的短标题，长内容放进 descriptions。
3. 书里没有写明日期的不要编造日期，用章节顺序体现先后。
4. 每个事件最多 4 条细节，每条一句话；拿不准的事件直接省略。
5. 最多 30 个事件。
6. 版权页、目录、致谢、人物表这类前后附页里的信息不算事件（「本书写作于……」「作者感谢……」都不是情节），不要从里面抽。";

/// One event, anchored to the chapter it was read from.
#[derive(specta::Type, Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineEvent {
    pub event: String,
    /// The chapter label as it appeared in the prompt. Free text: the model can
    /// return one we did not send, and the row still renders — it simply has no
    /// chapter to point at.
    pub chapter_ref: String,
    #[serde(default)]
    pub descriptions: Vec<String>,
}

#[derive(specta::Type, Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Timeline {
    pub events: Vec<TimelineEvent>,
}

/// The sample a timeline is extracted from.
pub fn material(conn: &Connection, book_id: &str) -> AppResult<String> {
    let title: String = conn
        .query_row("SELECT title FROM books WHERE id = ?1", params![book_id], |row| row.get(0))
        .optional()?
        .ok_or_else(|| AppError::NotFound(book_id.to_string()))?;
    let chapters = guide::chapter_titles(conn, book_id)?;
    let sampled = guide::openings(conn, book_id, &chapters, SAMPLED_CHAPTERS, SAMPLE_CHARS)?;

    let mut out = format!("书名：{title}\n");
    if sampled.is_empty() {
        // A comic archive, or a book whose text was never extracted. Saying so
        // is what stops the model from writing a timeline out of the title.
        out.push_str("\n这本书没有可读的章节正文。\n");
        return Ok(out);
    }

    out.push_str(&format!(
        "\n下面是这本书的 {} 个章节开头（全书共 {} 章，每个开头最多 {SAMPLE_CHARS} 字）：\n",
        sampled.len(),
        chapters.len()
    ));
    for chapter in sampled {
        out.push_str(&format!(
            "\n【第 {} 章 {}】\n{}\n",
            chapter.idx + 1,
            chapter.title,
            chapter.text
        ));
    }
    Ok(out)
}

/// Pulls the first JSON object out of a reply.
///
/// Small models wrap the answer in a fenced block, or greet the reader first.
/// Both are recoverable: the object is still there, whole.
fn extract_object(text: &str) -> Option<&str> {
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    (end > start).then(|| &text[start..=end])
}

/// Parses and cleans a reply. Never stores what it would not render.
pub fn parse(text: &str) -> AppResult<Timeline> {
    let json = extract_object(text)
        .ok_or_else(|| AppError::Message("模型返回的不是 JSON，没有可用的时间线".into()))?;
    let raw: Timeline = serde_json::from_str(json)
        .map_err(|err| AppError::Message(format!("时间线的格式不对：{err}")))?;

    let events = raw.events.into_iter().filter_map(clean).take(MAX_EVENTS).collect();
    Ok(Timeline { events })
}

fn clean(mut event: TimelineEvent) -> Option<TimelineEvent> {
    event.event = event.event.trim().to_string();
    event.chapter_ref = event.chapter_ref.trim().to_string();
    if event.event.is_empty() || event.chapter_ref.is_empty() {
        return None;
    }
    event.descriptions = event
        .descriptions
        .into_iter()
        .map(|detail| detail.trim().chars().take(MAX_DETAIL_CHARS).collect::<String>())
        .filter(|detail| !detail.is_empty())
        .take(MAX_DETAILS)
        .collect();
    Some(event)
}

/// What is stored for one book, with the keys that say whether it still fits.
pub struct Stored {
    pub timeline: Timeline,
    pub chars: i64,
    pub model: String,
    pub version: i64,
}

/// The stored timeline, whatever state the book is in.
pub fn load(conn: &Connection, book_id: &str) -> AppResult<Option<Stored>> {
    let row: Option<(String, i64, String, i64)> = conn
        .query_row(
            "SELECT payload, chars, model, version FROM book_insights \
             WHERE book_id = ?1 AND kind = ?2",
            params![book_id, KIND],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let Some((payload, chars, model, version)) = row else {
        return Ok(None);
    };
    // A row that no longer parses is a failed write, not a timeline: treat it
    // as absent so the next open regenerates instead of showing an error.
    let Ok(timeline) = serde_json::from_str::<Timeline>(&payload) else {
        return Ok(None);
    };
    Ok(Some(Stored { timeline, chars, model, version }))
}

pub fn store(
    conn: &Connection,
    book_id: &str,
    timeline: &Timeline,
    chars: i64,
    model: &str,
) -> AppResult<()> {
    let payload = serde_json::to_string(timeline)
        .map_err(|err| AppError::Message(format!("时间线存不下来：{err}")))?;
    conn.execute(
        "INSERT INTO book_insights (book_id, kind, payload, chars, model, version, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
         ON CONFLICT (book_id, kind) DO UPDATE SET \
           payload = excluded.payload, chars = excluded.chars, \
           model = excluded.model, version = excluded.version, \
           created_at = excluded.created_at",
        params![book_id, KIND, payload, chars, model, RECIPE, now()],
    )?;
    Ok(())
}

/// The row this module owns in `book_insights`.
const KIND: &str = "timeline";

/// The recipe that produced a stored timeline.
///
/// 1 is the original sampler (12 × 500, no matter filtering). 2 skips
/// copyright pages, character lists and acknowledgements. 3 widens each
/// opening to [`SAMPLE_CHARS`]. Bump this whenever the sample or the prompt
/// changes: `chars` and `model` cannot see a better instruction, and a reader
/// who already paid for a timeline should be told a rebuild would say
/// something different rather than be left with the old events.
pub const RECIPE: i64 = 3;

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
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
             added_at, updated_at) VALUES ('b', '血疫', '血疫', 'epub', 'h', 'p', 1, 1, 1)",
            [],
        )
        .expect("book");
        for (idx, (title, content)) in [
            ("森林魔影", "一九八零年元旦，夏尔·莫内独居在糖厂。"),
            ("确诊病例", "医生拿到了血液样本。"),
        ]
        .iter()
        .enumerate()
        {
            conn.execute(
                "INSERT INTO chapters (book_id, idx, title, content, chars) VALUES ('b', ?1, ?2, ?3, ?4)",
                params![idx as i64, title, content, content.chars().count() as i64],
            )
            .expect("chapter");
        }
        conn
    }

    const ANSWER: &str = r#"```json
{"events":[
  {"event":"莫内独居糖厂","chapterRef":"第 1 章 森林魔影","descriptions":["他感到身体不适"]},
  {"event":"样本送检","chapterRef":"第 2 章 确诊病例","descriptions":[]}
]}
```"#;

    #[test]
    fn the_material_names_every_sampled_chapter() {
        let conn = seeded();
        let text = material(&conn, "b").expect("material");
        assert!(text.contains("书名：血疫"), "{text}");
        assert!(text.contains("【第 1 章 森林魔影】"), "{text}");
        assert!(text.contains("【第 2 章 确诊病例】"), "{text}");
        assert!(text.contains("全书共 2 章"), "{text}");
        // The prompt states the coverage, so the constant is what the model is
        // told; a silent change here would be a lie in the instructions.
        assert!(text.contains(&format!("每个开头最多 {SAMPLE_CHARS} 字")), "{text}");
    }

    #[test]
    fn the_material_never_includes_a_copyright_page() {
        // The sampler skips structure, so the prompt cannot offer the model a
        // 「第 3 章 版权信息」 to anchor an event to.
        let conn = seeded();
        conn.execute(
            "INSERT INTO chapters (book_id, idx, title, content, chars) \
             VALUES ('b', 2, '版权信息', '本书描述的事件介于 1967 年到 1993 年间。', 24)",
            [],
        )
        .expect("chapter");

        let text = material(&conn, "b").expect("material");
        assert!(!text.contains("版权信息"), "{text}");
        assert!(text.contains("森林魔影"), "{text}");
    }

    #[test]
    fn a_reply_wrapped_in_a_fence_still_parses() {
        let timeline = parse(ANSWER).expect("parse");
        assert_eq!(timeline.events.len(), 2);
        assert_eq!(timeline.events[0].chapter_ref, "第 1 章 森林魔影");
        assert_eq!(timeline.events[0].descriptions, vec!["他感到身体不适"]);
    }

    #[test]
    fn prose_around_the_object_is_ignored() {
        let text = format!("好的，这是时间线：\n{ANSWER}\n希望有帮助。");
        assert_eq!(parse(&text).expect("parse").events.len(), 2);
    }

    #[test]
    fn an_event_without_a_chapter_is_dropped() {
        // The chapter is the only axis there is; a row without one cannot be
        // placed, so it is not rendered at all.
        let text = r#"{"events":[{"event":"某件事","chapterRef":"  "},{"event":"","chapterRef":"第 1 章"}]}"#;
        assert_eq!(parse(text).expect("parse").events.len(), 0);
    }

    #[test]
    fn details_are_capped_in_count_and_length() {
        let long = "细".repeat(400);
        let text = format!(
            r#"{{"events":[{{"event":"甲","chapterRef":"第 1 章","descriptions":["{long}","b","c","d","e","f"]}}]}}"#
        );
        let event = parse(&text).expect("parse").events.remove(0);
        assert_eq!(event.descriptions.len(), MAX_DETAILS);
        assert_eq!(event.descriptions[0].chars().count(), MAX_DETAIL_CHARS);
    }

    #[test]
    fn a_reply_that_is_not_json_says_so() {
        let error = parse("我无法完成这个任务。").expect_err("must fail");
        assert!(error.to_string().contains("不是 JSON"), "{error}");
    }

    #[test]
    fn a_stored_timeline_round_trips_and_keeps_its_keys() {
        let conn = seeded();
        let chars = crate::library::chapters::total_chars(&conn, "b").expect("chars");
        assert!(chars > 0);
        assert!(load(&conn, "b").expect("load").is_none());

        let timeline = parse(ANSWER).expect("parse");
        store(&conn, "b", &timeline, chars, "m1").expect("store");

        let stored = load(&conn, "b").expect("load").expect("row");
        assert_eq!(stored.timeline, timeline);
        assert_eq!(stored.chars, chars);
        assert_eq!(stored.model, "m1");
        assert_eq!(stored.version, RECIPE);
    }

    #[test]
    fn an_older_recipe_reads_as_stale() {
        // The sampler changed after this row was written. Nothing about the
        // text or the model moved, so only the recipe can say so.
        let conn = seeded();
        let timeline = parse(ANSWER).expect("parse");
        store(&conn, "b", &timeline, 10, "m").expect("store");
        conn.execute("UPDATE book_insights SET version = 1 WHERE book_id = 'b'", []).expect("age");

        let stored = load(&conn, "b").expect("load").expect("row");
        assert_eq!(stored.version, 1);
        assert_ne!(stored.version, RECIPE, "旧配方必须能被识别出来");
    }

    #[test]
    fn a_corrupt_payload_reads_as_absent() {
        let conn = seeded();
        conn.execute(
            "INSERT INTO book_insights (book_id, kind, payload, chars, model, created_at) \
             VALUES ('b', 'timeline', '{not json', 1, 'm', 1)",
            [],
        )
        .expect("row");
        assert!(load(&conn, "b").expect("load").is_none());
    }
}
