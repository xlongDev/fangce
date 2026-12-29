//! The AI reading guide: the sample of a book handed to the model, and the
//! cache the finished guide lives in.
//!
//! A guide is written from a sample, never from the whole book: the metadata,
//! the table of contents, and the opening of a handful of chapters spread
//! across the spine. That keeps the prompt bounded for a 400-chapter novel
//! while still showing the model how the book actually reads.
//!
//! The finished text is cached in `settings` under `guide:<book_id>`, so it
//! needs no table of its own. Opening the panel again replays the cache instead
//! of paying for a second generation; "regenerate" is the explicit opt-out.

use rusqlite::{Connection, OptionalExtension, params};

use crate::error::{AppError, AppResult};

/// Chapters whose opening goes into the prompt.
const SAMPLED_CHAPTERS: usize = 5;
/// Characters taken from the opening of each sampled chapter.
const SAMPLE_CHARS: usize = 900;
/// Chapter titles listed before the list is cut short.
const TOC_LIMIT: usize = 60;

/// The instructions a guide is written under.
///
/// The four sections are fixed here rather than left to the model so the panel
/// renders the same shape every time. A model inventing its own headings drifts
/// between runs, and a reader comparing two books' guides notices.
pub const PROMPT: &str = "\
你在为一本书写导读，读者还没开始读。只依据下面给出的书名、目录和正文样本，\
样本没有提到的内容不要推测，拿不准就不写。用简体中文写，人名书名等专有名词保留原文。\
输出 Markdown，只输出下面四节，标题和顺序都不要改：

## 一句话概括
一句话说清这本书在讲什么。

## 这本书讲什么
3 到 5 条无序列表，每条一句话。

## 关键概念
3 到 6 条无序列表，每条写成「概念：一句话解释」。

## 怎么读
2 到 3 条建议：从哪读起、可以跳过什么、适合搭配什么读。

不要开场白、结语、致谢，不要表情符号，不要表格。";

/// The row this module owns in `book_insights`.
const KIND: &str = "guide";

/// The recipe that produced a stored guide.
///
/// 1 is the four-section prompt the guide has always used. Bumping this is how
/// a prompt rewrite invalidates every stored guide at once — `chars` and
/// `model` catch the text and the engine, not a better instruction.
const RECIPE: i64 = 1;

/// The stored guide for `book_id`, when one has been written already.
///
/// Reads without checking the keys: a guide already on disk stays readable
/// after the Key is removed or the model is switched, which is the rule the
/// timeline follows too. `cached_ids` is where staleness is reported.
pub fn cached(conn: &Connection, book_id: &str) -> AppResult<Option<String>> {
    let text: Option<String> = conn
        .query_row(
            "SELECT payload FROM book_insights WHERE book_id = ?1 AND kind = ?2",
            params![book_id, KIND],
            |row| row.get(0),
        )
        .optional()?;
    // A blank row is a failed write, not a guide: read it as a miss and let the
    // model answer again.
    Ok(text.filter(|text| !text.trim().is_empty()))
}

/// One cached guide as the panel reads it: the text and whether a rebuild
/// would say something different.
#[derive(specta::Type, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredGuide {
    pub text: String,
    /// The book's text, the model or the recipe changed since the guide was
    /// written. Still readable — the reader paid for it — but worth rebuilding.
    pub stale: bool,
}

/// One book's cached guide with its invalidation keys resolved.
///
/// The panel used to ask for every book's status first and only then ask for
/// this one's text — two round trips for a cache hit. One row answers both
/// questions, so opening the drawer needs a single call.
pub fn read(conn: &Connection, book_id: &str, model: &str) -> AppResult<Option<StoredGuide>> {
    let found = conn
        .query_row(
            "SELECT bi.payload, bi.chars, bi.model, bi.version, \
                    COALESCE((SELECT SUM(c.chars) FROM chapters c WHERE c.book_id = bi.book_id), 0) \
             FROM book_insights bi \
             WHERE bi.book_id = ?1 AND bi.kind = ?2 AND trim(bi.payload) <> ''",
            params![book_id, KIND],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, i64>(4)?,
                ))
            },
        )
        .optional()?;
    Ok(found.map(|(text, chars, stored_model, version, now)| StoredGuide {
        text,
        stale: chars != now || stored_model != model || version != RECIPE,
    }))
}

