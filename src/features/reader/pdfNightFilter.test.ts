import { describe, expect, it } from "vitest";

import {
  imageRectsForMode,
  imageRectsOf,
  isCalloutComponent,
  isWhiteDocument,
  keptImageRectsOf,
  pageColorMatrix,
  photoRects,
  remapPixels,
} from "./pdfNightFilter";

/** The night surface: ink and paper ends of the axis. */
const AXIS = { fg: "#c9ced8", bg: "#181c23" };

/** One pixel through the same arithmetic the bitmap takes. */
function mapPixel(matrix: number[], r: number, g: number, b: number): number[] {
  const data = new Uint8ClampedArray([r, g, b, 255]);
  remapPixels(data, matrix);
  return [data[0]!, data[1]!, data[2]!];
}

describe("pageColorMatrix", () => {
  it("sends black ink to the light end and white paper to the dark end", () => {
    const matrix = pageColorMatrix(AXIS.fg, AXIS.bg)!;
    expect(mapPixel(matrix, 0, 0, 0)).toEqual([201, 206, 216]);
    expect(mapPixel(matrix, 255, 255, 255)).toEqual([24, 28, 35]);
  });

  it("keeps a blue link blue instead of flipping it to orange", () => {
    const [r, g, b] = mapPixel(pageColorMatrix(AXIS.fg, AXIS.bg)!, 0, 0, 255);
    expect(b!).toBeGreaterThan(r!);
    expect(b!).toBeGreaterThan(g!);
  });

  it("maps grey smoothly, with no flat posterised steps", () => {
    const matrix = pageColorMatrix(AXIS.fg, AXIS.bg)!;
    const greys = Array.from({ length: 64 }, (_, i) => mapPixel(matrix, i * 4, i * 4, i * 4)[0]!);
    for (let i = 1; i < greys.length; i++) {
      expect(greys[i - 1]! - greys[i]!).toBeGreaterThan(0);
    }
  });

  it("skips a null axis and refuses colours it cannot parse", () => {
    expect(pageColorMatrix("#000000", "#ffffff")).toBeNull();
    expect(pageColorMatrix("transparent", AXIS.bg)).toBeNull();
    expect(pageColorMatrix(AXIS.fg, "rgb(24, 28, 35)")).toBeNull();
  });

  it("never touches alpha, including fully transparent pixels", () => {
    const data = new Uint8ClampedArray([0, 0, 0, 0, 255, 255, 255, 128]);
    remapPixels(data, pageColorMatrix(AXIS.fg, AXIS.bg)!);
    expect(data[3]).toBe(0);
    expect(data[7]).toBe(128);
  });
});

describe("image rectangles from pdf.js recordImages", () => {
  // pdf.js reports three normalised points: top-left, bottom-left, top-right.
  const oneImage = [0.1, 0.2, 0.1, 0.5, 0.4, 0.2];

  it("turns the three points into a bitmap-pixel bounding box", () => {
    expect(imageRectsOf(oneImage, 200, 100)).toEqual([[20, 20, 80, 50]]);
  });

  it("reads several images packed six values apart", () => {
    const two = [...oneImage, 0.6, 0.1, 0.6, 0.3, 0.9, 0.1];
    expect(imageRectsOf(two, 100, 100)).toEqual([
      [10, 20, 40, 50],
      [60, 10, 90, 30],
    ]);
  });

  it("treats a full-page raster as a scan and drops it from the kept set", () => {
    expect(keptImageRectsOf([0, 0, 0, 1, 1, 0], 100, 100)).toEqual([]);
    // Just under half the area stays: a photograph, not the page paper.
    expect(keptImageRectsOf(oneImage, 100, 100)).toEqual([[10, 20, 40, 50]]);
  });

  it("keeps a book plate at just over half the page instead of calling it a scan", () => {
    // The three-woman photograph measured 724x941 on a 1006x1302 page: 0.52.
    const plate = [0.125, 0.125, 0.125, 0.828125, 0.875, 0.125];
    expect(keptImageRectsOf(plate, 100, 100)).toEqual([[12.5, 12.5, 87.5, 82.8125]]);
    // A real scan still fills the page and is re-inked with it.
    expect(keptImageRectsOf([0, 0, 0, 1, 1, 0], 100, 100)).toEqual([]);
  });

  it("rounds inward so a half-covered edge pixel is not kept in paper colour", () => {
    expect(photoRects([[10.4, 20.6, 40.9, 50.1]], 100, 100)).toEqual([[11, 21, 40, 50]]);
  });

  it("joins a page split into edge-to-edge strips into one rectangle", () => {
    // Two strips meeting at y=50, each 30% tall (< half the page) on their own.
    const strips: [number, number, number, number][] = [
      [10, 20, 90, 50],
      [10, 50, 90, 80],
    ];
    expect(keptImageRectsOf([], 100, 100)).toEqual([]); // no coords, no images
    expect(photoRects(strips, 100, 100)).toEqual([[10, 20, 90, 80]]);
  });

  it("keeps nothing when there are no recorded images", () => {
    expect(imageRectsOf(null, 100, 100)).toEqual([]);
    expect(imageRectsOf(new Float32Array([0, 0, 0]), 100, 100)).toEqual([]);
  });
});

