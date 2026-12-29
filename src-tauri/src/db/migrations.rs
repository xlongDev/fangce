//! Versioned schema applied through SQLite's `user_version` pragma.
//!
//! Each entry is applied at most once, inside a transaction together with the
//! version bump, so a crash half way through leaves the database at the previous
//! version instead of a half-created schema. Migrations are append-only: never
//! edit an entry that has shipped.

use rusqlite::Connection;

use crate::error::AppResult;

/// One irreversible schema step.
pub struct Migration {
    /// Monotonic, gap-free, starting at 1.
    pub version: u32,
    /// Short snake_case name, used in logs.
    pub name: &'static str,
    pub sql: &'static str,
}

/// All migrations in application order.
///
/// Book identity is `content_hash` (SHA-256 of the source bytes), which is the
/// dedupe key for imports. `sort_title` is precomputed on the Rust side so the
/// UI can sort without shipping a collation into SQLite.
pub const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        name: "init_library",
        sql: r#"
CREATE TABLE books (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  sort_title   TEXT NOT NULL,
  subtitle     TEXT,
  description  TEXT,
  language     TEXT,
  publisher    TEXT,
  identifier   TEXT,
  format       TEXT NOT NULL CHECK (format IN ('epub', 'txt', 'markdown')),
  content_hash TEXT NOT NULL UNIQUE,
  file_path    TEXT NOT NULL,
  file_size    INTEGER NOT NULL,
  cover_path   TEXT,
  added_at     INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  last_read_at INTEGER,
  progress     REAL NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 1),
  favorite     INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1))
);

CREATE INDEX books_added_at ON books (added_at DESC);
CREATE INDEX books_last_read_at ON books (last_read_at DESC) WHERE last_read_at IS NOT NULL;
CREATE INDEX books_sort_title ON books (sort_title COLLATE NOCASE);
CREATE INDEX books_favorite ON books (added_at DESC) WHERE favorite = 1;

CREATE TABLE authors (
  id        TEXT PRIMARY KEY,
  name      TEXT NOT NULL,
  sort_name TEXT NOT NULL,
  UNIQUE (name)
);

CREATE INDEX authors_sort_name ON authors (sort_name COLLATE NOCASE);

CREATE TABLE book_authors (
  book_id   TEXT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  author_id TEXT NOT NULL REFERENCES authors (id) ON DELETE CASCADE,
  position  INTEGER NOT NULL,
  PRIMARY KEY (book_id, author_id)
);

CREATE INDEX book_authors_author ON book_authors (author_id);

CREATE TABLE tags (
  id   TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  UNIQUE (name)
);

CREATE TABLE book_tags (
  book_id TEXT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  tag_id  TEXT NOT NULL REFERENCES tags (id) ON DELETE CASCADE,
  PRIMARY KEY (book_id, tag_id)
);

