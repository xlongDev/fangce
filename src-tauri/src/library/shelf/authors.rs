//! 占位作者：导入时把「Unknown」「未知」「张三 等」这类字符串落成了作者行。
//!
//! 它们看着有作者，实际什么也没说，所以「缺作者」筛选按空作者判的时候会
//! 漏掉它们——清洗把它们还原成「没有作者」，筛选与 AI 整理才看得见。
//!
//! 只清确定是占位的东西：`Unknown`（不分大小写）、`未知`、`未知作者`、`绘`，
//! 以及**多作者列表里**的 `等`。`佚名` / `匿名` 不清——古籍的「佚名」是有效
//! 著录；单独一个 `等` 也不清，那是作者名本身。每条改动都记 before-image，
//! 可撤销。

use rusqlite::{Connection, Transaction};
use serde::{Deserialize, Serialize};

use crate::error::AppResult;
use crate::library::{ops, repository};

/// 作者表里确定是占位词的写法（去空白后不区分大小写比较）。
const PLACEHOLDER_NAMES: &[&str] = &["unknown", "未知", "未知作者", "绘"];

/// 「等」只在多作者列表里删：`张三、等` 里的它是「等人」的残留，
/// 单独一个 `等` 是作者名。
const ETC: &str = "等";

pub fn is_placeholder(name: &str) -> bool {
    let trimmed = name.trim();
    PLACEHOLDER_NAMES.iter().any(|word| word.eq_ignore_ascii_case(trimmed))
}

/// The author list with the placeholders taken out; `None` when nothing changes.
pub fn cleaned(authors: &[String]) -> Option<Vec<String>> {
    let drop_etc = authors.len() > 1;
    let kept: Vec<String> = authors
        .iter()
        .filter(|name| {
            let trimmed = name.trim();
            !(is_placeholder(trimmed) || (drop_etc && trimmed == ETC))
        })
        .cloned()
        .collect();
    (kept.len() != authors.len()).then_some(kept)
}

/// One book the cleaner would touch, with both sides so the reader can see it.
#[derive(specta::Type, Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaceholderFix {
    pub book_id: String,
    pub title: String,
    pub before: Vec<String>,
    pub after: Vec<String>,
}

/// Every live book whose author list carries a placeholder. Read-only.
pub fn scan(conn: &Connection) -> AppResult<Vec<PlaceholderFix>> {
    // Candidates first (an indexed lookup on the author names), then the full
    // list per book — only a handful of books ever match.
    let mut stmt = conn.prepare(
        "SELECT DISTINCT b.id FROM books_live b \
           JOIN book_authors ba ON ba.book_id = b.id \
           JOIN authors a ON a.id = ba.author_id \
          WHERE lower(a.name) IN ('unknown', '未知', '未知作者', '绘', '等') \
          ORDER BY b.sort_title COLLATE NOCASE, b.id",
    )?;
    let ids: Vec<String> =
        stmt.query_map([], |row| row.get(0))?.collect::<rusqlite::Result<Vec<_>>>()?;

    let mut fixes = Vec::new();
    for id in ids {
        let Some(book) = repository::get(conn, &id)? else { continue };
        let Some(after) = cleaned(&book.authors) else { continue };
        fixes.push(PlaceholderFix {
            book_id: book.id.clone(),
            title: book.title.clone(),
            before: book.authors.clone(),
            after,
        });
    }
    Ok(fixes)
}

