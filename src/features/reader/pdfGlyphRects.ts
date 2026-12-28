import type { PDFPageProxy, PageViewport } from "pdfjs-dist";

import { locateTextInString } from "./pdfTextSelection";

/**
 * Read-aloud wash geometry straight from the PDF's own glyph advances.
 *
 * Painting on the pdf.js text layer cannot align with the canvas: when a PDF
 * has no embedded font the layer uses a `sans-serif` fallback stretched with
 * one `scaleX` per line, while the canvas rasterises the document's real font.
 * On CJK pages that drift reaches ~0.7 of a character by the end of a line.
 * Splitting the layer into per-glyph spans fixes the x positions but makes
 * `::highlight` emit one fragment per glyph, chopping one band into many.
 *
 * Here the wash is a plain overlay above the canvas, fed by the per-glyph
 * advances in the page's content stream (`showText`) and the line transforms
 * from `getTextContent`. Each row of the spoken run becomes one continuous
 * rectangle — no seams, no fallback font, and no dependence on the text layer.
 */

export interface PdfRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface PdfGlyph extends PdfRect {
  ch: string;
  start: number;
  end: number;
  baseline: number;
}

export interface PdfGlyphPage {
  text: string;
  glyphs: PdfGlyph[];
}

/**
 * Builds a page's glyph boxes in visual order, in viewport CSS pixels.
 *
 * Horizontal positions come from the PDF's own glyph advances; vertical ones
 * come from pdf.js's rendered line spans (`offsetTop`/`offsetHeight`, which are
 * unscaled by the page's zoom transform). pdf.js places a span using the
 * fallback font's ascent ratio (~0.8, not 1.0), so deriving y from the line
 * transform alone put the band a fifth of a line too high.
 */
export async function glyphPageForViewport(
  page: PDFPageProxy,
  viewport: PageViewport,
  layer?: HTMLElement | null,
): Promise<PdfGlyphPage | null> {
  const [{ OPS }, ops, content] = await Promise.all([
    import("pdfjs-dist"),
    page.getOperatorList(),
    page.getTextContent(),
  ]);
  const widths: number[] = [];
  for (let at = 0; at < ops.fnArray.length; at += 1) {
    if (ops.fnArray[at] !== OPS.showText) continue;
    const run = ops.argsArray[at]?.[0];
    if (!Array.isArray(run)) continue;
    for (const glyph of run as { unicode?: string; width?: number }[]) {
      if (glyph.unicode) widths.push(glyph.width ?? 0);
    }
  }
  type Item = Extract<(typeof content.items)[number], { str: string }>;
  const items = content.items.filter((item): item is Item => "str" in item && item.str.length > 0);
  const layerSpans = layer
    ? Array.from(layer.querySelectorAll<HTMLElement>("span")).filter(
        (span) => !span.classList.contains("markedContent") && (span.textContent?.length ?? 0) > 0,
      )
    : [];
  const useLayerY = layerSpans.length === items.length;
  let cursor = 0;
  const raw: Omit<PdfGlyph, "start" | "end">[] = [];
  for (let at = 0; at < items.length; at += 1) {
    const item = items[at]!;
    const chars = Array.from(item.str);
    const run = widths.slice(cursor, cursor + chars.length);
    cursor += chars.length;
    const [a, b, c, d, e, f] = item.transform;
    // Rotated or skewed runs have no axis-aligned box here; leave the page
    // without an overlay rather than drawing a wrong one.
    if (
      run.length !== chars.length ||
      b !== 0 ||
      c !== 0 ||
      a === undefined ||
      a <= 0 ||
      d === undefined ||
      d <= 0 ||
      e === undefined ||
      f === undefined
    )
      return null;
    const span = layerSpans[at];
    const lineTop =
      useLayerY && span
        ? span.offsetTop
        : viewport.convertToViewportPoint(e, f)[1]! - d * viewport.scale;
    const lineHeight = useLayerY && span ? span.offsetHeight : d * viewport.scale;
    // pdf.js stretches each text item by item.width / sum(glyph widths) to
    // match the PDF's real line width. Without that factor the band falls
    // behind by the end of a long line (~9.5pt on this book), leaving a gap
    // right at the wrap.
    const rawSum = run.reduce((sum, width) => sum + (width / 1000) * a, 0);
    const scaleX =
      "width" in item && typeof item.width === "number" && rawSum > 0 ? item.width / rawSum : 1;
    let advance = 0;
    for (let k = 0; k < chars.length; k += 1) {
      const width = ((run[k] ?? 0) / 1000) * a * scaleX;
      const [x0] = viewport.convertToViewportPoint(e + advance, f);
      const [x1] = viewport.convertToViewportPoint(e + advance + width, f);
      raw.push({
        ch: chars[k]!,
        x: Math.min(x0!, x1!),
        y: lineTop,
        width: Math.abs(x1! - x0!),
        height: lineHeight,
        baseline: f,
      });
      advance += width;
    }
  }
  raw.sort((left, right) => right.baseline - left.baseline || left.x - right.x);
  let text = "";
  const glyphs: PdfGlyph[] = raw.map((glyph) => {
    const start = text.length;
    text += glyph.ch;
    return {
      ch: glyph.ch,
      x: glyph.x,
      y: glyph.y,
      width: glyph.width,
      height: glyph.height,
      baseline: glyph.baseline,
      start,
      end: text.length,
    };
  });
  return { text, glyphs };
}

/** One continuous rectangle per visual line of the spoken span. */
export function washRectsForNeedle(
  glyphPage: PdfGlyphPage,
  needle: string,
  from: number,
  to: number,
): PdfRect[] {
  const hit = locateTextInString(glyphPage.text, needle, from, to);
  if (!hit) return [];
  let selected = glyphPage.glyphs.filter((g) => g.start >= hit.start && g.end <= hit.end);
  while (selected.length > 0 && /^\s*$/.test(selected[0]!.ch)) selected = selected.slice(1);
  while (selected.length > 0 && /^\s*$/.test(selected[selected.length - 1]!.ch))
    selected = selected.slice(0, -1);
  if (selected.length === 0) return [];

  const lines: { yMin: number; yMax: number; xMin: number; xMax: number }[] = [];
  for (const glyph of selected) {
    const line = lines.find(
      (row) => Math.abs(row.yMin - glyph.y) <= Math.max(4, glyph.height * 0.4),
    );
    if (line) {
      line.yMin = Math.min(line.yMin, glyph.y);
      line.yMax = Math.max(line.yMax, glyph.y + glyph.height);
      line.xMin = Math.min(line.xMin, glyph.x);
      line.xMax = Math.max(line.xMax, glyph.x + glyph.width);
    } else {
      lines.push({
        yMin: glyph.y,
        yMax: glyph.y + glyph.height,
        xMin: glyph.x,
        xMax: glyph.x + glyph.width,
      });
    }
  }
  return lines.map((row) => ({
    x: row.xMin,
    y: row.yMin,
    width: row.xMax - row.xMin,
    height: row.yMax - row.yMin,
  }));
}
