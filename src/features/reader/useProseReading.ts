import { useCallback, useMemo, type CSSProperties } from "react";

import {
  IMAGE_PARAGRAPH_PREFIX,
  LINK_PARAGRAPH_PREFIX,
  isProseParagraph,
  parseLinkParagraph,
} from "@/features/reader/chapterText";
import { highlightSegments } from "@/features/reader/selection";
import { resolveFont, type ReadingSurface } from "@/features/reader/theme";
import { HIGHLIGHT_COLORS, LINE_HEIGHTS } from "@/stores/reader";
import { inkWash } from "@/features/reader/selection";
import type { Annotation, AnnotationStyle, ChapterContent, InlineSpan } from "@/types/ipc";
import type { WashSpan } from "@/features/reader/speech";

/** One inline run of a prose paragraph, cut where a marker begins or ends. */
export interface ProseSegment {
  key: string;
  text: string;
  highlighted: boolean;
  /** The annotation covering this run, if any: search matches highlight
   *  without owning one, so they carry no ink. */
  annotationId: string | undefined;
  /** True for the run the read-aloud voice is on right now. */
  tts?: boolean;
  /** The annotation's own ink; a legacy highlight reads the palette's yellow. */
  color: string | null;
  /** `"highlight"`, `"underline"` or `"squiggly"` as the row carries it: the
   *  wire string, narrowed to `AnnotationStyle` only at the point of use
   *  (see `ReaderChapterView`'s `ink`). */
  style: string | null;
  /** The segment cut at its inline Markdown span boundaries (outermost mark
   *  first). Plain prose is one run with no marks. */
  runs: ProseRun[];
}

/** One run of text carrying the same inline Markdown marks. */
export interface ProseRun {
  key: string;
  text: string;
  marks: InlineSpan[];
}

/** One prose paragraph as the flow draws it. */
export interface ProseParagraph {
  idx: number;
  key: string;
  /** An image marker renders as the referenced picture; it has no text. */
  imagePath: string | null;
  /** Alt text for a Markdown image, from its style block. */
  imageAlt: string | null;
  /** A link marker renders as a tappable entry that jumps to the target
   *  chapter (in-book tables of contents). */
  link: { idx: number; text: string } | null;
  /** Markdown block kind: `p`, `h2`..`h6`, `quote`, `code`, `list`, `table`,
   *  `table-head` or `image`. */
  kind: string;
  /** List marker (`•`, `1.`, `☐`, `☑`) painted via CSS, or `null`. */
  marker: string | null;
  /** Language tag of a fenced code block (first line only), or `null`. */
  lang: string | null;
  /** List nesting level, 0 at the top. */
  depth: number;
  segments: ProseSegment[];
}

const MARK_ORDER: Record<string, number> = {
  link: 0,
  strong: 1,
  em: 2,
  strike: 3,
  code: 4,
  mark: 5,
};

/** Cuts one highlight segment into runs at the paragraph's inline span edges. */
function runsForSegment(
  text: string,
  start: number,
  spans: readonly InlineSpan[],
  key: string,
): ProseRun[] {
  const end = start + text.length;
  const overlapping = spans
    .map((span) => ({
      ...span,
      start: Math.max(span.start, start),
      end: Math.min(span.end, end),
    }))
    .filter((span) => span.start < span.end);
  if (overlapping.length === 0) return [{ key: `${key}-0`, text, marks: [] }];
  const cuts = new Set<number>([start, end]);
  for (const span of overlapping) {
    cuts.add(span.start);
    cuts.add(span.end);
  }
  const points = [...cuts].toSorted((a, b) => a - b);
  const runs: ProseRun[] = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const from = points[i]!;
    const to = points[i + 1]!;
    if (to <= from) continue;
    const mid = (from + to) / 2;
    const marks = overlapping
      .filter((span) => span.start <= mid && span.end > mid)
      .toSorted(
        (a, b) =>
          a.start - b.start ||
          b.end - a.end ||
          (MARK_ORDER[a.kind] ?? 9) - (MARK_ORDER[b.kind] ?? 9),
      );
    runs.push({ key: `${key}-${i}`, text: text.slice(from - start, to - start), marks });
  }
  return runs;
}

