//! The cached structured notes of one book.
//!
//! Deliberately separate from `notes-recap:<book>`: the one-paragraph review
//! and this sectioned, quote-carrying version are different answers to
//! different questions, and a reader can keep both. The model is in the key
//! so switching chat models hides prose written by the old one.
//!
//! The command writes a complete answer straight to this cache — there is no
//! 保存 step here, because the export switch is the reader's explicit act of
//! taking it out of the app.

use rusqlite::{Connection, OptionalExtension, params};

use crate::error::AppResult;

const PREFIX: &str = "notes-structured:";

/// Markdown sections, each carrying the highlighted passage it rests on. The
/// reader's own notes arrive pre-formatted by `notes_recap::material`, so the
/// quote/note distinction survives into the answer.
pub const STRUCTURED_PROMPT: &str = "你是读书笔记整理员。把读者标注的划线与笔记整理成结构化笔记。\n要求：分 3–5 个小节，每节用「## 节标题」开头，不要写一级标题；每节先写 2–4 句归纳，再用「> 」逐行引用至少一条支撑该节的划线原文（可以截断，但不要改写）；只使用材料里的内容，不要补书中未标注的信息；不要输出材料之外的章节编号或页码。";

fn key(book_id: &str, model: &str) -> String {
    format!("{PREFIX}{book_id}:{model}")
}

/// The structured notes, or `None` when never generated or from another model.
pub fn cached(conn: &Connection, book_id: &str, model: &str) -> AppResult<Option<String>> {
    let stored: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![key(book_id, model)],
            |row| row.get(0),
        )
        .optional()?;
    Ok(stored.filter(|text| !text.trim().is_empty()))
}

/// Replaces one book's structured notes. Only a full, uncancelled answer gets
/// here; the export switch reads whatever was last completed.
pub fn store(conn: &Connection, book_id: &str, model: &str, text: &str) -> AppResult<()> {
    conn.execute(
        "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, \
                                         updated_at = excluded.updated_at",
        params![key(book_id, model), text, crate::library::now_seconds()],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::migrations;

    fn conn() -> Connection {
        let mut connection = Connection::open_in_memory().expect("open");
        migrations::migrate(&mut connection).expect("migrate");
        connection
    }

    #[test]
    fn a_new_book_has_no_structured_notes() {
        let connection = conn();
        assert_eq!(cached(&connection, "b1", "m").expect("read"), None);
    }

    #[test]
    fn structured_notes_round_trip_but_never_cross_a_model_or_book() {
        let connection = conn();
        store(&connection, "b1", "m1", "## 第一章\n\n> 原文").expect("store");
        assert_eq!(
            cached(&connection, "b1", "m1").expect("read").as_deref(),
            Some("## 第一章\n\n> 原文")
        );
        assert_eq!(cached(&connection, "b1", "m2").expect("read"), None);
        assert_eq!(cached(&connection, "b2", "m1").expect("read"), None);
        // The old one-paragraph review's key is never touched.
        let old: Option<String> = connection
            .query_row("SELECT value FROM settings WHERE key = 'notes-recap:b1'", [], |row| {
                row.get(0)
            })
            .optional()
            .expect("read old key");
        assert!(old.is_none());
    }

    #[test]
    fn a_blank_answer_reads_as_missing() {
        let connection = conn();
        store(&connection, "b1", "m", "  ").expect("store");
        assert_eq!(cached(&connection, "b1", "m").expect("read"), None);
    }
}