describe("imageRectsForMode", () => {
  const small = [0.1, 0.2, 0.1, 0.5, 0.4, 0.2];
  const scan = [0, 0, 0, 1, 1, 0];

  it("照片保色 drops a page-filling scan but keeps a photograph", () => {
    expect(imageRectsForMode("photo", [...small, ...scan], 100, 100)).toEqual([[10, 20, 40, 50]]);
  });

  it("全部保色 takes every raster, including the scan", () => {
    expect(imageRectsForMode("keep", [...small, ...scan], 100, 100)).toEqual([
      [10, 20, 40, 50],
      [0, 0, 100, 100],
    ]);
  });

  it("全部反色 restores none so the whole page takes the matrix", () => {
    expect(imageRectsForMode("ink", [...small, ...scan], 100, 100)).toEqual([]);
  });
});

/** Solid-tone rectangle of `luminance`, with a coloured variant for hue.
 *  Laid out as one row so the whole-block signal decides, as in the original
 *  area-only tests. */
function fill(n: number, pixel: (i: number) => [number, number, number]): Uint8ClampedArray {
  const data = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    const [r, g, b] = pixel(i);
    data.set([r, g, b, 255], i * 4);
  }
  return data;
}

const oneRow = (data: Uint8ClampedArray) => isWhiteDocument(data, data.length / 4, 1);

/** A w×h image whose pixels come from (x, y). */
function image2d(
  w: number,
  h: number,
  pixel: (x: number, y: number) => [number, number, number],
): Uint8ClampedArray {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) data.set([...pixel(x, y), 255], (y * w + x) * 4);
  }
  return data;
}

describe("isWhiteDocument", () => {
  it("flags a white text block: mostly paper with sparse dark lettering", () => {
    // A chapter title raster measured 81% near-white, 17% midtone, 2% black.
    const data = fill(100, (i) =>
      i < 81 ? [255, 255, 255] : i < 98 ? [170, 170, 170] : [0, 0, 0],
    );
    expect(oneRow(data)).toBe(true);
  });

  it("keeps a black-and-white photograph: mostly midtones", () => {
    // The photo on the same page measured 8% near-white, 92% midtone.
    const data = fill(100, (i) => (i < 8 ? [245, 245, 245] : [120, 120, 120]));
    expect(oneRow(data)).toBe(false);
  });

  it("keeps a saturated colour block regardless of its brightness", () => {
    const orange = fill(100, () => [245, 130, 31]);
    expect(oneRow(orange)).toBe(false);
    // A vivid yellow is bright but not neutral paper.
    expect(oneRow(fill(100, () => [255, 235, 70]))).toBe(false);
  });

  it("uses a strict majority, so exactly half white stays a photograph", () => {
    expect(oneRow(fill(100, (i) => (i < 50 ? [255, 255, 255] : [90, 90, 90])))).toBe(false);
  });

  it("flags a white-paper line drawing whose grey interior lowers the area average", () => {
    // The book illustration measured 29% near-white overall but 69% on its
    // border: grey line work fills the middle while the paper shows round it.
    const w = 100;
    const h = 100;
    const data = image2d(w, h, (x, y) => {
      const edge = x < 8 || x >= w - 8 || y < 8 || y >= h - 8;
      return edge ? [255, 255, 255] : [150, 150, 150];
    });
    expect(isWhiteDocument(data, w, h)).toBe(true);
  });

  it("keeps a greyscale photo: no near-white border even when bright", () => {
    const w = 100;
    const h = 100;
    const data = image2d(w, h, (x, y) => {
      const v = 110 + ((x + y) % 40);
      return [v, v, v];
    });
    expect(isWhiteDocument(data, w, h)).toBe(false);
  });

  it("keeps a white-backed portrait: paper border but a full tonal range", () => {
    // A cut-out person on a white page: measured 55% paper, edge 82% white,
    // yet 19% dark pixels and broad midtones (entropy 2.29). Re-inking it
    // would turn the face and shirt into a negative.
    const w = 100;
    const h = 100;
    const data = image2d(w, h, (x, y) => {
      const inside = x > 18 && x < 82 && y > 8 && y < 92;
      if (!inside) return [255, 255, 255];
      // A gradient across the figure gives the many grey levels of skin,
      // cloth and shadow; a line drawing would use only flat ink tones.
      const v = 20 + Math.round(((x + y) % 100) * 2.2);
      return [v, v, v];
    });
    expect(isWhiteDocument(data, w, h)).toBe(false);
  });

  it("keeps an over-half-white portrait: dark clothing outweighs the paper", () => {
    // The dark-suit figure on the facing page measured 61% paper yet 32% dark
    // pixels (clothing). A whole-block white verdict would turn him negative;
    // document rasters never carry that much solid dark (measured <=0.20).
    const data = fill(100, (i) =>
      i < 62 ? [255, 255, 255] : i < 94 ? [20, 20, 20] : [150, 150, 150],
    );
    expect(oneRow(data)).toBe(false);
  });

  it("still flags a white-border line drawing whose ink is few flat tones", () => {
    const w = 100;
    const h = 100;
    const data = image2d(w, h, (x, y) => {
      const edge = x < 8 || x >= w - 8 || y < 8 || y >= h - 8;
      return edge ? [255, 255, 255] : [150, 150, 150];
    });
    expect(isWhiteDocument(data, w, h)).toBe(true);
  });

  it("keeps a dark line drawing on a dark background", () => {
    const w = 100;
    const h = 100;
    const data = image2d(w, h, (x, y) =>
      x % 10 === 0 || y % 10 === 0 ? [200, 200, 200] : [30, 30, 30],
    );
    expect(isWhiteDocument(data, w, h)).toBe(false);
  });

  it("ignores a malformed rectangle instead of dividing by zero", () => {
    expect(isWhiteDocument(new Uint8ClampedArray(0), 0, 10)).toBe(false);
  });
});

