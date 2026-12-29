//! Per-chapter 3-gram Bloom filters that prefilter full-library search.
//!
//! `chapters.content` is zstd-compressed, so a library-wide search used to
//! decode all ~5 GB of text just to find the handful of chapters holding a
//! word. Each chapter now carries a compact Bloom filter over its lowercased
//! 3-grams (`chapters.ngram`), sized by the chapter's character count:
//!
//! - 256..32768 bits, `next_pow2(chars * 3)`, 2 FNV-1a hash probes.
//! - ~1 KB per chapter on average (~420 MB for 415k chapters), false positive
//!   rate ~2% median / ~6% p90 on real queries.
//!
//! Bloom filters have no false negatives: every 3-gram of a matching needle is
//! in the filter, so a chapter can only be skipped when it cannot contain the
//! needle. The query probes at most 4 evenly spaced 3-grams; needles shorter
//! than 3 characters and rows without an index fall through to an exact scan.

use rusqlite::Connection;

use crate::error::AppResult;

const MIN_BITS_LOG2: u8 = 8; // 256 bits
const MAX_BITS_LOG2: u8 = 15; // 32768 bits
const GRAM_CHARS: usize = 3;
const PROBES: u64 = 2;
const MAX_QUERY_GRAMS: usize = 4;
/// Chapters converted per transaction during background backfill.
const BATCH_ROWS: usize = 256;
const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_SEED2: u64 = 0x9e37_79b9_7f4a_7c15;

fn bits_log2_for(chars: usize) -> u8 {
    let target = (chars * 3).clamp(1 << MIN_BITS_LOG2, 1 << MAX_BITS_LOG2);
    let mut log2 = MIN_BITS_LOG2;
    while log2 < MAX_BITS_LOG2 && (1usize << (log2 + 1)) <= target {
        log2 += 1;
    }
    log2
}

fn fnv1a(bytes: &[u8], seed: u64) -> u64 {
    let mut hash = seed;
    for &byte in bytes {
        hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
    }
    hash
}

/// Encodes `chars` into a stack buffer and returns its UTF-8 byte slice.
fn encode_gram<'a>(chars: &[char], buf: &'a mut [u8; 12]) -> &'a [u8] {
    let mut len = 0;
    for c in chars {
        len += c.encode_utf8(&mut buf[len..]).len();
    }
    &buf[..len]
}

/// Builds the stored index: `[bits_log2: u8][bitmap...]`.
pub fn build(text: &str) -> Vec<u8> {
    let log2 = bits_log2_for(text.chars().count());
    let bits = 1usize << log2;
    let mut index = vec![0u8; 1 + bits / 8];
    index[0] = log2;
    let lower = text.to_lowercase();
    let chars: Vec<char> = lower.chars().collect();
    let mut buf = [0u8; 12];
    for window in chars.windows(GRAM_CHARS) {
        let bytes = encode_gram(window, &mut buf);
        let h1 = fnv1a(bytes, FNV_OFFSET);
        let h2 = fnv1a(bytes, FNV_SEED2) | 1;
        for k in 0..PROBES {
            let pos = (h1.wrapping_add(k.wrapping_mul(h2)) as usize) & (bits - 1);
            index[1 + (pos >> 3)] |= 1 << (pos & 7);
        }
    }
    index
}

/// Whether a chapter with this index can contain `needle_lower`.
///
/// `false` is definitive (the chapter can be skipped); `true` means decode and
/// check the text. Missing or malformed indexes conservatively return `true`.
pub fn may_contain(index: &[u8], needle_lower: &str) -> bool {
    let Some(&log2) = index.first() else { return true };
    if !(MIN_BITS_LOG2..=MAX_BITS_LOG2).contains(&log2) {
        return true;
    }
    let bits = 1usize << log2;
    if index.len() < 1 + bits / 8 {
        return true;
    }
    let bitmap = &index[1..1 + bits / 8];
    let chars: Vec<char> = needle_lower.chars().collect();
    if chars.len() < GRAM_CHARS {
        return true;
    }
    let total = chars.len() - GRAM_CHARS + 1;
    let probes = total.min(MAX_QUERY_GRAMS);
    let mut buf = [0u8; 12];
    for p in 0..probes {
        let start = if probes == 1 { 0 } else { p * (total - 1) / (probes - 1) };
        let bytes = encode_gram(&chars[start..start + GRAM_CHARS], &mut buf);
        let h1 = fnv1a(bytes, FNV_OFFSET);
        let h2 = fnv1a(bytes, FNV_SEED2) | 1;
        for k in 0..PROBES {
            let pos = (h1.wrapping_add(k.wrapping_mul(h2)) as usize) & (bits - 1);
            if bitmap[pos >> 3] & (1 << (pos & 7)) == 0 {
                return false;
            }
        }
    }
    true
}

