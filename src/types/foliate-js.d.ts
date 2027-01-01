// foliate-js ships plain ES modules with no type declarations. Only the
// surface 方册 actually touches is declared here; everything else
// stays `unknown` so a foliate upgrade cannot silently type-check against a
// shape we invented. The wildcard module names match the vendored copy at
// `src/vendor/foliate-js/` (the readest fork).

/** One entry of the book's own table of contents. */
type FoliateTocItem = {
  label?: string;
  href?: string;
  subitems?: FoliateTocItem[];
};

/** One spine section of the vendored book formats (epub / fb2 / mobi). */
type FoliateSection = {
  /** Parses this section's HTML into a detached document without mounting
   *  it. Read-aloud uses it to warm the next chapter's opening sentences. */
  createDocument?: () => Promise<Document> | Document;
};

/** A document foliate can render: sections, TOC, metadata, resources. */
type FoliateBookDoc = {
  toc?: FoliateTocItem[];
  metadata?: Record<string, unknown>;
  sections?: FoliateSection[];
  rendition?: { layout?: string; viewport?: Record<string, number> };
  dir?: string;
  /** Present when foliate could map the TOC onto the spine — the condition
   *  for its section-progress table, and so for `goToFraction`. */
  splitTOCHref?: unknown;
  /** Resolves a TOC href to the spine section it starts at, with an anchor
   *  factory for any fragment. Used to roll read-aloud to the next chapter
   *  rather than the next (possibly plate-only) spine section. */
  resolveHref?: (href: string) => { index: number; anchor?: unknown } | null;
};

/** Rects of one painted run, in the section document's own coordinates. */
type FoliateOverlayerRect = {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};

/** Ink function: turns a run's rects into SVG. */
type FoliateOverlayerDraw = (
  rects: FoliateOverlayerRect[],
  options?: Record<string, unknown>,
) => SVGElement;

/** A painted-run overlay, one per loaded section. */
type FoliateOverlayer = {
  add(
    key: string,
    range: Range,
    draw: FoliateOverlayerDraw,
    options?: Record<string, unknown>,
  ): void;
  remove(key: string): void;
  /**
   * The run under a point (section-document coordinates), as
   * `[key, range, firstRect]` — `[]` when nothing is hit. This is how a
   * hover finds a search hit to offer its dismiss button.
   */
  hitTest(point: { x: number; y: number }): [string, Range, FoliateOverlayerRect] | [];
};

/** Payload of the `relocate` event: where the reader is right now. */
type FoliateRelocateDetail = {
  cfi?: string;
  fraction?: number;
  index?: number;
  /** Who moved the renderer: page/scroll/snap are the reader's moves;
   *  navigation/anchor/selection/container-scroll are programmatic or reflow. */
  reason?: string;
  /** Raw spine index and section-local fraction (方册 patch in view.js). */
  sectionIndex?: number;
  sectionFraction?: number;
  tocItem?: FoliateTocItem;
  pageItem?: FoliateTocItem;
  /** Section page counter (paginated only; null in scrolled flow). */
  page?: { current: number; total: number } | null;
  /** Which section the position is in, and how many there are. */
  section?: { current: number; total: number };
  /**
   * foliate's whole-book position, in the size domain it numbers reading
   * positions in — one unit per 1500 bytes of section markup. `current` is
   * zero-based and only ever rises, `total` is fixed by the book's contents,
   * and neither moves when the layout does. This is what the whole-book page
   * indicator reads (`bookPageFromLocation`).
   */
  location?: { current: number; next: number; total: number };
  range?: unknown;
};

declare module "foliate-js/view.js" {
  export type FoliateRelocate = FoliateRelocateDetail;

