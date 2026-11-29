//! The cached one-paragraph 人物小传 of one entity in one book.
//!
//! The graph tables are rebuilt from scratch on every extraction, so nothing
//! derived from them can live there. One `settings` row per (book, name,
//! model) holds `{upto, text}`: the model is in the key so a different chat
//! model can never replay another model's prose, and `upto` is in the value
//! so a bio written at a later chapter is not replayed after the reader turns
//! back. Both halves are deliberate — a spoiler-safe panel must not be the
//! place a stale answer leaks the future.
//!
//! `store` is only reached after a complete streamed answer.

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::error::AppResult;
use crate::library::graph;

const PREFIX: &str = "bio:";

/// A bio stays short: the panel beside a relation list is ~320px wide, and a
/// longer answer is a wall of text the reader never asked for.
pub const BIO_PROMPT: &str = "你是电子书的人物资料整理员。只根据给出的人物关系与证据句，为指定人物写一段小传。\n要求：一段话，120–180 字；按章节先后组织，提到关键关系人；只写材料中明确出现的事实，材料不足时直说「材料中还看不出」，不要补常识、不要推测；不写章节编号，不加标题或列表，不评价人物。";

const EVIDENCE_CHARS: usize = 240;
const MATERIAL_CHARS: usize = 8_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CachedBio {
    upto: Option<usize>,
    text: String,
}

fn key(book_id: &str, name: &str, model: &str) -> String {
    format!("{PREFIX}{book_id}:{name}:{model}")
}

/// The cached bio, only when it was written by `model` for exactly this
/// position. An earlier chapter's answer is a miss on purpose: replaying it at
/// a different position would either leak later facts or silently drop new
/// ones.
pub fn cached(
    conn: &Connection,
    book_id: &str,
    name: &str,
    model: &str,
    upto: Option<usize>,
) -> AppResult<Option<String>> {
    let stored: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![key(book_id, name, model)],
            |row| row.get(0),
        )
        .optional()?;
    let Some(raw) = stored else { return Ok(None) };
    let Ok(cached) = serde_json::from_str::<CachedBio>(&raw) else { return Ok(None) };
    if cached.upto != upto || cached.text.trim().is_empty() {
        return Ok(None);
    }
    Ok(Some(cached.text))
}

/// Replaces one entity's bio. Called only with a full, uncancelled answer.
pub fn store(
    conn: &Connection,
    book_id: &str,
    name: &str,
    model: &str,
    upto: Option<usize>,
    text: &str,
) -> AppResult<()> {
    let value = serde_json::to_string(&CachedBio { upto, text: text.to_string() })?;
    conn.execute(
        "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, \
                                         updated_at = excluded.updated_at",
        params![key(book_id, name, model), value, crate::library::now_seconds()],
    )?;
    Ok(())
}

/// The relations and evidence sentences the bio is allowed to use. Empty when
/// the graph has nothing for this name, so the command can refuse the call
/// instead of paying for a model answer assembled from nothing.
pub fn material(
    conn: &Connection,
    book_id: &str,
    name: &str,
    upto: Option<usize>,
) -> AppResult<String> {
    let view = graph::query(conn, book_id, Some(name), upto)?;
    let mut out = String::new();
    let mut used = 0;
    for relation in view.relations {
        if out.len() >= MATERIAL_CHARS {
            break;
        }
        let evidence: String = relation.evidence.chars().take(EVIDENCE_CHARS).collect();
        out.push_str(&format!(
            "第 {} 章：{} {} {}。证据：{}\n",
            relation.chapter_idx + 1,
            relation.subject,
            relation.relation,
            relation.object,
            evidence
        ));
        used += 1;
    }
    if used > 0 && out.len() >= MATERIAL_CHARS {
        out.push_str(&format!("（材料较多，按阅读顺序取了前 {used} 条。）\n"));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::migrations;

    fn conn() -> rusqlite::Connection {
        let mut connection = rusqlite::Connection::open_in_memory().expect("open");
        migrations::migrate(&mut connection).expect("migrate");
        connection
    }

    #[test]
    fn a_bio_round_trips_and_overwrites() {
        let connection = conn();
        assert!(cached(&connection, "b1", "林昭", "m", Some(3)).unwrap().is_none());
        store(&connection, "b1", "林昭", "m", Some(3), "林昭拜师玄清。").unwrap();
        assert_eq!(
            cached(&connection, "b1", "林昭", "m", Some(3)).unwrap().as_deref(),
            Some("林昭拜师玄清。")
        );
        store(&connection, "b1", "林昭", "m", Some(3), "林昭离开宗门。").unwrap();
        assert_eq!(
            cached(&connection, "b1", "林昭", "m", Some(3)).unwrap().as_deref(),
            Some("林昭离开宗门。")
        );
    }

    #[test]
    fn a_different_model_name_book_or_position_reads_as_a_miss() {
        let connection = conn();
        store(&connection, "b1", "林昭", "m1", Some(3), "旧答案").unwrap();
        assert!(cached(&connection, "b1", "林昭", "m2", Some(3)).unwrap().is_none());
        assert!(cached(&connection, "b1", "青云山", "m1", Some(3)).unwrap().is_none());
        assert!(cached(&connection, "b2", "林昭", "m1", Some(3)).unwrap().is_none());
        // Unlike the brief, an *earlier* position is a miss too: the bio must
        // not carry facts the reader has not reached back into the past.
        assert!(cached(&connection, "b1", "林昭", "m1", Some(2)).unwrap().is_none());
        assert!(cached(&connection, "b1", "林昭", "m1", None).unwrap().is_none());
    }
}