/// Writes every fix in one transaction, with one undoable log entry.
pub fn clean(tx: &Transaction<'_>) -> AppResult<Vec<PlaceholderFix>> {
    let fixes = scan(tx)?;
    if fixes.is_empty() {
        return Ok(fixes);
    }
    let mut befores = Vec::with_capacity(fixes.len());
    for fix in &fixes {
        let Some(book) = repository::get(tx, &fix.book_id)? else { continue };
        let before = ops::snapshot(tx, &book)?;
        let patch = repository::BookMetadataPatch {
            authors: fix.after.clone(),
            ..repository::BookMetadataPatch::carry(&book)
        };
        repository::update_metadata(tx, &fix.book_id, &patch)?;
        befores.push(before);
    }
    let summary = format!("清理占位作者：{} 本", befores.len());
    ops::record_before(tx, ops::Source::Ui, "clean_placeholder_authors", &befores, &summary)?;
    Ok(fixes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::migrations;
    use rusqlite::params;

    fn seeded() -> Connection {
        let mut conn = Connection::open_in_memory().expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;").expect("pragma");
        migrations::migrate(&mut conn).expect("migrate");
        conn
    }

    fn book(conn: &Connection, id: &str, title: &str, authors: &[&str]) {
        conn.execute(
            "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, file_size, \
             added_at, updated_at) VALUES (?1, ?2, ?2, 'epub', ?3, 'p', 1, 1, 1)",
            params![id, title, format!("h-{id}")],
        )
        .expect("book");
        for (position, name) in authors.iter().enumerate() {
            let author_id = format!("a-{name}");
            conn.execute(
                "INSERT OR IGNORE INTO authors (id, name, sort_name) VALUES (?1, ?2, ?2)",
                params![author_id, name],
            )
            .expect("author");
            conn.execute(
                "INSERT INTO book_authors (book_id, author_id, position) VALUES (?1, ?2, ?3)",
                params![id, author_id, position as i64],
            )
            .expect("link");
        }
    }

    #[test]
    fn placeholder_words_are_dropped_case_insensitively() {
        let authors = ["Unknown", "未知", "未知作者", "绘"].map(String::from);
        assert_eq!(cleaned(&authors), Some(Vec::new()));
        assert_eq!(cleaned(&["unknown".to_string()]), Some(Vec::new()));
    }

    #[test]
    fn etc_goes_only_when_another_author_is_present() {
        let together = ["约瑟夫·熊彼特".to_string(), "等".to_string(), "凯恩斯".to_string()];
        assert_eq!(
            cleaned(&together),
            Some(vec!["约瑟夫·熊彼特".to_string(), "凯恩斯".to_string()])
        );
        let alone = ["等".to_string()];
        assert_eq!(cleaned(&alone), None, "单独一个「等」是作者名，不动");
        let clean = ["张三".to_string(), "李四".to_string()];
        assert_eq!(cleaned(&clean), None);
    }

    #[test]
    fn an_author_named_etc_in_a_title_is_never_touched() {
        // Only the author list is inspected — a title containing 等 is not a
        // candidate at all.
        let conn = seeded();
        book(&conn, "b1", "等待戈多", &["贝克特"]);
        assert!(scan(&conn).expect("scan").is_empty());
    }

    #[test]
    fn scan_reports_both_sides_and_clean_writes_with_a_log_line() {
        let conn = seeded();
        book(&conn, "b1", "为父则刚", &["杨雨坤", "等"]);
        book(&conn, "b2", "无名书", &["Unknown"]);
        book(&conn, "b3", "正常书", &["张三"]);

        let fixes = scan(&conn).expect("scan");
        assert_eq!(fixes.len(), 2);
        assert_eq!(fixes[0].book_id, "b1");
        assert_eq!(fixes[0].before, ["杨雨坤", "等"]);
        assert_eq!(fixes[0].after, ["杨雨坤"]);

        let tx = conn.unchecked_transaction().expect("tx");
        let cleaned_books = clean(&tx).expect("clean");
        tx.commit().expect("commit");
        assert_eq!(cleaned_books.len(), 2);

        let after = repository::get(&conn, "b1").expect("read").expect("book");
        assert_eq!(after.authors, ["杨雨坤"]);
        let now_empty = repository::get(&conn, "b2").expect("read").expect("book");
        assert!(now_empty.authors.is_empty(), "Unknown 清完就是没有作者");
        assert!(scan(&conn).expect("scan").is_empty());

        let logged: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM operations WHERE action = 'clean_placeholder_authors'",
                [],
                |row| row.get(0),
            )
            .expect("count");
        assert_eq!(logged, 2, "每本一行，带 before-image 可撤销");
    }
}
