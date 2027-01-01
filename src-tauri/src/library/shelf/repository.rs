//! Book persistence: queries and mutations for the library shelf.
//!
//! Authors and tags live in their own tables because the UI filters and sorts
//! on them; they are fetched with one grouped query per list rather than one
//! query per book.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use rusqlite::types::Value;
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};

use crate::document::BookFormat;
use crate::error::{AppError, AppResult};
use crate::library::sort_key;

/// Everything needed to insert a book that has just been imported.
pub struct NewBook<'a> {
    pub id: &'a str,
    pub title: &'a str,
    pub subtitle: Option<&'a str>,
    pub description: Option<&'a str>,
    pub language: Option<&'a str>,
    pub publisher: Option<&'a str>,
    pub identifier: Option<&'a str>,
    pub format: BookFormat,
    pub content_hash: &'a str,
    pub file_path: &'a str,
    pub file_size: i64,
    pub cover_path: Option<&'a str>,
    pub authors: &'a [String],
}

/// A book as the UI sees it.
#[derive(specta::Type, Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BookSummary {
    pub id: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub description: Option<String>,
    pub language: Option<String>,
    pub publisher: Option<String>,
    pub format: BookFormat,
    pub file_size: i64,
    /// URL on the custom resource protocol, or `null` when there is no cover.
    pub cover_url: Option<String>,
    /// Unix seconds.
    pub added_at: i64,
    pub updated_at: i64,
    pub last_read_at: Option<i64>,
    /// 0..1.
    pub progress: f64,
    /// Opaque last-position anchor for engines that cannot resume from a
    /// fraction (a CFI for foliate-rendered Kindle books); `None` for every
    /// other format, which restarts from `progress` alone.
    pub location: Option<String>,
    pub favorite: bool,
    /// Unix seconds when the book was last starred; `None` until then. The
    /// shelf's 最近收藏 order reads this instead of `updated_at`, which moves
    /// on every read and metadata edit and would misreport those as stars.
    pub favorite_at: Option<i64>,
    /// The edition's ISBN, when something actually said so.
    ///
    /// Its own column rather than `identifier`: that one holds whatever the
    /// file's `dc:identifier` claimed, which is sometimes an ISBN and sometimes
    /// a UUID a converter invented.
    pub isbn: Option<String>,
    /// The edition's publication year.
    pub published_year: Option<i32>,
    /// The catalogue's community rating and how many people gave it.
    ///
    /// Somebody else's opinion at the moment of the lookup, not the reader's
    /// metadata: the UI names the source whenever it prints the number.
    pub rating: Option<f64>,
    pub rating_count: Option<i32>,
    /// Which catalogue that rating came from: `douban` or `neodb`.
    ///
    /// Stored rather than inferred. They are different numbers from different
    /// sets of people, and the sheet prints the source — a label guessed at
    /// render time would eventually print the wrong one.
    pub rating_source: Option<String>,
    /// The Douban page this record was linked from, when there is one.
    pub douban_url: Option<String>,
    /// Read from the user's own file rather than a copy inside the library.
    pub external: bool,
    /// Whether the recorded file still exists. Only meaningful when `external`:
    /// the shelf flags `external && !source_exists` as a broken link.
    pub source_exists: bool,
    pub authors: Vec<String>,
    pub tags: Vec<String>,
}

/// Which shelf the user is looking at.
#[derive(specta::Type, Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LibraryFilter {
    #[default]
    All,
    Recent,
    Favorites,
}

impl LibraryFilter {
    fn predicate(self) -> Option<&'static str> {
        match self {
            LibraryFilter::All => None,
            LibraryFilter::Recent => Some("b.last_read_at IS NOT NULL"),
            LibraryFilter::Favorites => Some("b.favorite = 1"),
        }
    }
}

/// Sort orders exposed by the UI.
#[derive(specta::Type, Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LibrarySort {
    #[default]
    RecentlyAdded,
    RecentlyRead,
    ProgressDesc,
    /// Most recently starred first; books never starred sort last.
    FavoriteAtDesc,
    TitleAsc,
    AuthorAsc,
    OldestAdded,
    SizeDesc,
}

impl LibrarySort {
    /// `ORDER BY` clause. Whitelisted because user input must never reach SQL
    /// as a fragment.
    fn order_by(self) -> &'static str {
        match self {
            LibrarySort::RecentlyAdded => "b.added_at DESC, b.sort_title ASC",
            LibrarySort::RecentlyRead => "b.last_read_at DESC, b.added_at DESC, b.sort_title ASC",
            // Furthest along first: the question this order answers is which
            // book is closest to the end (or, reversed, which has barely been
            // started). Unread books sink to the bottom in both directions.
            LibrarySort::ProgressDesc => {
                "b.progress DESC, b.last_read_at DESC, b.sort_title COLLATE NOCASE ASC"
            }
            // NULL sorts last in SQLite's DESC, so books starred before this
            // column existed sink below the ones with a real stamp; ties fall
            // back to import order, then title, as elsewhere.
            LibrarySort::FavoriteAtDesc => {
                "b.favorite_at DESC, b.added_at DESC, b.sort_title COLLATE NOCASE ASC"
            }
            LibrarySort::TitleAsc => "b.sort_title COLLATE NOCASE ASC",
            LibrarySort::AuthorAsc => {
                "(SELECT a.sort_name FROM book_authors ba
                    JOIN authors a ON a.id = ba.author_id
                   WHERE ba.book_id = b.id
                   ORDER BY ba.position LIMIT 1) COLLATE NOCASE ASC, b.sort_title ASC"
            }
            LibrarySort::OldestAdded => "b.added_at ASC, b.sort_title ASC",
            // Largest first: the question this order answers is which books are
            // taking up the space, and that is asked from the top.
            LibrarySort::SizeDesc => "b.file_size DESC, b.sort_title COLLATE NOCASE ASC",
        }
    }
}

/// Which slice of its own reading history a book is in.
///
/// The thresholds are [`stats`]'s: a book counts as finished at 99.9% because
/// the last page of a real book is often an index or a colophon nobody turns
/// to. A filter that disagreed with the count printed above it would look like
/// a broken filter rather than a different definition.
#[derive(specta::Type, Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReadingStatus {
    #[default]
    Any,
    Unread,
    Reading,
    Finished,
}

/// Parsed list request coming from the frontend.
///
/// Every narrowing field is `#[serde(default)]`: a caller that knows nothing
/// about filters (the web build's own shelf, an older renderer) keeps sending
/// the four original fields and gets the same shelf it always got.
#[derive(specta::Type, Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookQuery {
    #[serde(default)]
    pub filter: LibraryFilter,
    #[serde(default)]
    pub sort: LibrarySort,
    /// Case-insensitive substring matched against title and author names.
    #[serde(default)]
    pub search: Option<String>,
    /// Restricts the shelf to one tag (matched case-insensitively). Orthogonal
    /// to `filter`: the tag browser is the "标签" shelf, but a future caller
    /// could ask for a tag inside 收藏 without a second query type.
    #[serde(default)]
    pub tag: Option<String>,
    /// Empty means every format.
    #[serde(default)]
    pub formats: Vec<BookFormat>,
    /// `books.language` values. The renderer only ever sends values that
    /// [`facets`] reported, so they match the column byte for byte and the
    /// comparison needs no collation.
    #[serde(default)]
    pub languages: Vec<String>,
    /// `books.publisher` values, same provenance as `languages`.
    #[serde(default)]
    pub publishers: Vec<String>,
    #[serde(default)]
    pub status: ReadingStatus,
    /// `Some(true)` = only books with a cover, `Some(false)` = only without.
    #[serde(default)]
    pub has_cover: Option<bool>,
    /// `Some(true)` = only in-place books, `Some(false)` = only copies inside
    /// the library directory. The external marker is authoritative: a path
    /// prefix cannot survive a relink or a moved library directory.
    #[serde(default)]
    pub external: Option<bool>,
    /// Only books that carry no label. A narrowing like `search`, not a facet
    /// dimension: it rides along with every count the panel prints, so picking
    /// 无标签 leaves each chip showing what is actually left under it.
    #[serde(default)]
    pub untagged: bool,
    /// Only books with no author at all. Same narrowing shape as `untagged`:
    /// the 资料 chips in the filter panel are missing-field questions, not a
    /// value to pick from, so they ride along with every count.
    #[serde(default)]
    pub no_authors: bool,
    /// Only books whose description is empty.
    #[serde(default)]
    pub no_description: bool,
    /// Only books whose publisher is empty.
    #[serde(default)]
    pub no_publisher: bool,
    /// Reads the bin instead of the shelf.
    ///
    /// One flag on the one query type, rather than a second `trash.list`
    /// command: the bin is the same books with the same columns, and giving it
    /// its own query would mean two SQL builders and two facet counters to keep
    /// in step. Every other filter still applies inside it, which is what makes
    /// "find the copy I deleted last week" a search rather than a scroll.
    #[serde(default)]
    pub trash: bool,
    /// How many rows to return; `None` is the whole shelf.
    ///
    /// The renderer asks for the whole shelf on purpose — its grid is windowed
    /// over the full array, and grouping and scroll restore both index into it,
    /// so a page would be a second source of truth for "where am I". The one
    /// caller that pages is the tool server, which has a context window instead
    /// of a viewport.
    #[serde(default)]
    pub limit: Option<usize>,
    /// Rows to skip. Only meaningful together with `limit`.
    #[serde(default)]
    pub offset: Option<usize>,
}

/// Ceiling on `limit`, so a caller cannot ask for a million rows by accident.
const MAX_PAGE: usize = 5_000;

/// A dimension the shelf can be narrowed by.
///
/// Only [`conditions`] reads these: they name which clause to leave out when
/// counting a facet.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Dimension {
    Format,
    Language,
    Publisher,
    Status,
    Cover,
    Source,
}

/// One value of a facet, and how many books the current query would leave if
/// that value were picked.
#[derive(specta::Type, Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Facet {
    /// As stored: a format name, a language tag, a publisher name, or one of
    /// the fixed `status` / `covers` keys.
    pub value: String,
    pub count: i64,
}

/// Counts for the shelf's filter panel, one list per dimension.
#[derive(specta::Type, Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryFacets {
    pub formats: Vec<Facet>,
    pub languages: Vec<Facet>,
    pub publishers: Vec<Facet>,
    /// `unread` / `reading` / `finished`, always all three, in that order.
    pub status: Vec<Facet>,
    /// `has` / `none`.
    pub covers: Vec<Facet>,
    /// `external` / `copied`.
    pub sources: Vec<Facet>,
    /// How many books the panel would leave if 无标签 were picked. Counted with
    /// that one narrowing cleared, like every other chip in the panel.
    pub untagged_count: i64,
    /// The same count for the 资料 chips: books with no author / no description
    /// / no publisher, each counted with its own narrowing cleared.
    pub no_authors_count: i64,
    pub no_description_count: i64,
    pub no_publisher_count: i64,
}

/// Aggregate counts shown above the shelf.
#[derive(specta::Type, Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryStats {
    pub total: i64,
    pub favorites: i64,
    /// Opened *and actually read*, and still below 100%.
    ///
    /// `progress > 0` is load-bearing: `last_read_at` is stamped when a book is
    /// opened, so on its own it counted a book the reader opened and closed
    /// without turning a page. On a real 39-book shelf that made 27 of them
    /// 「在读」, which is not what the word means.
    pub reading: i64,
    pub finished: i64,
    /// Books in the bin. Counted separately from `total`, which is the shelf the
    /// reader sees: a header that said 42 while the grid showed 39 would make
    /// the reader hunt for three books that are not there.
    pub trashed: i64,
}

pub fn stats(conn: &Connection) -> AppResult<LibraryStats> {
    let (total, favorites, reading, finished) = conn.query_row(
        "SELECT COUNT(*),
                COALESCE(SUM(favorite), 0),
                COALESCE(SUM(last_read_at IS NOT NULL AND progress > 0 AND progress < 0.999), 0),
                COALESCE(SUM(progress >= 0.999), 0)
           FROM books_live",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )?;
    let trashed =
        conn.query_row("SELECT COUNT(*) FROM books WHERE deleted_at IS NOT NULL", [], |row| {
            row.get(0)
        })?;
    Ok(LibraryStats { total, favorites, reading, finished, trashed })
}

/// Per-book facts the info sheet reads but the shelf never needs. Kept off
/// `BookSummary` on purpose: `book_list` returns a whole shelf, and folding
/// four subqueries into every row would tax a query that only wants titles.
/// This one is fetched once, when the reader opens that book's sheet.
#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookInfoSummary {
    /// Bytes of the stored source file, same number the shelf prints.
    pub file_size: i64,
    pub chapter_count: i64,
    /// Sum of `chapters.chars`: the whole book, not just the read part.
    pub total_chars: i64,
    pub annotation_count: i64,
    /// Highlights carrying a note — a subset of `annotation_count`.
    pub note_count: i64,
}

/// Footprint and counts for one book. `None` when the id is gone or in the bin.
pub fn book_info(conn: &Connection, id: &str) -> AppResult<Option<BookInfoSummary>> {
    conn.query_row(
        "SELECT b.file_size, \
                (SELECT COUNT(*) FROM chapters c WHERE c.book_id = b.id), \
                (SELECT COALESCE(SUM(c.chars), 0) FROM chapters c WHERE c.book_id = b.id), \
                (SELECT COUNT(*) FROM annotations a WHERE a.book_id = b.id), \
                (SELECT COUNT(*) FROM annotations a WHERE a.book_id = b.id \
                   AND a.note IS NOT NULL AND TRIM(a.note) <> '') \
           FROM books b WHERE b.id = ?1 AND b.deleted_at IS NULL",
        params![id],
        |row| {
            Ok(BookInfoSummary {
                file_size: row.get(0)?,
                chapter_count: row.get(1)?,
                total_chars: row.get(2)?,
                annotation_count: row.get(3)?,
                note_count: row.get(4)?,
            })
        },
    )
    .optional()
    .map_err(AppError::from)
}

