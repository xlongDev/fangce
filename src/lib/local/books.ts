/**
 * The shelf: importing a picked file, listing, editing and deleting books, and
 * handing a book's own file back out.
 *
 * One book is one row in the `books` store, its bytes in `files`, its chapters
 * in `chapters`, keyed `<id>` and `<id>:<idx>`. What a *reader* does with one
 * book is in `reader.ts`; this is what the *shelf* does.
 */

import type { PDFDocumentProxy } from "pdfjs-dist";

import type {
  Annotation,
  Bookmark,
  BookMetadataPatch,
  BookQuery,
  BookSummary,
  ChapterContent,
  ChapterMeta,
  Facet,
  ImportOutcome,
  LibraryFacets,
  LibraryStats,
} from "@/lib/bindings";
import { matchesPinyinSearch } from "@/features/library/pinyin";
import { foldLanguage } from "@/features/library/shelfQuery";
import { filename } from "@/lib/filename";
import { countChars, pdfLines } from "@/lib/local/blocks";
import * as db from "@/lib/local/db";
import { readBook } from "@/lib/local/import";
import { loadDoc, renderFirstPagePng } from "@/lib/pdf";
import { downloadBytes } from "@/lib/local/save";
import { bookFile } from "./reader";
import {
  type SUMMARY_KEYS,
  type StoredBook,
  type StoredImage,
  authorNames,
  bookRow,
  coverUrls,
  newId,
  now,
  patchBook,
  summaryOf,
} from "./rows";

/* ---------------------------------------------------------------- importing */

/**
 * Imports picked files.
 *
 * The desktop takes paths because its picker hands them over; a browser file
 * input hands over `File`s, so that is what this takes. A file already on the
 * shelf is reported as a duplicate rather than stored twice — title and size
 * together are the cheap stand-in for the content hash the desktop uses.
 *
 * `onProgress` fires once per file, whatever its outcome, and each call means
 * "the shelf's state just changed" — the desktop answers the same question
 * with its `book://import-progress` event, which exists because there is no
 * event channel out here. The shelf's caller coalesces the burst into one
 * refetch per quiet stretch.
 */
export async function bookImportFiles(
  files: File[],
  onProgress?: () => void,
): Promise<ImportOutcome[]> {
  // The shelf is read once and kept up to date as rows go in, so two copies of
  // the same file in one batch cannot both land. Imports run in parallel — each
  // one is mostly parsing — and the shelf's own duplicate test is the cheap
  // stand-in for the content hash the desktop uses.
  const shelf = await db.all<StoredBook>("books");
  const seen = new Set(shelf.map((book) => `${book.title}\u0000${book.fileSize}`));
  return Promise.all(
    files.map(async (file) => {
      const outcome = await importOne(file, seen);
      onProgress?.();
      return outcome;
    }),
  );
}