export interface ProseReadingOptions {
  /** The chapter body on screen: the wallpaper blanking applied, the 简繁
   *  rewrite done. Only its paragraphs are read here. */
  displayChapterData: (ChapterContent & { wallpaper: string | null }) | null | undefined;
  /** The book's annotations, for the runs they cover. */
  annotations: Annotation[] | undefined;
  chapterIdx: number;
  /** The search drawer's query: matches are washed into the flow. */
  search: string;
  /** The reading voice's current span, or `null` when nothing is being read. */
  speechSpan: WashSpan | null;
  fontSize: number;
  /** The font key, bundled or imported. */
  font: string;
  lineHeightIdx: number;
  /** 正文加粗: the body text in the bold weight. Inherited by every paragraph
   *  and run below, none of which carries a weight of its own. */
  bodyBold: boolean;
  /** Applied horizontal margin, fullscreen bonus included. */
  margin: number;
  /** Applied vertical margin, fullscreen bonus included. */
  blockMargin: number;
  /** Column width for the paged layouts; `undefined` keeps flow layout. */
  columnWidth: number | undefined;
  /** The measured viewport height; 0 before the first measurement. */
  viewportH: number;
  /** The sidebar's frozen pre-animation width, or `null` when it is not
   *  animating. Freezing it keeps a resize from re-wrapping the chapter. */
  pinnedW: number | null;
  /** The book's own paper art; light in both themes, hence the dark ink. */
  wallpaperPath: string | null;
  /** The surface the ink is laid on, for the dark-paper highlight alpha. */
  surface: ReadingSurface;
}

export interface ProseReading {
  /** The prose flow's own inline style: type, measure, and the column grid. */
  articleStyle: CSSProperties;
  /** The chapter split into highlightable paragraphs and runs. */
  renderedParagraphs: ProseParagraph[];
  /**
   * Inline ink for one annotation run: the translucent wash, the straight line
   * or the squiggle, in the annotation's colour. `null` colour means a legacy
   * highlight — the palette's marker yellow.
   */
  markInk: (color: string | null, style: AnnotationStyle | null) => CSSProperties;
}

/**
 * Everything the prose path keeps for itself.
 *
 * The other two renderers draw pages a book engine composes; the prose path
 * composes the page here, from the chapter text, the annotations, the search
 * matches and the reading voice's wash. What that takes — the flow's style,
 * the paragraph split, and the ink a highlight is drawn with — lives in this
 * hook, so the page holds only the JSX that lays them out.
 */