  export class View extends HTMLElement {
    book: FoliateBookDoc;
    /** The live `foliate-paginator` (or `foliate-fxl` for fixed layout). */
    renderer: FoliateRenderer | null;
    /** True for a pre-paginated book. Its pages are the book's own art and the
     *  injected stylesheet never reaches them, so the night palette can only
     *  arrive as a filter on the page frame — the one thing that must NOT be
     *  applied when the renderer is the paginator, which exports the same
     *  `filter` part and would invert the whole night page back to light. */
    isFixedLayout: boolean;
    open(
      book: FoliateBookDoc,
    ): Promise<void>; /** `lastLocation` is a CFI string captured from `relocate`. */
    init(options?: { lastLocation?: string | null; showTextStart?: boolean }): Promise<void>;
    goTo(target: string | number): Promise<void>;
    goToFraction(fraction: number): Promise<void>;
    next(distance?: number): Promise<void>;
    prev(distance?: number): Promise<void>;
    goLeft(): Promise<void>;
    goRight(): Promise<void>;
    getCFI(index: number, range: Range): string;
    /** Resolves a CFI into `{ index, anchor }`; `anchor(doc)` yields a Range. */
    resolveNavigation(target: string | number): { index: number; anchor: unknown };
    /**
     * Where each section starts and ends, as fractions of the book, from
     * foliate's own byte sizes — one entry more than there are sections, since
     * it leads with a hard 0. Empty until `open()` has run, and empty for a
     * book whose TOC does not map onto the spine.
     */
    getSectionFractions(): number[];
    /** Draws (or with `remove`, erases) one overlayer annotation. `value` is a
     *  CFI; the caller paints it from the `draw-annotation` event. */
    addAnnotation(
      annotation: { value: string; color?: string | null; style?: string | null },
      remove?: boolean,
    ): Promise<void>;
    deleteAnnotation(annotation: { value: string }): Promise<void>;
    /** Whether search hits paint a marker at all (see `searchMarkDraw`). */
    searchMarkVisible: boolean;
    /**
     * How a hit paints: `{ draw, options }` handed to the overlayer's `add`.
     * `null` keeps foliate's own outline. A draw closure reading live settings
     * at paint time is what lets a restyle be a redraw rather than a re-search.
     */
    searchMarkDraw: { draw: FoliateOverlayerDraw; options?: Record<string, unknown> } | null;
    /** Redraws every stored hit with the draw settings now on the view. */
    repaintSearch(): void;
    /** Removes the ink but keeps the hit list (a repaint restores it). */
    hideSearch(): void;
    hasSearchResults(): boolean;
    /** Drops one hit from the overlayer and the stored list. */
    deleteSearchHit(value: string): void;
    /** `value.startsWith('foliate-search:')` marks a transient search highlight. */
    clearSearch(): void;
    /**
     * Yields `{ index, label, subitems }` per section, `{ cfi, cfis, excerpt }`
     * per match, a `{ progress }` tick between sections, and the string `done`
     * last. `excerpt` is `{ pre, match, post }`.
     */
    search(options: { query: string; index?: number }): AsyncGenerator<unknown>;
    close(): void;
  }

  /**
   * The renderer element foliate puts under the view. Layout attributes are
   * declared on it (`flow`, `max-column-count`, `margin`, `gap`, `animated`)
   * and each assignment re-renders in place.
   */
  export class FoliateRenderer extends HTMLElement {
    setAttribute(qualifiedName: string, value: string): void;
    removeAttribute(qualifiedName: string): void;
    prevSection(): Promise<void>;
    nextSection(): Promise<void>;
    /** All spine sections, in book order. */
    readonly sections: readonly { linear?: string }[];
    /** Absolute section jump by index; used by read-aloud roll-over, where
     *  `primaryIndex` has already followed the voice into the next section. */
    goTo(target: { index: number; anchor?: number }): Promise<void>;
    /** True at the first/last page of the current section, with a neighbour
     *  section — used for explicit cross-chapter keyboard paging. */
    isAtSectionEdge(dir: 1 | -1): boolean;
    /** True when a page turn in `dir` would move at all: within the section, or
     *  across into a neighbour. The two disagree only at the ends of the book,
     *  where `isAtSectionEdge` is false because there is no neighbour left. */
    canTurn(dir: 1 | -1): boolean;
    /** Currently-loaded section documents, used to backfill key forwarders
     *  right after `open()`; absent on `foliate-fxl`. */
    getContents(): { index: number; doc: Document; overlayer?: FoliateOverlayer }[];
    /** Continuous-scroll surface reads for the auto-scroll loop. */
    readonly scrolled: boolean;
    /** Width of one page column on the scroll axis, in CSS pixels. */
    readonly size: number;
    /** Which box axis pages advance along: `width` horizontal, `height` for
     *  vertical writing. */
    readonly sideProp: "width" | "height";
    /** Scroll offset of the paginator's scrollport (get/set). */
    containerPosition: number;
    /** Sub-pixel scroll remainder, carried as a composited transform so slow
     *  auto-scroll keeps moving between whole-pixel steps. */
    subpixelOffset: number;
    /** True parked on the very end of the book. */
    readonly atEnd: boolean;
    /** True parked on the very beginning of the book. */
    readonly atStart: boolean;
    /** Page columns on screen: 2 under a double-page layout, and 1 on the
     *  fixed-layout renderer, which has no columns to report. */
    readonly columnCount?: number;
    /** Index of the section filling the viewport; drives TTS and selection. */
    readonly primaryIndex: number;
    /** Brings an anchor (Range or element) into view. */
    scrollToAnchor(anchor: unknown, select?: boolean, smooth?: boolean): Promise<void>;
    /** Injects a stylesheet into every section document (absent on fxl). */
    setStyles?(styles: string): void;
  }

