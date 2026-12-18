import { lazy, Suspense, type CSSProperties, type ReactNode, type RefObject } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";

import { ChapterImage } from "@/features/reader/ChapterImage";
import type {
  FoliateHandle,
  FoliateLocation,
  FoliateSelection,
  FoliateTocEntry,
} from "@/features/reader/FoliateBookView";
import type { TextRange } from "@/features/reader/selection";
import type { FoliateStyle } from "@/features/reader/foliateStyle";
import type { LayoutMode, PageTransition } from "@/features/reader/theme";
import type { TtsWashStyle } from "@/features/reader/ttsWash";
import { washCss } from "@/features/reader/ttsWash";
import type { PdfSearchMark } from "@/features/reader/pdfTextSelection";
import { cn } from "@/lib/cn";
import { isDesktopRuntime } from "@/lib/ipc";
import { useAccentHex } from "@/hooks/useTheme";
import { useReaderSettings, type PdfImageNight } from "@/stores/reader";
import { showToast } from "@/stores/toasts";
import type { Annotation, AnnotationStyle, BookFormat, BookImage, InlineSpan } from "@/types/ipc";

/** pdf.js is ~1 MB; it only ever ships inside its own lazy chunk, loaded the
    first time a PDF book is opened. */
const PdfPageView = lazy(() =>
  import("@/features/reader/PdfPageView").then((module) => ({ default: module.PdfPageView })),
);
const PdfScrollView = lazy(() =>
  import("@/features/reader/PdfScrollView").then((module) => ({ default: module.PdfScrollView })),
);
/** The original-layout renderer; fetched for the two container formats it
 *  serves — Kindle (KF6/7/8) and EPUB (reflowable and fixed-layout). */
const FoliateBookView = lazy(() => import("@/features/reader/FoliateBookView"));

/** A run of text the reader paints: a highlight, a search match, the voice. */
export interface Segment {
  key: string;
  text: string;
  highlighted: boolean;
  annotationId?: string;
  tts?: boolean;
  color: string | null;
  style: string | null;
  /** The segment cut at its inline Markdown span boundaries. */
  runs: { key: string; text: string; marks: InlineSpan[] }[];
}

/** A rendered paragraph: prose, an in-book image, or an in-book link. */
export interface RenderedParagraph {
  idx: number;
  key: string;
  imagePath: string | null;
  imageAlt: string | null;
  link: { idx: number; text: string } | null;
  kind: string;
  marker: string | null;
  /** Language tag of a fenced code block's first line. */
  lang: string | null;
  /** List nesting level, 0 at the top. */
  depth: number;
  segments: Segment[];
}

/** Opens a Markdown link outside the reader. Only http(s)/mailto reach here
 *  (the parser drops every other scheme). */
function openExternal(href: string) {
  if (isDesktopRuntime) {
    void openUrl(href).catch((err: unknown) => {
      showToast("error", `打不开这个链接：${err instanceof Error ? err.message : String(err)}`);
    });
  } else {
    window.open(href, "_blank", "noopener,noreferrer");
  }
}

/** Wraps one run of text in its inline Markdown marks (outermost first). */
function renderMarks(
  text: string,
  marks: readonly InlineSpan[],
  key: string,
  allowLinks = true,
): ReactNode {
  let node: ReactNode = text;
  for (let i = marks.length - 1; i >= 0; i -= 1) {
    const mark = marks[i]!;
    const markKey = `${key}-${i}`;
    switch (mark.kind) {
      case "strong":
        node = (
          <strong key={markKey} className="font-semibold">
            {node}
          </strong>
        );
        break;
      case "em":
        node = <em key={markKey}>{node}</em>;
        break;
      case "strike":
        node = <s key={markKey}>{node}</s>;
        break;
      case "code":
        node = (
          <code key={markKey} className="prose-inline-code">
            {node}
          </code>
        );
        break;
      case "mark":
        node = (
          <mark key={markKey} className="prose-mark">
            {node}
          </mark>
        );
        break;
      case "link":
        if (mark.href) {
          const href = mark.href;
          // A highlighted passage is already wrapped in the annotation's own
          // anchor; nesting a second one is invalid HTML and steals the click
          // from editing the highlight.
          node = allowLinks ? (
            <a
              key={markKey}
              href={href}
              className="prose-link"
              onClick={(event) => {
                event.preventDefault();
                // A drag that ends on a link is a selection, not a click.
                if (window.getSelection()?.toString().trim()) return;
                openExternal(href);
              }}
            >
              {node}
            </a>
          ) : (
            <span key={markKey} className="prose-link">
              {node}
            </span>
          );
        }
        break;
    }
  }
  return node;
}

