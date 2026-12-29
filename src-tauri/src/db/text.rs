//! zstd-compressed chapter text in `chapters.content`.
//!
//! The reader, search, RAG, summaries and TTS all consume the extracted plain
//! text stored at import time. On a 4000-book library that text is ~5.2 GB of
//! UTF-8 — the single largest object in the data directory. Compressing it to
//! zstd frames cuts it to ~2.3 GB without dropping any capability.
//!
//! `content` keeps its name and TEXT column affinity: SQLite stores a BLOB in a
//! TEXT column verbatim. Production writes go through [`encode`] and reads
//! through [`text_of`], which also accepts legacy plain TEXT so a partially
//! migrated library (and every test fixture) stays readable. Migration is a
//! batched `UPDATE` over rows where `typeof(content) = 'text'`: resumable,
//! crash-safe, and holding the writer lock only briefly per batch.

use std::io::Read;

use rusqlite::{
    Connection, Row,
    functions::{Context, FunctionFlags},
    types::{Type, Value, ValueRef},
};

use crate::error::{AppError, AppResult};

const LEVEL: i32 = 3;
/// Ceiling on a single decompressed chapter. The largest observed chapter is
/// ~15 MB of UTF-8; this bounds a corrupt frame from exhausting memory.
const MAX_TEXT_BYTES: usize = 64 * 1024 * 1024;
/// Chapters converted per transaction during background migration.
const BATCH_ROWS: usize = 256;

pub fn encode(text: &str) -> AppResult<Vec<u8>> {
    zstd::stream::encode_all(text.as_bytes(), LEVEL)
        .map_err(|err| AppError::Message(format!("压缩章节失败：{err}")))
}

pub fn decode(bytes: &[u8]) -> AppResult<String> {
    let mut out = Vec::new();
    zstd::stream::read::Decoder::with_buffer(bytes)
        .map_err(|err| AppError::Message(format!("解压章节失败：{err}")))?
        .take((MAX_TEXT_BYTES + 1) as u64)
        .read_to_end(&mut out)
        .map_err(|err| AppError::Message(format!("解压章节失败：{err}")))?;
    if out.len() > MAX_TEXT_BYTES {
        return Err(AppError::Message("章节解压后超出大小上限".into()));
    }
    String::from_utf8(out).map_err(|err| AppError::Message(format!("章节不是有效 UTF-8：{err}")))
}

/// Reads a chapter body from a row, transparently handling zstd BLOBs and
/// legacy plain TEXT. Keeps callers free of SQL-function registration.
pub fn text_of(row: &Row<'_>, idx: usize) -> rusqlite::Result<String> {
    match row.get_ref(idx)? {
        ValueRef::Text(bytes) => Ok(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => decode(bytes).map_err(|err| {
            rusqlite::Error::FromSqlConversionFailure(
                idx,
                Type::Blob,
                Box::new(std::io::Error::other(err.to_string())),
            )
        }),
        other => Err(rusqlite::Error::InvalidColumnType(idx, "content".into(), other.data_type())),
    }
}

/// Registers `zstd_compress` on the migration connection only.
fn register(conn: &Connection) -> AppResult<()> {
    let flags = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC;
    conn.create_scalar_function("zstd_compress", 1, flags, |ctx: &mut Context<'_>| {
        match ctx.get_raw(0) {
            ValueRef::Null => Ok(Value::Null),
            ValueRef::Text(_) => {
                let text = ctx.get::<String>(0)?;
                Ok(Value::Blob(
                    encode(&text).map_err(|err| {
                        rusqlite::Error::UserFunctionError(err.to_string().into())
                    })?,
                ))
            }
            ValueRef::Blob(_) => Ok(ctx.get::<Vec<u8>>(0)?.into()),
            _ => Err(rusqlite::Error::UserFunctionError(
                "zstd_compress expects text or blob".to_string().into(),
            )),
        }
    })?;
    Ok(())
}

/// Converts every remaining plain-text chapter to a zstd frame.
///
/// Returns the number of rows compressed.
pub fn compact_chapters(conn: &Connection) -> AppResult<usize> {
    register(conn)?;
    let mut total = 0;
    loop {
        let changed = conn.execute(
            "UPDATE chapters SET content = zstd_compress(content) \
             WHERE rowid IN (SELECT rowid FROM chapters WHERE typeof(content) = 'text' LIMIT ?1)",
            [BATCH_ROWS as i64],
        )?;
        if changed == 0 {
            break;
        }
        total += changed;
    }
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_chinese_text() {
        let text = "第一章\n春江潮水连海平，海上明月共潮生。\n".repeat(200);
        let blob = encode(&text).expect("encode");
        assert!(blob.len() < text.len() / 2);
        assert_eq!(decode(&blob).expect("decode"), text);
    }

    #[test]
    fn sql_functions_handle_plain_and_compressed_rows() {
        let conn = Connection::open_in_memory().expect("open");
        register(&conn).expect("register");
        conn.execute_batch(
            "CREATE TABLE chapters (book_id TEXT, idx INTEGER, content TEXT);
             INSERT INTO chapters VALUES ('b', 0, '明文段落');
             INSERT INTO chapters VALUES ('b', 1, zstd_compress('压缩段落'));",
        )
        .expect("seed");
        let rows: Vec<String> = conn
            .prepare("SELECT content FROM chapters ORDER BY idx")
            .expect("prepare")
            .query_map([], |row| text_of(row, 0))
            .expect("query")
            .map(|r| r.expect("row"))
            .collect();
        assert_eq!(rows, ["明文段落", "压缩段落"]);

        let compressed = compact_chapters(&conn).expect("compact");
        assert_eq!(compressed, 1);
        let types: Vec<String> = conn
            .prepare("SELECT typeof(content) FROM chapters ORDER BY idx")
            .expect("prepare")
            .query_map([], |row| row.get(0))
            .expect("query")
            .map(|r| r.expect("row"))
            .collect();
        assert_eq!(types, ["blob", "blob"]);
    }
}
