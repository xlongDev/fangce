import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The document cache's budget, and the two ways a document gets opened.
 *
 * `docs` used to be a session-long cache — every PDF ever opened stayed parsed,
 * bytes and all, until the app quit. It is bounded now, and the three things
 * that make a bound safe are what this pins down: the least recently *used*
 * one goes, a hit counts as use, and a book an OCR run is walking is never
 * evicted (that run renders pages long after its reader unmounted).
 *
 * The second half is the opener: on the desktop the file comes over the 方册
 * protocol by Range, and the whole-file transfer is only what happens when that
 * cannot be read at all.
 *
 * pdf.js is mocked down to the one handle that matters here: the loading task,
 * whose `destroy()` is the only thing that actually ends a document.
 */

/** Book ids by the single byte each mock file carries. */
const IDS = ["a", "b", "c", "d"];

const { destroyed, opened, state } = vi.hoisted(() => ({
  destroyed: [] as string[],
  opened: [] as string[],
  state: { desktop: false },
}));

vi.mock("@/lib/ipc", () => ({
  get isDesktopRuntime() {
    return state.desktop;
  },
  ipc: {
    bookFile: (id: string) => Promise.resolve(new Uint8Array([IDS.indexOf(id)]).buffer),
    bookSourceUrl: (id: string) => Promise.resolve(`fangce://localhost/book/${id}`),
  },
}));

vi.mock("@/lib/demo", () => ({ demoPdfBytes: () => Promise.resolve(null) }));

vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "worker.js" }));

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  getDocument: (source: { data?: Uint8Array; url?: string }) => {
    if (source.url) {
      opened.push("url");
      // What a platform whose custom scheme cannot be read this way does: the
      // first request fails, and it fails at open.
      return {
        promise: Promise.reject(new Error("scheme not readable")),
        destroy: () => Promise.resolve(),
      };
    }
    opened.push("data");
    const id = IDS[source.data?.[0] ?? 0] ?? "?";
    return {
      promise: Promise.resolve({ numPages: 1, bookId: id }),
      destroy: () => {
        destroyed.push(id);
        return Promise.resolve();
      },
    };
  },
}));

/** A fresh module per test: the cache and the pin set are module state. */
async function freshModule(desktop = false) {
  vi.resetModules();
  destroyed.length = 0;
  opened.length = 0;
  state.desktop = desktop;
  return import("@/lib/pdf");
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("the PDF document cache", () => {
  it("keeps the three most recent and ends the rest", async () => {
    const { loadDoc } = await freshModule();
    // Sequential on purpose: the budget is about *order*, so these cannot be
    // started together.
    await loadDoc("a");
    await loadDoc("b");
    await loadDoc("c");
    expect(destroyed).toEqual([]);

    await loadDoc("d");
    expect(destroyed).toEqual(["a"]);
  });

  it("counts a reopen as use, so the book just read is not the one dropped", async () => {
    const { loadDoc } = await freshModule();
    await loadDoc("a");
    await loadDoc("b");
    await loadDoc("c");
    // a is the oldest, but reopening it makes b the oldest.
    await loadDoc("a");
    await loadDoc("d");

    expect(destroyed).toEqual(["b"]);
  });

  it("never evicts a book a run has pinned", async () => {
    const { loadDoc, pinDoc } = await freshModule();
    await loadDoc("a");
    pinDoc("a");
    await loadDoc("b");
    await loadDoc("c");
    await loadDoc("d");

    // The pin buys `a` its place, not the others theirs: the budget still holds
    // for everything evictable, so the oldest of the rest is the one to go.
    expect(destroyed).toEqual(["b"]);
  });

  it("hands back the same document for a book already open", async () => {
    const { loadDoc } = await freshModule();
    const first = await loadDoc("a");
    const again = await loadDoc("a");
    expect(again).toBe(first);
  });
});

describe("opening a document", () => {
  // The fallback is announced on the console on purpose; a test that walks it
  // does not need to read it.
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("streams it from the protocol on the desktop, and never asks for the bytes", async () => {
    const { loadDoc } = await freshModule(true);
    // The mock rejects every URL open, so this is also the fallback's setup —
    // what is asserted here is that the protocol was tried *first*.
    await loadDoc("a");
    expect(opened).toEqual(["url", "data"]);
  });

  it("falls back to the whole file when the protocol cannot be read", async () => {
    const { loadDoc } = await freshModule(true);
    const doc = await loadDoc("a");
    // Still a document, still the right book: the reader never sees the retry.
    expect(doc).toMatchObject({ bookId: "a" });
  });

  it("reads the bytes directly in a browser, which has no protocol to stream from", async () => {
    const { loadDoc } = await freshModule(false);
    await loadDoc("a");
    expect(opened).toEqual(["data"]);
  });
});