CREATE INDEX book_tags_tag ON book_tags (tag_id);
"#,
    },
    Migration {
        version: 2,
        name: "init_chapters",
        // The reader engine works on chapter granularity: the import pipeline
        // extracts plain-text chapters once and the reader loads one chapter at a
        // time, so no book-sized payload ever crosses the IPC boundary.
        // Paragraphs are single lines joined with `\n`; `chars` is the chapter's
        // character count, which lets the frontend map a global progress fraction
        // onto a chapter without loading any content.
        sql: r#"
CREATE TABLE chapters (
  book_id TEXT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  idx     INTEGER NOT NULL,
  title   TEXT NOT NULL,
  content TEXT NOT NULL,
  chars   INTEGER NOT NULL,
  PRIMARY KEY (book_id, idx)
);
"#,
    },
    Migration {
        version: 3,
        name: "init_annotations",
        // A highlight anchors to immutable chapter text by character range. The
        // offsets are UTF-16 code-unit counts computed and interpreted only by
        // the frontend; the backend stores them opaquely and keeps `text` as the
        // snippet shown in the list (and the future re-location key). Chapter
        // content never changes for a given book (re-import is a new hash), so
        // no re-location runs today.
        sql: r#"
CREATE TABLE annotations (
  id          TEXT PRIMARY KEY,
  book_id     TEXT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  chapter_idx INTEGER NOT NULL,
  start_char  INTEGER NOT NULL,
  end_char    INTEGER NOT NULL,
  text        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE INDEX annotations_book ON annotations (book_id, chapter_idx, start_char);
"#,
    },
    Migration {
        version: 4,
        name: "init_chapters_fts",
        // Full-text index over chapter bodies. The table is `content`-less in
        // the sense that it stores no text of its own: it is an external
        // content table reading `chapters.content` through the rowid, so a
        // book's text lives exactly once on disk. Triggers keep the index in
        // sync with the chapters table, including the cascade that removes
        // chapters when a book is deleted.
        //
        // `trigram` is deliberate: the default `unicode61` tokenizer treats a
        // run of Han characters as ONE token, so searching 世界 inside 你好世界
        // would never match. Trigram indexes every three-character window and
        // therefore does substring matching in Chinese as well as English.
        sql: r#"
CREATE VIRTUAL TABLE chapters_fts USING fts5(
  content,
  content = 'chapters',
  content_rowid = 'rowid',
  tokenize = 'trigram'
);

CREATE TRIGGER chapters_fts_ai AFTER INSERT ON chapters BEGIN
  INSERT INTO chapters_fts (rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TRIGGER chapters_fts_ad AFTER DELETE ON chapters BEGIN
  INSERT INTO chapters_fts (chapters_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
END;

CREATE TRIGGER chapters_fts_au AFTER UPDATE ON chapters BEGIN
  INSERT INTO chapters_fts (chapters_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
  INSERT INTO chapters_fts (rowid, content) VALUES (new.rowid, new.content);
END;
"#,
    },
    Migration {
        version: 5,
        name: "init_settings",
        // Only backend-owned settings live here. They are the ones the renderer
        // must never hold: an API key sitting in a webview's localStorage is
        // readable by anything that can read the profile directory, and the
        // backend needs the key anyway because it performs the HTTP call.
        // Appearance settings stay in the renderer, where they belong.
        sql: r#"
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
"#,
    },
    Migration {
        version: 6,
        name: "init_chunks",
        // A chunk is a run of chapter text anchored exactly like an annotation:
        // character offsets into the chapter's joined text. The embedding is
        // stored normalized as little-endian f32 bytes, so retrieval is a plain
        // dot product. `model` and `dims` ride along because embeddings from a
        // different model live in a different space — comparing them is noise.
        // Volumes here are thousands, not millions, so retrieval is a brute
        // force scan in Rust; an ANN index is added when the numbers demand it.
        sql: r#"
CREATE TABLE chunks (
  id          INTEGER PRIMARY KEY,
  book_id     TEXT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  chapter_idx INTEGER NOT NULL,
  start_char  INTEGER NOT NULL,
  end_char    INTEGER NOT NULL,
  text        TEXT NOT NULL,
  embedding   BLOB NOT NULL,
  model       TEXT NOT NULL,
  dims        INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE INDEX chunks_book ON chunks (book_id);
CREATE INDEX chunks_model ON chunks (model, dims);
"#,
    },
    Migration {
        version: 7,
        name: "init_graph",
        // A knowledge graph extracted by the LLM, one book at a time. Entities
        // are keyed by (book, name) because the same character named slightly
        // differently is a different node the merge step cannot safely fold.
        // Relations store names directly instead of entity ids: a relation may
        // name something that never made it into the entity list, and a join
        // would silently drop it. Rebuilds replace the whole graph inside one
        // transaction, so a failed extraction never leaves half a graph.
        sql: r#"
CREATE TABLE entities (
  id      INTEGER PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  name    TEXT NOT NULL,
  kind    TEXT NOT NULL,
  mentions INTEGER NOT NULL,
  UNIQUE (book_id, name)
);

CREATE INDEX entities_book ON entities (book_id, mentions DESC);

CREATE TABLE entity_relations (
  id          INTEGER PRIMARY KEY,
  book_id     TEXT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  subject     TEXT NOT NULL,
  relation    TEXT NOT NULL,
  object      TEXT NOT NULL,
  evidence    TEXT NOT NULL,
  chapter_idx INTEGER NOT NULL,
  UNIQUE (book_id, subject, relation, object)
);

CREATE INDEX entity_relations_book ON entity_relations (book_id);
CREATE INDEX entity_relations_subject ON entity_relations (book_id, subject);
CREATE INDEX entity_relations_object ON entity_relations (book_id, object);
"#,
    },
    Migration {
        version: 8,
        name: "init_sources",
        // Online book sources. The whole rule set lives in one JSON column on
        // purpose: a source is edited as a single document in the UI, and there
        // is no query that needs to reach into individual rules.
        sql: r#"
CREATE TABLE sources (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  rules      TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
"#,
    },
    Migration {
        version: 9,
        name: "init_bookmarks",
        // A bookmark pins a position (chapter + fraction inside it). `label`
        // is the snippet shown in the list; like annotation offsets, the
        // fraction is only meaningful for the exact content it was saved with,
        // and re-importing a book creates a new content hash anyway.
        sql: r#"
CREATE TABLE bookmarks (
  id          TEXT PRIMARY KEY,
  book_id     TEXT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  chapter_idx INTEGER NOT NULL,
  fraction    REAL NOT NULL CHECK (fraction >= 0 AND fraction <= 1),
  label       TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE INDEX bookmarks_book ON bookmarks (book_id, chapter_idx, fraction);
"#,
    },
    Migration {
        version: 10,
        name: "books_format_unconstrained",
        // The set of readable formats is data, not schema: `BookFormat` names
        // it in Rust and it grows without a schema change, so the CHECK on
        // `format` has to go. SQLite cannot alter a constraint in place, so the
        // table is rebuilt the documented way: create, copy, drop, rename.
        //
        // [`migrate`] runs with foreign key enforcement off: with it on,
        // `DROP TABLE books` fires an implicit DELETE that cascades into every
        // table referencing it, and the rebuild would empty the whole library.
        sql: r#"
CREATE TABLE books_new (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  sort_title   TEXT NOT NULL,
  subtitle     TEXT,
  description  TEXT,
  language     TEXT,
  publisher    TEXT,
  identifier   TEXT,
  format       TEXT NOT NULL,
  content_hash TEXT NOT NULL UNIQUE,
  file_path    TEXT NOT NULL,
  file_size    INTEGER NOT NULL,
  cover_path   TEXT,
  added_at     INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  last_read_at INTEGER,
  progress     REAL NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 1),
  favorite     INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1))
);

INSERT INTO books_new
  (id, title, sort_title, subtitle, description, language, publisher, identifier,
   format, content_hash, file_path, file_size, cover_path, added_at, updated_at,
   last_read_at, progress, favorite)
SELECT
  id, title, sort_title, subtitle, description, language, publisher, identifier,
  format, content_hash, file_path, file_size, cover_path, added_at, updated_at,
  last_read_at, progress, favorite
FROM books;

DROP TABLE books;
ALTER TABLE books_new RENAME TO books;

CREATE INDEX books_added_at ON books (added_at DESC);
CREATE INDEX books_last_read_at ON books (last_read_at DESC) WHERE last_read_at IS NOT NULL;
CREATE INDEX books_sort_title ON books (sort_title COLLATE NOCASE);
CREATE INDEX books_favorite ON books (added_at DESC) WHERE favorite = 1;
"#,
    },
    Migration {
        version: 11,
        name: "annotations_cfi_and_book_location",
        // Two anchors our (chapter, offset) model cannot express.
        //
        // `annotations.cfi` is an EPUB CFI for books rendered by foliate
        // (MOBI/AZW3). Their sections are the container's own, and they do not
        // line up with the chapter indices the importer extracts, so a Kindle
        // highlight can only be re-located inside the reading engine that owns
        // the document. `chapter_idx` still holds the foliate section index and
        // `start_char`/`end_char` the in-section offsets, which keeps list
        // ordering and the delete path working; only re-anchoring needs the CFI.
        //
        // `books.location` is the opaque last-position string of the same
        // engines (a CFI today). It replaces the reader's localStorage parking
        // spot so a reading position survives a cache clear and rides along
        // with the library row. Both columns are nullable: every other format
        // keeps using (chapter, fraction) and never sets either.
        sql: r#"
ALTER TABLE annotations ADD COLUMN cfi TEXT;
ALTER TABLE books ADD COLUMN location TEXT;
"#,
    },
    Migration {
        version: 12,
        name: "annotations_color_and_style",
        // Per-highlight ink. `color` is the frontend's own hex string (it also
        // feeds SVG overlays and CSS custom-highlight rules, so it stays
        // opaque here); `style` is one of "highlight" | "underline" |
        // "squiggly". Both nullable: legacy rows read as the original
        // translucent marker look, so nothing re-styles underneath the reader.
        sql: r#"
ALTER TABLE annotations ADD COLUMN color TEXT;
ALTER TABLE annotations ADD COLUMN style TEXT;
"#,
    },
    Migration {
        version: 13,
        name: "reading_sessions",
        // Reading time per book per local day, one row per (day, book). The
        // reader reports elapsed wall-clock seconds in batches; the row is
        // upserted, so a crash loses at most one batch and no history is
        // rewritten. `day` is a local `YYYY-MM-DD` string produced in Rust
        // rather than a timestamp: the heat map and the streak both count
        // calendar days, and only the machine knows its own timezone offset.
        // Rows go with their book: deleting one drops its history.
        sql: r#"
CREATE TABLE reading_sessions (
  day     TEXT NOT NULL,
  book_id TEXT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  seconds INTEGER NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX reading_sessions_day_book ON reading_sessions (day, book_id);
CREATE INDEX reading_sessions_day ON reading_sessions (day DESC);
"#,
    },
    Migration {
        version: 14,
        name: "annotations_note",
        // The reader's own words about a highlight. Nullable and `NULL` by
        // default: most highlights never get one. The setter folds blank input
        // to `NULL` rather than storing "", so "has a note" stays a single
        // `IS NOT NULL` test and clearing one is indistinguishable from never
        // having written it.
        sql: r#"
ALTER TABLE annotations ADD COLUMN note TEXT;
"#,
    },
    Migration {
        version: 15,
        name: "annotation_and_bookmark_sync",
        // What multi-device sync needs and nothing more: a write clock per row
        // and a record of deletions.
        //
        // `updated_at` is the last-writer-wins key. Existing rows are backfilled
        // from `created_at` rather than left at 0, so a first sync does not
        // present every old row as "brand new" and win an upload against a
        // remote copy that is actually newer.
        //
        // A tombstone is the only way a deletion can travel: once the row is
        // gone the remote side would otherwise keep re-uploading it. The id is
        // a UUID minted once on the creating device and carried to every other
        // device with the row, so it is already a stable cross-device key; a
        // tombstone therefore needs no book reference to be meaningful.
        sql: r#"
ALTER TABLE annotations ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE annotations SET updated_at = created_at;

ALTER TABLE bookmarks ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE bookmarks SET updated_at = created_at;

CREATE TABLE annotation_tombstones (
  id         TEXT PRIMARY KEY,
  updated_at INTEGER NOT NULL
);

CREATE TABLE bookmark_tombstones (
  id         TEXT PRIMARY KEY,
  updated_at INTEGER NOT NULL
);
"#,
    },
    Migration {
        version: 16,
        name: "books_chapters_pending",
        // "This book's chapter index is written, its text is not yet."
        //
        // Only fixed-layout PDFs are ever set: their index is one row per page,
        // exact and cheap, but the per-page *text* is a full decode of the
        // document — measured at 974 ms for a 756-page / 21 MB file, 98% of the
        // entire import. Nothing on the shelf needs that text (the reader
        // paints pages with pdf.js; search, TTS and the assistant read it), so
        // the text is filled in after the import has answered.
        //
        // The flag is what makes the deferral safe rather than merely fast: the
        // background pass clears it, and `chapters::ensure` re-runs the
        // extraction whenever it sees it still set — so a process killed
        // mid-backfill heals the next time the book is opened or searched,
        // instead of sitting there permanently unsearchable. Every other format
        // extracts at import and stays at 0.
        sql: r#"
ALTER TABLE books ADD COLUMN chapters_pending INTEGER NOT NULL DEFAULT 0;
"#,
    },
    Migration {
        version: 17,
        name: "reading_sessions_book",
        // The index the delete cascade was missing.
        //
        // Every other child table leads its index with `book_id`, so deleting a
        // book searches its children by key. `reading_sessions` did not: its
        // unique index leads with `day`, and its second index leads with `day`
        // too — so the cascade that removes a book's reading history scanned the
        // whole table once per deleted book. A batch of fifty books scanned it
        // fifty times, on a table that grows one row per (day, book) forever.
        //
        // Measured on the child statement the cascade runs
        // (`EXPLAIN QUERY PLAN DELETE FROM reading_sessions WHERE book_id = ?`):
        // SCAN without this index, SEARCH USING INDEX with it.
        sql: r#"
CREATE INDEX reading_sessions_book ON reading_sessions (book_id);
"#,
    },
    Migration {
        version: 18,
        name: "drop_chapters_fts",
        // The trigram index is gone: search scans `chapters` instead.
        //
        // Measured on a real 194-book shelf (83 M characters of Chinese, the
        // numbers are in `retrieval/search.rs` and ARCHITECTURE.md): the index
        // was 1.12 GB — 4.6× the text it indexed, 78% of the entire database —
        // and every import and every delete paid to maintain it. A 5.5 M-char
        // book cost 3.7 s to index and 3.3 s to un-index, against 93 ms and
        // 4 ms for the same rows without it. The `ad` trigger is what made
        // deletion slow: an FTS5 external-content delete has to re-tokenize the
        // whole chapter to find the postings it is removing.
        //
        // `trigram` was chosen for CJK substring matching (the default
        // `unicode61` treats a run of Han characters as one token, so 世界
        // never matched inside 你好世界), and it did that job — but a scan does
        // it in 150 ms across the whole library, which is a price worth paying
        // once per search rather than once per book.
        //
        // Dropping the table frees its pages to the freelist, not to the file:
        // `Library::open` compacts when it finds a freelist worth compacting.
        sql: r#"
DROP TRIGGER IF EXISTS chapters_fts_ai;
DROP TRIGGER IF EXISTS chapters_fts_ad;
DROP TRIGGER IF EXISTS chapters_fts_au;
DROP TABLE IF EXISTS chapters_fts;
"#,
    },
    Migration {
        version: 19,
        name: "init_ai_conversations",
        // The assistant's history, kept next to the chunks because both are
        // derived from the same book and both die with it.
        //
        // A conversation belongs to one book (`book_id` nullable: a question
        // asked with nothing open is still a conversation), and the cascade is
        // what stops a deleted book leaving orphaned transcripts behind. The
        // message row carries its own `reasoning`, `citations` and `usage` as
        // JSON rather than as columns: nothing queries into them, and a shape
        // that changes with the provider's wire format should not be a schema
        // migration.
        sql: r#"
CREATE TABLE ai_conversations (
  id         TEXT PRIMARY KEY,
  book_id    TEXT REFERENCES books (id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX ai_conversations_book ON ai_conversations (book_id, updated_at DESC);
CREATE INDEX ai_conversations_recent ON ai_conversations (updated_at DESC);

CREATE TABLE ai_messages (
  id              INTEGER PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES ai_conversations (id) ON DELETE CASCADE,
  role            TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content         TEXT NOT NULL,
  reasoning       TEXT,
  citations       TEXT,
  usage           TEXT,
  created_at      INTEGER NOT NULL
);

CREATE INDEX ai_messages_conversation ON ai_messages (conversation_id, id);
"#,
    },
    Migration {
        version: 20,
        name: "ai_message_tools",
        // What the assistant looked up while answering: the searches it ran and
        // the maps and clouds it drew. A JSON column rather than a table
        // because a tool row is only ever read back with its message, whole.
        //
        // Without this the mind map and the word cloud would exist only until
        // the panel closed, which is the one thing a reader expects to keep.
        sql: r#"
ALTER TABLE ai_messages ADD COLUMN tools TEXT;
"#,
    },
    Migration {
        version: 21,
        name: "chapter_summaries",
        // One row per chapter, keyed the same way `chapters` is so a deleted
        // book takes its summaries with it.
        //
        // `chars` is the chapter's length at the moment it was summarised. A
        // chapter is re-extracted when a book is reopened after an import that
        // deferred it, and a summary of the old text would then describe
        // something that is no longer there — comparing lengths is the cheap
        // way to notice without hashing every chapter.
        sql: r#"
CREATE TABLE chapter_summaries (
  book_id    TEXT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  idx        INTEGER NOT NULL,
  summary    TEXT NOT NULL,
  chars      INTEGER NOT NULL,
  model      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (book_id, idx)
);
"#,
    },
    Migration {
        version: 22,
        name: "books_deleted_at",
        // Deleting a book used to be a `DELETE`: one misclick and the file, the
        // highlights, the notes and the reading position were gone together.
        // A timestamp instead of a row removal makes that reversible, and the
        // rows stay put so every foreign key below still points at something.
        //
        // `books_live` is the other half of the change, and it is not a
        // convenience: `FROM books` appears in thirteen modules (search, RAG,
        // sync, stats, chapter backfill), and a soft delete that only taught
        // `list()` about it would leave deleted books surfacing in every one of
        // them. Reads go through the view, writes go through the table, and a
        // read path that forgets is a failing test rather than a ghost book.
        //
        // `SELECT *` here is expanded once, at creation: a column added to
        // `books` later does not appear in the view. That is deliberate — the
        // view is a *read* surface, and widening it silently would be a
        // schema change nobody reviewed.
        sql: r#"
ALTER TABLE books ADD COLUMN deleted_at INTEGER;

CREATE INDEX books_deleted_at ON books (deleted_at) WHERE deleted_at IS NOT NULL;

CREATE VIEW books_live AS SELECT * FROM books WHERE deleted_at IS NULL;
"#,
    },
    Migration {
        version: 23,
        name: "operations",
        // What changed, who changed it, and when — the table the reader can
        // read. Two writers now share this library (the UI and an MCP agent),
        // and "who changed this publisher" had no answer at all.
        //
        // **No foreign key to `books`, on purpose.** The row that matters most
        // in a log is 「《三体》被彻底删除」, and a cascade would delete the
        // record of the deletion along with the book. `book_title` is copied
        // for the same reason: after a purge there is nothing left to join to.
        //
        // One row per book rather than one per call: the question this answers
        // is "what happened to this book", and a batch stored as a single row
        // would have to be unpicked to answer it. The call is still
        // recoverable — every row of a batch shares `at` and `summary`.
        sql: r#"
CREATE TABLE operations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL,
  source     TEXT NOT NULL CHECK (source IN ('ui', 'mcp')),
  action     TEXT NOT NULL,
  book_id    TEXT,
  book_title TEXT,
  summary    TEXT NOT NULL,
  detail     TEXT,
  call_id    TEXT NOT NULL
);

CREATE INDEX operations_at ON operations (at DESC);
CREATE INDEX operations_book ON operations (book_id) WHERE book_id IS NOT NULL;
CREATE INDEX operations_call ON operations (call_id);
"#,
    },
    Migration {
        version: 24,
        name: "books_isbn_and_published_year",
        // Two fields the catalogue has and this app did not keep.
        //
        // `isbn` is its own column rather than a reuse of `identifier`:
        // `identifier` is whatever the file's `dc:identifier` said, which is
        // sometimes an ISBN and sometimes a UUID the converter invented.
        // Storing a reader-entered ISBN in it would make 「这一列是 ISBN」 a
        // claim that is true only sometimes.
        //
        // `published_year` is the edition's year, not the work's — the same
        // distinction the provider makes, and the one a reader means when they
        // ask when the book came out.
        sql: r#"
ALTER TABLE books ADD COLUMN isbn TEXT;
ALTER TABLE books ADD COLUMN published_year INTEGER;
"#,
    },
    Migration {
        version: 25,
        name: "books_catalogue_rating",
        // What the catalogue knows and this app had nowhere to put: a community
        // rating, how many people gave it, and the Douban page the record was
        // linked from.
        //
        // **These are not the reader's metadata.** They are a snapshot of
        // somebody else's opinion at the moment of the lookup, so they are
        // carried through the edit sheet rather than editable in it, and the UI
        // names the source every time it prints one — 「NeoDB 9.2」, never a bare
        // number a reader would take for Douban's.
        //
        // No Douban *rating* column on purpose: Douban has no API, its terms
        // forbid scraping, and a value that silently goes missing on a 403 is
        // worse than a link the reader can follow.
        sql: r#"
ALTER TABLE books ADD COLUMN rating REAL;
ALTER TABLE books ADD COLUMN rating_count INTEGER;
ALTER TABLE books ADD COLUMN douban_url TEXT;
"#,
    },
    Migration {
        version: 26,
        name: "books_rating_source",
        // Which catalogue a rating came from, stored beside it.
        //
        // Douban and NeoDB both have ratings and they are different numbers
        // from different sets of people — 《活着》 is 9.4 with 900k readers on
        // Douban and 9.2 with 995 on NeoDB. The sheet prints the source, so a
        // source that had to be guessed at render time would sometimes be
        // wrong, and 「豆瓣 9.2」 when it is NeoDB's number is exactly the lie
        // this column exists to prevent.
        //
        // Backfilled, because every rating in the database before this
        // migration came from NeoDB — it was the only provider.
        sql: r#"
ALTER TABLE books ADD COLUMN rating_source TEXT;
UPDATE books SET rating_source = 'neodb' WHERE rating IS NOT NULL;
"#,
    },
    Migration {
        version: 27,
        name: "operations_allow_ai_source",
        // The log has three writers now: the reader, an MCP agent, and a
        // suggestion the reader accepted (Phase 6). `source` was a CHECK
        // against two strings, and SQLite cannot alter a CHECK in place, so the
        // table is rebuilt.
        //
        // 🔴 Two things a rebuild must not lose. Ids: 撤销 is pressed against a
        // `call_id`, and an operation's `id` is what the settings page prints.
        // And `AUTOINCREMENT`: the new table's sequence has to start above the
        // copied ids, or the next insert reuses one.
        sql: r#"
CREATE TABLE operations_new (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL,
  source     TEXT NOT NULL CHECK (source IN ('ui', 'mcp', 'ai')),
  action     TEXT NOT NULL,
  book_id    TEXT,
  book_title TEXT,
  summary    TEXT NOT NULL,
  detail     TEXT,
  call_id    TEXT NOT NULL
);

INSERT INTO operations_new (id, at, source, action, book_id, book_title, summary, detail, call_id)
  SELECT id, at, source, action, book_id, book_title, summary, detail, call_id FROM operations;

DROP TABLE operations;
ALTER TABLE operations_new RENAME TO operations;

CREATE INDEX operations_at ON operations (at DESC);
CREATE INDEX operations_book ON operations (book_id) WHERE book_id IS NOT NULL;
CREATE INDEX operations_call ON operations (call_id);
"#,
    },
    Migration {
        version: 28,
        name: "metadata_sources",
        // Reader-defined catalogues. Same shape as `sources`: one JSON column
        // holding the whole definition, edited as one document in the plugin
        // page. No foreign key — deleting a source must not touch book ratings
        // already written from it; `rating_source` is a plain string by design.
        sql: r#"
CREATE TABLE metadata_sources (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  rules      TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
"#,
    },
    Migration {
        version: 29,
        name: "graph_extractions",
        // Per-chapter extraction, so "re-extract" only pays for chapters that
        // changed or failed. `chars` and `model` are the same cheap invalidation
        // keys `chapter_summaries` uses: a re-imported chapter has new text, and
        // a different model would produce a different graph. The payload is the
        // raw JSON the model replied with, kept whole so merging stays a single
        // code path whether a chapter came from the cache or the model.
        sql: r#"
CREATE TABLE graph_extractions (
  book_id TEXT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  idx     INTEGER NOT NULL,
  chars   INTEGER NOT NULL,
  model   TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (book_id, idx)
);
"#,
    },
    Migration {
        version: 30,
        name: "book_tts_export_voice",
        // The voice a book was last exported with. A soft default, not a
        // binding: the export dialog still lets the reader pick another one,
        // and a voice that has since disappeared from the service falls back
        // to the ordinary default. The folder is deliberately NOT remembered
        // here — it is a batch-level choice, not a property of the book.
        sql: r#"
ALTER TABLE books ADD COLUMN tts_export_voice TEXT;
"#,
    },
    Migration {
        version: 31,
        name: "external_books",
        // Books read from the user's own file instead of a copy in `books/`.
        // A separate table leaves `books_live` (created with `SELECT *` back
        // in migration 22) and every `NewBook` call site alone; only deletion
        // has to know that this file is not ours.
        sql: r#"
CREATE TABLE external_books (
  book_id TEXT PRIMARY KEY REFERENCES books (id) ON DELETE CASCADE
);
"#,
    },
    Migration {
        version: 32,
        name: "translation_terms",
        // Preferred renderings for one book's proper names. Kept locally, not
        // in DeepL's account-level glossary: a free key gets exactly one of
        // those, while a shelf has many books. Keyed by the source spelling so
        // a new suggestion overwrites the old rendering instead of adding a
        // second, conflicting rule.
        sql: r#"
CREATE TABLE translation_terms (
  book_id TEXT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  source  TEXT NOT NULL,
  target  TEXT NOT NULL,
  PRIMARY KEY (book_id, source)
);
"#,
    },
    Migration {
        version: 33,
        name: "book_insights",
        // Whole-book artifacts the reader asked for, keyed by what they are.
        //
        // One table for every kind on purpose: they share the same lifecycle
        // (derived from the book, dies with it, regenerated on demand), and the
        // only thing that differs is the JSON in `payload`. A table per kind
        // would be five copies of the same six columns.
        //
        // `chars` and `model` are the same cheap invalidation keys
        // `chapter_summaries` and `graph_extractions` use: a re-extracted
        // chapter changes the sum, and a different model produces different
        // events. Without them an insight outlives the text it describes, which
        // is exactly the gap the guide's `settings` cache has today.
        sql: r#"
CREATE TABLE book_insights (
  book_id    TEXT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  payload    TEXT NOT NULL,
  chars      INTEGER NOT NULL,
  model      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (book_id, kind)
);
"#,
    },
    Migration {
        version: 34,
        name: "book_insights_recipe",
        // The recipe that produced an insight, so changing a prompt or a sampler
        // invalidates what the old one wrote.
        //
        // `chars` and `model` catch the text and the engine; they cannot catch a
        // better prompt. Without this, tuning the timeline's sampling left every
        // stored timeline looking fresh and the reader had to know to press
        // 重新生成. Existing rows default to 1, which is the recipe they were
        // written with.
        sql: r#"
ALTER TABLE book_insights ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
"#,
    },
    Migration {
        version: 35,
        name: "favorite_at",
        // When a book was starred, so 收藏 can be ordered by what the reader
        // just did rather than by when the file was imported. `updated_at`
        // cannot stand in for it: reading, metadata and covers all move that
        // stamp, so sorting on it would make an edited book look newly starred.
        // `NULL` until first starred; the existing `favorite` flag is untouched.
        sql: r#"
ALTER TABLE books ADD COLUMN favorite_at INTEGER;
"#,
    },
    Migration {
        version: 36,
        name: "markdown_chapter_reparse",
        // Markdown books imported before the parser stopped splitting on every
        // ATX heading (`##`, `###` included) hold one tiny chapter per heading,
        // heading-only blank chapters and raw `**` markers. Re-extraction is
        // derived data: mark the books pending (the TOC backfills them, see
        // `chapters::ensure`) and drop the caches anchored to the old chapter
        // index. Annotations are the reader's own and are left alone.
        sql: r#"
UPDATE books SET chapters_pending = 1 WHERE format = 'markdown';
DELETE FROM chapter_summaries WHERE book_id IN (SELECT id FROM books WHERE format = 'markdown');
DELETE FROM chunks WHERE book_id IN (SELECT id FROM books WHERE format = 'markdown');
"#,
    },
    Migration {
        version: 37,
        name: "chapter_styles",
        // Markdown formatting (block kinds and inline spans) rides alongside
        // the plain paragraph text so the reader can paint headings, lists,
        // quotes, code, tables and emphasis without changing offsets. Old
        // Markdown rows are marked pending once more so they pick up styles
        // and the marker-free list text.
        sql: r#"
ALTER TABLE chapters ADD COLUMN styles TEXT;
UPDATE books SET chapters_pending = 1 WHERE format = 'markdown';
DELETE FROM chapter_summaries WHERE book_id IN (SELECT id FROM books WHERE format = 'markdown');
DELETE FROM chunks WHERE book_id IN (SELECT id FROM books WHERE format = 'markdown');
"#,
    },
    Migration {
        version: 38,
        name: "markdown_image_assets",
        // Markdown books imported before absolute image paths were copied into
        // the library hold the alt text where the picture should be. Re-extract
        // once more; `chapters::backfill` now copies images into
        // `<book>.assets` and rewrites absolute references to portable
        // `external/…` paths (and keeps already-copied relative assets).
        sql: r#"
UPDATE books SET chapters_pending = 1 WHERE format = 'markdown';
DELETE FROM chapter_summaries WHERE book_id IN (SELECT id FROM books WHERE format = 'markdown');
DELETE FROM chunks WHERE book_id IN (SELECT id FROM books WHERE format = 'markdown');
"#,
    },
    Migration {
        version: 39,
        name: "book_assets",
        // Markdown images are no longer paragraphs in the chapter text: the
        // importer's comrak pass collects references and copies local files
        // into `<book>.assets`, keyed by portable `rel` paths stored here.
        // Every existing Markdown book is re-extracted so its assets list is
        // rebuilt from the source, and caches keyed to the old chapter text
        // are dropped.
        sql: r#"
CREATE TABLE book_assets (
  book_id TEXT NOT NULL REFERENCES books (id) ON DELETE CASCADE,
  rel     TEXT NOT NULL,
  PRIMARY KEY (book_id, rel)
);
UPDATE books SET chapters_pending = 1 WHERE format = 'markdown';
DELETE FROM chapter_summaries WHERE book_id IN (SELECT id FROM books WHERE format = 'markdown');
DELETE FROM chunks WHERE book_id IN (SELECT id FROM books WHERE format = 'markdown');
"#,
    },
    Migration {
        version: 40,
        name: "markdown_legacy_marks_cleanup",
        // Markdown moved to the foliate CFI pipeline (M1/M2): old prose-path
        // highlights and bookmarks carry no CFI and cannot be located in the
        // rendered book, so they would sit on the notes page as dead rows.
        // Remove them and keep each deletion's tombstone (now) so the next
        // WebDAV sync carries the removal instead of pulling the old rows
        // back from another device; reading progress is global and stays.
        sql: r#"
INSERT OR REPLACE INTO annotation_tombstones (id, updated_at)
  SELECT a.id, CAST(strftime('%s','now') AS INTEGER)
  FROM annotations a JOIN books b ON b.id = a.book_id
  WHERE b.format = 'markdown';
DELETE FROM annotations WHERE book_id IN (SELECT id FROM books WHERE format = 'markdown');

INSERT OR REPLACE INTO bookmark_tombstones (id, updated_at)
  SELECT k.id, CAST(strftime('%s','now') AS INTEGER)
  FROM bookmarks k JOIN books b ON b.id = k.book_id
  WHERE b.format = 'markdown';
DELETE FROM bookmarks WHERE book_id IN (SELECT id FROM books WHERE format = 'markdown');
"#,
    },
    Migration {
        version: 41,
        name: "chapters_index_failed",
        // A book whose source file cannot be extracted (a malformed PDF, a
        // file that was moved away) used to stay on the search index queue:
        // every query re-read and re-decoded it before failing again, so one
        // bad book slowed every search forever. Remember the failure here so
        // the automatic pass can skip it. A re-import clears the mark, so a
        // repaired source is picked up again without a manual reset.
        sql: r#"
ALTER TABLE books ADD COLUMN chapters_index_failed TEXT;
"#,
    },
    Migration {
        version: 42,
        name: "pdf_chapters_reflow",
        // PDF text used to be stored one visual line per paragraph, with
        // pdf-extract's glyph spacing kept ("一 觉 醒 来"): the voice read one
        // character at a time and a closing quote on its own line became a
        // punctuation-only utterance Edge answers with no audio. Extraction now
        // reflows the lines (see `document::pdf::reflow`). Old PDF rows keep
        // their stored lines and are reflowed on read until the book is
        // re-extracted — no eager re-extraction of the whole shelf.
        sql: r#"
ALTER TABLE books ADD COLUMN chapters_reflowed INTEGER NOT NULL DEFAULT 0;
"#,
    },
    Migration {
        version: 43,
        name: "chapter_ngram_index",
        // Full-library search decodes every chapter's zstd frame to match a
        // word. A compact per-chapter 3-gram Bloom filter (see
        // `library::retrieval::ngram`) skips ~95% of the decoding without ever
        // producing a false negative. Backfilled in bounded batches at start.
        sql: r#"
ALTER TABLE chapters ADD COLUMN ngram BLOB;
"#,
    },
];

/// Applies every pending migration and returns the resulting schema version.
///
/// Enforcement of foreign keys is off while migrations run. A table rebuild
/// (migration 10) drops the table it replaces, and with enforcement on SQLite
/// answers a `DROP TABLE` with an implicit `DELETE` that cascades into every
/// child table. The pragma is a no-op inside a transaction, so it is switched
/// here rather than in the migration's SQL.
pub fn migrate(conn: &mut Connection) -> AppResult<u32> {
    let current = schema_version(conn)?;
    let enforced = foreign_keys_enforced(conn)?;
    conn.pragma_update(None, "foreign_keys", "OFF")?;

    let result = apply_pending(conn, current);
    if enforced {
        conn.pragma_update(None, "foreign_keys", "ON")?;
    }
    result
}

fn apply_pending(conn: &mut Connection, current: u32) -> AppResult<u32> {
    for migration in MIGRATIONS {
        if migration.version <= current {
            continue;
        }
        let tx = conn.transaction()?;
        tx.execute_batch(migration.sql)?;
        // Setting `user_version` inside the transaction makes the schema change
        // and the version bump atomic.
        tx.pragma_update(None, "user_version", migration.version)?;
        tx.commit()?;
        tracing::info!(version = migration.version, name = migration.name, "迁移已应用");
    }

    schema_version(conn)
}

fn foreign_keys_enforced(conn: &Connection) -> AppResult<bool> {
    let value: i64 = conn.pragma_query_value(None, "foreign_keys", |row| row.get(0))?;
    Ok(value != 0)
}

/// Current `user_version`, i.e. the highest applied migration number.
pub fn schema_version(conn: &Connection) -> AppResult<u32> {
    let version: u32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    Ok(version)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fresh() -> Connection {
        let conn = Connection::open_in_memory().expect("in-memory database must open");
        conn.execute_batch("PRAGMA foreign_keys = ON;").expect("pragma");
        conn
    }

    #[test]
    fn migrations_are_contiguous_from_one() {
        for (index, migration) in MIGRATIONS.iter().enumerate() {
            assert_eq!(migration.version as usize, index + 1, "版本号必须从 1 开始且连续");
        }
    }

    #[test]
    fn applying_twice_is_a_no_op() {
        let mut conn = fresh();
        assert_eq!(migrate(&mut conn).expect("first migrate"), MIGRATIONS.len() as u32);
        assert_eq!(migrate(&mut conn).expect("second migrate"), MIGRATIONS.len() as u32);
    }

    #[test]
    fn schema_creates_expected_tables() {
        let mut conn = fresh();
        migrate(&mut conn).expect("migrate");

        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .expect("prepare");
        let tables: Vec<String> = stmt
            .query_map([], |row| row.get(0))
            .expect("query")
            .collect::<rusqlite::Result<_>>()
            .expect("rows");

        for expected in ["books", "authors", "book_authors", "tags", "book_tags"] {
            assert!(tables.contains(&expected.to_string()), "缺少表 {expected}: {tables:?}");
        }
    }

    #[test]
    fn schema_keeps_each_book_last_export_voice() {
        let mut conn = fresh();
        migrate(&mut conn).expect("migrate");

        let columns: Vec<String> = conn
            .prepare("PRAGMA table_info(books)")
            .expect("prepare")
            .query_map([], |row| row.get(1))
            .expect("query")
            .collect::<rusqlite::Result<_>>()
            .expect("rows");
        assert!(columns.iter().any(|name| name == "tts_export_voice"), "{columns:?}");
    }

    /// The rebuild in migration 27, from the shape this machine actually had:
    /// rows written by the app and by an MCP agent, then an AI-sourced row that
    /// the old CHECK refused.
    ///
    /// This is the test that was missing when `tag.suggestApply` shipped: the
    /// type said `ai`, the schema said only two strings were allowed, and the
    /// only place that showed up was the reader's screen.
    #[test]
    fn the_operations_rebuild_keeps_old_rows_and_accepts_ai() {
        let mut conn = fresh();
        for migration in MIGRATIONS.iter().filter(|migration| migration.version <= 26) {
            conn.execute_batch(migration.sql).expect("apply pre-27 schema");
        }
        conn.pragma_update(None, "user_version", 26).expect("pin version");
        conn.execute(
            "INSERT INTO operations (at, source, action, summary, call_id) \
             VALUES (1, 'ui', 'manage_tags', '加标签：科幻', 'c1')",
            [],
        )
        .expect("old row");
        conn.execute(
            "INSERT INTO operations (at, source, action, summary, call_id) \
             VALUES (2, 'mcp', 'update_metadata', '改了出版社', 'c2')",
            [],
        )
        .expect("mcp row");

        assert_eq!(migrate(&mut conn).expect("migrate"), MIGRATIONS.len() as u32);

        let kept: Vec<(String, String)> = conn
            .prepare("SELECT source, summary FROM operations ORDER BY id")
            .expect("prepare")
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .expect("query")
            .collect::<rusqlite::Result<_>>()
            .expect("rows");
        assert_eq!(
            kept,
            [
                ("ui".to_string(), "加标签：科幻".to_string()),
                ("mcp".to_string(), "改了出版社".to_string())
            ],
            "重建不能丢行，也不能改来源"
        );

        conn.execute(
            "INSERT INTO operations (at, source, action, summary, call_id) \
             VALUES (3, 'ai', 'ai_tags', 'AI 建议的标签：5 本', 'c3')",
            [],
        )
        .expect("ai 来源必须被接受");

        let next: i64 = conn
            .query_row("SELECT seq FROM sqlite_sequence WHERE name = 'operations'", [], |row| {
                row.get(0)
            })
            .expect("sequence");
        assert_eq!(next, 3, "自增序列要接着旧 id 往后走，不能重发一个");
    }

    #[test]
    fn rebuilding_books_keeps_every_row_and_accepts_new_formats() {
        // Start from the schema as it was before the rebuild, with data in a
        // child table: the point of the test is that nothing is lost.
        let mut conn = fresh();
        for migration in &MIGRATIONS[..9] {
            conn.execute_batch(migration.sql).expect("apply v9 schema");
        }
        conn.pragma_update(None, "user_version", 9).expect("pin version");
        conn.execute(
            "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, file_size, \
             added_at, updated_at) VALUES ('b', 'T', 't', 'epub', 'h', 'p', 1, 1, 1)",
            [],
        )
        .expect("insert book");
        conn.execute("INSERT INTO authors (id, name, sort_name) VALUES ('a', 'A', 'a')", [])
            .expect("insert author");
        conn.execute(
            "INSERT INTO book_authors (book_id, author_id, position) VALUES ('b', 'a', 1)",
            [],
        )
        .expect("link");

        assert_eq!(migrate(&mut conn).expect("migrate"), MIGRATIONS.len() as u32);

        let title: String = conn
            .query_row("SELECT title FROM books WHERE id = 'b'", [], |row| row.get(0))
            .expect("书必须还在");
        assert_eq!(title, "T");
        let links: i64 = conn
            .query_row("SELECT COUNT(*) FROM book_authors", [], |row| row.get(0))
            .expect("count");
        assert_eq!(links, 1, "DROP TABLE 不得级联删掉子表行");

        // The constraint that blocked new formats is gone.
        conn.execute(
            "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, file_size, \
             added_at, updated_at) VALUES ('c', 'C', 'c', 'cbz', 'h2', 'p2', 1, 1, 1)",
            [],
        )
        .expect("新格式必须能入库");
    }

    #[test]
    fn deleting_a_book_cascades_to_its_authors() {
        let mut conn = fresh();
        migrate(&mut conn).expect("migrate");
        conn.execute(
            "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, file_size, \
             added_at, updated_at) VALUES ('b', 'T', 't', 'epub', 'h', 'p', 1, 1, 1)",
            [],
        )
        .expect("insert book");
        conn.execute("INSERT INTO authors (id, name, sort_name) VALUES ('a', 'A', 'a')", [])
            .expect("insert author");
        conn.execute(
            "INSERT INTO book_authors (book_id, author_id, position) VALUES ('b', 'a', 1)",
            [],
        )
        .expect("link");

        conn.execute("DELETE FROM books WHERE id = 'b'", []).expect("delete");

        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM book_authors", [], |row| row.get(0))
            .expect("count");
        assert_eq!(left, 0, "外键级联没有生效");
    }

    /// The v17 index, pinned two ways: the history really goes with the book,
    /// and the statement the cascade runs against the child table searches
    /// rather than scans. `EXPLAIN QUERY PLAN` on the parent `DELETE` does not
    /// show the cascade's own plan (verified), so the plan is read off the
    /// child-keyed delete the cascade performs.
    #[test]
    fn deleting_a_book_cascades_to_its_reading_history_by_index() {
        let mut conn = fresh();
        migrate(&mut conn).expect("migrate");
        conn.execute(
            "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, file_size, \
             added_at, updated_at) VALUES ('b', 'T', 't', 'epub', 'h', 'p', 1, 1, 1)",
            [],
        )
        .expect("insert book");
        conn.execute(
            "INSERT INTO reading_sessions (day, book_id, seconds) VALUES ('2026-10-22', 'b', 60)",
            [],
        )
        .expect("insert session");

        // EQP answers four columns — (id, parent, notused, detail) — and the
        // plan text is the last one.
        let plan: String = conn
            .query_row(
                "EXPLAIN QUERY PLAN DELETE FROM reading_sessions WHERE book_id = 'b'",
                [],
                |row| row.get(3),
            )
            .expect("plan");
        assert!(
            plan.contains("reading_sessions_book"),
            "级联删阅读历史必须走 book_id 索引，实际计划：{plan}"
        );

        conn.execute("DELETE FROM books WHERE id = 'b'", []).expect("delete");

        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM reading_sessions", [], |row| row.get(0))
            .expect("count");
        assert_eq!(left, 0, "阅读历史必须随书一起删除");
    }

    #[test]
    fn migration_39_creates_book_assets_and_marks_markdown_pending() {
        let mut conn = fresh();
        conn.pragma_update(None, "foreign_keys", "OFF").expect("pragma");
        for migration in MIGRATIONS.iter().filter(|migration| migration.version <= 38) {
            conn.execute_batch(migration.sql).expect("pre-39 schema");
        }
        conn.pragma_update(None, "user_version", 38).expect("pin version");
        conn.pragma_update(None, "foreign_keys", "ON").expect("pragma");
        conn.execute(
            "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, file_size, \
             added_at, updated_at, chapters_pending) \
             VALUES ('md', 'M', 'm', 'markdown', 'h1', 'p1', 1, 1, 1, 0)",
            [],
        )
        .expect("md book");
        conn.execute(
            "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, file_size, \
             added_at, updated_at, chapters_pending) \
             VALUES ('ep', 'E', 'e', 'epub', 'h2', 'p2', 1, 1, 1, 0)",
            [],
        )
        .expect("epub book");
        conn.execute(
            "INSERT INTO chapters (book_id, idx, title, content, chars) VALUES ('md', 0, 'T', 'x', 1)",
            [],
        )
        .expect("chapter");

        assert_eq!(migrate(&mut conn).expect("migrate"), MIGRATIONS.len() as u32);

        let pending = |id: &str| -> i64 {
            conn.query_row("SELECT chapters_pending FROM books WHERE id = ?1", [id], |row| {
                row.get(0)
            })
            .expect("pending")
        };
        assert_eq!(pending("md"), 1, "Markdown 书要重新抽取");
        assert_eq!(pending("ep"), 0, "其他格式不受影响");
        conn.execute("INSERT INTO book_assets (book_id, rel) VALUES ('md', 'img/a.png')", [])
            .expect("book_assets table");
        conn.execute("DELETE FROM books WHERE id = 'md'", []).expect("delete");
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM book_assets", [], |row| row.get(0))
            .expect("count");
        assert_eq!(left, 0, "book_assets 随书级联删除");
    }

    #[test]
    fn migration_40_cleans_markdown_marks_and_leaves_sync_tombstones() {
        let mut conn = fresh();
        conn.pragma_update(None, "foreign_keys", "OFF").expect("pragma");
        for migration in MIGRATIONS.iter().filter(|migration| migration.version <= 39) {
            conn.execute_batch(migration.sql).expect("pre-40 schema");
        }
        conn.pragma_update(None, "user_version", 39).expect("pin version");
        conn.pragma_update(None, "foreign_keys", "ON").expect("pragma");
        conn.execute_batch(
            "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, file_size, \
             added_at, updated_at, progress) \
             VALUES ('md', 'M', 'm', 'markdown', 'h1', 'p1', 1, 1, 1, 0.4), \
                    ('ep', 'E', 'e', 'epub', 'h2', 'p2', 1, 1, 1, 0.2);
             INSERT INTO annotations (id, book_id, chapter_idx, start_char, end_char, text, \
             color, created_at, updated_at) \
             VALUES ('a-md', 'md', 0, 0, 1, '旧', '#ffd12e', 1, 1), \
                    ('a-ep', 'ep', 0, 0, 1, '留', '#ffd12e', 1, 1);
             INSERT INTO bookmarks (id, book_id, chapter_idx, fraction, label, created_at, \
             updated_at) VALUES ('k-md', 'md', 0, 0.1, '旧', 1, 1), \
                    ('k-ep', 'ep', 0, 0.2, '留', 1, 1);",
        )
        .expect("seed");

        assert_eq!(migrate(&mut conn).expect("migrate"), MIGRATIONS.len() as u32);

        let ids = |table: &str| -> Vec<String> {
            conn.prepare(&format!("SELECT id FROM {table} ORDER BY id"))
                .expect("prepare")
                .query_map([], |row| row.get(0))
                .expect("query")
                .collect::<rusqlite::Result<_>>()
                .expect("rows")
        };
        assert_eq!(ids("annotations"), ["a-ep"], "Markdown 旧标注要清掉");
        assert_eq!(ids("bookmarks"), ["k-ep"], "Markdown 旧书签要清掉");
        assert_eq!(ids("annotation_tombstones"), ["a-md"], "删除要留同步墓碑");
        assert_eq!(ids("bookmark_tombstones"), ["k-md"], "删除要留同步墓碑");
        let tombstone_at: i64 = conn
            .query_row("SELECT updated_at FROM annotation_tombstones", [], |row| row.get(0))
            .expect("tombstone");
        assert!(tombstone_at > 1, "墓碑时钟须晚于旧记录，才能压过远端 live 行");
        let progress: f64 = conn
            .query_row("SELECT progress FROM books WHERE id = 'md'", [], |row| row.get(0))
            .expect("progress");
        assert!((progress - 0.4).abs() < 1e-9, "阅读进度保留");
    }

    #[test]
    fn content_hash_is_unique() {
        let mut conn = fresh();
        migrate(&mut conn).expect("migrate");
        let insert = "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, \
                      file_size, added_at, updated_at) \
                      VALUES (?1, 'T', 't', 'epub', 'same', 'p', 1, 1, 1)";
        conn.execute(insert, ("one",)).expect("first insert");
        assert!(conn.execute(insert, ("two",)).is_err(), "相同哈希必须被拒绝");
    }
}
