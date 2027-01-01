//! Pinyin matching for shelf search.
//!
//! The shelf searches by substring over title and author names. Chinese
//! readers also expect to find a book by what they would say out loud — pinyin
//! initials (`jsmx`) or full pinyin (`jinse`) — the way the label index already
//! does on the renderer side (`src/features/library/pinyin.ts`). SQLite has no
//! notion of pinyin, so this registers two deterministic scalar functions that
//! the shelf query calls; `repository::{list, count, facets}` register them on
//! the connection they are handed, which keeps raw test connections working.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use pinyin::ToPinyin;
use rusqlite::Connection;
use rusqlite::functions::{Context, FunctionFlags};
use rusqlite::types::Value;

use crate::error::AppResult;

/// Both forms of one string, built together: a query asks for initials and full
/// pinyin of the same title back to back.
struct Forms {
    initials: String,
    full: String,
}

/// Memoised per string. Only book titles and author names ever reach the SQL
/// functions, so the map is bounded by the library's own text.
/// shortcut: unbounded cache; cap it if a caller ever passes free-form text.
fn forms(text: &str) -> Arc<Forms> {
    static CACHE: OnceLock<Mutex<HashMap<String, Arc<Forms>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(hit) = cache.lock().ok().and_then(|map| map.get(text).cloned()) {
        return hit;
    }
    let built = Arc::new(build(text));
    if let Ok(mut map) = cache.lock() {
        map.insert(text.to_string(), Arc::clone(&built));
    }
    built
}

/// Mirrors `initialsOf` / `fullPinyinOf` in `pinyin.ts`: Han characters become
/// their pinyin, ASCII letters and digits pass through lowercased, everything
/// else is dropped so spaces and punctuation do not have to be typed.
///
/// shortcut: character-level default readings only — a polyphone (长 as zhang
/// here, chang in the renderer's table) can read differently from tiny-pinyin;
/// move to phrase-aware pinyin if readers report missing titles by pinyin.
fn build(text: &str) -> Forms {
    let mut initials = String::new();
    let mut full = String::new();
    for ch in text.chars() {
        if let Some(pinyin) = ch.to_pinyin() {
            let plain = pinyin.plain();
            if let Some(first) = plain.chars().next() {
                initials.push(first);
            }
            full.push_str(plain);
        } else if ch.is_ascii_alphanumeric() {
            let lower = ch.to_ascii_lowercase();
            initials.push(lower);
            full.push(lower);
        }
    }
    Forms { initials, full }
}

/// Registers `pinyin_initials(text)` and `pinyin_full(text)` on `conn`.
pub fn register(conn: &Connection) -> AppResult<()> {
    let flags = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC;
    conn.create_scalar_function("pinyin_initials", 1, flags, |ctx: &mut Context<'_>| {
        let Some(text) = ctx.get::<Option<String>>(0)? else {
            return Ok(Value::Null);
        };
        Ok(Value::Text(forms(&text).initials.clone()))
    })?;
    conn.create_scalar_function("pinyin_full", 1, flags, |ctx: &mut Context<'_>| {
        let Some(text) = ctx.get::<Option<String>>(0)? else {
            return Ok(Value::Null);
        };
        Ok(Value::Text(forms(&text).full.clone()))
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initials_and_full_pinyin_follow_the_renderer_rules() {
        let book = forms("金色梦乡");
        assert_eq!(book.initials, "jsmx");
        assert_eq!(book.full, "jinsemengxiang");

        // Non-Han passes through, punctuation and spaces do not.
        let mixed = forms("iOS 开发：指南");
        assert_eq!(mixed.initials, "ioskfzn");
        assert_eq!(mixed.full, "ioskaifazhinan");
    }

    #[test]
    fn sql_functions_return_null_for_null() {
        let conn = Connection::open_in_memory().expect("open");
        register(&conn).expect("register");
        let (initials, full): (Option<String>, Option<String>) = conn
            .query_row("SELECT pinyin_initials(NULL), pinyin_full(NULL)", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .expect("query");
        assert_eq!(initials, None);
        assert_eq!(full, None);
    }
}