/// One cached guide, and whether it still describes the book.
pub struct Entry {
    pub book_id: String,
    pub stale: bool,
}

/// Every book whose guide is cached, with the ones the book has outgrown.
///
/// One query: the chapter total rides along as a correlated sum so a shelf of
/// two hundred books is not two hundred round trips when the batch dialog
/// opens. `stale` compares the two keys the store wrote — the text it was
/// written from, and the model that wrote it.
pub fn cached_ids(conn: &Connection, model: &str) -> AppResult<Vec<Entry>> {
    let mut stmt = conn.prepare(
        "SELECT bi.book_id, bi.chars, bi.model, bi.version, \
                COALESCE((SELECT SUM(c.chars) FROM chapters c WHERE c.book_id = bi.book_id), 0) \
         FROM book_insights bi \
         WHERE bi.kind = ?1 AND trim(bi.payload) <> ''",
    )?;
    let rows = stmt
        .query_map(params![KIND], |row| {
            let chars: i64 = row.get(1)?;
            let stored_model: String = row.get(2)?;
            let version: i64 = row.get(3)?;
            let now: i64 = row.get(4)?;
            Ok(Entry {
                book_id: row.get(0)?,
                stale: chars != now || stored_model != model || version != RECIPE,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Replaces the stored guide for `book_id`.
pub fn store(
    conn: &Connection,
    book_id: &str,
    guide: &str,
    chars: i64,
    model: &str,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO book_insights (book_id, kind, payload, chars, model, version, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
         ON CONFLICT (book_id, kind) DO UPDATE SET \
           payload = excluded.payload, chars = excluded.chars, \
           model = excluded.model, version = excluded.version, \
           created_at = excluded.created_at",
        params![book_id, KIND, guide, chars, model, RECIPE, crate::library::now_seconds()],
    )?;
    Ok(())
}

/// Moves guides written before `book_insights` existed into it.
///
/// The old rows lived in `settings` under `guide:<book_id>` with nothing that
/// could say whether they still described the text. They are adopted as
/// current: we cannot prove it, and marking every guide in an existing library
/// stale would be the same guess in the other direction — the reader paid for
/// them. Idempotent, so a run interrupted halfway finishes on the next open.
pub fn adopt_legacy(conn: &Connection, model: &str) -> AppResult<()> {
    // `JOIN books` on purpose: `settings` has no foreign key, so a guide left
    // behind by a deleted book is still there, and inserting it would fail the
    // FK on `book_insights` — taking the whole migration, and with it guide
    // generation, down with it. Orphans are skipped here and swept by the
    // DELETE below.
    let mut stmt = conn.prepare(
        "SELECT substr(s.key, 7), s.value FROM settings s \
         JOIN books b ON b.id = substr(s.key, 7) \
         WHERE s.key LIKE 'guide:%' AND trim(s.value) <> ''",
    )?;
    let rows = stmt
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    if rows.is_empty() {
        return Ok(());
    }

    for (book_id, text) in &rows {
        // `DO NOTHING`: a guide regenerated since the last attempt is newer
        // than the legacy row and must not be overwritten by it.
        let chars = crate::library::chapters::total_chars(conn, book_id)?;
        conn.execute(
            "INSERT INTO book_insights (book_id, kind, payload, chars, model, version, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
             ON CONFLICT (book_id, kind) DO NOTHING",
            params![book_id, KIND, text, chars, model, RECIPE, crate::library::now_seconds()],
        )?;
    }

    // Only after every row is in: the settings row is the last copy until then.
    conn.execute("DELETE FROM settings WHERE key LIKE 'guide:%'", [])?;
    Ok(())
}

/// The sample of the book a guide is written from.
///
/// Bounded by construction: the metadata, up to [`TOC_LIMIT`] chapter titles,
/// and [`SAMPLED_CHAPTERS`] chapter openings of [`SAMPLE_CHARS`] characters.
pub fn material(conn: &Connection, book_id: &str) -> AppResult<String> {
    let (title, subtitle, description, language, publisher) = metadata(conn, book_id)?;
    let authors = authors(conn, book_id)?;
    let chapters = chapter_titles(conn, book_id)?;

    let mut out = format!("书名：{title}\n");
    if let Some(text) = filled(subtitle) {
        out.push_str(&format!("副标题：{text}\n"));
    }
    if !authors.is_empty() {
        out.push_str(&format!("作者：{}\n", authors.join("、")));
    }
    if let Some(text) = filled(language) {
        out.push_str(&format!("语言：{text}\n"));
    }
    if let Some(text) = filled(publisher) {
        out.push_str(&format!("出版：{text}\n"));
    }
    if let Some(text) = filled(description) {
        out.push_str(&format!("简介：{text}\n"));
    }

    if chapters.is_empty() {
        // No extracted text (a comic archive, most often). The metadata is all
        // there is, and the sample ending here is what tells the model so.
        return Ok(out);
    }

    let total = chapters.len();
    out.push_str(&format!("\n共 {total} 章。\n\n目录：\n"));
    for (position, chapter) in chapters.iter().take(TOC_LIMIT).enumerate() {
        out.push_str(&format!("{}. {}\n", position + 1, chapter.title));
    }
    if total > TOC_LIMIT {
        out.push_str(&format!("……另有 {} 章\n", total - TOC_LIMIT));
    }

    out.push_str("\n正文样本：\n");
    for chapter in openings(conn, book_id, &chapters, SAMPLED_CHAPTERS, SAMPLE_CHARS)? {
        out.push_str(&format!(
            "\n【第 {} 章 {}】\n{}\n",
            chapter.idx + 1,
            chapter.title,
            chapter.text
        ));
    }
    Ok(out)
}

/// Everything the `books` row carries into the prompt.
type Metadata = (String, Option<String>, Option<String>, Option<String>, Option<String>);

fn metadata(conn: &Connection, book_id: &str) -> AppResult<Metadata> {
    conn.query_row(
        "SELECT title, subtitle, description, language, publisher FROM books WHERE id = ?1",
        params![book_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
    )
    .optional()?
    .ok_or_else(|| AppError::NotFound(book_id.to_string()))
}

fn authors(conn: &Connection, book_id: &str) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT a.name FROM authors a JOIN book_authors ba ON ba.author_id = a.id \
         WHERE ba.book_id = ?1 ORDER BY ba.position",
    )?;
    let names = stmt
        .query_map(params![book_id], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(names)
}

/// One row of the table of contents.
pub(crate) struct ChapterTitle {
    pub idx: i64,
    pub title: String,
}

pub(crate) fn chapter_titles(conn: &Connection, book_id: &str) -> AppResult<Vec<ChapterTitle>> {
    let mut stmt =
        conn.prepare("SELECT idx, title FROM chapters WHERE book_id = ?1 ORDER BY idx")?;
    let chapters = stmt
        .query_map(params![book_id], |row| {
            Ok(ChapterTitle {
                idx: row.get(0)?,
                title: row.get::<_, String>(1)?.trim().to_string(),
            })
        })?
        .collect::<rusqlite::Result<Vec<ChapterTitle>>>()?;
    Ok(chapters)
}

fn chapter_opening(conn: &Connection, book_id: &str, idx: i64, chars: usize) -> AppResult<String> {
    let text: String = conn.query_row(
        "SELECT content FROM chapters WHERE book_id = ?1 AND idx = ?2",
        params![book_id, idx],
        |row| crate::db::text::text_of(row, 0),
    )?;
    Ok(text.chars().take(chars).collect::<String>().trim().to_string())
}

/// One sampled chapter: which chapter it is, what it is called, how it opens.
pub(crate) struct Opening {
    pub idx: i64,
    pub title: String,
    pub text: String,
}

/// The openings of `count` chapters spread across the spine.
///
/// Shared by every whole-book artifact (the guide, the timeline) so they all
/// sample the same way: a book is represented end to end, not by its opening
/// alone, and each artifact chooses only how many chapters and how many
/// characters it can afford.
pub(crate) fn openings(
    conn: &Connection,
    book_id: &str,
    chapters: &[ChapterTitle],
    count: usize,
    chars: usize,
) -> AppResult<Vec<Opening>> {
    // Structure is not story. A cover, a copyright page, a character list and
    // the acknowledgements all have "openings", and sampling them spends the
    // budget on text nobody calls an event: a real run anchored 「本书描述的
    // 事件介于 1967 到 1993 年间」 to 第 1 章 版权信息 and six character bios
    // to 主要角色.
    let body: Vec<&ChapterTitle> =
        chapters.iter().filter(|chapter| !is_matter(&chapter.title)).collect();
    // A book whose every section reads as structural (a scrapbook, a comic
    // archive) still deserves a sample: fall back rather than send nothing.
    let source = if body.is_empty() { chapters.iter().collect() } else { body };

    let mut out = Vec::new();
    for position in sample_positions(source.len(), count) {
        let chapter = source[position];
        out.push(Opening {
            idx: chapter.idx,
            title: chapter.title.clone(),
            text: chapter_opening(conn, book_id, chapter.idx, chars)?,
        });
    }
    Ok(out)
}

/// Section titles that are structure rather than story.
///
/// Deliberately a title list, not a heuristic on length or position: a short
/// chapter can be the whole point of a book, and a long one can be an appendix.
/// The markers are specific enough to survive ordinary narrative titles — 「秩序
/// 的崩塌」 contains 序 but not 序言.
const MATTER_TITLES: &[&str] = &[
    "封面",
    "版权",
    "扉页",
    "书名页",
    "目录",
    "出版说明",
    "内容简介",
    "前言",
    "序言",
    "译者序",
    "推荐序",
    "关于作者",
    "致谢",
    "后记",
    "附录",
    "参考文献",
    "索引",
    "人物表",
    "主要人物",
    "主要角色",
    "cover",
    "copyright",
    "title page",
    "table of contents",
    "dedication",
    "epigraph",
    "foreword",
    "preface",
    "acknowledg",
    "afterword",
    "appendix",
    "bibliography",
    "about the author",
];

fn is_matter(title: &str) -> bool {
    let lowered = title.trim().to_lowercase();
    MATTER_TITLES.iter().any(|marker| lowered.contains(marker))
}

/// Positions in `chapters` to sample: the first, the last, and an even spread
/// between them, so a long book is represented end to end rather than by its
/// opening alone.
pub(crate) fn sample_positions(total: usize, count: usize) -> Vec<usize> {
    if total == 0 || count == 0 {
        return Vec::new();
    }
    if count == 1 {
        return vec![0];
    }
    if total <= count {
        return (0..total).collect();
    }
    (0..count).map(|slot| slot * (total - 1) / (count - 1)).collect()
}

/// `Some` only for text that actually carries something, so the prompt never
/// grows a "副标题：" line with nothing after it.
fn filled(value: Option<String>) -> Option<String> {
    value.map(|text| text.trim().to_string()).filter(|text| !text.is_empty())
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
             added_at, updated_at, description) \
             VALUES ('b', '活着', '活着', 'txt', 'h', 'p', 1, 1, 1, '  一个老人的一生  ')",
            [],
        )
        .expect("book");
        conn.execute("INSERT INTO authors (id, name, sort_name) VALUES ('a', '余华', '余华')", [])
            .expect("author");
        conn.execute(
            "INSERT INTO book_authors (book_id, author_id, position) VALUES ('b', 'a', 1)",
            [],
        )
        .expect("link");
        conn
    }

    fn add_chapter(conn: &Connection, idx: i64, title: &str, content: &str) {
        conn.execute(
            "INSERT INTO chapters (book_id, idx, title, content, chars) VALUES ('b', ?1, ?2, ?3, ?4)",
            params![idx, title, content, content.chars().count() as i64],
        )
        .expect("chapter");
    }

    #[test]
    fn the_sample_carries_the_metadata_and_the_spine() {
        let conn = seeded();
        for idx in 0..10 {
            add_chapter(&conn, idx, &format!("第 {} 章", idx + 1), "正文正文正文");
        }

        let material = material(&conn, "b").expect("material");
        assert!(material.starts_with("书名：活着\n"), "{material}");
        assert!(material.contains("作者：余华\n"), "{material}");
        assert!(material.contains("简介：一个老人的一生\n"), "简介要去掉首尾空白");
        assert!(material.contains("共 10 章。"), "{material}");
        assert!(material.contains("10. 第 10 章"), "目录要列到最后一章");
        assert_eq!(material.matches("【第 ").count(), SAMPLED_CHAPTERS, "{material}");
    }

    #[test]
    fn only_the_opening_of_each_sampled_chapter_is_sent() {
        let conn = seeded();
        let long = "x".repeat(SAMPLE_CHARS * 3);
        add_chapter(&conn, 0, "第一章", &long);

        let material = material(&conn, "b").expect("material");
        assert_eq!(material.matches('x').count(), SAMPLE_CHARS, "样本必须截断");
    }

    #[test]
    fn a_book_with_no_extracted_text_still_produces_metadata() {
        let conn = seeded();
        let material = material(&conn, "b").expect("material");
        assert!(material.contains("书名：活着"), "{material}");
        assert!(!material.contains("正文样本"), "没有章节就没有样本段：{material}");
        assert!(!material.contains("副标题"), "空字段不成行：{material}");
    }

    #[test]
    fn a_missing_book_is_not_found() {
        let conn = seeded();
        assert!(matches!(material(&conn, "nope"), Err(AppError::NotFound(_))));
    }

    #[test]
    fn a_long_book_still_produces_a_bounded_prompt() {
        let conn = seeded();
        for idx in 0..400 {
            add_chapter(&conn, idx, &format!("第 {} 章", idx + 1), &"正".repeat(3_000));
        }

        let material = material(&conn, "b").expect("material");
        let chars = material.chars().count();
        // The sample is fixed at 60 titles plus 5 openings whatever the book
        // weighs; only the "……另有 N 章" line grows with the chapter count.
        assert!(chars < 8_000, "素材长度必须与书的长度基本无关：{chars}");
    }

    #[test]
    fn sample_positions_spread_from_first_to_last() {
        assert_eq!(sample_positions(0, SAMPLED_CHAPTERS), Vec::<usize>::new());
        assert_eq!(sample_positions(1, SAMPLED_CHAPTERS), vec![0]);
        assert_eq!(
            sample_positions(SAMPLED_CHAPTERS, SAMPLED_CHAPTERS),
            (0..SAMPLED_CHAPTERS).collect::<Vec<_>>()
        );

        let spread = sample_positions(400, SAMPLED_CHAPTERS);
        assert_eq!(spread.len(), SAMPLED_CHAPTERS);
        assert_eq!(spread.first(), Some(&0));
        assert_eq!(spread.last(), Some(&399), "最后一章必须在样本里");
        assert!(spread.windows(2).all(|pair| pair[0] < pair[1]), "位置必须严格递增");
    }

    #[test]
    fn the_sample_skips_structure_and_keeps_story() {
        let conn = seeded();
        add_chapter(&conn, 0, "版权信息", "本书描述的事件介于 1967 年到 1993 年间。");
        add_chapter(&conn, 1, "第一部 埃尔贡山的阴影", "一九八零年元旦，莫内独居在糖厂。");
        add_chapter(&conn, 2, "秩序的崩塌", "正文正文正文");
        add_chapter(&conn, 3, "主要角色", "夏尔·莫内，法国人。");
        add_chapter(&conn, 4, "致谢", "感谢编辑沙伦。");

        let chapters = chapter_titles(&conn, "b").expect("titles");
        let titles: Vec<String> = openings(&conn, "b", &chapters, 12, 100)
            .expect("openings")
            .into_iter()
            .map(|chapter| chapter.title)
            .collect();
        // 秩序的崩塌 survives: 序 alone is not a marker, 序言 is.
        assert_eq!(titles, vec!["第一部 埃尔贡山的阴影", "秩序的崩塌"]);
    }

    #[test]
    fn a_book_of_nothing_but_structure_still_samples() {
        let conn = seeded();
        add_chapter(&conn, 0, "目录", "一、……");
        add_chapter(&conn, 1, "致谢", "……");

        let chapters = chapter_titles(&conn, "b").expect("titles");
        let sampled = openings(&conn, "b", &chapters, 12, 100).expect("openings");
        assert_eq!(sampled.len(), 2, "全被当成附页时不能返回空样本");
    }

    #[test]
    fn the_cache_round_trips_and_overwrites() {
        let conn = seeded();
        assert_eq!(cached(&conn, "b").expect("read"), None);

        store(&conn, "b", "第一版", 0, "m").expect("store");
        assert_eq!(cached(&conn, "b").expect("read").as_deref(), Some("第一版"));

        store(&conn, "b", "第二版", 0, "m").expect("overwrite");
        assert_eq!(cached(&conn, "b").expect("read").as_deref(), Some("第二版"));

        // A blank write reads as a miss, so a truncated answer is regenerated
        // instead of being served forever.
        store(&conn, "b", "   ", 0, "m").expect("blank");
        assert_eq!(cached(&conn, "b").expect("read"), None);
    }

    #[test]
    fn one_row_carries_both_the_text_and_its_staleness() {
        let conn = seeded();
        assert_eq!(read(&conn, "b", "m").expect("read"), None);

        add_chapter(&conn, 0, "第一章", "正文正文");
        store(&conn, "b", "导读正文", 4, "m").expect("store");
        assert_eq!(
            read(&conn, "b", "m").expect("read"),
            Some(StoredGuide { text: "导读正文".into(), stale: false })
        );

        // A changed model invalidates the answer but must not hide it: the
        // reader already paid for this text and can still read it.
        assert_eq!(
            read(&conn, "b", "other").expect("read"),
            Some(StoredGuide { text: "导读正文".into(), stale: true })
        );
    }

    #[test]
    fn the_cache_never_crosses_books() {
        let conn = seeded();
        conn.execute(
            "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, file_size, \
             added_at, updated_at) VALUES ('other', '别的书', '别的书', 'txt', 'h2', 'p2', 1, 1, 1)",
            [],
        )
        .expect("book");
        store(&conn, "b", "g", 0, "m").expect("store");
        assert_eq!(cached(&conn, "other").expect("read"), None);
    }

    #[test]
    fn cached_ids_reports_the_keys_a_guide_was_written_with() {
        let conn = seeded();
        add_chapter(&conn, 0, "第一章", "一二三四五");
        let chars = crate::library::chapters::total_chars(&conn, "b").expect("chars");
        assert!(cached_ids(&conn, "m").expect("read").is_empty());

        store(&conn, "b", "有货", chars, "m").expect("store");
        let entries = cached_ids(&conn, "m").expect("read");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].book_id, "b");
        assert!(!entries[0].stale, "同一个模型、同一段正文不该是旧的");

        // A different model would write a different guide.
        assert!(cached_ids(&conn, "m2").expect("read")[0].stale);
    }

    #[test]
    fn a_re_extracted_chapter_makes_the_guide_stale() {
        let conn = seeded();
        add_chapter(&conn, 0, "第一章", "一二三四五");
        let chars = crate::library::chapters::total_chars(&conn, "b").expect("chars");
        store(&conn, "b", "g", chars, "m").expect("store");
        assert!(!cached_ids(&conn, "m").expect("read")[0].stale);

        // Re-extraction replaces the chapter body; the total moves with it.
        conn.execute(
            "UPDATE chapters SET content = '一二三四五六七八九十', chars = 10 \
             WHERE book_id = 'b' AND idx = 0",
            [],
        )
        .expect("update");
        assert!(cached_ids(&conn, "m").expect("read")[0].stale, "正文变了，导读必须自报过期");
    }

    #[test]
    fn an_old_settings_guide_is_adopted_once_and_then_served() {
        let conn = seeded();
        add_chapter(&conn, 0, "第一章", "一二三四五");
        conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES ('guide:b', '旧导读', 1)",
            [],
        )
        .expect("legacy");
        assert_eq!(cached(&conn, "b").expect("read"), None, "还没迁移时读不到");

        adopt_legacy(&conn, "m").expect("adopt");
        assert_eq!(cached(&conn, "b").expect("read").as_deref(), Some("旧导读"));
        let entries = cached_ids(&conn, "m").expect("read");
        let raw: (i64, String, i64, i64) = conn
            .query_row(
                "SELECT chars, model, version, COALESCE((SELECT SUM(c.chars) FROM chapters c WHERE c.book_id = 'b'), 0) FROM book_insights WHERE book_id = 'b'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .expect("raw");
        eprintln!("DEBUG raw={raw:?} recipe={RECIPE}");
        assert_eq!(entries.len(), 1);
        assert!(!entries[0].stale, "按当前正文与模型收养，不冒充过期");

        // Idempotent: the settings row is gone, so a second run changes nothing.
        adopt_legacy(&conn, "m").expect("again");
        assert_eq!(cached_ids(&conn, "m").expect("read").len(), 1);
    }

    #[test]
    fn a_guide_left_by_a_deleted_book_does_not_block_the_migration() {
        // `settings` has no cascade, so the row outlives the book. Inserting it
        // would violate the FK and fail the whole adopt, which would take guide
        // generation down with it.
        let conn = seeded();
        add_chapter(&conn, 0, "第一章", "一二三四五");
        conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES ('guide:gone', '孤儿导读', 1)",
            [],
        )
        .expect("orphan");
        conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES ('guide:b', '有主导读', 1)",
            [],
        )
        .expect("legacy");

        adopt_legacy(&conn, "m").expect("adopt");
        assert_eq!(cached(&conn, "b").expect("read").as_deref(), Some("有主导读"));
        assert_eq!(cached(&conn, "gone").expect("read"), None);
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM settings WHERE key LIKE 'guide:%'", [], |row| {
                row.get(0)
            })
            .expect("count");
        assert_eq!(left, 0, "孤儿行也该被清掉");
    }

    #[test]
    fn adopting_never_overwrites_a_guide_written_since() {
        let conn = seeded();
        add_chapter(&conn, 0, "第一章", "一二三四五");
        conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES ('guide:b', '旧导读', 1)",
            [],
        )
        .expect("legacy");
        store(&conn, "b", "新导读", 5, "m").expect("store");

        adopt_legacy(&conn, "m").expect("adopt");
        assert_eq!(cached(&conn, "b").expect("read").as_deref(), Some("新导读"));
    }
}