/// Fills in `ngram` for every chapter that still lacks one.
///
/// Bounded batches keep the writer lock brief on a 415k-row backfill; safe to
/// interrupt and resume. Returns the number of rows indexed.
pub fn compact_ngrams(conn: &Connection) -> AppResult<usize> {
    let mut total = 0;
    loop {
        let batch: Vec<(i64, String)> = {
            let mut stmt =
                conn.prepare("SELECT rowid, content FROM chapters WHERE ngram IS NULL LIMIT ?1")?;
            let rows = stmt.query_map([BATCH_ROWS as i64], |row| {
                let text = crate::db::text::text_of(row, 1).map_err(|err| {
                    rusqlite::Error::FromSqlConversionFailure(
                        1,
                        rusqlite::types::Type::Blob,
                        Box::new(err),
                    )
                })?;
                Ok((row.get::<_, i64>(0)?, text))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        if batch.is_empty() {
            break;
        }
        let count = batch.len();
        // BEGIN/COMMIT via execute_batch so this works through the shared
        // `&Connection` handed out by `Library::with`.
        conn.execute_batch("BEGIN")?;
        let written = (|| -> AppResult<()> {
            for (rowid, text) in batch {
                let index = build(&text);
                conn.execute(
                    "UPDATE chapters SET ngram = ?1 WHERE rowid = ?2",
                    rusqlite::params![index, rowid],
                )?;
            }
            Ok(())
        })();
        match written {
            Ok(()) => conn.execute_batch("COMMIT")?,
            Err(err) => {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(err);
            }
        }
        total += count;
    }
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bloom_never_rejects_a_true_substring() {
        let text = "第一章 春江潮水连海平，海上明月共潮生。The Quick Brown Fox.".repeat(80);
        let index = build(&text);
        for needle in ["春江潮水", "海上明月", "the quick brown", "fox", "潮水连海平，海上明月"]
        {
            assert!(may_contain(&index, &needle.to_lowercase()), "missed {needle}");
        }
        for absent in ["不存在的词", "quick brown dog", "zzzzzz"] {
            assert!(!may_contain(&index, &absent.to_lowercase()), "false positive on {absent}");
        }
        // Needles shorter than a 3-gram fall through to exact matching.
        assert!(may_contain(&index, "的"));
        assert!(may_contain(&[], "人工智能"));
    }

    #[test]
    fn backfill_indexes_plain_and_compressed_rows() {
        let conn = Connection::open_in_memory().expect("open");
        conn.execute_batch(
            "CREATE TABLE chapters (rowid INTEGER PRIMARY KEY, content TEXT, ngram BLOB);
             INSERT INTO chapters (content) VALUES ('春江潮水连海平');",
        )
        .expect("seed plain");
        let compressed = crate::db::text::encode("海上明月共潮生").expect("encode");
        conn.execute("INSERT INTO chapters (content) VALUES (?1)", [compressed])
            .expect("seed compressed");
        let count = compact_ngrams(&conn).expect("backfill");
        assert_eq!(count, 2);
        let empty: Vec<String> = conn
            .prepare("SELECT content FROM chapters WHERE ngram IS NULL")
            .expect("prepare")
            .query_map([], |r| r.get(0))
            .expect("query")
            .map(|r| r.expect("row"))
            .collect();
        assert!(empty.is_empty());
    }
}