/// One row of the "by format" breakdown. `format` is the stored string, so the
/// sheet can label it without importing `BookFormat` into the front end.
#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageFormat {
    pub format: String,
    pub bytes: i64,
    pub count: i64,
}

/// One row of the "biggest books" list.
#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageTopBook {
    pub id: String,
    pub title: String,
    pub file_size: i64,
}

/// The whole storage report the sheet prints. Two of its fields come from
/// SQLite (`by_format`, `top_books`); the byte totals are walked with `std::fs`
/// in the command, where the blocking directory read belongs.
#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageSummary {
    pub books_bytes: i64,
    pub covers_bytes: i64,
    pub database_bytes: i64,
    pub total_bytes: i64,
    pub by_format: Vec<StorageFormat>,
    pub top_books: Vec<StorageTopBook>,
    /// Bytes in `.dl.` files no book points at, and how many there are. Shown
    /// as a hint on the 补充封面 slice; not part of `covers_bytes` or `total`.
    pub orphan_covers_bytes: i64,
    pub orphan_covers_count: i64,
    /// Compressed chapter bodies in `library.sqlite3`.
    pub chapter_bytes: i64,
    /// Per-chapter 3-gram Bloom filters in `library.sqlite3`.
    pub ngram_bytes: i64,
    /// Books whose chapter bodies were cleared by `chapters::strip`.
    pub stripped_books: i64,
}

/// What inside `library.sqlite3` actually takes room: derived chapter bodies,
/// their n-gram filters, and how many books are currently stripped.
pub fn chapter_storage(conn: &Connection) -> AppResult<(i64, i64, i64)> {
    Ok(conn.query_row(
        "SELECT COALESCE(SUM(length(content)), 0), COALESCE(SUM(length(ngram)), 0), \
                (SELECT COUNT(DISTINCT book_id) FROM chapters WHERE chars > 0 AND content = '') \
           FROM chapters",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?)
}

/// The SQLite half of the storage report: per-format sums and the biggest
/// books. `books_live` keeps trashed books out of both, matching the shelf.
pub fn storage(conn: &Connection) -> AppResult<Vec<StorageFormat>> {
    let mut statement = conn.prepare(
        "SELECT format, COALESCE(SUM(file_size), 0), COUNT(*) \
           FROM books_live GROUP BY format ORDER BY SUM(file_size) DESC",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(StorageFormat { format: row.get(0)?, bytes: row.get(1)?, count: row.get(2)? })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(AppError::from)
}

/// Cover paths the library actually points at, for sizing downloaded covers.
///
/// Counting every `.dl.` file in the directory would include orphans — a cover
/// an undo already replaced, or left behind by an older build that never
/// cleaned up. Those files eat disk but are no book's cover, so the report
/// walks the database references instead of the directory.
pub fn downloaded_cover_paths(conn: &Connection) -> AppResult<Vec<String>> {
    let mut statement = conn.prepare(
        "SELECT cover_path FROM books \
          WHERE cover_path IS NOT NULL AND instr(cover_path, '.dl.') > 0",
    )?;
    let paths = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(paths)
}

/// The ten largest live books. The card shows five by default and expands to
/// the rest; ties break on title so the list is stable across reloads instead
/// of swapping two equal-sized rows at random.
pub fn storage_top_books(conn: &Connection) -> AppResult<Vec<StorageTopBook>> {
    let mut statement = conn.prepare(
        "SELECT id, title, file_size FROM books_live \
          ORDER BY file_size DESC, title ASC LIMIT 10",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(StorageTopBook { id: row.get(0)?, title: row.get(1)?, file_size: row.get(2)? })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(AppError::from)
}

/// Absolute cover path for `id`, or `None` when the book has no cover.
pub fn cover_path(conn: &Connection, id: &str) -> AppResult<Option<PathBuf>> {
    let found = conn
        .query_row("SELECT cover_path FROM books WHERE id = ?1", params![id], |row| {
            row.get::<_, Option<String>>(0)
        })
        .ok()
        .flatten();
    Ok(found.map(PathBuf::from))
}

const SELECT_COLUMNS: &str = "b.id, b.title, b.subtitle, b.description, b.language, b.publisher, \
     b.format, b.file_size, b.cover_path, b.added_at, b.updated_at, b.last_read_at, b.progress, \
     b.location, b.favorite, b.favorite_at, b.isbn, b.published_year, b.rating, b.rating_count, \
     b.rating_source, b.douban_url, b.file_path, \
     EXISTS (SELECT 1 FROM external_books e WHERE e.book_id = b.id) AS external";

/// SQL conditions and their bound parameters for one shelf query.
///
/// `skip` leaves exactly one dimension out. That is what facet counting needs:
/// every other filter stays applied, so the count printed beside a value is the
/// count the reader gets after clicking it — a count computed against the whole
/// library would offer values that lead straight to an empty grid.
///
/// Every clause here is a literal from this file; user input only ever arrives
/// as a bound parameter. The parameters are `Value`s rather than `String`s
/// because a page's `LIMIT`/`OFFSET` are numbers, and a bind list that can hold
/// only text would push them into the SQL as a formatted fragment.
fn conditions(query: &BookQuery, skip: Option<Dimension>) -> (Vec<String>, Vec<Value>) {
    let mut conditions: Vec<String> = Vec::new();
    let mut binds: Vec<Value> = Vec::new();
    let keep = |dimension: Dimension| skip != Some(dimension);

    // Never skipped: the bin is a different set of rows, not a filter on the
    // same set, so a facet counted without it would count the shelf.
    if query.trash {
        conditions.push("b.deleted_at IS NOT NULL".to_string());
    }

    if let Some(predicate) = query.filter.predicate() {
        conditions.push(predicate.to_string());
    }
    if let Some(tag) = query.tag.as_deref().map(str::trim).filter(|tag| !tag.is_empty()) {
        conditions.push(
            "EXISTS (SELECT 1 FROM book_tags bt JOIN tags t ON t.id = bt.tag_id \
              WHERE bt.book_id = b.id AND t.name = ? COLLATE NOCASE)"
                .to_string(),
        );
        binds.push(Value::Text(tag.to_string()));
    }
    // Not skippable: like a search term, this narrows every facet rather than
    // being a facet of its own. `book_tags` has no row for an untagged book,
    // so the negative check is the whole predicate (no join needed).
    if query.untagged {
        conditions
            .push("NOT EXISTS (SELECT 1 FROM book_tags bt WHERE bt.book_id = b.id)".to_string());
    }
    if query.no_authors {
        conditions.push(NO_AUTHORS_SQL.to_string());
    }
    if query.no_description {
        conditions.push(NO_DESCRIPTION_SQL.to_string());
    }
    if query.no_publisher {
        conditions.push(NO_PUBLISHER_SQL.to_string());
    }
    if let Some(needle) = normalized_search(&query.search) {
        let term = query.search.as_deref().map(str::trim).unwrap_or("");
        // IMEs separate syllables with `'` (macOS) or spaces; drop them so
        // `ba'fei'te` and `jin se` match the pinyin columns. `LIKE` is ASCII
        // case-insensitive, so uppercase queries match lowercase pinyin too.
        let letters: String = term
            .chars()
            .filter(|c| !matches!(c, '\'' | '’') && !c.is_whitespace())
            .map(|c| c.to_ascii_lowercase())
            .collect();
        if !letters.is_empty() && letters.chars().all(|c| c.is_ascii_alphabetic()) {
            let pinyin = like_pattern(&letters);
            conditions.push(
                "(b.title LIKE ? ESCAPE '\\' OR b.sort_title LIKE ? ESCAPE '\\' \
                   OR pinyin_initials(b.title) LIKE ? ESCAPE '\\' \
                   OR pinyin_full(b.title) LIKE ? ESCAPE '\\' OR EXISTS (\
                     SELECT 1 FROM book_authors ba JOIN authors a ON a.id = ba.author_id \
                      WHERE ba.book_id = b.id AND (a.name LIKE ? ESCAPE '\\' \
                        OR pinyin_initials(a.name) LIKE ? ESCAPE '\\' \
                        OR pinyin_full(a.name) LIKE ? ESCAPE '\\')))"
                    .to_string(),
            );
            // Literal title/author stay on the raw term; pinyin uses the
            // separator-stripped letters.
            binds.extend(
                [
                    needle.clone(),
                    needle.clone(),
                    pinyin.clone(),
                    pinyin.clone(),
                    needle,
                    pinyin.clone(),
                    pinyin,
                ]
                .map(Value::Text),
            );
        } else {
            conditions.push(
                "(b.title LIKE ? ESCAPE '\\' OR b.sort_title LIKE ? ESCAPE '\\' OR EXISTS (\
                   SELECT 1 FROM book_authors ba JOIN authors a ON a.id = ba.author_id \
                    WHERE ba.book_id = b.id AND a.name LIKE ? ESCAPE '\\'))"
                    .to_string(),
            );
            // One needle, three placeholders.
            binds.extend([needle.clone(), needle.clone(), needle].map(Value::Text));
        }
    }

    if keep(Dimension::Format) && !query.formats.is_empty() {
        conditions.push(in_list("b.format", query.formats.len()));
        binds.extend(query.formats.iter().map(|format| Value::Text(format.as_str().to_string())));
    }
    if keep(Dimension::Language) {
        // Fold the bound values the same way the facet groups rows. An old
        // filter saved as `zho` still selects the `zh` chip and its books.
        let languages: Vec<String> =
            query.languages.iter().map(|value| fold_language(value)).collect();
        push_in(&mut conditions, &mut binds, &language_key(), &languages);
    }
    if keep(Dimension::Publisher) {
        push_in(&mut conditions, &mut binds, "b.publisher", &query.publishers);
    }
    if keep(Dimension::Status)
        && let Some(predicate) = status_predicate(query.status)
    {
        conditions.push(predicate.to_string());
    }
    if keep(Dimension::Cover) {
        match query.has_cover {
            Some(true) => conditions.push("b.cover_path IS NOT NULL".to_string()),
            Some(false) => conditions.push("b.cover_path IS NULL".to_string()),
            None => {}
        }
    }
    if keep(Dimension::Source) {
        let exists = "EXISTS (SELECT 1 FROM external_books e WHERE e.book_id = b.id)";
        match query.external {
            Some(true) => conditions.push(exists.to_string()),
            Some(false) => conditions.push(format!("NOT {exists}")),
            None => {}
        }
    }

    (conditions, binds)
}

/// The three missing-field predicates behind the 资料 chips. Shared by
/// [`conditions`] and the facet counts so a chip selects exactly what it counts.
const NO_AUTHORS_SQL: &str = "NOT EXISTS (SELECT 1 FROM book_authors ba WHERE ba.book_id = b.id)";
const NO_DESCRIPTION_SQL: &str = "(b.description IS NULL OR trim(b.description) = '')";
const NO_PUBLISHER_SQL: &str = "(b.publisher IS NULL OR trim(b.publisher) = '')";

/// `WHERE a AND b`, or nothing at all when there is no condition.
fn where_clause(conditions: &[String]) -> String {
    if conditions.is_empty() {
        return String::new();
    }
    format!(" WHERE {}", conditions.join(" AND "))
}

/// Which relation a query reads.
///
/// The shelf reads the `books_live` view and the bin reads the table behind it;
/// everything else about the query is identical, which is the whole reason the
/// soft delete lives in a view rather than in thirteen `WHERE` clauses.
fn relation(query: &BookQuery) -> &'static str {
    if query.trash { "books" } else { "books_live" }
}

/// `column IN (?, ?, …)` — one placeholder per value.
fn in_list(column: &str, len: usize) -> String {
    format!("{column} IN ({})", vec!["?"; len].join(", "))
}

/// Pushes an `IN` condition for a text column, skipping an empty selection.
fn push_in(conditions: &mut Vec<String>, binds: &mut Vec<Value>, column: &str, values: &[String]) {
    let values: Vec<&String> = values.iter().filter(|value| !value.trim().is_empty()).collect();
    if values.is_empty() {
        return;
    }
    conditions.push(in_list(column, values.len()));
    binds.extend(values.into_iter().map(|value| Value::Text(value.clone())));
}

fn status_predicate(status: ReadingStatus) -> Option<&'static str> {
    match status {
        ReadingStatus::Any => None,
        ReadingStatus::Unread => Some("b.progress <= 0"),
        ReadingStatus::Reading => Some("b.progress > 0 AND b.progress < 0.999"),
        ReadingStatus::Finished => Some("b.progress >= 0.999"),
    }
}

/// Loads the shelf for the given query.
pub fn list(conn: &Connection, query: &BookQuery) -> AppResult<Vec<BookSummary>> {
    crate::db::pinyin::register(conn)?;
    let (conditions, mut binds) = conditions(query, None);
    let mut sql = format!("SELECT {SELECT_COLUMNS} FROM {} b", relation(query));
    sql.push_str(&where_clause(&conditions));
    sql.push_str(" ORDER BY ");
    sql.push_str(query.sort.order_by());
    push_page(&mut sql, &mut binds, query);

    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query(rusqlite::params_from_iter(binds.iter()))?;

    let mut books = Vec::new();
    while let Some(row) = rows.next()? {
        books.push(summary_from_row(row)?);
    }
    drop(rows);

    attach_authors(conn, &mut books)?;
    attach_tags(conn, &mut books)?;
    Ok(books)
}

/// How many books the query matches, ignoring its page.
///
/// A page without a total is a page you cannot navigate: "20 of 20" and "20 of
/// 985" look identical until something counts. This runs the same conditions
/// through `COUNT(*)` rather than `books.len()` so a paged caller never has to
/// load the rows it is not going to show.
pub fn count(conn: &Connection, query: &BookQuery) -> AppResult<usize> {
    crate::db::pinyin::register(conn)?;
    let (conditions, binds) = conditions(query, None);
    let sql = format!("SELECT COUNT(*) FROM {} b {}", relation(query), where_clause(&conditions));
    let total: i64 =
        conn.query_row(&sql, rusqlite::params_from_iter(binds.iter()), |row| row.get(0))?;
    Ok(total as usize)
}

/// Appends `LIMIT`/`OFFSET` when the query asked for a page.
///
/// Both are bound rather than formatted in, and both are clamped first: a
/// `usize` cannot carry a fragment, but a caller that asks for ten million rows
/// would still be asking for the whole table under a different name.
fn push_page(sql: &mut String, binds: &mut Vec<Value>, query: &BookQuery) {
    let Some(limit) = query.limit else { return };
    let limit = limit.clamp(1, MAX_PAGE);
    sql.push_str(" LIMIT ?");
    binds.push(Value::Integer(limit as i64));
    if let Some(offset) = query.offset.filter(|offset| *offset > 0) {
        sql.push_str(" OFFSET ?");
        binds.push(Value::Integer(offset.min(i64::MAX as usize) as i64));
    }
}

/// Spellings that name the same language, and nothing more speculative.
/// `und` (undetermined) and OPF typos stay as they are — a bucket must not
/// silently claim a language the source never gave. Mirrored in
/// `shelfQuery.ts::foldLanguage`.
const LANGUAGE_ALIASES: &[(&str, &str)] =
    &[("zho", "zh"), ("zh_cn", "zh-cn"), ("english", "en"), ("简体中文", "zh-hans")];

/// One SQL expression for the canonical language key, shared by the facet and
/// the filter so a chip always selects exactly the books it counts.
fn language_key() -> String {
    let mut sql = String::from("CASE lower(b.language) ");
    for (from, to) in LANGUAGE_ALIASES {
        sql.push_str(&format!("WHEN '{from}' THEN '{to}' "));
    }
    sql.push_str("ELSE lower(b.language) END");
    sql
}

/// The Rust half of the same fold, for values bound into that expression.
fn fold_language(value: &str) -> String {
    let lower = value.to_ascii_lowercase();
    LANGUAGE_ALIASES
        .iter()
        .find(|(from, _)| *from == lower.as_str())
        .map(|(_, to)| (*to).to_string())
        .unwrap_or(lower)
}

/// Counts for the shelf's filter panel.
///
/// One `GROUP BY` per text dimension rather than one query per value: a shelf
/// of two thousand books asks this on every filter change, and the alternative
/// is a dozen round trips through the same table scan.
pub fn facets(conn: &Connection, query: &BookQuery) -> AppResult<LibraryFacets> {
    crate::db::pinyin::register(conn)?;
    let language = language_key();
    Ok(LibraryFacets {
        formats: facet_counts(conn, query, Dimension::Format, "b.format")?,
        // Publishers keep their casing; languages fold through the alias table.
        languages: facet_counts(conn, query, Dimension::Language, &language)?,
        publishers: facet_counts(conn, query, Dimension::Publisher, "b.publisher")?,
        status: status_counts(conn, query)?,
        covers: cover_counts(conn, query)?,
        sources: source_counts(conn, query)?,
        untagged_count: narrowing_count(
            conn,
            query,
            "NOT EXISTS (SELECT 1 FROM book_tags bt WHERE bt.book_id = b.id)",
            |q| q.untagged = false,
        )?,
        no_authors_count: narrowing_count(conn, query, NO_AUTHORS_SQL, |q| q.no_authors = false)?,
        no_description_count: narrowing_count(conn, query, NO_DESCRIPTION_SQL, |q| {
            q.no_description = false;
        })?,
        no_publisher_count: narrowing_count(conn, query, NO_PUBLISHER_SQL, |q| {
            q.no_publisher = false;
        })?,
    })
}

/// `GROUP BY` over one text column, with that dimension's own filter cleared.
fn facet_counts(
    conn: &Connection,
    query: &BookQuery,
    dimension: Dimension,
    column: &str,
) -> AppResult<Vec<Facet>> {
    let (conditions, binds) = conditions(query, Some(dimension));
    let sql = format!(
        "SELECT {column}, COUNT(*) FROM {} b {} \
          GROUP BY {column} ORDER BY COUNT(*) DESC, {column} COLLATE NOCASE",
        relation(query),
        where_clause(&conditions)
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query(rusqlite::params_from_iter(binds.iter()))?;

    let mut facets = Vec::new();
    while let Some(row) = rows.next()? {
        // A book with no publisher is not a publisher: an unnamed bucket in the
        // panel would be a filter that means "empty", which is a different
        // question (and `has_cover`-style booleans are where that belongs).
        let Some(value) = row.get::<_, Option<String>>(0)?.filter(|value| !value.trim().is_empty())
        else {
            continue;
        };
        facets.push(Facet { value, count: row.get(1)? });
    }
    Ok(facets)
}

fn status_counts(conn: &Connection, query: &BookQuery) -> AppResult<Vec<Facet>> {
    let (conditions, binds) = conditions(query, Some(Dimension::Status));
    let sql = format!(
        "SELECT COALESCE(SUM(b.progress <= 0), 0), \
                COALESCE(SUM(b.progress > 0 AND b.progress < 0.999), 0), \
                COALESCE(SUM(b.progress >= 0.999), 0) \
           FROM {} b {}",
        relation(query),
        where_clause(&conditions)
    );
    let (unread, reading, finished) =
        conn.query_row(&sql, rusqlite::params_from_iter(binds.iter()), |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?))
        })?;
    Ok(vec![
        Facet { value: "unread".to_string(), count: unread },
        Facet { value: "reading".to_string(), count: reading },
        Facet { value: "finished".to_string(), count: finished },
    ])
}