async function importOne(file: File, seen: Set<string>): Promise<ImportOutcome> {
  try {
    const parsed = await readBook(file);
    const key = `${parsed.title}\u0000${file.size}`;
    if (seen.has(key)) {
      const clash = (await db.all<StoredBook>("books")).find(
        (book) => book.title === parsed.title && book.fileSize === file.size,
      );
      return {
        kind: "duplicate",
        path: file.name,
        id: clash?.id ?? "",
        title: parsed.title,
      };
    }
    seen.add(key);
    const id = newId();
    const stamp = now();
    const row: StoredBook = {
      id,
      title: parsed.title,
      subtitle: parsed.subtitle,
      description: parsed.description,
      language: parsed.language,
      publisher: parsed.publisher,
      // The browser's importer reads what foliate gives it, which has no ISBN
      // and no publication year. Left null rather than guessed at: a fill from
      // the catalogue is what puts real values here.
      isbn: null,
      publishedYear: null,
      rating: null,
      ratingCount: null,
      ratingSource: null,
      doubanUrl: null,
      format: parsed.format,
      fileSize: file.size,
      addedAt: stamp,
      updatedAt: stamp,
      lastReadAt: null,
      progress: null,
      location: null,
      favorite: false,
      favoriteAt: null,
      external: false,
      sourceExists: true,
      authors: parsed.authors,
      tags: [],
      toc: parsed.toc,
      images: parsed.images,
    };
    await db.put("books", id, row);
    // 🔴 The bytes, not the `File`. WebKit will not store a `File` object in
    // IndexedDB and aborts the transaction doing it, so a book imported there
    // had a row and no file — see the note on `run` in `db.ts`.
    await db.put("files", id, await file.arrayBuffer());
    if (parsed.cover) {
      await db.put("files", `${id}:cover`, {
        type: parsed.cover.type,
        bytes: await parsed.cover.arrayBuffer(),
      } satisfies StoredImage);
    }
    await Promise.all(
      (parsed.chapters ?? []).map((chapter) => db.put("chapters", `${id}:${chapter.idx}`, chapter)),
    );
    if (parsed.format === "pdf") await describePdf(id);
    return { kind: "imported", path: file.name, id, title: parsed.title };
  } catch (error) {
    return {
      kind: "failed",
      path: file.name,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Fills in what a PDF cannot say about itself until it can be read: its pages
 * are its table of contents, and its cover is page one.
 *
 * Both come from the reader's own pdf.js path (`lib/pdf.ts`) — the same code
 * the desktop backfills covers with — which is why this runs *after* the bytes
 * are stored: that path reads the book through `bookFile`, which in this build
 * is IndexedDB.
 */
/**
 * Every page's lines, in reading order.
 *
 * pdf.js hands over positioned runs, not paragraphs: the runs that share a
 * baseline are one line, and the document's own end-of-line markers say where a
 * line stops. Both are used — a file that marks nothing still breaks where the
 * baseline moves — and the result is one chapter per page, which is the shape
 * the reader's page index already has.
 *
 * Blank pages keep their entry. A PDF is fixed layout, so page N of the reader
 * has to stay page N of the document whatever its text did.
 */
async function pdfPages(doc: PDFDocumentProxy): Promise<ChapterContent[]> {
  const chapters: ChapterContent[] = [];
  for (let number = 1; number <= doc.numPages; number += 1) {
    let paragraphs: string[] = [];
    try {
      const page = await doc.getPage(number);
      paragraphs = pdfLines((await page.getTextContent()).items);
      page.cleanup();
    } catch {
      // A page pdf.js will not decode is a blank page here; its number stays.
    }
    chapters.push({ idx: number - 1, title: `第 ${number} 页`, paragraphs });
  }
  return chapters;
}

async function describePdf(id: string): Promise<void> {
  try {
    const doc = await loadDoc(id);
    // The text first: it is what the page count is *for*, and the TOC's
    // character counts are read off it rather than guessed at.
    const chapters = await pdfPages(doc);
    const toc: ChapterMeta[] = chapters.map((chapter) => ({
      idx: chapter.idx,
      title: chapter.title,
      chars: countChars(chapter.paragraphs),
    }));
    let title: string | null = null;
    try {
      const meta = (await doc.getMetadata()) as { info?: { Title?: unknown } };
      const found = meta.info?.Title;
      title = typeof found === "string" && found.trim().length > 0 ? found.trim() : null;
    } catch {
      // A document without an info dictionary keeps the file's own name.
    }
    await patchBook(id, title ? { toc, title } : { toc });
    // A scanned book extracts to nothing but blank pages; storing them would
    // only make every chapter look searchable and empty.
    if (chapters.some((chapter) => chapter.paragraphs.length > 0)) {
      await Promise.all(
        chapters.map((chapter) => db.put("chapters", `${id}:${chapter.idx}`, chapter)),
      );
    }
    const png = await renderFirstPagePng(id);
    await bookCoverSave(id, [...new Uint8Array(png)]);
  } catch {
    // A scanned or damaged PDF simply keeps the placeholder cover and one
    // chapter, which is what the shelf shows for a book it cannot open.
  }
}
/* ------------------------------------------------------------------ library */

/** One dimension of the shelf query, so a facet can be counted with its own
 *  filter cleared. Mirrors `repository::Dimension` on the Rust side. */
type Dimension = "format" | "language" | "publisher" | "status" | "cover" | "source";

/** Which slice of its reading history a row is in. Same thresholds as Rust's
 *  `ReadingStatus`: finished at 99.9%, because the last page of a real book is
 *  often an index nobody turns to. */
function statusOf(book: StoredBook): "unread" | "reading" | "finished" {
  const progress = book.progress ?? 0;
  if (progress >= 0.999) return "finished";
  return progress > 0 ? "reading" : "unread";
}

/**
 * Whether one row survives the shelf query.
 *
 * `skip` leaves one dimension out — the rule facet counting needs, and the
 * reason this is a function rather than the inline filter `bookList` used to
 * carry: two copies of these clauses would drift, and the shelf and its counts
 * would disagree in a way nobody would think to test.
 */
function matches(
  book: StoredBook,
  query: BookQuery,
  skip?: Dimension,
  covered?: ReadonlySet<string>,
): boolean {
  // Which set of rows, not a narrowing of one: never skipped by `skip`, or a
  // facet counted inside the bin would count the shelf.
  const trashed = book.deletedAt !== undefined;
  if (query.trash ? !trashed : trashed) return false;

  const needle = query.search?.trim().toLowerCase() ?? "";
  const tag = query.tag?.trim().toLowerCase() ?? "";
  if (query.filter === "favorites" && !book.favorite) return false;
  if (query.filter === "recent" && book.lastReadAt === null) return false;
  if (tag && !book.tags.some((name) => name.toLowerCase() === tag)) return false;
  // Like the search term, this narrows every facet rather than being one.
  if (query.untagged && book.tags.length > 0) return false;
  if (query.noAuthors && book.authors.length > 0) return false;
  if (query.noDescription && (book.description ?? "").trim() !== "") return false;
  if (query.noPublisher && (book.publisher ?? "").trim() !== "") return false;
  if (
    needle &&
    !matchesPinyinSearch(book.title, needle) &&
    !book.authors.some((author) => matchesPinyinSearch(author, needle))
  ) {
    return false;
  }
  if (skip !== "format" && query.formats?.length && !query.formats.includes(book.format)) {
    return false;
  }
  if (skip !== "language" && query.languages?.length) {
    const wanted = query.languages.map(foldLanguage);
    if (!book.language || !wanted.includes(foldLanguage(book.language))) return false;
  }
  if (skip !== "publisher" && query.publishers?.length) {
    if (!book.publisher || !query.publishers.includes(book.publisher)) return false;
  }
  if (skip !== "status" && query.status && query.status !== "any") {
    if (statusOf(book) !== query.status) return false;
  }
  if (skip !== "cover" && query.hasCover != null) {
    if (covered?.has(book.id) !== query.hasCover) return false;
  }
  // The browser store always keeps the file itself, so no book is in place.
  if (skip !== "source" && query.external != null && query.external) return false;
  return true;
}

/** Every stored row with `authors` settled, which is what both readers below
 *  want before they look at anything. */
async function shelfRows(): Promise<StoredBook[]> {
  const rows = await db.all<StoredBook>("books");
  // A row written before `authorNames` existed can still hold foliate's
  // contributor objects. The rows are fresh out of the store, so they are
  // settled in place.
  for (const row of rows) row.authors = authorNames(row.authors);
  return rows;
}

/** The shelf, filtered and sorted the way the Rust query does it. */
export async function bookList(query: BookQuery): Promise<BookSummary[]> {
  const rows = await shelfRows();
  const kept = rows.filter((book) => matches(book, query));
  const by: Record<string, (a: StoredBook, b: StoredBook) => number> = {
    recentlyAdded: (a, b) => b.addedAt - a.addedAt,
    recentlyRead: (a, b) => (b.lastReadAt ?? 0) - (a.lastReadAt ?? 0),
    progressDesc: (a, b) => (b.progress ?? 0) - (a.progress ?? 0),
    // A book never starred has no stamp and sinks to the bottom, matching
    // SQLite's NULL-last DESC on the desktop shelf.
    favoriteAtDesc: (a, b) => (b.favoriteAt ?? 0) - (a.favoriteAt ?? 0),
    titleAsc: (a, b) => a.title.localeCompare(b.title, "zh"),
    authorAsc: (a, b) =>
      (a.authors[0] ?? "").localeCompare(b.authors[0] ?? "", "zh") ||
      a.title.localeCompare(b.title, "zh"),
  };
  const compare = by[query.sort ?? "recentlyAdded"] ?? by.recentlyAdded!;
  return Promise.all(kept.toSorted(compare).map(summaryOf));
}

/**
 * Counts for the shelf's filter panel.
 *
 * The cover dimension is the one thing the row does not carry — the picture
 * lives in its own store — so it is resolved once for the whole shelf. That is
 * the same per-book read `bookList` already pays when it builds summaries, so
 * the panel costs a second pass over a shelf the grid just walked.
 */
export async function bookFacets(query: BookQuery): Promise<LibraryFacets> {
  const rows = await shelfRows();
  const covered = new Set<string>();
  await Promise.all(
    rows.map(async (row) => {
      if ((await summaryOf(row)).coverUrl) covered.add(row.id);
    }),
  );

  const tally = (pick: (book: StoredBook) => string | null | undefined): Facet[] => {
    const counts = new Map<string, number>();
    for (const book of rows) {
      if (!matches(book, query, undefined, covered)) continue;
      const value = pick(book)?.trim();
      if (!value) continue;
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return [...counts]
      .map(([value, count]) => ({ value, count }))
      .toSorted((a, b) => b.count - a.count || a.value.localeCompare(b.value, "zh"));
  };

  // Each dimension is counted with its own filter cleared, exactly as
  // `repository::facets` does — otherwise picking a value would hide it and
  // leave the reader no way back.
  const statusRows = rows.filter((book) => matches(book, query, "status", covered));
  const coverRows = rows.filter((book) => matches(book, query, "cover", covered));
  const sourceRows = rows.filter((book) => matches(book, query, "source", covered));
  const untaggedRows = rows.filter((book) =>
    matches(book, { ...query, untagged: false }, undefined, covered),
  );

  return {
    formats: tally((book) => book.format),
    languages: tally((book) => (book.language ? foldLanguage(book.language) : undefined)),
    publishers: tally((book) => book.publisher),
    status: (["unread", "reading", "finished"] as const).map((value) => ({
      value,
      count: statusRows.filter((book) => statusOf(book) === value).length,
    })),
    covers: [
      { value: "has", count: coverRows.filter((book) => covered.has(book.id)).length },
      { value: "none", count: coverRows.filter((book) => !covered.has(book.id)).length },
    ],
    sources: [
      { value: "external", count: 0 },
      { value: "copied", count: sourceRows.length },
    ],
    untaggedCount: untaggedRows.filter((book) => book.tags.length === 0).length,
    noAuthorsCount: rows.filter(
      (book) =>
        matches(book, { ...query, noAuthors: false }, undefined, covered) &&
        book.authors.length === 0,
    ).length,
    noDescriptionCount: rows.filter(
      (book) =>
        matches(book, { ...query, noDescription: false }, undefined, covered) &&
        (book.description ?? "").trim() === "",
    ).length,
    noPublisherCount: rows.filter(
      (book) =>
        matches(book, { ...query, noPublisher: false }, undefined, covered) &&
        (book.publisher ?? "").trim() === "",
    ).length,
  };
}

export async function bookStats(): Promise<LibraryStats> {
  const rows = await db.all<StoredBook>("books");
  const live = rows.filter((book) => book.deletedAt === undefined);
  return {
    total: live.length,
    favorites: live.filter((book) => book.favorite).length,
    reading: live.filter((book) => book.lastReadAt !== null && (book.progress ?? 0) < 0.999).length,
    finished: live.filter((book) => (book.progress ?? 0) >= 0.999).length,
    trashed: rows.length - live.length,
  };
}

export async function bookGet(id: string): Promise<BookSummary | null> {
  const row = await bookRow(id);
  // A trashed book answers the same way a missing one does — the shelf cannot
  // show it, so the reader must not open it.
  return row && row.deletedAt === undefined ? summaryOf(row) : null;
}

/** Everything a delete needs to know about a book's rows in the other stores.
 *
 * Read once for the whole batch, never once per book: the stores carry no index
 * on `bookId` — `lib/local/db.ts` has no indexes at all — so finding a book's
 * annotations means reading the store. Doing that per book made a batch
 * quadratic in the size of the library: fifty books out of a shelf holding ten
 * thousand highlights read those ten thousand rows fifty times, and every one
 * of those full reads deserializes on the main thread, which is what "the page
 * froze" looked like from the outside.
 */
interface DeleteContext {
  /** Chapter keys per book id. A chapter key is `<bookId>:<idx>` and a book id
   *  is a UUID, which contains no colon — so the split at the first colon is
   *  exact, and no book's chapters can be mistaken for another's. */
  chapters: Map<string, string[]>;
  annotations: Map<string, string[]>;
  bookmarks: Map<string, string[]>;
}

async function loadDeleteContext(ids: readonly string[]): Promise<DeleteContext> {
  const wanted = new Set(ids);
  const [chapterKeys, annotations, bookmarks] = await Promise.all([
    db.keys("chapters"),
    db.all<Annotation>("annotations"),
    db.all<Bookmark>("bookmarks"),
  ]);

  const chapters = new Map<string, string[]>();
  for (const key of chapterKeys) {
    const colon = key.indexOf(":");
    // A key with no colon is not a chapter row any writer of this store has
    // ever made; it belongs to no book, exactly as the old `startsWith` test
    // would have left it.
    if (colon < 0) continue;
    const bookId = key.slice(0, colon);
    if (!wanted.has(bookId)) continue;
    const bucket = chapters.get(bookId);
    if (bucket) bucket.push(key);
    else chapters.set(bookId, [key]);
  }
  const marks = <T extends { id: string; bookId: string }>(rows: T[]) => {
    const grouped = new Map<string, string[]>();
    for (const row of rows) {
      if (!wanted.has(row.bookId)) continue;
      const bucket = grouped.get(row.bookId);
      if (bucket) bucket.push(row.id);
      else grouped.set(row.bookId, [row.id]);
    }
    return grouped;
  };

  return { chapters, annotations: marks(annotations), bookmarks: marks(bookmarks) };
}

/** Takes one book off the shelf: its row, its bytes, its cover, and the
 *  chapters, highlights and bookmarks hanging off it. Each store loses its
 *  rows in one transaction rather than one transaction per row. */
async function deleteOneBook(id: string, context: DeleteContext): Promise<void> {
  await Promise.all([
    db.del("books", id),
    db.del("files", id),
    db.del("files", `${id}:cover`),
    db.delMany("chapters", context.chapters.get(id) ?? []),
    db.delMany("annotations", context.annotations.get(id) ?? []),
    db.delMany("bookmarks", context.bookmarks.get(id) ?? []),
  ]);
  const url = coverUrls.get(id);
  if (url) {
    URL.revokeObjectURL(url);
    coverUrls.delete(id);
  }
}

/** Takes one book off the shelf — into the bin.
 *
 *  A timestamp, not a delete: the row, the bytes, the cover, the chapters and
 *  every highlight stay, and `matches` stops answering for it. That is what
 *  makes the undo one write.
 */
export async function bookDelete(id: string): Promise<void> {
  await patchBook(id, { deletedAt: now() });
}

/** The shelf's batch bar, on this side.
 *
 *  One write per book rather than the old per-book scan of three stores: a
 *  trashed book keeps everything it owned, so there is nothing to collect and
 *  nothing to unlink.
 */
export async function bookDeleteMany(ids: string[]): Promise<void> {
  const at = now();
  for (const id of ids) await patchBook(id, { deletedAt: at });
}

/** Takes books back out of the bin, dropping the timestamp entirely rather
 *  than setting it to `undefined` — an absent key is the shelf's own shape. */
export async function bookRestore(ids: string[]): Promise<void> {
  for (const id of ids) {
    const row = await bookRow(id);
    if (!row) continue;
    const { deletedAt: _gone, ...live } = row;
    await db.put("books", id, { ...live, updatedAt: now() });
  }
}

/** Deletes one book and its files for good — only offered from the bin.
 *  `deleteSources` is a desktop-only notion: the browser has no external files. */
export async function bookPurge(id: string, _deleteSources: boolean): Promise<void> {
  const context = await loadDeleteContext([id]);
  await deleteOneBook(id, context);
}

/** Same contract as [`bookDeleteMany`] used to have: one read of the library,
 *  then each book's rows gone in a transaction per store. */
export async function bookPurgeMany(ids: string[], _deleteSources: boolean): Promise<void> {
  if (ids.length === 0) return;
  const context = await loadDeleteContext(ids);
  await Promise.all(ids.map((id) => deleteOneBook(id, context)));
}

/** Empties the bin, returning how many books went. */
export async function bookEmptyTrash(): Promise<number> {
  const rows = await db.all<StoredBook>("books");
  const ids = rows.filter((row) => row.deletedAt !== undefined).map((row) => row.id);
  if (ids.length === 0) return 0;
  const context = await loadDeleteContext(ids);
  await Promise.all(ids.map((id) => deleteOneBook(id, context)));
  return ids.length;
}

export async function bookSetFavorite(id: string, favorite: boolean): Promise<void> {
  const row = await bookRow(id);
  if (!row || row.favorite === favorite) return;
  await patchBook(id, { favorite, favoriteAt: favorite ? now() : null });
}

export async function bookSetFavoriteMany(ids: string[], favorite: boolean): Promise<void> {
  for (const id of ids) await bookSetFavorite(id, favorite);
}

/** `coverUrl` is the picture to fetch with this save.
 *
 * The browser build has no catalogue lookup (the candidate list is desktop
 * only), so it is always `null` here — and `false` says honestly that no
 * picture was written, rather than pretending. */
export async function bookUpdate(
  id: string,
  patch: BookMetadataPatch,
  _coverUrl?: string | null,
  _coverPath?: string | null,
): Promise<boolean> {
  await patchBook(id, {
    title: patch.title,
    subtitle: patch.subtitle,
    description: patch.description,
    language: patch.language,
    publisher: patch.publisher,
    // Every field the sheet can write, not the six it used to. The rest were
    // being dropped on the floor here: typing an ISBN in the browser build and
    // pressing 保存 did nothing at all, and the same would have been true of a
    // rating carried through the form.
    isbn: patch.isbn,
    publishedYear: patch.publishedYear,
    rating: patch.rating,
    ratingCount: patch.ratingCount,
    ratingSource: patch.ratingSource,
    doubanUrl: patch.doubanUrl,
    authors: patch.authors,
  });
  return false;
}

export async function bookCoverSave(id: string, bytes: number[]): Promise<void> {
  const url = coverUrls.get(id);
  if (url) {
    URL.revokeObjectURL(url);
    coverUrls.delete(id);
  }
  await db.put("files", `${id}:cover`, {
    type: "image/png",
    bytes: new Uint8Array(bytes).buffer,
  } satisfies StoredImage);
}
/**
 * Saves the book's own file through the browser's download.
 *
 * `path` is ignored — it is where the desktop writes, and this build has
 * nowhere to write to. The signature is the command's, because one name has to
 * answer on both sides; the name a download gets comes from here, since the row
 * holds the two fields it needs and there is no save panel to ask in.
 */
export async function bookExport(id: string, _path: string): Promise<null> {
  const book = await bookRow(id);
  downloadBytes(await bookFile(id), savedName(book));
  return null;
}

/** What a saved copy is called: the title, cleaned, plus the format's own
 *  extension — a book's format names itself except markdown, whose files are
 *  `md`. */
function savedName(book: StoredBook | null): string {
  if (!book) return "book.bin";
  const extension = book.format === "markdown" ? "md" : book.format;
  return `${filename(book.title, "book")}.${extension}`;
}
/** The `BookSummary` shape without its table of contents, for callers that
 *  build one by hand (tests). */
export function stripRow(book: StoredBook): Omit<StoredBook, (typeof SUMMARY_KEYS)[number]> {
  const { toc: _toc, images: _images, ...rest } = book;
  return rest;
}
