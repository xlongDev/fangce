import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist";
import type * as PdfjsModule from "pdfjs-dist";

import { demoPdfBytes } from "@/lib/demo";
import { ipc, isDesktopRuntime } from "@/lib/ipc";

/**
 * Everything pdf.js, in one place: the lazy loader, the per-book document
 * cache, the bookmark outline and the first-page cover renderer. The reader,
 * the table of contents and the library's cover backfill all share this
 * module, so the library chunk only loads when a PDF actually needs it.
 */

let pdfjsPromise: Promise<typeof PdfjsModule> | null = null;

/** Loads pdf.js once. The worker's hashed asset URL comes from Vite's `?url`
    resolution, resolved at build time and handed to the library. */
function loadPdfjs() {
  pdfjsPromise ??= (async () => {
    const [pdfjs, worker] = await Promise.all([
      import("pdfjs-dist"),
      import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
    ]);
    pdfjs.GlobalWorkerOptions.workerSrc = (worker as { default: string }).default;
    return pdfjs;
  })();
  return pdfjsPromise;
}

/**
 * How many documents are kept parsed at once.
 *
 * The map used to be a session-long cache: every PDF ever opened stayed
 * parsed — its file bytes in the pdf.js worker, its page tree, its fonts —
 * until the app quit. A library of scanned books is hundreds of megabytes of
 * that, and it is held by a worker the shelf's own allocations then have to
 * compete with.
 *
 * Three, not one: 对照阅读 puts two documents on screen at once, and the
 * third is the book the reader just left. Evicting down to the pair would make
 * every hop between two books re-parse one of them, which is the opposite of
 * what the cache is for.
 */
const MAX_DOCS = 3;

/** One cached document: what the callers await, and how to let it go. */
interface DocEntry {
  promise: Promise<PDFDocumentProxy>;
  /**
   * Frees the document *and its worker*.
   *
   * `PDFDocumentProxy` has no `destroy` in pdf.js 6 — `cleanup()` only drops
   * page and font caches, while the file's bytes stay in the transport. The
   * loading task is the only handle that actually ends it, so it is kept here
   * rather than discarded after `.promise`.
   */
  release: () => void;
}

/** Insertion order is recency order — `loadDoc` re-inserts on a hit. */
const docs = new Map<string, DocEntry>();

/**
 * Books whose document must outlive the reader that opened it.
 *
 * The OCR run is the one such consumer: it renders page 300 of a book whose
 * reader was unmounted ten minutes ago (see `stores/ocrRun.ts`). Pinned books
 * are skipped by `trim` rather than counted against it, so a run can never be
 * evicted out from under itself.
 */
const pinned = new Set<string>();

export function pinDoc(bookId: string): void {
  pinned.add(bookId);
}

export function unpinDoc(bookId: string): void {
  pinned.delete(bookId);
}

/**
 * Drops the least recently used documents until the map is back inside its
 * budget.
 *
 * The reference is removed before the task is destroyed, so a `loadDoc` that
 * lands while a destroy is in flight starts a fresh parse instead of being
 * handed the dying document.
 */
function trim(): void {
  for (const id of docs.keys()) {
    if (docs.size <= MAX_DOCS) return;
    if (pinned.has(id)) continue;
    const entry = docs.get(id);
    docs.delete(id);
    entry?.release();
  }
}

/**
 * The document's bytes: the book's own, from whichever store this build has.
 *
 * `?demo=1&pdf=1` is the one exception — the sample PDF has no bytes of its
 * own, it is generated for the preview — so the fixture is checked first and
 * everything else goes to the command channel, which reads SQLite on the
 * desktop and IndexedDB in the browser. An imported PDF therefore opens the
 * same way in either build, rather than the browser refusing a book it just
 * accepted.
 */
async function bookBytes(bookId: string): Promise<ArrayBuffer> {
  if (!isDesktopRuntime) {
    const fixture = await demoPdfBytes(bookId);
    if (fixture) return fixture;
  }
  return ipc.bookFile(bookId);
}

/**
 * How the document is opened: streamed from the protocol, or handed over whole.
 *
 * The whole-file path is the one cost that grows with the book — a 300 MB scan
 * is 300 MB copied through the command channel before pdf.js can read the first
 * byte of it, which is why opening a big book was slow exactly once per book
 * (after that `docs` has it). The 方册 protocol already serves book files with
 * HTTP Range, so pdf.js can fetch the first chunk and then only the pages the
 * reader actually looks at — the same move the EPUB path made, and for the same
 * reason (see `FoliateBookView`'s `bookSourceUrl` branch).
 *
 * The fallback is not decoration: `getDocument` rejects on its *first* request,
 * so a platform where the custom scheme cannot be read this way fails at open,
 * before anything is shown, and the whole-file path picks it up from there.
 */
async function openDocument(
  bookId: string,
  pdfjs: typeof PdfjsModule,
): Promise<PDFDocumentLoadingTask> {
  const options = {
    // JPEG2000 and JBIG2 page images decode in the worker through the wasm
    // files copied into `public/pdfjs/`; without them such pages (very
    // common as a book's cover page) render as blank white.
    wasmUrl: `${import.meta.env.BASE_URL}pdfjs/`,
  };
  if (isDesktopRuntime) {
    const url = await ipc.bookSourceUrl(bookId);
    const streamed = pdfjs.getDocument({ ...options, url });
    try {
      // Awaited here rather than by the caller: this is where "did the scheme
      // work" can still be answered with a different opener instead of an
      // error the reader would see.
      await streamed.promise;
      return streamed;
    } catch (cause) {
      console.warn("PDF 流式打开失败，回退整文件传输", cause);
      void streamed.destroy().catch(() => {});
    }
  }
  const bytes = new Uint8Array(await bookBytes(bookId));
  return pdfjs.getDocument({ ...options, data: bytes });
}