fn cover_counts(conn: &Connection, query: &BookQuery) -> AppResult<Vec<Facet>> {
    let (conditions, binds) = conditions(query, Some(Dimension::Cover));
    let sql = format!(
        "SELECT COALESCE(SUM(b.cover_path IS NOT NULL), 0), \
                COALESCE(SUM(b.cover_path IS NULL), 0) \
           FROM {} b {}",
        relation(query),
        where_clause(&conditions)
    );
    let (has, none) = conn.query_row(&sql, rusqlite::params_from_iter(binds.iter()), |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
    })?;
    Ok(vec![
        Facet { value: "has".to_string(), count: has },
        Facet { value: "none".to_string(), count: none },
    ])
}

fn source_counts(conn: &Connection, query: &BookQuery) -> AppResult<Vec<Facet>> {
    let (conditions, binds) = conditions(query, Some(Dimension::Source));
    let sql = format!(
        "SELECT COALESCE(SUM(EXISTS (SELECT 1 FROM external_books e WHERE e.book_id = b.id)), 0), \
                COALESCE(SUM(NOT EXISTS (SELECT 1 FROM external_books e WHERE e.book_id = b.id)), 0) \
           FROM {} b {}",
        relation(query),
        where_clause(&conditions)
    );
    let (external, copied) =
        conn.query_row(&sql, rusqlite::params_from_iter(binds.iter()), |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
        })?;
    Ok(vec![
        Facet { value: "external".to_string(), count: external },
        Facet { value: "copied".to_string(), count: copied },
    ])
}

/// Count of books matching one narrowing under the *other* filters — the
/// number beside a chip in the 标记状态 / 资料 sections. The narrowing itself is
/// cleared first, so a chip already on does not report its own result as if it
/// were the whole shelf; see [`facets`].
fn narrowing_count(
    conn: &Connection,
    query: &BookQuery,
    predicate: &str,
    clear: impl FnOnce(&mut BookQuery),
) -> AppResult<i64> {
    let mut cleared = query.clone();
    clear(&mut cleared);
    let (mut conditions, binds) = conditions(&cleared, None);
    conditions.push(predicate.to_string());
    let sql = format!("SELECT COUNT(*) FROM {} b {}", relation(query), where_clause(&conditions));
    Ok(conn.query_row(&sql, rusqlite::params_from_iter(binds.iter()), |row| row.get(0))?)
}

/// A single book by id, for the reader header. `None` when unknown — or when it
/// is in the trash, which is the same answer: the reader cannot open what the
/// shelf cannot show, and restoring it is what brings it back.
pub fn get(conn: &Connection, id: &str) -> AppResult<Option<BookSummary>> {
    let mut stmt =
        conn.prepare(&format!("SELECT {SELECT_COLUMNS} FROM books_live b WHERE b.id = ?1"))?;
    let mut rows = stmt.query(params![id])?;
    let Some(row) = rows.next()? else { return Ok(None) };
    let mut book = summary_from_row(row)?;
    drop(rows);

    attach_authors(conn, std::slice::from_mut(&mut book))?;
    attach_tags(conn, std::slice::from_mut(&mut book))?;
    Ok(Some(book))
}

/// Maps a result row onto a `BookSummary` with empty authors/tags; callers
/// attach them afterwards with one grouped query.
fn summary_from_row(row: &rusqlite::Row<'_>) -> AppResult<BookSummary> {
    let id: String = row.get("id")?;
    let external: bool = row.get("external")?;
    // Only in-place books can be broken by a moved or deleted file; a copied
    // book's path is ours, and checking it for every row would stat the whole
    // shelf on every list query.
    let source_exists = external && Path::new(&row.get::<_, String>("file_path")?).is_file();
    let has_cover = row.get::<_, Option<String>>("cover_path")?.is_some();
    // The version travels with the URL so a replaced picture is not served
    // from the webview's cache under an unchanged path — see `cover_url`.
    let version: i64 = row.get("updated_at").unwrap_or_default();
    let cover_url = has_cover.then(|| crate::library::cover_url(&id, version));
    Ok(BookSummary {
        id,
        title: row.get("title")?,
        subtitle: row.get("subtitle")?,
        description: row.get("description")?,
        language: row.get("language")?,
        publisher: row.get("publisher")?,
        format: parse_format(&row.get::<_, String>("format")?)?,
        file_size: row.get("file_size")?,
        cover_url,
        added_at: row.get("added_at")?,
        updated_at: row.get("updated_at")?,
        last_read_at: row.get("last_read_at")?,
        progress: row.get("progress")?,
        location: row.get("location")?,
        favorite: row.get::<_, i64>("favorite")? != 0,
        favorite_at: row.get("favorite_at")?,
        isbn: row.get("isbn")?,
        published_year: row.get("published_year")?,
        rating: row.get("rating")?,
        rating_count: row.get("rating_count")?,
        rating_source: row.get("rating_source")?,
        douban_url: row.get("douban_url")?,
        external,
        source_exists,
        authors: Vec::new(),
        tags: Vec::new(),
    })
}

/// Wraps the search term in `%` and escapes LIKE wildcards.
fn normalized_search(search: &Option<String>) -> Option<String> {
    let trimmed = search.as_deref()?.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(like_pattern(trimmed))
}

/// Escapes LIKE wildcards and wraps `term` in `%`, for a substring match.
pub fn like_pattern(term: &str) -> String {
    let escaped = term.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
    format!("%{escaped}%")
}

/// Books whose text is not searchable yet, oldest first.
///
/// Two ways to qualify. A book imported before the reader engine existed has no
/// chapters at all until it is first opened, so a library-wide search has to
/// back-fill it. A PDF has its chapter index (one row per page) but no text —
/// that extraction is deferred past the import, and this is what puts it back
/// on the search path if the background pass never finished.
pub fn books_needing_chapters(conn: &Connection, book_id: Option<&str>) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT b.id FROM books_live b
          WHERE (b.chapters_pending = 1
                 OR NOT EXISTS (SELECT 1 FROM chapters c WHERE c.book_id = b.id))
            AND b.chapters_index_failed IS NULL
            AND (?1 IS NULL OR b.id = ?1)
          ORDER BY b.added_at, b.id",
    )?;
    let rows = stmt.query_map(params![book_id], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Remembers that a book's chapter text could not be extracted, so the
/// automatic search-index pass stops re-reading its source on every query.
/// The reason is stored only to make the state legible in the database; it is
/// never shown to the reader — the skip is silent apart from a log line.
pub fn mark_chapters_index_failed(conn: &Connection, id: &str, reason: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE books SET chapters_index_failed = ?2, chapters_pending = 0 WHERE id = ?1",
        params![id, reason],
    )?;
    Ok(())
}