/**
 * How the chapter in front of the reader is drawn.
 *
 * Five ways, and they are not variants of one another: a PDF is a bitmap
 * pdf.js renders, a foliate book keeps its own XHTML and CSS, a part-title
 * plate is a full-bleed picture, and prose is text in columns. They share
 * nothing but the chapter index — so the switch lives here and the page keeps
 * only the scroll container around it.
 */
export function ReaderChapterView({
  bookId,
  isPdf,
  useFoliate,
  paged,
  doublePage,
  chapterIdx,
  total,
  transitionClass,
  margin,
  blockMargin,
  images,
  onOpenImage,
  /** The foliate view, driven imperatively. Top-level rather than inside
      `foliate` so the ref is never read through a wrapper during render. */
  foliateRef,
  pdf,
  foliate,
  plate,
  prose,
}: {
  bookId: string;
  isPdf: boolean;
  useFoliate: boolean;
  paged: boolean;
  /** Two pages side by side; PDF only. */
  doublePage: boolean;
  chapterIdx: number;
  total: number;
  transitionClass: string;
  margin: number;
  blockMargin: number;
  /** Every image in the book, so a tapped picture opens in the right place. */
  images: BookImage[];
  onOpenImage: (index: number) => void;
  foliateRef: RefObject<FoliateHandle | null>;
  pdf: {
    gap: number | undefined;
    zoom: number;
    animated: boolean;
    night: { fg: string; bg: string } | null;
    /** Recorded-raster policy inside that night axis. */
    imageNight: PdfImageNight;
    annotationsByPage: Map<number, Annotation[]>;
    /** The read-aloud wash for the page the voice is on. */
    wash: { text: string; from: number; to: number } | null;
    /** This page's search hits as needles, plus the clicked one to bring into
     *  view. Empty unless the query has results on this page. */
    searchMarks: PdfSearchMark[];
    searchFocusKey: string | null;
    searchInk: string | null;
    onSearchFocusConsumed: () => void;
    /** Scroll layout only: the same hits, grouped by 0-based page. */
    searchMarksByPage?: Map<number, PdfSearchMark[]>;
    onSelection: (range: TextRange, rect: DOMRect, pageNumber: number, bottom: number) => void;
    onAnnotationClick: (annotation: Annotation, x: number, y: number, pageNumber: number) => void;
    onLayout: (slotHeight: number) => void;
  };
  foliate: {
    format: BookFormat;
    /** `q` from a library-wide hit, painted into the book once it is open. */
    initialQuery: string;
    /** The hit's snippet; the occurrence the reader should land on. */
    initialSnippet: string;
    startCfi: string | null;
    startFraction: number | null;
    layout: LayoutMode;
    transition: PageTransition;
    style: FoliateStyle;
    annotations: Annotation[] | undefined;
    /** The read-aloud wash, as the overlayer needs it: which painter, and the
     *  ink to hand it. Equal to the prose path's by construction. */
    ttsWash: { style: TtsWashStyle; color: string | null; accent: string };
    onSelect: (selection: FoliateSelection | null) => void;
    onAnnotationClick: (cfi: string, x: number, y: number) => void;
    onAnchor: (id: string, cfi: string) => void;
    onImageOpen: (path: string) => void;
    onLocationChange: (relocate: FoliateLocation) => void;
    onTocLoaded: (toc: FoliateTocEntry[]) => void;
    /** A pointer went down on the book's own text (inside foliate's iframe,
     *  where this document cannot hear it). 对照阅读 uses it to hand the
     *  window's controls to the pane that was clicked. */
    onActivate?: () => void;
    /** The pointer moved inside a section — same iframe problem, and what
     *  restarts the page number's stillness clock on a foliate book. */
    onPointerInBook?: (event: PointerEvent) => void;
  };
  plate: {
    /** Set when the chapter is a part-title page; otherwise `null`. */
    image: { imagePath: string; title: string } | null;
  };
  prose: {
    pending: boolean;
    paragraphs: RenderedParagraph[];
    gap: number | undefined;
    indent: boolean;
    invertImages: boolean;
    darkSurface: boolean;
    style: CSSProperties;
    annotations: Annotation[] | undefined;
    onGoTo: (idx: number) => void;
    onEditAnnotation: (annotation: Annotation, x: number, y: number) => void;
    ink: (color: string | null, style: AnnotationStyle | null) => CSSProperties;
    /** The read-aloud wash: shape and ink the reader chose (`ttsWash.ts`). */
    ttsWash: CSSProperties;
  };
}) {
  // 搜索命中标记, prose half. The foliate half is gated inside the vendor's
  // `addAnnotation`; here the matched run simply renders as plain text when
  // the reader turns the marker off — the jump and the hit list still work.
  // The ink follows the same shape and colour the foliate marker wears, drawn
  // by the same `washCss` the read-aloud wash uses; the default (荧光笔 on the
  // accent) stays the `.search-hit` class, which the results list also wears.
  const searchMark = useReaderSettings((s) => s.searchMark);
  const searchMarkStyle = useReaderSettings((s) => s.searchMarkStyle);
  const searchMarkColor = useReaderSettings((s) => s.searchMarkColor);
  const accent = useAccentHex();
  const searchMarkCustom =
    searchMark && (searchMarkStyle !== "highlight" || searchMarkColor !== null);
  const searchMarkCss = searchMarkCustom
    ? washCss(searchMarkStyle, searchMarkColor, prose.darkSurface, accent)
    : null;
  if (isPdf) {
    // One page per chapter, drawn by pdf.js: fixed layout, real fonts
    // and illustrations. Deliberately outside the multicol prose
    // article: a page-sized canvas inside a column layout always
    // spills one column, which reads as a blank page after every page.
    //
    // No `key={chapterIdx}` here, on purpose. A key unmounts the canvas on
    // every turn, and the reader then watches an empty box plus "正在渲染页面…"
    // while pdf.js rasterises the next page. Left mounted, the page already on
    // screen holds until the new bitmap is blitted in one frame (see
    // PdfPageView). The cost is the page-turn transition: any entrance
    // animation would fade in the *previous* page's bitmap, so a paged PDF
    // turns without one.
    //
    // Each page view warms the one a turn will ask for, so that turn is a blit
    // rather than a 50–150 ms raster. The step is the spread, not one page:
    // in double-page mode a turn advances both views at once.
    // `ponytail:` forward only — a turn is what the reader feels, and a
    // spread's worth of rasters is the memory that buys it. Caching history
    // too would double that for a rarer gesture. See `MAX_RASTERS`.
    const step = doublePage ? 2 : 1;
    const prefetchAfter = (page: number) => (page + step <= total ? page + step : null);
    return paged ? (
      <div
        className="mx-auto flex h-full w-full items-stretch justify-center"
        style={{ paddingInline: margin, paddingBlock: blockMargin, gap: pdf.gap }}
      >
        <div className="h-full min-w-0 flex-1">
          <Suspense fallback={<p className="text-sm opacity-60">正在准备 PDF 渲染…</p>}>
            <PdfPageView
              bookId={bookId}
              pageNumber={chapterIdx + 1}
              prefetchPage={prefetchAfter(chapterIdx + 1)}
              fit="box"
              zoom={pdf.zoom}
              animated={pdf.animated}
              nightFg={pdf.night?.fg ?? null}
              nightBg={pdf.night?.bg ?? null}
              imageNight={pdf.imageNight}
              annotations={pdf.annotationsByPage.get(chapterIdx)}
              ttsWash={pdf.wash}
              searchMarks={pdf.searchMarks}
              searchFocusKey={pdf.searchFocusKey}
              searchInk={pdf.searchInk}
              onSearchFocusConsumed={pdf.onSearchFocusConsumed}
              onSelection={(range, rect, bottom) =>
                pdf.onSelection(range, rect, chapterIdx + 1, bottom)
              }
              onAnnotationClick={(annotation, x, y) =>
                pdf.onAnnotationClick(annotation, x, y, chapterIdx + 1)
              }
            />
          </Suspense>
        </div>
        {doublePage && chapterIdx + 1 < total && (
          <div className="h-full min-w-0 flex-1">
            <Suspense fallback={null}>
              <PdfPageView
                bookId={bookId}
                pageNumber={chapterIdx + 2}
                prefetchPage={prefetchAfter(chapterIdx + 2)}
                fit="box"
                zoom={pdf.zoom}
                animated={pdf.animated}
                nightFg={pdf.night?.fg ?? null}
                nightBg={pdf.night?.bg ?? null}
                imageNight={pdf.imageNight}
                annotations={pdf.annotationsByPage.get(chapterIdx + 1)}
                onSelection={(range, rect, bottom) =>
                  pdf.onSelection(range, rect, chapterIdx + 2, bottom)
                }
                onAnnotationClick={(annotation, x, y) =>
                  pdf.onAnnotationClick(annotation, x, y, chapterIdx + 2)
                }
              />
            </Suspense>
          </div>
        )}
      </div>
    ) : (
      <Suspense fallback={<p className="text-sm opacity-60">正在准备 PDF 渲染…</p>}>
        <PdfScrollView
          bookId={bookId}
          numPages={total}
          margin={margin}
          blockMargin={blockMargin}
          zoom={pdf.zoom}
          animated={pdf.animated}
          nightFg={pdf.night?.fg ?? null}
          nightBg={pdf.night?.bg ?? null}
          imageNight={pdf.imageNight}
          annotationsByPage={pdf.annotationsByPage}
          ttsPage={chapterIdx}
          ttsWash={pdf.wash}
          searchMarksByPage={pdf.searchMarksByPage}
          searchFocusKey={pdf.searchFocusKey}
          searchInk={pdf.searchInk}
          onSearchFocusConsumed={pdf.onSearchFocusConsumed}
          onSelection={pdf.onSelection}
          onAnnotationClick={pdf.onAnnotationClick}
          onLayout={pdf.onLayout}
        />
      </Suspense>
    );
  }

  if (useFoliate) {
    return (
      <Suspense fallback={<p className="text-text-3 p-6 text-sm">正在打开原书排版…</p>}>
        <FoliateBookView
          ref={foliateRef}
          bookId={bookId}
          format={foliate.format}
          initialQuery={foliate.initialQuery}
          initialSnippet={foliate.initialSnippet}
          startCfi={foliate.startCfi}
          startFraction={foliate.startFraction}
          layout={foliate.layout}
          transition={foliate.transition}
          marginX={margin}
          marginY={blockMargin}
          style={foliate.style}
          annotations={foliate.annotations}
          ttsWash={foliate.ttsWash}
          onSelect={foliate.onSelect}
          onAnnotationClick={foliate.onAnnotationClick}
          onAnchor={foliate.onAnchor}
          onImageOpen={foliate.onImageOpen}
          onLocationChange={foliate.onLocationChange}
          onTocLoaded={foliate.onTocLoaded}
          onActivate={foliate.onActivate}
          onPointerInBook={foliate.onPointerInBook}
        />
      </Suspense>
    );
  }

  if (paged && plate.image) {
    // Part-title page: full-bleed wallpaper with the heading in a
    // centred plate, the way the book's own stylesheet paints it.
    // Outside the multicol article — a page-sized image inside a
    // column layout spills columns and reads as blank pages.
    return (
      <div
        key={chapterIdx}
        className={cn("mx-auto h-full w-full", transitionClass)}
        style={{ paddingInline: margin, paddingBlock: blockMargin }}
      >
        <div className="border-hairline relative h-full w-full overflow-hidden rounded-2xl">
          <ChapterImage
            bookId={bookId}
            path={plate.image.imagePath}
            plate
            onOpen={() => {
              const imageNo = images.findIndex((image) => image.chapterIdx === chapterIdx);
              if (imageNo >= 0) onOpenImage(imageNo);
            }}
          />
          {plate.image.title !== "" && (
            // The book paints its part titles straight onto the art
            // (ink on paper, no box); a light halo keeps the glyphs
            // readable where the watercolour runs pale.
            <div className="absolute inset-0 flex items-center justify-center">
              <p
                className="text-center text-lg font-medium tracking-[0.3em] whitespace-pre-line"
                style={{ color: "#5a4632", textShadow: "0 1px 10px rgba(255,255,255,0.65)" }}
              >
                {plate.image.title}
              </p>
            </div>
          )}
        </div>
      </div>
    );
  }

  const renderParagraph = (
    paragraph: RenderedParagraph,
    paragraphIndex: number,
    inCodeBlock = false,
  ) => {
    const { idx, key, imagePath, imageAlt, link, segments, kind, marker, depth } = paragraph;
    if (link !== null) {
      return (
        <p key={key} data-para-idx={idx} className="my-6">
          <button
            type="button"
            onClick={() => prose.onGoTo(link.idx)}
            className="focus-visible:focus-ring cursor-pointer underline decoration-dotted underline-offset-4 transition-opacity hover:opacity-70"
            style={{ color: "var(--accent)" }}
          >
            {link.text}
          </button>
        </p>
      );
    }
    if (imagePath !== null) {
      return (
        <p key={key} data-para-idx={idx} className="image-para my-6 text-center">
          <ChapterImage
            bookId={bookId}
            path={imagePath}
            alt={imageAlt ?? ""}
            onOpen={() => {
              const imageNo = images.findIndex(
                (image) => image.chapterIdx === chapterIdx && image.path === imagePath,
              );
              if (imageNo >= 0) onOpenImage(imageNo);
            }}
          />
        </p>
      );
    }
    const nextKind = prose.paragraphs[paragraphIndex + 1]?.kind;
    const isHeading = /^h[2-6]$/.test(kind);
    const blockStyle: CSSProperties = {
      ...(kind === "p"
        ? {
            marginBottom: `${prose.gap}em`,
            textIndent: prose.indent ? "2em" : undefined,
          }
        : {}),
      ...(kind === "code" && !inCodeBlock && nextKind !== "code"
        ? { marginBottom: `${prose.gap}em` }
        : {}),
      ...(kind === "list" && depth > 0 ? { marginLeft: `${depth * 1.5}em` } : {}),
      // Column layouts measure against real heights; dropping
      // off-screen content corrupts the page boundaries.
      ...(paged ? {} : { contentVisibility: "auto", containIntrinsicSize: "auto 3em" }),
    };
    const renderRuns = (runs: (typeof segments)[number]["runs"], allowLinks = true) =>
      runs.map((run) => (
        <span key={run.key} className="contents">
          {renderMarks(run.text, run.marks, run.key, allowLinks)}
        </span>
      ));
    return (
      <p
        key={key}
        data-para-idx={idx}
        data-marker={marker ?? undefined}
        className={cn(
          kind === "p" && "text-justify text-pretty",
          isHeading && `prose-heading prose-${kind}`,
          kind === "quote" && "prose-quote",
          kind === "code" && "prose-code",
          kind === "list" && "prose-list",
          kind === "table" && "prose-table",
          kind === "table-head" && "prose-table prose-table-head",
        )}
        style={blockStyle}
      >
        {segments.map((segment) =>
          segment.tts ? (
            // The reading voice's own run. Same ink as a saved
            // mark — one wash, both reading paths — and the same ink on
            // every format, whichever shape the reader picked. The
            // attribute is what tells this mark from a highlight's: they
            // share the tag and the class, and a test that has to find
            // where the voice is cannot go by either.
            <mark key={segment.key} data-tts-wash className="text-inherit" style={prose.ttsWash}>
              {renderRuns(segment.runs)}
            </mark>
          ) : segment.highlighted ? (
            segment.annotationId ? (
              // An annotation-backed run opens the same toolbar
              // a fresh selection gets, in edit mode. The
              // wrapper is an anchor, not a `<button>`: buttons
              // render as inline-block even with
              // `display: inline`, and one atomic box breaks
              // the paragraph's justified line breaking. A
              // native anchor is focusable and Enter-clickable
              // for free; the inner `<mark>` keeps the
              // highlight semantics. The ink comes from the
              // annotation's own colour and style.
              <a
                key={segment.key}
                href={`#note-${segment.annotationId}`}
                className="cursor-pointer"
                onClick={(event) => {
                  event.preventDefault();
                  const annotation = prose.annotations?.find((a) => a.id === segment.annotationId);
                  if (!annotation) return;
                  prose.onEditAnnotation(annotation, event.clientX, event.clientY);
                }}
              >
                <mark
                  className="text-inherit"
                  style={prose.ink(segment.color, segment.style as AnnotationStyle | null)}
                >
                  {renderRuns(segment.runs, false)}
                </mark>
              </a>
            ) : searchMark ? (
              <mark
                key={segment.key}
                data-search-hit
                className={searchMarkCss ? undefined : "search-hit"}
                style={searchMarkCss ?? undefined}
              >
                {renderRuns(segment.runs)}
              </mark>
            ) : (
              <span key={segment.key} data-search-hit>
                {renderRuns(segment.runs)}
              </span>
            )
          ) : (
            <span key={segment.key} className="contents">
              {renderRuns(segment.runs)}
            </span>
          ),
        )}
      </p>
    );
  };

  // Consecutive code lines share one box (and the fence's language label):
  // each line stays its own `<p data-para-idx>` so offsets and annotations
  // keep addressing the same text.
  const proseNodes: ReactNode[] = [];
  if (!prose.pending) {
    let i = 0;
    while (i < prose.paragraphs.length) {
      const paragraph = prose.paragraphs[i]!;
      if (paragraph.kind === "code" && paragraph.imagePath === null && paragraph.link === null) {
        const start = i;
        while (
          i < prose.paragraphs.length &&
          prose.paragraphs[i]!.kind === "code" &&
          prose.paragraphs[i]!.imagePath === null &&
          prose.paragraphs[i]!.link === null
        ) {
          i += 1;
        }
        const group = prose.paragraphs.slice(start, i);
        const lang = group[0]?.lang ?? null;
        proseNodes.push(
          <div
            key={`code-${group[0]!.key}`}
            className="prose-code-block"
            data-lang={lang ?? undefined}
            style={{ marginBottom: `${prose.gap}em` }}
          >
            {group.map((item, offset) => renderParagraph(item, start + offset, true))}
          </div>,
        );
      } else {
        proseNodes.push(renderParagraph(paragraph, i));
        i += 1;
      }
    }
  }

  return (
    <article
      key={chapterIdx}
      className={cn(
        "prose-reader mx-auto",
        !paged && "max-w-3xl",
        paged && "paged-prose",
        prose.darkSurface && prose.invertImages && "invert-book-images",
        transitionClass,
      )}
      style={prose.style}
    >
      {prose.pending ? <p className="text-sm opacity-60">正在加载章节…</p> : proseNodes}
    </article>
  );
}
