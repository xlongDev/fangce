//! The cached three-sentence 续读简报 of one book.
//!
//! One `settings` row per book, holding JSON `{model, upto, text}`. Keeping
//! the model and position *inside* the value rather than splitting them into
//! key prefixes means one key to look up, while still invalidating on both:
//! a brief written by another chat model must not be replayed as if this one
//! had said it, and a brief from an earlier chapter must not be shown as the
//! reader's current position.
//!
//! Nothing here runs while the model is streaming. `store` is only reached
//! after a complete streamed answer, never from a cancelled one.

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::error::AppResult;

const PREFIX: &str = "brief:";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CachedBrief {
    model: String,
    upto: usize,
    text: String,
}

fn key(book_id: &str) -> String {
    format!("{PREFIX}{book_id}")
}

/// The cached brief, but only when it was written by `model` and covers at
/// least `upto`. Everything else reads as a miss and is regenerated.
pub fn cached(
    conn: &Connection,
    book_id: &str,
    model: &str,
    upto: usize,
) -> AppResult<Option<String>> {
    let stored: Option<String> = conn
        .query_row("SELECT value FROM settings WHERE key = ?1", params![key(book_id)], |row| {
            row.get(0)
        })
        .optional()?;
    let Some(raw) = stored else { return Ok(None) };
    // A malformed or blank row is a failed write, not a brief.
    let Ok(cached) = serde_json::from_str::<CachedBrief>(&raw) else { return Ok(None) };
    if cached.model != model || cached.upto < upto || cached.text.trim().is_empty() {
        return Ok(None);
    }
    Ok(Some(cached.text))
}

/// Replaces the stored brief for one book.
pub fn store(
    conn: &Connection,
    book_id: &str,
    model: &str,
    upto: usize,
    text: &str,
) -> AppResult<()> {
    let value = serde_json::to_string(&CachedBrief {
        model: model.to_string(),
        upto,
        text: text.to_string(),
    })?;
    conn.execute(
        "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, \
                                         updated_at = excluded.updated_at",
        params![key(book_id), value, crate::library::now_seconds()],
    )?;
    Ok(())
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
    fn a_brief_round_trips_and_overwrites() {
        let connection = conn();
        assert!(cached(&connection, "b1", "m", 3).unwrap().is_none());
        store(&connection, "b1", "m", 3, "三句话").unwrap();
        assert_eq!(cached(&connection, "b1", "m", 3).unwrap().as_deref(), Some("三句话"));
        store(&connection, "b1", "m", 3, "新的三句话").unwrap();
        assert_eq!(cached(&connection, "b1", "m", 3).unwrap().as_deref(), Some("新的三句话"));
    }

    #[test]
    fn a_different_model_or_a_later_chapter_reads_as_a_miss() {
        let connection = conn();
        store(&connection, "b1", "m1", 3, "旧模型的简报").unwrap();
        assert!(cached(&connection, "b1", "m2", 3).unwrap().is_none());
        assert_eq!(cached(&connection, "b1", "m1", 2).unwrap().as_deref(), Some("旧模型的简报"));
        assert!(cached(&connection, "b1", "m1", 4).unwrap().is_none());
    }

    #[test]
    fn one_book_never_shares_a_brief_with_another() {
        let connection = conn();
        store(&connection, "b1", "m", 3, "甲书").unwrap();
        assert!(cached(&connection, "b2", "m", 3).unwrap().is_none());
    }
}