export function useProseReading({
  displayChapterData,
  annotations,
  chapterIdx,
  search,
  speechSpan,
  fontSize,
  font,
  lineHeightIdx,
  bodyBold,
  margin,
  blockMargin,
  columnWidth,
  viewportH,
  pinnedW,
  wallpaperPath,
  surface,
}: ProseReadingOptions): ProseReading {
  const articleStyle: CSSProperties = {
    fontSize: `${fontSize}px`,
    fontFamily: resolveFont(font),
    lineHeight: LINE_HEIGHTS[lineHeightIdx],
    // 正文加粗, inline on the flow so every paragraph and run inherits it —
    // none of them declares a weight, and an inline declaration outranks
    // anything globals.css could say about `.prose-reader p`. Absent rather
    // than `normal` when off: the prose path has no book CSS to fight, so off
    // means "leave the weight alone" exactly as it does in the section sheet.
    ...(bodyBold ? { fontWeight: "bold" as const } : {}),
    // Wallpaper chapters read off the book's own paper art (light in both
    // themes), so the ink stays dark there instead of following the surface.
    color: wallpaperPath ? "#3f3629" : surface.fg,
    paddingInline: margin,
    paddingBlock: blockMargin,
    ...(columnWidth !== undefined
      ? {
          height: "100%",
          columnWidth,
          columnGap: margin,
          columnFill: "auto",
          // Page box for the `.paged-prose` image cap (see globals.css):
          // the measured scroller height beats any 100vh estimate. Only
          // inject a real measurement — a 0 would clamp the img cap to 0
          // and silently hide every picture.
          "--page-block": `${blockMargin}px`,
          ...(viewportH > 0 ? { "--page-h": `${viewportH}px` } : {}),
        }
      : {}),
    // Sidebar spring: frozen at the pre-animation width so the per-frame pane
    // resize never re-wraps the chapter (mx-auto keeps it centred).
    ...(pinnedW !== null ? { width: pinnedW } : {}),
  };

  // Split the chapter into paragraph segments, wrapping the parts covered by an
  // annotation, a search match or the reading voice in a highlight. Keys are
  // built here (outside the JSX map) so the render lists never use a raw index
  // key. Only the paragraph the voice is on gets the extra cut, so a word-level
  // wash re-renders one paragraph, not the chapter.
  const renderedParagraphs = useMemo(() => {
    const paragraphs = displayChapterData?.paragraphs ?? [];
    const chapterAnnotations = (annotations ?? []).filter((a) => a.chapterIdx === chapterIdx);
    const wash = speechSpan && isProseParagraph(paragraphs[speechSpan.source]) ? speechSpan : null;
    return paragraphs.map((paragraph, idx): ProseParagraph => {
      // An image marker renders as the referenced picture; it has no text.
      // A link marker renders as a tappable entry that jumps to the target
      // chapter (in-book tables of contents).
      const imagePath = paragraph.startsWith(IMAGE_PARAGRAPH_PREFIX)
        ? paragraph.slice(IMAGE_PARAGRAPH_PREFIX.length)
        : null;
      const link = paragraph.startsWith(LINK_PARAGRAPH_PREFIX)
        ? parseLinkParagraph(paragraph)
        : null;
      const style = displayChapterData?.styles?.[idx];
      const spans = style?.spans ?? [];
      let offset = 0;
      return {
        idx,
        key: `${chapterIdx}-${idx}`,
        imagePath,
        imageAlt: style?.alt ?? null,
        link,
        kind: style?.kind ?? "p",
        marker: style?.marker ?? null,
        lang: style?.lang ?? null,
        depth: style?.depth ?? 0,
        segments: highlightSegments(
          paragraphs,
          idx,
          chapterAnnotations,
          search,
          wash?.source === idx ? wash : undefined,
        ).map((segment, position): ProseSegment => {
          // Annotation-backed runs carry their own ink; the toolbar's palette
          // decides what they look like.
          const owned = segment.annotationId
            ? annotations?.find((a) => a.id === segment.annotationId)
            : undefined;
          const segmentKey = `${chapterIdx}-${idx}-${position}`;
          const start = offset;
          offset += segment.text.length;
          return {
            key: segmentKey,
            text: segment.text,
            highlighted: segment.highlighted,
            annotationId: segment.annotationId,
            tts: segment.tts,
            color: owned?.color ?? null,
            style: owned?.style ?? null,
            runs: runsForSegment(segment.text, start, spans, segmentKey),
          };
        }),
      };
    });
  }, [displayChapterData, chapterIdx, annotations, search, speechSpan]);

  const markInk = useCallback(
    (color: string | null, style: AnnotationStyle | null): CSSProperties => {
      const hex = color ?? HIGHLIGHT_COLORS[0]!.hex;
      if ((style ?? "highlight") === "underline") {
        return {
          textDecoration: "underline",
          textDecorationColor: hex,
          textDecorationThickness: 2,
          textUnderlineOffset: "3px",
        };
      }
      if (style === "squiggly") {
        return {
          textDecoration: "underline wavy",
          textDecorationColor: hex,
          textDecorationThickness: 1.5,
          textUnderlineOffset: "3px",
        };
      }
      // Dark paper needs a lighter hand; the foliate overlay uses the same
      // two alphas, so one highlight reads the same on every path.
      return {
        backgroundColor: inkWash(hex, surface.mode === "dark" ? 0.26 : 0.36),
        borderRadius: 2,
      };
    },
    [surface.mode],
  );

  return { articleStyle, renderedParagraphs, markInk };
}