  /** Sniffs the container and returns a `FoliateBook` (EPUB, MOBI/AZW3, …). */
  export function makeBook(file: File | string): Promise<FoliateBookDoc>;
}

declare module "foliate-js/overlayer.js" {
  export class Overlayer {
    constructor(doc: Document);
    /** Paints (or repaints) one run under `key`; `range` is section-local. */
    add(
      key: string,
      range: Range,
      draw: FoliateOverlayerDraw,
      options?: Record<string, unknown>,
    ): void;
    remove(key: string): void;
    static highlight: FoliateOverlayerDraw;
    static underline: FoliateOverlayerDraw;
    static strikethrough: FoliateOverlayerDraw;
    static squiggly: FoliateOverlayerDraw;
    static outline: FoliateOverlayerDraw;
  }
}

declare module "foliate-js/mobi.js" {
  /** True when `file` is a Palm-database Kindle container. */
  export function isMOBI(file: File | Blob): Promise<boolean>;
  export class MOBI {
    constructor(options?: { unzlib?: (buf: Uint8Array) => Uint8Array });
    open(file: File | Blob): Promise<FoliateBookDoc>;
  }
}

/**
 * foliate's section-progress table.
 *
 * Only what the whole-book page estimate reads is declared. `sectionFractions`
 * is what `View.getSectionFractions()` hands out, and `section.current` is what
 * a relocate carries — the two have to index the same array for the estimate to
 * mean anything, which is the one thing `foliateSections.test.ts` pins.
 *
 * The declared shape is deliberately narrow: `view.js` keeps its own copy
 * private and exposes only the fractions, so a foliate upgrade that reshapes
 * `getProgress` shows up here rather than silently mis-indexing.
 */
declare module "foliate-js/progress.js" {
  export class SectionProgress {
    constructor(
      sections: { linear?: string; size?: number }[],
      sizePerLoc: number,
      sizePerTimeUnit: number,
    );
    /** Start fraction of every section, plus a leading 0 — one more entry than
     *  there are sections. */
    sectionFractions: number[];
    getProgress(
      index: number,
      fractionInSection: number,
      pageFraction?: number,
    ): {
      fraction: number;
      section: { current: number; total: number };
      location: { current: number; next: number; total: number };
      time: { section: number; total: number };
    };
    getSection(fraction: number): [number, number];
  }
}

/** The vendored zip reader, loaded on demand for archive work outside the
 *  reader (pulling one picture out of an EPUB, say). */
declare module "foliate-js/vendor/zip.js" {
  const tools: unknown;
  export = tools;
}

/**
 * The slice of the vendored EPUB CFI parser the Markdown in-memory book needs:
 * a per-section fake spine CFI (`fake.fromIndex`) and the parse/join helpers
 * the resume-position test uses. `epubcfi.js` is plain JS; keep this narrow so
 * an upstream change that reshapes `parse()` breaks the test rather than
 * silently returning the wrong section.
 */
declare module "foliate-js/epubcfi.js" {
  export type CfiStep = { index: number; id?: string; offset?: number };
  export type CfiPart = CfiStep[];
  export type CfiParsed = CfiPart[] | { parent: CfiPart[]; start: CfiPart[]; end: CfiPart[] };
  export function parse(cfi: string): CfiParsed;
  export function joinIndir(...parts: string[]): string;
  export const fake: {
    fromIndex(index: number): string;
    toIndex(parts: CfiPart | undefined): number;
  };
}
