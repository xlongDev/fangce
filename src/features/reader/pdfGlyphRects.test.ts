import { OPS } from "pdfjs-dist";
import { describe, expect, it } from "vitest";

import { glyphPageForViewport, washRectsForNeedle, type PdfGlyphPage } from "./pdfGlyphRects";

/** Builds a glyph page from rows of `[ch, x, width]` at a fixed baseline. */
function page(rows: { baseline: number; glyphs: [string, number, number][] }[]): PdfGlyphPage {
  const glyphs: PdfGlyphPage["glyphs"] = [];
  let text = "";
  for (const row of rows) {
    for (const [ch, x, width] of row.glyphs) {
      const start = text.length;
      text += ch;
      glyphs.push({
        ch,
        x,
        y: row.baseline - 14,
        width,
        height: 14,
        baseline: row.baseline,
        start,
        end: text.length,
      });
    }
  }
  return { text, glyphs };
}

describe("glyphPageForViewport", () => {
  it("puts the glyph box above the PDF baseline, not below it", async () => {
    const pdfPage = {
      getOperatorList: async () => ({
        fnArray: [OPS.showText],
        argsArray: [
          [
            [
              { unicode: "我", width: 1000 },
              { unicode: "说", width: 1000 },
            ],
          ],
        ],
      }),
      getTextContent: async () => ({
        items: [{ str: "我说", transform: [10, 0, 0, 10, 50, 100], height: 10 }],
      }),
    };
    const viewport = {
      convertToViewportPoint: (x: number, y: number) => [x * 2, (200 - y) * 2],
      scale: 2,
    };
    const result = await glyphPageForViewport(pdfPage as never, viewport as never);
    expect(result?.text).toBe("我说");
    // PDF baseline y=100, height=10 → viewport y 180..200, x 100..140.
    expect(result?.glyphs[0]).toMatchObject({ x: 100, y: 180, width: 20, height: 20 });
    expect(result?.glyphs[1]).toMatchObject({ x: 120, y: 180, width: 20, height: 20 });
  });

  it("takes vertical placement from pdf.js's rendered line span", async () => {
    const pdfPage = {
      getOperatorList: async () => ({
        fnArray: [OPS.showText],
        argsArray: [
          [
            [
              { unicode: "我", width: 1000 },
              { unicode: "说", width: 1000 },
            ],
          ],
        ],
      }),
      getTextContent: async () => ({
        items: [{ str: "我说", transform: [10, 0, 0, 10, 50, 100], height: 10 }],
      }),
    };
    const viewport = {
      convertToViewportPoint: (x: number, y: number) => [x * 2, (200 - y) * 2],
      scale: 2,
    };
    const span = document.createElement("span");
    span.textContent = "我说";
    Object.defineProperty(span, "offsetTop", { value: 175 });
    Object.defineProperty(span, "offsetHeight", { value: 18 });
    const layer = document.createElement("div");
    layer.append(span);
    const result = await glyphPageForViewport(pdfPage as never, viewport as never, layer);
    // pdf.js uses ~0.8 ascent, so its span top (175) is 5px below the naive
    // full-height fallback (180); the band must follow the span.
    expect(result?.glyphs[0]).toMatchObject({ x: 100, y: 175, width: 20, height: 18 });
    expect(result?.glyphs[1]).toMatchObject({ x: 120, y: 175, width: 20, height: 18 });
  });

  it("distributes the item's horizontal stretch so the line ends at its real width", async () => {
    const pdfPage = {
      getOperatorList: async () => ({
        fnArray: [OPS.showText],
        argsArray: [
          [
            [
              { unicode: "我", width: 1000 },
              { unicode: "说", width: 1000 },
            ],
          ],
        ],
      }),
      getTextContent: async () => ({
        items: [{ str: "我说", transform: [10, 0, 0, 10, 50, 100], height: 10, width: 22 }],
      }),
    };
    const viewport = {
      convertToViewportPoint: (x: number, y: number) => [x, 200 - y],
      scale: 1,
    };
    const result = await glyphPageForViewport(pdfPage as never, viewport as never);
    // Glyph widths sum to 20 but the line is 22 wide: each glyph stretches 1.1×
    // so the last glyph ends at x=72, the line's right edge.
    expect(result?.glyphs[0]).toMatchObject({ x: 50, width: 11 });
    expect(result?.glyphs[1]).toMatchObject({ x: 61, width: 11 });
  });
});

describe("washRectsForNeedle", () => {
  it("merges one line's glyphs into a single continuous band", () => {
    const sample = page([
      {
        baseline: 700,
        glyphs: [
          ["那", 100, 12],
          ["场", 112, 12],
          ["直", 124, 12],
          ["播", 136, 12],
          ["。", 148, 12],
        ],
      },
    ]);
    expect(washRectsForNeedle(sample, "那场直播。", 0, 5)).toEqual([
      { x: 100, y: 686, width: 60, height: 14 },
    ]);
  });

  it("splits one spoken span into one band per visual line", () => {
    const sample = page([
      {
        baseline: 700,
        glyphs: [
          ["我", 100, 12],
          ["说", 112, 12],
          ["：", 124, 12],
        ],
      },
      {
        baseline: 675,
        glyphs: [
          ["等", 50, 12],
          ["你", 62, 12],
          ["们", 74, 12],
          ["。", 86, 12],
        ],
      },
    ]);
    expect(washRectsForNeedle(sample, "我说：等你们。", 0, 7)).toEqual([
      { x: 100, y: 686, width: 36, height: 14 },
      { x: 50, y: 661, width: 48, height: 14 },
    ]);
    expect(washRectsForNeedle(sample, "我说：等你们。", 3, 6)).toEqual([
      { x: 50, y: 661, width: 36, height: 14 },
    ]);
  });

  it("trims trailing whitespace glyphs off the band", () => {
    const sample = page([
      {
        baseline: 700,
        glyphs: [
          ["A", 100, 8],
          [" ", 108, 4],
        ],
      },
    ]);
    expect(washRectsForNeedle(sample, "A ", 0, 2)).toEqual([
      { x: 100, y: 686, width: 8, height: 14 },
    ]);
  });
});