/// Books whose chapter text was deferred past the import and is still missing.
///
/// The queue the importer hands to its background pass. Narrower than
/// [`books_needing_chapters`] on purpose: a legacy book with no chapters is
/// healed when someone opens or searches it, and dragging every one of them
/// into an import-triggered job would be a surprise, not a fix.
pub fn pending_chapters(conn: &Connection) -> AppResult<Vec<String>> {
    let mut stmt =
        conn.prepare("SELECT id FROM books_live WHERE chapters_pending = 1 ORDER BY added_at, id")?;
    let rows = stmt.query_map([], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Whether this book's chapter text still has to be extracted.
pub fn chapters_pending(conn: &Connection, id: &str) -> AppResult<bool> {
    let pending: Option<i64> = conn
        .query_row("SELECT chapters_pending FROM books WHERE id = ?1", params![id], |row| {
            row.get(0)
        })
        .optional()?;
    Ok(pending.unwrap_or(0) != 0)
}

/// Whether this book's chapter rows were written by the current extractor.
///
/// Migration 42 added the column with default 0; `chapters::insert` sets it to
/// 1 on every write. A PDF still at 0 was extracted by the old pdf-extract
/// pipeline, which dropped glyphs — it is re-extracted on first touch.
pub fn chapters_reflowed(conn: &Connection, id: &str) -> AppResult<bool> {
    let reflowed: Option<i64> = conn
        .query_row("SELECT chapters_reflowed FROM books WHERE id = ?1", params![id], |row| {
            row.get(0)
        })
        .optional()?;
    Ok(reflowed.unwrap_or(0) != 0)
}

/// Sets or clears the deferred-extraction flag. `false` is what `backfill`
/// writes once the text is in; `true` is what the importer writes.
pub fn set_chapters_pending(conn: &Connection, id: &str, pending: bool) -> AppResult<()> {
    // Re-flagging a book for extraction (a re-import, or a restore) clears a
    // previous failure mark: the source is back, so this book gets one more
    // attempt. Clearing on `false` is harmless — `backfill` only reaches that
    // state after a successful extraction.
    conn.execute(
        "UPDATE books SET chapters_pending = ?2, chapters_index_failed = NULL WHERE id = ?1",
        params![id, i64::from(pending)],
    )?;
    Ok(())
}

/// The voice this book was last exported with, if any. Unknown books answer
/// `None` just like books that were never exported: neither has a pick to
/// reuse, and the dialog falls back to the reader's own voice.
pub fn export_voice(conn: &Connection, id: &str) -> AppResult<Option<String>> {
    Ok(conn
        .query_row("SELECT tts_export_voice FROM books WHERE id = ?1", params![id], |row| {
            row.get(0)
        })
        .optional()?
        .flatten())
}

/// Records the voice actually sent to the synthesiser. Called when a run is
/// submitted, not when it finishes: a failed or cancelled export still tells
/// us which voice the reader chose, so retrying it keeps the same sound.
pub fn set_export_voice(conn: &Connection, id: &str, voice: &str) -> AppResult<()> {
    conn.execute("UPDATE books SET tts_export_voice = ?2 WHERE id = ?1", params![id, voice])?;
    Ok(())
}

fn attach_authors(conn: &Connection, books: &mut [BookSummary]) -> AppResult<()> {
    let ids: Vec<&str> = books.iter().map(|book| book.id.as_str()).collect();
    if ids.is_empty() {
        return Ok(());
    }
    let placeholders = placeholders(ids.len());
    let mut stmt = conn.prepare(&format!(
        "SELECT ba.book_id, a.name FROM book_authors ba
           JOIN authors a ON a.id = ba.author_id
          WHERE ba.book_id IN ({placeholders})
          ORDER BY ba.position"
    ))?;
    let mut rows = stmt.query(rusqlite::params_from_iter(ids))?;
    let mut by_book: HashMap<String, Vec<String>> = HashMap::new();
    while let Some(row) = rows.next()? {
        by_book.entry(row.get(0)?).or_default().push(row.get(1)?);
    }
    // Rows arrive ordered by position, so each book's vector keeps its own
    // author order. Indexing by id keeps a whole shelf linear instead of
    // rescanning every row once per book.
    for book in books.iter_mut() {
        if let Some(names) = by_book.get_mut(&book.id) {
            book.authors = std::mem::take(names);
        }
    }
    Ok(())
}

fn attach_tags(conn: &Connection, books: &mut [BookSummary]) -> AppResult<()> {
    let ids: Vec<&str> = books.iter().map(|book| book.id.as_str()).collect();
    if ids.is_empty() {
        return Ok(());
    }
    let placeholders = placeholders(ids.len());
    let mut stmt = conn.prepare(&format!(
        "SELECT bt.book_id, t.name FROM book_tags bt
           JOIN tags t ON t.id = bt.tag_id
          WHERE bt.book_id IN ({placeholders})
          ORDER BY t.name"
    ))?;
    let mut rows = stmt.query(rusqlite::params_from_iter(ids))?;
    let mut by_book: HashMap<String, Vec<String>> = HashMap::new();
    while let Some(row) = rows.next()? {
        by_book.entry(row.get(0)?).or_default().push(row.get(1)?);
    }
    for book in books.iter_mut() {
        if let Some(names) = by_book.get_mut(&book.id) {
            book.tags = std::mem::take(names);
        }
    }
    Ok(())
}

fn placeholders(count: usize) -> String {
    std::iter::repeat_n("?", count).collect::<Vec<_>>().join(", ")
}

/// Inserts a book plus its authors, reusing author rows when the name matches.
pub fn insert(tx: &Transaction<'_>, book: &NewBook<'_>) -> AppResult<()> {
    if book.title.trim().is_empty() {
        return Err(AppError::InvalidArgument("书名不能为空".into()));
    }
    tx.execute(
        "INSERT INTO books (id, title, sort_title, subtitle, description, language, publisher, \
         identifier, format, content_hash, file_path, file_size, cover_path, added_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
        params![
            book.id,
            book.title,
            sort_key(book.title),
            book.subtitle,
            book.description,
            book.language,
            book.publisher,
            book.identifier,
            book.format.as_str(),
            book.content_hash,
            book.file_path,
            book.file_size,
            book.cover_path,
            crate::library::now_seconds(),
            crate::library::now_seconds(),
        ],
    )?;

    // One book must not link the same author twice — OPF files can repeat a
    // dc:creator, and the (book_id, author_id) unique index would reject it.
    // Keep the first occurrence's position.
    let mut seen = HashSet::new();
    for (position, name) in
        book.authors.iter().enumerate().filter(|(_, name)| seen.insert(name.as_str()))
    {
        let author_id = upsert_author(tx, name)?;
        tx.execute(
            "INSERT INTO book_authors (book_id, author_id, position) VALUES (?1, ?2, ?3)",
            params![book.id, author_id, position as i64],
        )?;
    }
    Ok(())
}

/// Returns the id of the author with this name, creating it when needed.
fn upsert_author(tx: &Transaction<'_>, name: &str) -> AppResult<String> {
    let existing: Option<String> = tx
        .query_row("SELECT id FROM authors WHERE name = ?1", params![name], |row| row.get(0))
        .ok();
    if let Some(id) = existing {
        return Ok(id);
    }
    let id = uuid::Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO authors (id, name, sort_name) VALUES (?1, ?2, ?3)",
        params![id, name, sort_key(name)],
    )?;
    Ok(id)
}

/// Files that must be removed from disk once a book row is gone.
#[derive(Debug, Default)]
pub struct DeletedFiles {
    pub book: Option<PathBuf>,
    pub cover: Option<PathBuf>,
    /// The book is read from the reader's own file. Its path is still reported
    /// for progress; the file itself must never be unlinked.
    pub external: bool,
}

/// Deletes one book **for good** and reports which files the caller should
/// unlink.
///
/// This is the irreversible half of the two-step delete: `trash` moves a book
/// out of sight, this is what runs when the reader empties the bin. Returns
/// `NotFound` when the id does not exist so the UI can say so.
fn purge_one(conn: &Connection, id: &str) -> AppResult<DeletedFiles> {
    let (book_path, cover_path): (String, Option<String>) = conn
        .query_row("SELECT file_path, cover_path FROM books WHERE id = ?1", params![id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .map_err(|_| AppError::NotFound(id.to_string()))?;

    let external = conn
        .query_row("SELECT 1 FROM external_books WHERE book_id = ?1", params![id], |_| Ok(true))
        .optional()?
        .unwrap_or(false);

    conn.execute("DELETE FROM books WHERE id = ?1", params![id])?;

    Ok(DeletedFiles {
        book: Some(PathBuf::from(book_path)),
        cover: cover_path.map(PathBuf::from),
        external,
    })
}

/// [`purge_one`], for a single id.
pub fn purge(conn: &Connection, id: &str) -> AppResult<DeletedFiles> {
    purge_one(conn, id)
}

/// Purges a batch, inside the caller's transaction.
///
/// The shelf's batch bar hands over every selected id at once; one `purge`
/// per id meant one transaction, and one fsync, per book. All or nothing: an
/// unknown id fails the batch and `with_tx` rolls the earlier deletes back,
/// rather than leaving the shelf half-deleted.
///
/// `on_progress` fires once per book, inside the transaction — before the
/// commit. That is the only place the per-book work happens, so it is the only
/// place a count can come from; the caller pre-checks every id
/// ([`ensure_existing`]) so a rollback after a reported book is not reachable
/// through the shelf's own ids.
pub fn purge_many(
    tx: &Transaction<'_>,
    ids: &[String],
    on_progress: &mut dyn FnMut(usize, usize, &str),
) -> AppResult<Vec<DeletedFiles>> {
    let mut files = Vec::with_capacity(ids.len());
    for (index, id) in ids.iter().enumerate() {
        let deleted = purge_one(tx, id)?;
        let path = deleted.book.as_deref().map(|p| p.to_string_lossy()).unwrap_or_default();
        on_progress(index + 1, ids.len(), &path);
        files.push(deleted);
    }
    Ok(files)
}

/// Moves one book to the trash.
///
/// The row, the file, the cover, the chapters, the highlights and the reading
/// position all stay exactly where they are — only `deleted_at` changes, and
/// `books_live` stops answering for it. That is what makes the operation
/// reversible, and it is also why the delete no longer has to be scary.
///
/// Returns `NotFound` for an unknown id, and is a no-op for one that is already
/// in the trash (trashing twice is what a double-click does).
pub fn trash(conn: &Connection, id: &str) -> AppResult<()> {
    let changed = conn.execute(
        "UPDATE books SET deleted_at = ?2 WHERE id = ?1 AND deleted_at IS NULL",
        params![id, crate::library::now_seconds()],
    )?;
    if changed == 0 {
        // Either it never existed or it is already trashed; both answer the
        // same way, because the shelf is already showing the state the caller
        // asked for.
        let exists: Option<i64> = conn
            .query_row("SELECT 1 FROM books WHERE id = ?1", params![id], |row| row.get(0))
            .optional()?;
        if exists.is_none() {
            return Err(AppError::NotFound(id.to_string()));
        }
    }
    Ok(())
}

/// [`trash`] for a batch, in one transaction.
pub fn trash_many(
    tx: &Transaction<'_>,
    ids: &[String],
    on_progress: &mut dyn FnMut(usize, usize, &str),
) -> AppResult<()> {
    for (index, id) in ids.iter().enumerate() {
        trash(tx, id)?;
        on_progress(index + 1, ids.len(), id);
    }
    Ok(())
}

/// Brings a book back out of the trash. Idempotent: restoring a live book is a
/// no-op rather than an error, because "make sure this is on the shelf" is the
/// thing every caller actually means.
pub fn restore(conn: &Connection, id: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE books SET deleted_at = NULL, updated_at = ?2 WHERE id = ?1",
        params![id, crate::library::now_seconds()],
    )?;
    Ok(())
}

/// [`restore`] for a batch, in one transaction.
pub fn restore_many(tx: &Transaction<'_>, ids: &[String]) -> AppResult<()> {
    for id in ids {
        restore(tx, id)?;
    }
    Ok(())
}

/// Empties the bin: purges every trashed book and reports the files to unlink.
///
/// The ids come back with the files because the caller has to be able to say
/// *what* it emptied — a count is not a record of anything.
pub fn empty_trash(tx: &Transaction<'_>) -> AppResult<(Vec<String>, Vec<DeletedFiles>)> {
    let ids: Vec<String> = tx
        .prepare("SELECT id FROM books WHERE deleted_at IS NOT NULL")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut files = Vec::with_capacity(ids.len());
    for id in &ids {
        files.push(purge_one(tx, id)?);
    }
    Ok((ids, files))
}

/// Fails with `NotFound` unless every id is on the shelf.
///
/// One `IN` query rather than a failure half-way through the batch's
/// transaction: `purge_many` reports progress as it goes, and a batch that
/// starts deleting and then rolls back would have shown the reader books as
/// deleted that are all still there. Pre-flighting keeps the all-or-nothing
/// guarantee and the progress honest at the cost of one indexed lookup.
pub fn ensure_existing(conn: &Connection, ids: &[String]) -> AppResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let placeholders = std::iter::repeat_n("?", ids.len()).collect::<Vec<_>>().join(", ");
    let sql = format!("SELECT id FROM books WHERE id IN ({placeholders})");
    let found = conn
        .prepare(&sql)?
        .query_map(rusqlite::params_from_iter(ids), |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<std::collections::HashSet<String>>>()?;
    if let Some(missing) = ids.iter().find(|id| !found.contains(*id)) {
        return Err(AppError::NotFound(missing.clone()));
    }
    Ok(())
}

/// Returns the id of the book holding this content hash, if any.
pub fn find_by_hash(conn: &Connection, hash: &str) -> AppResult<Option<(String, String)>> {
    let found = conn
        .query_row("SELECT id, title FROM books WHERE content_hash = ?1", params![hash], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .ok();
    Ok(found)
}

fn set_favorite_one(conn: &Connection, id: &str, favorite: bool) -> AppResult<()> {
    // Only a real flag change stamps the order: `book_update` and the CSV
    // restore call this on every write, and an unconditional stamp would let
    // a metadata edit push a book to the front of 最近收藏. SQLite reads the
    // CASE's `favorite` from the pre-update row, so it compares old to new.
    let changed = conn.execute(
        "UPDATE books SET favorite = ?1, \
         favorite_at = CASE WHEN favorite = ?1 THEN favorite_at \
                            WHEN ?1 = 1 THEN ?2 ELSE NULL END, \
         updated_at = ?2 WHERE id = ?3",
        params![i64::from(favorite), crate::library::now_seconds(), id],
    )?;
    if changed == 0 {
        return Err(AppError::NotFound(id.to_string()));
    }
    Ok(())
}

pub fn set_favorite(conn: &Connection, id: &str, favorite: bool) -> AppResult<()> {
    set_favorite_one(conn, id, favorite)
}

/// Marks a batch as favourite (or not), inside the caller's transaction.
///
/// Same reason as [`delete_many`]: the shelf's batch bar can hand over twenty
/// ids at once, and twenty single-row transactions is twenty fsyncs.
pub fn set_favorite_many(tx: &Transaction<'_>, ids: &[String], favorite: bool) -> AppResult<()> {
    for id in ids {
        set_favorite_one(tx, id, favorite)?;
    }
    Ok(())
}

/// Re-labels a book that is already on the shelf.
///
/// Only the label moves: `.mobi` and `.azw3` are the same container and the
/// same parser, so no byte on disk changes. The importer calls this when a
/// duplicate is re-imported as a format that has since been given its own
/// name — without it, a book imported under the old label would keep it for
/// good, since the copy in the library directory is never rewritten.
///
/// ponytail: the stored file keeps the name it was copied under (`{id}.mobi`),
/// so the column and the file name disagree until it is re-imported from
/// scratch. Rename it when something starts reading the extension back.
pub fn set_format(conn: &Connection, id: &str, format: BookFormat) -> AppResult<()> {
    let changed = conn.execute(
        "UPDATE books SET format = ?1, updated_at = ?2 WHERE id = ?3",
        params![format.as_str(), crate::library::now_seconds(), id],
    )?;
    if changed == 0 {
        return Err(AppError::NotFound(id.to_string()));
    }
    Ok(())
}

/// The editable half of a book's metadata, as the edit sheet sends it.
///
/// The whole form travels, not a diff: the sheet opens pre-filled from the book
/// and saves what is on screen. `authors` replaces the list outright.
#[derive(specta::Type, Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookMetadataPatch {
    pub title: String,
    pub subtitle: Option<String>,
    pub description: Option<String>,
    pub language: Option<String>,
    pub publisher: Option<String>,
    pub isbn: Option<String>,
    pub published_year: Option<i32>,
    /// Carried, not edited: the sheet has no field for these, and a save that
    /// dropped them would wipe the catalogue's rating every time the reader
    /// fixed a typo in the title.
    pub rating: Option<f64>,
    pub rating_count: Option<i32>,
    pub rating_source: Option<String>,
    pub douban_url: Option<String>,
    pub authors: Vec<String>,
}

impl BookMetadataPatch {
    /// Carries every field of `book` over unchanged, so a caller that edits one
    /// field does not have to spell out the other eleven.
    pub fn carry(book: &BookSummary) -> Self {
        Self {
            title: book.title.clone(),
            subtitle: book.subtitle.clone(),
            description: book.description.clone(),
            language: book.language.clone(),
            publisher: book.publisher.clone(),
            isbn: book.isbn.clone(),
            published_year: book.published_year,
            rating: book.rating,
            rating_count: book.rating_count,
            rating_source: book.rating_source.clone(),
            douban_url: book.douban_url.clone(),
            authors: book.authors.clone(),
        }
    }
}

/// An empty or whitespace-only field is stored as "no value" rather than as an
/// empty string, so clearing a field in the sheet reads back as absent instead
/// of as a blank line the card would still have to draw.
fn blank_to_none(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|text| !text.is_empty())
}

/// Rewrites the metadata the edit sheet exposes.
///
/// Three tables are involved — `books`, `authors`, `book_authors` — so this
/// takes a transaction: a failure partway would otherwise leave a book whose
/// author links no longer match its title.
///
/// Author rows are shared between books, so the links are dropped and rebuilt
/// (reusing the row whenever a name still matches). A rebuild can strand the
/// author a book no longer names; those rows go with it, rather than stay
/// behind for the sort index to keep carrying.
pub fn update_metadata(tx: &Transaction<'_>, id: &str, patch: &BookMetadataPatch) -> AppResult<()> {
    let title = patch.title.trim();
    if title.is_empty() {
        return Err(AppError::InvalidArgument("书名不能为空".into()));
    }
    let authors: Vec<&str> =
        patch.authors.iter().map(|name| name.trim()).filter(|name| !name.is_empty()).collect();

    let changed = tx.execute(
        "UPDATE books SET title = ?1, sort_title = ?2, subtitle = ?3, description = ?4, \
         language = ?5, publisher = ?6, isbn = ?7, published_year = ?8, rating = ?9, \
         rating_count = ?10, rating_source = ?11, douban_url = ?12, updated_at = ?13 \
         WHERE id = ?14",
        params![
            title,
            sort_key(title),
            blank_to_none(patch.subtitle.as_deref()),
            blank_to_none(patch.description.as_deref()),
            blank_to_none(patch.language.as_deref()),
            blank_to_none(patch.publisher.as_deref()),
            blank_to_none(patch.isbn.as_deref()),
            patch.published_year,
            patch.rating,
            patch.rating_count,
            blank_to_none(patch.rating_source.as_deref()),
            blank_to_none(patch.douban_url.as_deref()),
            crate::library::now_seconds(),
            id,
        ],
    )?;
    if changed == 0 {
        return Err(AppError::NotFound(id.to_string()));
    }

    tx.execute("DELETE FROM book_authors WHERE book_id = ?1", params![id])?;
    let mut seen = HashSet::new();
    for (position, name) in authors.iter().enumerate().filter(|(_, name)| seen.insert(**name)) {
        let author_id = upsert_author(tx, name)?;
        tx.execute(
            "INSERT INTO book_authors (book_id, author_id, position) VALUES (?1, ?2, ?3)",
            params![id, author_id, position as i64],
        )?;
    }
    tx.execute("DELETE FROM authors WHERE id NOT IN (SELECT author_id FROM book_authors)", [])?;
    Ok(())
}

/// Points a book at an already-written cover file, after import.
/// Takes the picture away. Used by undo, where the write being reversed was the
/// one that added it.
pub fn clear_cover(conn: &Connection, id: &str) -> AppResult<()> {
    let changed = conn.execute(
        "UPDATE books SET cover_path = NULL, updated_at = ?1 WHERE id = ?2",
        params![crate::library::now_seconds(), id],
    )?;
    if changed == 0 {
        return Err(AppError::NotFound(id.to_string()));
    }
    Ok(())
}

pub fn set_cover(conn: &Connection, id: &str, cover_path: &str) -> AppResult<()> {
    let changed = conn.execute(
        "UPDATE books SET cover_path = ?1, updated_at = ?2 WHERE id = ?3",
        params![cover_path, crate::library::now_seconds(), id],
    )?;
    if changed == 0 {
        return Err(AppError::NotFound(id.to_string()));
    }
    Ok(())
}

/// Records a reading position, clamped to `0..=1`, and bumps `last_read_at`.
///
/// `location` is the opaque anchor of an engine that cannot resume from a
/// fraction alone (a CFI for foliate). `None` leaves the stored anchor alone —
/// the prose path never has one and must not clear the Kindle one.
pub fn set_progress(
    conn: &Connection,
    id: &str,
    progress: f64,
    location: Option<&str>,
) -> AppResult<()> {
    let progress = progress.clamp(0.0, 1.0);
    let changed = conn.execute(
        "UPDATE books \
         SET progress = ?1, last_read_at = ?2, updated_at = ?2, \
             location = COALESCE(?3, location) \
         WHERE id = ?4",
        params![progress, crate::library::now_seconds(), location, id],
    )?;
    if changed == 0 {
        return Err(AppError::NotFound(id.to_string()));
    }
    Ok(())
}

/// The stored source file and its format, used to build chapters on demand for
/// books imported before the reader engine existed.
pub fn source(conn: &Connection, id: &str) -> AppResult<(String, BookFormat)> {
    let (path, format) = conn
        .query_row("SELECT file_path, format FROM books WHERE id = ?1", params![id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|_| AppError::NotFound(id.to_string()))?;
    Ok((path, parse_format(&format)?))
}

/// What the reader needs to decide whether a missing file can be pointed at a
/// new location. `path` is the last path we recorded — for an in-place book it
/// is the reader's own path, so showing it is fine; for a copied book it is
/// only used by the error card's details, never offered as a relink target.
#[derive(specta::Type, Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookSourceStatus {
    pub path: String,
    pub exists: bool,
    pub external: bool,
}

/// The identity checked before a relink. Kept separate from `BookSourceStatus`
/// because `content_hash` is the book's private identity, not reader-facing UI.
pub(crate) struct SourceIdentity {
    pub content_hash: String,
    pub external: bool,
}

pub fn source_status(conn: &Connection, id: &str) -> AppResult<BookSourceStatus> {
    let path: String = conn
        .query_row("SELECT file_path FROM books WHERE id = ?1", params![id], |row| row.get(0))
        .optional()?
        .ok_or_else(|| AppError::NotFound(id.to_string()))?;
    let external = conn
        .query_row("SELECT 1 FROM external_books WHERE book_id = ?1", params![id], |_| Ok(true))
        .optional()?
        .unwrap_or(false);
    Ok(BookSourceStatus { exists: Path::new(&path).is_file(), external, path })
}

pub(crate) fn source_identity(conn: &Connection, id: &str) -> AppResult<SourceIdentity> {
    let (content_hash, external): (String, bool) = conn
        .query_row(
            "SELECT b.content_hash, EXISTS (SELECT 1 FROM external_books e \
             WHERE e.book_id = b.id) FROM books b WHERE b.id = ?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| AppError::NotFound(id.to_string()))?;
    Ok(SourceIdentity { content_hash, external })
}

/// Rewrites only the path. The external marker stays: a book that was read
/// from the reader's own file must never become one whose file we may unlink.
pub fn relink_source(conn: &Connection, id: &str, path: &str) -> AppResult<()> {
    let changed =
        conn.execute("UPDATE books SET file_path = ?1 WHERE id = ?2", params![path, id])?;
    if changed == 0 {
        return Err(AppError::NotFound(id.to_string()));
    }
    Ok(())
}

fn parse_format(value: &str) -> AppResult<BookFormat> {
    match value {
        "epub" => Ok(BookFormat::Epub),
        "pdf" => Ok(BookFormat::Pdf),
        "mobi" => Ok(BookFormat::Mobi),
        "azw" => Ok(BookFormat::Azw),
        "azw3" => Ok(BookFormat::Azw3),
        "prc" => Ok(BookFormat::Prc),
        "fb2" => Ok(BookFormat::Fb2),
        "cbz" => Ok(BookFormat::Cbz),
        "markdown" => Ok(BookFormat::Markdown),
        "txt" => Ok(BookFormat::Text),
        other => Err(AppError::UnsupportedFormat(other.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::migrations;
    use crate::document::RawChapter;
    use crate::library::chapters;

    fn seed() -> Connection {
        let mut conn = Connection::open_in_memory().expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;").expect("pragma");
        migrations::migrate(&mut conn).expect("migrate");
        conn
    }

    fn add(conn: &Connection, id: &str, title: &str, authors: &[&str], hash: &str) {
        add_as(conn, id, title, authors, hash, BookFormat::Epub, 1024);
    }

    /// The same insert with the two columns the shelf's newer orders read —
    /// the format and the size on disk — under the test's own control.
    fn add_as(
        conn: &Connection,
        id: &str,
        title: &str,
        authors: &[&str],
        hash: &str,
        format: BookFormat,
        file_size: i64,
    ) {
        let owned: Vec<String> = authors.iter().map(|a| a.to_string()).collect();
        let tx = conn.unchecked_transaction().expect("tx");
        insert(
            &tx,
            &NewBook {
                id,
                title,
                subtitle: None,
                description: None,
                language: Some("zh"),
                publisher: None,
                identifier: None,
                format,
                content_hash: hash,
                file_path: &format!("/books/{id}.{}", format.extension()),
                file_size,
                cover_path: None,
                authors: &owned,
            },
        )
        .expect("insert");
        tx.commit().expect("commit");
    }

    #[test]
    fn source_status_and_relink_keep_external_books_safe() {
        let conn = seed();
        add(&conn, "b1", "反抗者", &[], "h1");
        conn.execute("INSERT INTO external_books (book_id) VALUES (?1)", params!["b1"])
            .expect("mark external");

        let before = source_status(&conn, "b1").expect("status");
        assert!(!before.exists);
        assert!(before.external);
        assert_eq!(before.path, "/books/b1.epub");

        relink_source(&conn, "b1", "/moved/反抗者.epub").expect("relink");
        let after = source_status(&conn, "b1").expect("status");
        assert_eq!(after.path, "/moved/反抗者.epub");
        assert!(after.external, "重定位不能丢掉删除保护");
        let identity = source_identity(&conn, "b1").expect("identity");
        assert_eq!(identity.content_hash, "h1");
        assert!(identity.external);
    }

    #[test]
    fn source_filters_and_facets_split_in_place_from_copied_books() {
        let conn = seed();
        add(&conn, "b1", "反抗者", &[], "h1");
        add(&conn, "b2", "局外人", &[], "h2");
        conn.execute("INSERT INTO external_books (book_id) VALUES (?1)", params!["b1"])
            .expect("mark external");

        let in_place = list(&conn, &BookQuery { external: Some(true), ..Default::default() })
            .expect("list external");
        assert_eq!(in_place.iter().map(|b| b.id.as_str()).collect::<Vec<_>>(), vec!["b1"]);

        let copied = list(&conn, &BookQuery { external: Some(false), ..Default::default() })
            .expect("list copied");
        assert_eq!(copied.iter().map(|b| b.id.as_str()).collect::<Vec<_>>(), vec!["b2"]);

        let all = facets(&conn, &BookQuery::default()).expect("facets");
        assert_eq!(
            all.sources,
            vec![
                Facet { value: "external".into(), count: 1 },
                Facet { value: "copied".into(), count: 1 },
            ]
        );
        // The chip's count ignores its own dimension, like every other facet.
        let narrowed = facets(&conn, &BookQuery { external: Some(true), ..Default::default() })
            .expect("facets");
        assert_eq!(narrowed.sources, all.sources);
    }

    #[test]
    fn list_reports_whether_an_in_place_file_is_still_there() {
        let dir = crate::document::fixture::temp_dir("source-exists");
        let conn = seed();
        add(&conn, "b1", "反抗者", &[], "h1");
        add(&conn, "b2", "局外人", &[], "h2");
        let present = dir.join("present.epub");
        std::fs::write(&present, b"here").expect("present");
        conn.execute(
            "UPDATE books SET file_path = ?1 WHERE id = 'b1'",
            [present.to_string_lossy().as_ref()],
        )
        .expect("path");
        conn.execute("INSERT INTO external_books (book_id) VALUES (?1)", params!["b1"])
            .expect("mark b1");
        conn.execute("INSERT INTO external_books (book_id) VALUES (?1)", params!["b2"])
            .expect("mark b2");

        let rows = list(&conn, &BookQuery::default()).expect("list");
        let b1 = rows.iter().find(|b| b.id == "b1").expect("b1");
        let b2 = rows.iter().find(|b| b.id == "b2").expect("b2");
        assert!(b1.external && b1.source_exists, "原文件还在");
        assert!(b2.external && !b2.source_exists, "原文件已缺失");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn inserted_books_come_back_with_their_authors() {
        let conn = seed();
        add(&conn, "b1", "三体", &["刘慈欣"], "h1");
        add(&conn, "b2", "球状闪电", &["刘慈欣", "某人"], "h2");

        let books = list(&conn, &BookQuery::default()).expect("list");
        assert_eq!(books.len(), 2);
        let first = books.iter().find(|b| b.id == "b2").expect("b2");
        assert_eq!(first.authors, ["刘慈欣", "某人"], "作者顺序必须保留");
    }

    #[test]
    fn grouped_authors_and_tags_land_on_their_own_book() {
        let conn = seed();
        add(&conn, "b1", "三体", &["甲", "乙"], "h1");
        add(&conn, "b2", "球状闪电", &["乙"], "h2");
        conn.execute("INSERT INTO tags (id, name) VALUES ('t1', 'a'), ('t2', 'b')", [])
            .expect("tags");
        conn.execute(
            "INSERT INTO book_tags (book_id, tag_id) VALUES ('b1', 't2'), ('b1', 't1'), ('b2', 't1')",
            [],
        )
        .expect("book tags");

        let books = list(&conn, &BookQuery::default()).expect("list");
        let first = books.iter().find(|book| book.id == "b1").expect("b1");
        assert_eq!(first.authors, ["甲", "乙"]);
        assert_eq!(first.tags, ["a", "b"]);
        let second = books.iter().find(|book| book.id == "b2").expect("b2");
        assert_eq!(second.authors, ["乙"]);
        assert_eq!(second.tags, ["a"]);
    }

    #[test]
    fn export_voice_round_trips_without_touching_metadata() {
        let conn = seed();
        add(&conn, "b1", "三体", &["刘慈欣"], "h1");
        assert_eq!(export_voice(&conn, "b1").expect("read"), None);
        assert_eq!(export_voice(&conn, "missing").expect("read"), None);

        set_export_voice(&conn, "b1", "zh-CN-YunjianNeural").expect("write");
        assert_eq!(
            export_voice(&conn, "b1").expect("read").as_deref(),
            Some("zh-CN-YunjianNeural")
        );
        // Updating a preference must not look like an edit to the book itself.
        let book = get(&conn, "b1").expect("get").expect("b1");
        let before = book.updated_at;
        set_export_voice(&conn, "b1", "custom").expect("rewrite");
        let book = get(&conn, "b1").expect("get").expect("b1");
        assert_eq!(book.updated_at, before);
        assert_eq!(export_voice(&conn, "b1").expect("read").as_deref(), Some("custom"));
    }

    #[test]
    fn repeated_authors_are_linked_once() {
        let conn = seed();
        // Some OPF files list the same dc:creator twice. The unique index on
        // (book_id, author_id) used to reject the whole import.
        add(&conn, "b1", "短经典", &["威廉·特雷弗", "彼得·施塔姆", "威廉·特雷弗"], "h1");

        let book = get(&conn, "b1").expect("get").expect("b1");
        assert_eq!(book.authors, ["威廉·特雷弗", "彼得·施塔姆"], "重复作者只保留首次出现");
    }

    #[test]
    fn sort_keys_strip_leading_articles() {
        assert_eq!(sort_key("The Rust Book"), "rust book");
        assert_eq!(sort_key("An Introduction"), "introduction");
        assert_eq!(sort_key("三体"), "三体");
    }

    #[test]
    fn search_matches_titles_and_authors() {
        let conn = seed();
        add(&conn, "b1", "三体", &["刘慈欣"], "h1");
        add(&conn, "b2", "Dune", &["Frank Herbert"], "h2");

        let by_title =
            list(&conn, &BookQuery { search: Some("dune".into()), ..Default::default() })
                .expect("list");
        assert_eq!(by_title.len(), 1);
        assert_eq!(by_title[0].id, "b2");

        let by_author =
            list(&conn, &BookQuery { search: Some("刘慈欣".into()), ..Default::default() })
                .expect("list");
        assert_eq!(by_author.len(), 1);
        assert_eq!(by_author[0].id, "b1");
    }

    #[test]
    fn search_matches_pinyin_initials_and_full_pinyin() {
        let conn = seed();
        add(&conn, "b1", "金色梦乡", &["伊坂幸太郎"], "h1");
        add(&conn, "b2", "三体", &["刘慈欣"], "h2");
        add(&conn, "b3", "无剧本的巴菲特和芒格", &["赵林"], "h3");

        let ids = |term: &str| -> Vec<String> {
            list(&conn, &BookQuery { search: Some(term.into()), ..Default::default() })
                .expect("list")
                .into_iter()
                .map(|book| book.id)
                .collect()
        };
        assert_eq!(ids("jsmx"), ["b1"], "书名首字母");
        assert_eq!(ids("jinse"), ["b1"], "书名全拼");
        assert_eq!(ids("JSMX"), ["b1"], "大写照样命中");
        assert_eq!(ids("lcx"), ["b2"], "作者首字母");
        assert_eq!(ids("liucixin"), ["b2"], "作者全拼");
        assert_eq!(ids("st"), ["b2"], "三体的首字母");
        assert!(ids("zzzz").is_empty(), "不相关的字母不命中");
        // IME syllable separators are dropped before the pinyin match.
        assert_eq!(ids("ba'fei'te"), ["b3"], "单引号分隔的拼音");
        assert_eq!(ids("ba fei te"), ["b3"], "空格分隔的拼音");

        // Both the count and the facet pass go through the same clause, so
        // they must agree with the list.
        let query = BookQuery { search: Some("jsmx".into()), ..Default::default() };
        assert_eq!(count(&conn, &query).expect("count"), 1);
        let counts = facets(&conn, &query).expect("facets");
        assert_eq!(counts.status.iter().map(|facet| facet.count).sum::<i64>(), 1);
    }

    #[test]
    fn like_wildcards_in_the_search_box_are_escaped() {
        let conn = seed();
        add(&conn, "b1", "三体", &[], "h1");

        // A bare `%` must not collapse to "match everything".
        let all = list(&conn, &BookQuery { search: Some("%".into()), ..Default::default() })
            .expect("list");
        assert_eq!(all.len(), 0, "% 必须被转义而不是当通配符");
    }

    #[test]
    fn author_sort_orders_by_the_first_author() {
        let conn = seed();
        add(&conn, "b1", "Zed", &["Zoe"], "h1");
        add(&conn, "b2", "Alpha", &["Adam"], "h2");

        let books = list(&conn, &BookQuery { sort: LibrarySort::AuthorAsc, ..Default::default() })
            .expect("list");
        assert_eq!(books[0].id, "b2");
    }

    /// 文件大小排序按它命名的列排，而不是按书名或加入时间串列。
    #[test]
    fn size_sort_orders_by_file_size() {
        let conn = seed();
        add_as(&conn, "b1", "最大的 txt", &[], "h1", BookFormat::Text, 9_000_000);
        add_as(&conn, "b2", "最小的 epub", &[], "h2", BookFormat::Epub, 900);
        add_as(&conn, "b3", "中间的 pdf", &[], "h3", BookFormat::Pdf, 50_000);

        let by_size = list(&conn, &BookQuery { sort: LibrarySort::SizeDesc, ..Default::default() })
            .expect("list");
        let ids: Vec<&str> = by_size.iter().map(|b| b.id.as_str()).collect();
        assert_eq!(ids, ["b1", "b3", "b2"], "从大到小");
    }

    /// Ties fall back to the title, so same-size books come back in a readable
    /// order rather than SQLite's own.
    #[test]
    fn size_sort_breaks_ties_by_title() {
        let conn = seed();
        add_as(&conn, "b1", "Zebra", &[], "h1", BookFormat::Epub, 4096);
        add_as(&conn, "b2", "apple", &[], "h2", BookFormat::Epub, 4096);

        let books = list(&conn, &BookQuery { sort: LibrarySort::SizeDesc, ..Default::default() })
            .expect("list");
        let ids: Vec<&str> = books.iter().map(|b| b.id.as_str()).collect();
        assert_eq!(ids, ["b2", "b1"], "同尺寸时按书名");
    }

    /// 进度排序：进度高的在前，没读过的（进度相同）沉底并按阅读时间回退。
    #[test]
    fn progress_sort_puts_the_furthest_along_first() {
        let conn = seed();
        add(&conn, "b1", "刚开始", &[], "h1");
        add(&conn, "b2", "快读完", &[], "h2");
        add(&conn, "b3", "读完了", &[], "h3");
        add(&conn, "b4", "没动过", &[], "h4");
        conn.execute("UPDATE books SET progress = 0.1, last_read_at = 100 WHERE id = 'b1'", [])
            .expect("touch");
        conn.execute("UPDATE books SET progress = 0.8, last_read_at = 200 WHERE id = 'b2'", [])
            .expect("touch");
        conn.execute("UPDATE books SET progress = 1.0 WHERE id = 'b3'", []).expect("touch");

        let books =
            list(&conn, &BookQuery { sort: LibrarySort::ProgressDesc, ..Default::default() })
                .expect("list");
        let ids: Vec<&str> = books.iter().map(|b| b.id.as_str()).collect();
        assert_eq!(ids, ["b3", "b2", "b1", "b4"], "进度从高到低，未读沉底");
    }

    #[test]
    fn favorite_at_sort_puts_the_last_star_first() {
        let conn = seed();
        add(&conn, "b1", "先收藏", &[], "h1");
        add(&conn, "b2", "后收藏", &[], "h2");
        add(&conn, "b3", "没收藏", &[], "h3");
        set_favorite(&conn, "b1", true).expect("favorite");
        set_favorite(&conn, "b2", true).expect("favorite");
        // `now_seconds` can be equal inside one test, so pin the stamps.
        conn.execute("UPDATE books SET favorite_at = 100 WHERE id = 'b1'", []).expect("stamp");
        conn.execute("UPDATE books SET favorite_at = 200 WHERE id = 'b2'", []).expect("stamp");

        let books =
            list(&conn, &BookQuery { sort: LibrarySort::FavoriteAtDesc, ..Default::default() })
                .expect("list");
        let ids: Vec<&str> = books.iter().map(|b| b.id.as_str()).collect();
        assert_eq!(ids, ["b2", "b1", "b3"], "最近收藏优先，未收藏的沉底");
    }

    #[test]
    fn only_a_real_favorite_change_stamps_the_order() {
        let conn = seed();
        add(&conn, "b1", "书", &[], "h1");
        set_favorite(&conn, "b1", true).expect("favorite");
        // A fixed stamp far from now makes an accidental re-stamp visible.
        conn.execute("UPDATE books SET favorite_at = 100 WHERE id = 'b1'", []).expect("stamp");

        set_favorite(&conn, "b1", true).expect("repeat star");
        conn.execute("UPDATE books SET progress = 0.5 WHERE id = 'b1'", []).expect("progress");
        assert_eq!(get(&conn, "b1").expect("get").expect("book").favorite_at, Some(100));

        set_favorite(&conn, "b1", false).expect("unfavorite");
        assert_eq!(get(&conn, "b1").expect("get").expect("book").favorite_at, None);
    }

    #[test]
    fn favorites_and_recent_filters_narrow_the_shelf() {
        let conn = seed();
        add(&conn, "b1", "未读", &[], "h1");
        add(&conn, "b2", "在读", &[], "h2");
        set_favorite(&conn, "b2", true).expect("favorite");
        conn.execute("UPDATE books SET last_read_at = 500 WHERE id = 'b2'", []).expect("touch");

        let favorites =
            list(&conn, &BookQuery { filter: LibraryFilter::Favorites, ..Default::default() })
                .expect("list");
        assert_eq!(favorites.len(), 1);
        assert_eq!(favorites[0].id, "b2");

        let recent =
            list(&conn, &BookQuery { filter: LibraryFilter::Recent, ..Default::default() })
                .expect("list");
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].id, "b2");
    }

    #[test]
    fn the_tag_filter_narrows_the_shelf_case_insensitively() {
        let conn = seed();
        add(&conn, "b1", "三体", &[], "h1");
        add(&conn, "b2", "Dune", &[], "h2");
        conn.execute("INSERT INTO tags (id, name) VALUES ('t1', '科幻'), ('t2', 'Novel')", [])
            .expect("tags");
        conn.execute(
            "INSERT INTO book_tags (book_id, tag_id) VALUES ('b1', 't1'), ('b2', 't2')",
            [],
        )
        .expect("book_tags");

        let sci_fi = list(&conn, &BookQuery { tag: Some("科幻".into()), ..Default::default() })
            .expect("list");
        assert_eq!(sci_fi.len(), 1);
        assert_eq!(sci_fi[0].id, "b1");

        // Spelling must not decide whether a label is found.
        let novel = list(&conn, &BookQuery { tag: Some("novel".into()), ..Default::default() })
            .expect("list");
        assert_eq!(novel.len(), 1);
        assert_eq!(novel[0].id, "b2");

        // A blank tag is not a filter, it is no filter.
        let all =
            list(&conn, &BookQuery { tag: Some("  ".into()), ..Default::default() }).expect("list");
        assert_eq!(all.len(), 2);
    }

    #[test]
    fn untagged_narrows_to_books_with_no_label() {
        let conn = seed();
        add(&conn, "b1", "三体", &[], "h1");
        add(&conn, "b2", "Dune", &[], "h2");
        conn.execute("INSERT INTO tags (id, name) VALUES ('t', '科幻')", []).expect("tag");
        conn.execute("INSERT INTO book_tags (book_id, tag_id) VALUES ('b2', 't')", [])
            .expect("label");

        let query = BookQuery { untagged: true, ..Default::default() };
        let books = list(&conn, &query).expect("list");
        assert_eq!(books.len(), 1, "只有无标签的那本留下");
        assert_eq!(books[0].id, "b1");

        let counts = facets(&conn, &query).expect("facets");
        assert_eq!(counts.untagged_count, 1, "chip 数字在自身筛选打开时仍是可作选择的数");
        assert_eq!(
            counts.formats.iter().map(|f| f.count).sum::<i64>(),
            1,
            "其余维度的计数也跟着收窄，点下去不会落空"
        );
    }

    #[test]
    fn missing_field_narrowings_count_with_their_own_filter_cleared() {
        let conn = seed();
        add(&conn, "b1", "有作者有简介", &["刘慈欣"], "h1");
        add(&conn, "b2", "无作者", &[], "h2");
        conn.execute(
            "UPDATE books SET description = '简介', publisher = '出版社' WHERE id = 'b1'",
            [],
        )
        .expect("fill");
        // Whitespace is as empty as NULL: a field the sheet cleared reads blank.
        conn.execute("UPDATE books SET description = '   ' WHERE id = 'b2'", []).expect("blank");

        let no_authors = BookQuery { no_authors: true, ..Default::default() };
        let books = list(&conn, &no_authors).expect("list");
        assert_eq!(books.len(), 1);
        assert_eq!(books[0].id, "b2");
        let counts = facets(&conn, &no_authors).expect("facets");
        assert_eq!(counts.no_authors_count, 1, "自身筛选打开时仍是可作选择的数");
        assert_eq!(counts.no_description_count, 1, "另一维只算剩下的");
        assert_eq!(counts.no_publisher_count, 1);

        let no_description = BookQuery { no_description: true, ..Default::default() };
        let books = list(&conn, &no_description).expect("list");
        assert_eq!(books.len(), 1);
        assert_eq!(books[0].id, "b2");

        let no_publisher = BookQuery { no_publisher: true, ..Default::default() };
        let books = list(&conn, &no_publisher).expect("list");
        assert_eq!(books.len(), 1);
        assert_eq!(books[0].id, "b2");

        // Two 资料 chips combine with AND: b2 lacks both.
        let both = BookQuery { no_authors: true, no_description: true, ..Default::default() };
        assert_eq!(list(&conn, &both).expect("list").len(), 1);
    }

    #[test]
    fn deleting_removes_the_row_and_reports_its_files() {
        let conn = seed();
        add(&conn, "b1", "三体", &["刘慈欣"], "h1");

        let deleted = &purge(&conn, "b1").expect("delete");
        assert_eq!(deleted.book.as_deref(), Some(Path::new("/books/b1.epub")));
        assert!(find_by_hash(&conn, "h1").expect("query").is_none());
    }

    #[test]
    fn deleting_an_unknown_id_is_not_found() {
        let conn = seed();
        assert!(matches!(&purge(&conn, "nope"), Err(AppError::NotFound(_))));
        assert!(matches!(set_favorite(&conn, "nope", true), Err(AppError::NotFound(_))));
    }

    #[test]
    fn deleting_many_removes_every_row_in_one_pass() {
        let conn = seed();
        add(&conn, "b1", "三体", &[], "h1");
        add(&conn, "b2", "Dune", &[], "h2");
        add(&conn, "b3", "留下", &[], "h3");

        let mut seen: Vec<(usize, usize)> = Vec::new();
        let tx = conn.unchecked_transaction().expect("transaction");
        let files = &purge_many(&tx, &["b1".into(), "b2".into()], &mut |done, total, _| {
            seen.push((done, total));
        })
        .expect("delete many");
        tx.commit().expect("commit");

        assert_eq!(seen, [(1, 2), (2, 2)]);
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].book.as_deref(), Some(Path::new("/books/b1.epub")));
        assert!(find_by_hash(&conn, "h1").expect("query").is_none());
        assert!(find_by_hash(&conn, "h2").expect("query").is_none());
        assert!(find_by_hash(&conn, "h3").expect("query").is_some());
    }

    /// The batch is all or nothing. An unknown id fails it, and the caller's
    /// `with_tx` rolls the earlier deletes back — reproduced here by dropping
    /// the transaction instead of committing it, which is what `with_tx` does
    /// when `f` returns `Err`.
    #[test]
    fn a_batch_with_one_unknown_id_leaves_every_row_alone() {
        let conn = seed();
        add(&conn, "b1", "三体", &[], "h1");
        add(&conn, "b2", "Dune", &[], "h2");

        let tx = conn.unchecked_transaction().expect("transaction");
        let outcome =
            &purge_many(&tx, &["b1".into(), "nope".into(), "b2".into()], &mut |_, _, _| {});
        assert!(matches!(outcome, Err(AppError::NotFound(_))));
        drop(tx);

        assert!(find_by_hash(&conn, "h1").expect("query").is_some());
        assert!(find_by_hash(&conn, "h2").expect("query").is_some());
    }

    /// The pre-flight that keeps reported progress honest: it fails before
    /// `delete_many` deletes anything, naming the first id the shelf does not
    /// have — the same error the batch itself would have produced.
    #[test]
    fn the_pre_flight_names_the_first_missing_id() {
        let conn = seed();
        add(&conn, "b1", "三体", &[], "h1");

        assert!(ensure_existing(&conn, &["b1".into()]).is_ok());
        assert!(ensure_existing(&conn, &[]).is_ok());
        let missing = ensure_existing(&conn, &["b1".into(), "gone".into()]);
        assert!(matches!(missing, Err(AppError::NotFound(id)) if id == "gone"));
    }

    #[test]
    fn favouriting_many_touches_every_id_in_one_pass() {
        let conn = seed();
        add(&conn, "b1", "三体", &[], "h1");
        add(&conn, "b2", "Dune", &[], "h2");
        add(&conn, "b3", "未标", &[], "h3");

        let tx = conn.unchecked_transaction().expect("transaction");
        set_favorite_many(&tx, &["b1".into(), "b2".into()], true).expect("favourite many");
        tx.commit().expect("commit");

        assert_eq!(stats(&conn).expect("stats").favorites, 2);
    }

    #[test]
    fn stats_count_the_shelf_by_state() {
        let conn = seed();
        assert_eq!(stats(&conn).expect("stats"), LibraryStats::default());

        add(&conn, "b1", "未读", &[], "h1");
        add(&conn, "b2", "在读", &[], "h2");
        add(&conn, "b3", "读完", &[], "h3");
        set_favorite(&conn, "b1", true).expect("favorite");
        conn.execute("UPDATE books SET last_read_at = 1, progress = 0.4 WHERE id = 'b2'", [])
            .expect("touch");
        conn.execute("UPDATE books SET last_read_at = 2, progress = 1.0 WHERE id = 'b3'", [])
            .expect("touch");

        assert_eq!(
            stats(&conn).expect("stats"),
            LibraryStats { total: 3, favorites: 1, reading: 1, finished: 1, trashed: 0 }
        );

        // Opening a book and closing it without turning a page is not 在读.
        // `last_read_at` alone counted it, and on a real 39-book shelf that
        // made 27 of them 在读 — a number the reader could not act on.
        add(&conn, "b4", "只打开过", &[], "h4");
        conn.execute("UPDATE books SET last_read_at = 3, progress = 0 WHERE id = 'b4'", [])
            .expect("touch");

        assert_eq!(
            stats(&conn).expect("stats"),
            LibraryStats { total: 4, favorites: 1, reading: 1, finished: 1, trashed: 0 }
        );
    }

    #[test]
    fn books_needing_chapters_are_listed_until_their_text_lands() {
        let conn = seed();
        add(&conn, "b1", "三体", &[], "h1");
        add(&conn, "b2", "Dune", &[], "h2");
        assert_eq!(books_needing_chapters(&conn, None).expect("query"), ["b1", "b2"]);

        let tx = conn.unchecked_transaction().expect("tx");
        chapters::insert(&tx, "b1", &[RawChapter { title: None, paragraphs: vec!["正文".into()] }])
            .expect("insert chapters");
        tx.commit().expect("commit");

        assert_eq!(books_needing_chapters(&conn, None).expect("query"), ["b2"]);
        assert!(books_needing_chapters(&conn, Some("b1")).expect("query").is_empty());
    }

    #[test]
    fn a_deferred_pdf_is_listed_even_though_its_page_index_exists() {
        // The index is rows, so "has no chapters" cannot see a PDF whose text
        // was deferred. Without the flag in this query a library-wide search
        // would walk straight past such a book and report no hits for text that
        // is sitting right there in the file.
        let conn = seed();
        add(&conn, "b1", "规范", &[], "h1");
        add(&conn, "b2", "Dune", &[], "h2");
        let tx = conn.unchecked_transaction().expect("tx");
        chapters::insert(&tx, "b1", &[RawChapter { title: None, paragraphs: Vec::new() }])
            .expect("insert chapters");
        tx.commit().expect("commit");

        assert_eq!(books_needing_chapters(&conn, None).expect("query"), ["b2"]);
        assert!(pending_chapters(&conn).expect("query").is_empty());

        set_chapters_pending(&conn, "b1", true).expect("flag");
        assert!(chapters_pending(&conn, "b1").expect("query"));
        assert_eq!(books_needing_chapters(&conn, None).expect("query"), ["b1", "b2"]);
        assert_eq!(pending_chapters(&conn).expect("query"), ["b1"]);

        // `pending_chapters` is the narrower queue: b2 has no chapters at all
        // and is healed when someone opens it, not by the importer.
        set_chapters_pending(&conn, "b1", false).expect("clear");
        assert!(!chapters_pending(&conn, "b1").expect("query"));
        assert!(pending_chapters(&conn).expect("query").is_empty());
    }

    #[test]
    fn cover_path_is_none_for_books_without_a_cover() {
        let conn = seed();
        add(&conn, "b1", "无封面", &[], "h1");
        assert_eq!(cover_path(&conn, "b1").expect("query"), None);
        assert_eq!(cover_path(&conn, "missing").expect("query"), None);
    }

    /// 🔴 The URL is the only thing the webview keys its image cache on. A
    /// replacement writes a new file behind the same id, so if the URL stayed
    /// put the shelf would keep showing the old picture forever — which is
    /// exactly what happened: the file on disk was the catalogue's cover and
    /// the card still showed the 3-D mock-up.
    #[test]
    fn a_cover_url_changes_when_the_picture_does() {
        let conn = seed();
        add(&conn, "b1", "有封面", &[], "h1");
        set_cover(&conn, "b1", "/lib/covers/b1.png").expect("cover");

        let first = get(&conn, "b1").expect("query").expect("book").cover_url.expect("url");
        assert!(first.contains("?v="), "版本必须在 URL 里：{first}");

        // `updated_at` has one-second resolution, so two writes in the same
        // second would keep the URL. Bump it the way a later save would.
        conn.execute("UPDATE books SET updated_at = updated_at + 60 WHERE id = 'b1'", [])
            .expect("bump");

        let second = get(&conn, "b1").expect("query").expect("book").cover_url.expect("url");
        assert_ne!(first, second, "换了图就该换 URL");
    }

    #[test]
    fn duplicate_hashes_are_rejected_by_the_database() {
        let conn = seed();
        add(&conn, "b1", "第一本", &[], "same");
        assert!(add_tx(&conn, "b2", "第二本", "same").is_err());
    }

    fn add_tx(conn: &Connection, id: &str, title: &str, hash: &str) -> AppResult<()> {
        let tx = conn.unchecked_transaction()?;
        insert(
            &tx,
            &NewBook {
                id,
                title,
                subtitle: None,
                description: None,
                language: None,
                publisher: None,
                identifier: None,
                format: BookFormat::Epub,
                content_hash: hash,
                file_path: "p",
                file_size: 1,
                cover_path: None,
                authors: &[],
            },
        )?;
        tx.commit()?;
        Ok(())
    }

    /// A patch carrying only what the test under it cares about; every other
    /// field starts empty, which is also how the sheet's untouched fields look.
    fn draft(title: &str, authors: &[&str]) -> BookMetadataPatch {
        BookMetadataPatch {
            title: title.into(),
            subtitle: None,
            description: None,
            language: None,
            publisher: None,
            isbn: None,
            published_year: None,
            rating: None,
            rating_count: None,
            rating_source: None,
            douban_url: None,
            authors: authors.iter().map(|name| name.to_string()).collect(),
        }
    }

    fn edit(conn: &Connection, id: &str, patch: &BookMetadataPatch) {
        let tx = conn.unchecked_transaction().expect("tx");
        update_metadata(&tx, id, patch).expect("update");
        tx.commit().expect("commit");
    }

    fn author_names(conn: &Connection) -> Vec<String> {
        let mut stmt = conn.prepare("SELECT name FROM authors").expect("prepare");
        let rows = stmt.query_map([], |row| row.get::<_, String>(0)).expect("query");
        rows.map(|row| row.expect("row")).collect()
    }

    #[test]
    fn metadata_edits_rewrite_title_sort_key_and_authors() {
        let conn = seed();
        add(&conn, "b1", "未命名", &["佚名"], "h1");

        edit(
            &conn,
            "b1",
            &BookMetadataPatch {
                // Whitespace is not a value: the column goes back to NULL so the
                // card has nothing to draw rather than a blank line.
                subtitle: Some("   ".into()),
                description: Some("  一场战争  ".into()),
                ..draft("The Three-Body Problem", &["Liu Cixin", "  ", " Translator "])
            },
        );

        let book = get(&conn, "b1").expect("get").expect("b1");
        assert_eq!(book.title, "The Three-Body Problem");
        assert_eq!(book.subtitle, None);
        assert_eq!(book.description.as_deref(), Some("一场战争"), "首尾空白要去掉");
        assert_eq!(book.authors, ["Liu Cixin", "Translator"], "作者整列替换，空白项丢弃");

        // The shelf's title order reads `sort_title`, so an edit that left it
        // alone would keep sorting the book under its old name.
        let sort_title: String = conn
            .query_row("SELECT sort_title FROM books WHERE id = 'b1'", [], |row| row.get(0))
            .expect("sort_title");
        assert_eq!(sort_title, "three-body problem");
    }

    #[test]
    fn editing_authors_deduplicates_repeated_names() {
        let conn = seed();
        add(&conn, "b1", "书一", &["原作者"], "h1");

        edit(&conn, "b1", &draft("书一", &["甲", "乙", "甲"]));

        let book = get(&conn, "b1").expect("get").expect("b1");
        assert_eq!(book.authors, ["甲", "乙"], "编辑面板的重复作者同样只留一次");
    }

    #[test]
    fn editing_authors_keeps_shared_rows_and_drops_the_orphans() {
        let conn = seed();
        add(&conn, "b1", "书一", &["共同作者", "被移除"], "h1");
        add(&conn, "b2", "书二", &["共同作者"], "h2");

        edit(&conn, "b1", &draft("书一", &["共同作者", "新作者"]));

        let names = author_names(&conn);
        assert!(names.contains(&"共同作者".to_string()), "另一本书仍在用的作者不能删");
        assert!(names.contains(&"新作者".to_string()));
        assert!(!names.contains(&"被移除".to_string()), "没人再引用的作者行要一并清理");

        let other = get(&conn, "b2").expect("get").expect("b2");
        assert_eq!(other.authors, ["共同作者"], "另一本书的作者链不受影响");
    }

    #[test]
    fn an_empty_title_is_rejected_and_nothing_is_written() {
        let conn = seed();
        add(&conn, "b1", "原名", &["原作者"], "h1");

        let tx = conn.unchecked_transaction().expect("tx");
        let error = update_metadata(&tx, "b1", &draft("   ", &["新作者"]));
        drop(tx);
        assert!(error.is_err(), "空白标题必须被拒绝");

        let book = get(&conn, "b1").expect("get").expect("b1");
        assert_eq!(book.title, "原名");
        assert_eq!(book.authors, ["原作者"], "被拒绝的编辑不能留下半写入的作者链");
    }

    #[test]
    fn editing_a_missing_book_reports_not_found() {
        let conn = seed();
        let tx = conn.unchecked_transaction().expect("tx");
        let error = update_metadata(&tx, "nope", &draft("书", &[]));
        assert!(matches!(error, Err(AppError::NotFound(_))));
    }

    /// A shelf of three books that disagree on every facet dimension.
    fn filtered_shelf() -> Connection {
        let conn = seed();
        add_as(&conn, "b1", "三体", &["刘慈欣"], "h1", BookFormat::Epub, 1024);
        add_as(&conn, "b2", "Dune", &["Herbert"], "h2", BookFormat::Pdf, 2048);
        add_as(&conn, "b3", "Piranesi", &["Clarke"], "h3", BookFormat::Epub, 4096);
        conn.execute_batch(
            "UPDATE books SET language = 'zh', publisher = '重庆出版社', progress = 0.0
              WHERE id = 'b1';
             UPDATE books SET language = 'en', publisher = 'Chilton', progress = 0.4,
                              last_read_at = 1 WHERE id = 'b2';
             UPDATE books SET language = 'en', publisher = NULL, progress = 0.999,
                              last_read_at = 2, cover_path = '/covers/b3.jpg' WHERE id = 'b3';",
        )
        .expect("seed facets");
        conn
    }

    #[test]
    fn an_empty_query_is_the_whole_shelf() {
        let conn = filtered_shelf();
        let books = list(&conn, &BookQuery::default()).expect("list");
        assert_eq!(books.len(), 3, "新字段默认值必须等于旧行为");
    }

    #[test]
    fn formats_narrow_the_shelf_and_an_empty_list_does_not() {
        let conn = filtered_shelf();
        let epub = BookQuery { formats: vec![BookFormat::Epub], ..BookQuery::default() };
        let titles: Vec<String> =
            list(&conn, &epub).expect("list").into_iter().map(|b| b.title).collect();
        assert_eq!(titles.len(), 2);
        assert!(!titles.contains(&"Dune".to_string()));

        let both =
            BookQuery { formats: vec![BookFormat::Epub, BookFormat::Pdf], ..BookQuery::default() };
        assert_eq!(list(&conn, &both).expect("list").len(), 3);
    }

    #[test]
    fn status_uses_the_same_thresholds_as_the_header_count() {
        let conn = filtered_shelf();
        let count = |status| {
            list(&conn, &BookQuery { status, ..BookQuery::default() }).expect("list").len()
        };
        assert_eq!(count(ReadingStatus::Unread), 1);
        assert_eq!(count(ReadingStatus::Reading), 1);
        // 0.999 is finished here because it is finished in `stats` — the two
        // numbers sit one above the other on screen.
        assert_eq!(count(ReadingStatus::Finished), 1);
        assert_eq!(stats(&conn).expect("stats").finished, 1);
        assert_eq!(count(ReadingStatus::Any), 3);
    }

    #[test]
    fn a_language_filter_and_its_facet_fold_case() {
        let conn = filtered_shelf();
        conn.execute_batch("UPDATE books SET language = 'ZH' WHERE id = 'b2';")
            .expect("make two casings of one language");

        let query = BookQuery { languages: vec!["Zh".into()], ..BookQuery::default() };
        assert_eq!(list(&conn, &query).expect("list").len(), 2, "zh 与 ZH 是同一个筛选值");

        let unknown = BookQuery { languages: vec!["fr".into()], ..BookQuery::default() };
        assert!(list(&conn, &unknown).expect("list").is_empty());

        let languages: Vec<(String, i64)> = facets(&conn, &BookQuery::default())
            .expect("facets")
            .languages
            .iter()
            .map(|facet| (facet.value.clone(), facet.count))
            .collect();
        assert_eq!(languages, [("zh".to_string(), 2), ("en".to_string(), 1)]);
    }

    #[test]
    fn unambiguous_language_aliases_share_a_facet_and_a_filter() {
        let conn = filtered_shelf();
        add_as(&conn, "b4", "Dune Messiah", &["Herbert"], "h4", BookFormat::Epub, 8192);
        conn.execute_batch(
            "UPDATE books SET language = 'zho' WHERE id = 'b1';
             UPDATE books SET language = '简体中文' WHERE id = 'b2';
             UPDATE books SET language = 'zh_cn' WHERE id = 'b3';
             UPDATE books SET language = 'English' WHERE id = 'b4';",
        )
        .expect("seed aliases");

        let languages: Vec<(String, i64)> = facets(&conn, &BookQuery::default())
            .expect("facets")
            .languages
            .iter()
            .map(|facet| (facet.value.clone(), facet.count))
            .collect();
        assert_eq!(
            languages,
            [
                ("en".to_string(), 1),
                ("zh".to_string(), 1),
                ("zh-cn".to_string(), 1),
                ("zh-hans".to_string(), 1),
            ]
        );

        let titles = |value: &str| {
            let query = BookQuery { languages: vec![value.into()], ..BookQuery::default() };
            list(&conn, &query)
                .expect("list")
                .into_iter()
                .map(|book| book.title)
                .collect::<Vec<_>>()
        };
        assert_eq!(titles("ZH"), ["三体"]);
        assert_eq!(titles("zh-CN"), ["Piranesi"]);
        assert_eq!(titles("en"), ["Dune Messiah"]);
        assert_eq!(titles("简体中文"), ["Dune"]);
    }

    #[test]
    fn the_cover_filter_splits_the_shelf_both_ways() {
        let conn = filtered_shelf();
        let with = BookQuery { has_cover: Some(true), ..BookQuery::default() };
        let without = BookQuery { has_cover: Some(false), ..BookQuery::default() };
        assert_eq!(list(&conn, &with).expect("list").len(), 1);
        assert_eq!(list(&conn, &without).expect("list").len(), 2);
    }

    /// The property the panel depends on: a facet is counted with every *other*
    /// filter applied and its own cleared. Otherwise picking 「epub」 would hide
    /// 「pdf」 from the panel and the reader could never widen the selection
    /// again without clearing the whole panel.
    #[test]
    fn a_facet_ignores_only_its_own_filter() {
        let conn = filtered_shelf();
        let query = BookQuery {
            formats: vec![BookFormat::Epub],
            languages: vec!["en".into()],
            ..BookQuery::default()
        };

        let facets = facets(&conn, &query).expect("facets");
        assert_eq!(list(&conn, &query).expect("list").len(), 1, "两个筛选同时生效只剩 Piranesi");

        // 语言这一维不受语言筛选影响：`zh` 只剩 0 本也要留着，否则读者没有
        // 路回到中文书 —— 面板上唯一还能点的就是当前值。
        let languages: Vec<(String, i64)> =
            facets.languages.iter().map(|f| (f.value.clone(), f.count)).collect();
        assert_eq!(languages.len(), 2);
        assert!(languages.contains(&("zh".to_string(), 1)), "epub 里的三体还在");
        assert!(languages.contains(&("en".to_string(), 1)));

        // 同理，`pdf` 必须还在格式列表里，即使当前只筛了 epub。
        let formats: Vec<(String, i64)> =
            facets.formats.iter().map(|f| (f.value.clone(), f.count)).collect();
        assert!(formats.contains(&("pdf".to_string(), 1)), "Dune 是 en，pdf 仍在候选里");
        assert!(formats.contains(&("epub".to_string(), 1)));
    }

    #[test]
    fn books_without_a_publisher_are_not_a_publisher_facet() {
        let conn = filtered_shelf();
        let facets = facets(&conn, &BookQuery::default()).expect("facets");
        let names: Vec<&str> = facets.publishers.iter().map(|f| f.value.as_str()).collect();
        assert_eq!(names.len(), 2, "Piranesi 没有出版社，不该出现一个空名字的桶");
        assert!(names.contains(&"重庆出版社"));
        assert!(names.contains(&"Chilton"));
    }

    #[test]
    fn facets_count_every_status_and_cover_bucket_even_at_zero() {
        let conn = seed();
        add(&conn, "b1", "只有一本", &[], "h1");

        let facets = facets(&conn, &BookQuery::default()).expect("facets");
        assert_eq!(facets.status.len(), 3, "三个状态始终都在，计数为 0 也要能点");
        assert_eq!(facets.covers.len(), 2);
        assert_eq!(facets.status[0].count, 1, "未读");
        assert_eq!(facets.status[2].count, 0, "已读完");
        assert_eq!(facets.covers[1].count, 1, "没有封面");
    }

    #[test]
    fn a_trashed_book_leaves_the_shelf_and_the_header_count() {
        let conn = filtered_shelf();
        trash(&conn, "b2").expect("trash");

        let books = list(&conn, &BookQuery::default()).expect("list");
        assert_eq!(books.len(), 2, "书架少一本");
        assert!(!books.iter().any(|b| b.id == "b2"));

        let stats = stats(&conn).expect("stats");
        assert_eq!(stats.total, 2, "表头数的是书架，不是表里的行");
        assert_eq!(stats.trashed, 1, "回收站自己有一份计数");
    }

    #[test]
    fn the_bin_holds_only_what_was_trashed_and_cannot_be_opened() {
        let conn = filtered_shelf();
        trash(&conn, "b2").expect("trash");

        let bin = list(&conn, &BookQuery { trash: true, ..BookQuery::default() }).expect("bin");
        assert_eq!(bin.len(), 1);
        assert_eq!(bin[0].id, "b2");

        // The reader asks for one book by id; a trashed one has to answer the
        // same way a missing one does, or the shelf could open what it cannot
        // show.
        assert!(get(&conn, "b2").expect("get").is_none());
    }

    #[test]
    fn the_bin_can_be_searched_like_any_other_shelf() {
        let conn = filtered_shelf();
        trash(&conn, "b2").expect("trash");

        let query = BookQuery { trash: true, search: Some("Dune".into()), ..BookQuery::default() };
        assert_eq!(list(&conn, &query).expect("list").len(), 1);

        let miss = BookQuery { trash: true, search: Some("三体".into()), ..BookQuery::default() };
        assert!(list(&conn, &miss).expect("list").is_empty(), "书架上的书不该出现在回收站里");
    }

    #[test]
    fn facets_in_the_bin_count_only_the_bin() {
        let conn = filtered_shelf();
        trash(&conn, "b2").expect("trash");

        let facets = facets(&conn, &BookQuery { trash: true, ..BookQuery::default() }).expect("f");
        let formats: Vec<(String, i64)> =
            facets.formats.iter().map(|f| (f.value.clone(), f.count)).collect();
        assert_eq!(formats, vec![("pdf".to_string(), 1)], "回收站里只有那本 pdf");
    }

    #[test]
    fn restoring_keeps_the_progress_the_book_had() {
        let conn = filtered_shelf();
        conn.execute("UPDATE books SET progress = 0.4, last_read_at = 7 WHERE id = 'b2'", [])
            .expect("touch");
        trash(&conn, "b2").expect("trash");
        restore(&conn, "b2").expect("restore");

        let book = get(&conn, "b2").expect("get").expect("b2 back");
        assert_eq!(book.progress, 0.4, "恢复的是书，不是一本新书");
        assert_eq!(stats(&conn).expect("stats").trashed, 0);
    }

    #[test]
    fn trashing_twice_is_not_an_error_but_an_unknown_id_is() {
        let conn = filtered_shelf();
        trash(&conn, "b2").expect("first");
        trash(&conn, "b2").expect("second — 双击不该报错");
        assert!(matches!(trash(&conn, "nope"), Err(AppError::NotFound(_))));
    }

    /// A page is a window onto the same list, not a different one: the two
    /// halves have to cover the shelf exactly once.
    #[test]
    fn a_page_returns_its_window_and_the_count_ignores_it() {
        let conn = filtered_shelf();
        let first = list(&conn, &BookQuery { limit: Some(2), ..BookQuery::default() }).expect("p1");
        let rest =
            list(&conn, &BookQuery { limit: Some(2), offset: Some(2), ..BookQuery::default() })
                .expect("p2");

        assert_eq!(first.len(), 2);
        assert_eq!(rest.len(), 1, "第二页只剩一本");
        let mut ids: Vec<&str> =
            first.iter().chain(rest.iter()).map(|book| book.id.as_str()).collect();
        ids.sort_unstable();
        assert_eq!(ids, ["b1", "b2", "b3"], "两页合起来正好是书架，不重不漏");

        // The total describes the query, not the page — a page you cannot
        // navigate is a page that looks like the whole library.
        let paged = BookQuery { limit: Some(1), ..BookQuery::default() };
        assert_eq!(count(&conn, &paged).expect("count"), 3);
        // And it counts what the filters leave, not the table.
        let narrowed =
            BookQuery { formats: vec![BookFormat::Epub], limit: Some(1), ..BookQuery::default() };
        assert_eq!(count(&conn, &narrowed).expect("count"), 2);
    }

    #[test]
    fn a_page_past_the_end_is_empty_rather_than_an_error() {
        let conn = filtered_shelf();
        let beyond = BookQuery { limit: Some(10), offset: Some(50), ..BookQuery::default() };
        assert!(list(&conn, &beyond).expect("list").is_empty());
        assert_eq!(count(&conn, &beyond).expect("count"), 3);
    }
}