/** Pure-white mask plus the RGB bytes behind it, as `remapBitmap` builds them. */
function whiteMask(
  w: number,
  h: number,
  isWhite: (x: number, y: number) => boolean,
  pixel: (x: number, y: number) => [number, number, number] = () => [255, 255, 255],
) {
  const data = new Uint8ClampedArray(w * h * 4);
  const white = new Uint8Array(w * h);
  const cells: number[] = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const at = y * w + x;
      data.set([...pixel(x, y), 255], at * 4);
      if (isWhite(x, y)) {
        white[at] = 1;
        cells.push(at);
      }
    }
  }
  return { data, white, cells };
}

/** Two thin bars inside the test callout: dark, but wrapped in white paper. */
const calloutBar = (x: number, y: number) => (y === 8 || y === 16) && x >= 4 && x < 36;

describe("isCalloutComponent", () => {
  it("flags a rectangular white callout carrying dark lettering inside it", () => {
    const { data, white, cells } = whiteMask(
      40,
      24,
      (x, y) => !calloutBar(x, y),
      (x, y) => (calloutBar(x, y) ? [0, 0, 0] : [255, 255, 255]),
    );
    expect(cells.length / (40 * 24)).toBeGreaterThan(0.9);
    expect(isCalloutComponent(cells, data, white, 40, 24)).toBe(true);
  });

  it("releases a white collar: large, rounded and without enclosed ink", () => {
    const { data, white, cells } = whiteMask(40, 40, (x, y) => (x - 20) ** 2 + (y - 20) ** 2 < 144);
    expect(cells.length).toBeGreaterThan(400);
    expect(isCalloutComponent(cells, data, white, 40, 40)).toBe(false);
  });

  it("releases a hatband whose white pixels fill only 0.68 of their box", () => {
    const { data, white, cells } = whiteMask(40, 10, (x, y) => x < (y < 2 ? 40 : 24));
    expect(cells.length / 400).toBeCloseTo(0.68, 2);
    expect(isCalloutComponent(cells, data, white, 40, 10)).toBe(false);
  });

  it("releases a tiny blown-out highlight in a photograph", () => {
    const { data, white, cells } = whiteMask(20, 20, (x, y) => x < 2 && y < 2);
    expect(isCalloutComponent(cells, data, white, 20, 20)).toBe(false);
  });

  it("flags rasterised lettering whose antialiased edges leave only three pure-white neighbours", () => {
    const w = 48;
    const h = 12;
    const white = new Uint8Array(w * h).fill(1);
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) data.set([255, 255, 255, 255], i * 4);
    for (let x = 4; x < 44; x += 3) {
      const at = 6 * w + x;
      white[at] = 0;
      data.set([0, 0, 0, 255], at * 4);
      // Everything except the three pixels above is a grey antialiased edge.
      for (const [dx, dy] of [
        [-1, 0],
        [1, 0],
        [-1, 1],
        [0, 1],
        [1, 1],
      ]) {
        const k = (6 + dy!) * w + x + dx!;
        white[k] = 0;
        data.set([150, 150, 150, 255], k * 4);
      }
    }
    const cells = Array.from(white.keys()).filter((i) => white[i]);
    expect(isCalloutComponent(cells, data, white, w, h)).toBe(true);
  });
});