/**
 * The document for a book, parsed once and then kept while it is one of the
 * `MAX_DOCS` most recent.
 *
 * The reader asks for pages as it flips, so the parse is the expensive part and
 * reusing it is the point: reopening the book you were just reading is
 * immediate. What it is *not* is permanent — see `trim`.
 */
export function loadDoc(bookId: string): Promise<PDFDocumentProxy> {
  const cached = docs.get(bookId);
  if (cached) {
    // Re-inserted, so the map's own order stays the recency order `trim`
    // evicts by. A hit is what "still in use" looks like from here.
    docs.delete(bookId);
    docs.set(bookId, cached);
    return cached.promise;
  }
  let task: PDFDocumentLoadingTask | null = null;
  let released = false;
  const promise = (async () => {
    const pdfjs = await loadPdfjs();
    task = await openDocument(bookId, pdfjs);
    // Trimmed while this document was still opening: the entry is already out
    // of the map, so the one it just built has to be ended here instead.
    if (released) void task.destroy().catch(() => {});
    return task.promise;
  })();
  docs.set(bookId, {
    promise,
    release: () => {
      released = true;
      void task?.destroy().catch(() => {});
    },
  });
  trim();
  return promise;
}

/** One entry of a PDF's bookmark outline, flattened in reading order. */
export interface PdfOutlineItem {
  title: string;
  /** 0-based page the entry points at. */
  page: number;
  /** Nesting level, 0-based; the reader indents by this. */
  depth: number;
}

const MAX_OUTLINE_ITEMS = 2048;

/** The document's own bookmarks, with every destination resolved to a page
    index. pdf.js does the heavy lifting here — named destinations, `/A`
    actions and UTF-16 titles included — which a hand-rolled walker gets
    wrong on real-world files. */
export async function readPdfOutline(bookId: string): Promise<PdfOutlineItem[]> {
  const doc = await loadDoc(bookId);
  const root = (await doc.getOutline()) ?? [];

  // Pass 1 (synchronous): flatten the bookmark tree in reading order with an
  // explicit stack — children right after their parent, depth attached.
  type Node = { item: (typeof root)[number]; depth: number };
  const ordered: Node[] = [];
  const stack: Node[] = root.toReversed().map((item) => ({ item, depth: 0 }));
  while (stack.length > 0 && ordered.length < MAX_OUTLINE_ITEMS) {
    const node = stack.pop()!;
    ordered.push(node);
    stack.push(...node.item.items.toReversed().map((item) => ({ item, depth: node.depth + 1 })));
  }

  // Pass 2: resolve every destination in parallel, keeping the order.
  const pages = await Promise.all(
    ordered.map(async ({ item }) => {
      let dest = item.dest;
      if (typeof dest === "string") dest = await doc.getDestination(dest);
      if (Array.isArray(dest) && dest[0]) {
        try {
          return await doc.getPageIndex(dest[0] as NonNullable<(typeof dest)[number]>);
        } catch {
          return -1; // Destination points outside the document; entry is dead.
        }
      }
      return -1;
    }),
  );

  return ordered
    .map(({ item, depth }, index) => ({ title: item.title ?? "", page: pages[index] ?? -1, depth }))
    .filter((entry) => entry.title !== "" && entry.page >= 0);
}

const pageSizes = new Map<string, Promise<{ width: number; height: number }>>();

/** PDF-unit width/height of page 1, for sizing slots and reporting real zoom.
    `ponytail:` assumes one page size for the whole document; mixed sizes get
    per-page measurements if the mismatch ever jars. */
export function loadPageSize(bookId: string): Promise<{ width: number; height: number }> {
  let cached = pageSizes.get(bookId);
  cached ??= loadDoc(bookId).then(async (doc) => {
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    return { width: base.width, height: base.height };
  });
  pageSizes.set(bookId, cached);
  return cached;
}

/** Height/width ratio of page 1, for sizing the scroll view's page slots. */
export function loadPageAspect(bookId: string): Promise<number> {
  return loadPageSize(bookId).then(({ width, height }) => height / width);
}

/** Renders page 1 as a PNG blob, sized for a shelf cover. Used to backfill
    covers for PDFs, whose first page is the only cover they have. Rejects
    blank renders (undecodable cover images) so the shelf keeps its
    placeholder instead of a white rectangle. */
export async function renderFirstPagePng(bookId: string): Promise<ArrayBuffer> {
  // Pinned for the render: the shelf backfills covers in a loop, one document
  // per book, and without the pin the fourth book's `loadDoc` would trim the
  // first one out from under its own page render — which shows up as covers
  // that silently never arrive, not as an error.
  pinDoc(bookId);
  try {
    return await firstPagePng(bookId);
  } finally {
    unpinDoc(bookId);
  }
}

async function firstPagePng(bookId: string): Promise<ArrayBuffer> {
  const doc = await loadDoc(bookId);
  const page = await doc.getPage(1);
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(2, 600 / base.width);
  const viewport = page.getViewport({ scale });

  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法创建封面画布");
  await page.render({ canvas, canvasContext: context, viewport }).promise;

  // pdf.js paints undecodable images as pure white on a white page; a cover
  // where every channel is ~255 carries no information, so refuse it.
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
  let inked = false;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i]! < 250 || pixels[i + 1]! < 250 || pixels[i + 2]! < 250) {
      inked = true;
      break;
    }
  }
  if (!inked) throw new Error("首页渲染为空白，不作为封面");

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("封面导出失败");
  return blob.arrayBuffer();
}
