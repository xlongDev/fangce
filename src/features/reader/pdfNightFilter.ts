/**
 * Night rendering for PDF bitmaps: Readest's page-colour matrix, applied to
 * the finished raster instead of to pdf.js's drawing context.
 *
 * The matrix is linear in sRGB: every pixel's luminance is mapped onto the
 * fg<->bg axis and its chroma (its offset from grey) rides along. Black ink
 * lands on the light end, white paper on the dark end, a blue link stays
 * blue, and greys stay smooth — unlike pdf.js's own `pageColors`, which
 * posterises the page into six flat tones.
 *
 * Doing this to the *bitmap* rather than through `ctx.filter` matters on two
 * counts: WKWebView ignores `ctx.filter`, and the page-turn snapshot and WebGL
 * curl sample canvas pixels, so a CSS-only filter would flash white paper
 * during a turn. Once the bitmap carries the colours, every consumer reads
 * the same page.
 *
 * Photographs are the exception: pdf.js records their rectangles, and the
 * matrix pass puts their original pixels back — the whole rectangle, including
 * any white backdrop, pale shirt or highlight printed inside it. A raster
 * covering the page is a scan, not a photograph — its text is inside the image,
 * so it is re-inked along with the paper. The reader can override both
 * judgements with `pdfImageNight`: keep every raster verbatim, or re-ink the
 * whole page.
 */

import type { PdfImageNight } from "@/stores/reader";

const LUMA = [0.2126, 0.7152, 0.0722] as const;

/** Both ends are plain `#rgb` / `#rrggbb` colours — the night palette is. */
function unitChannels(color: string): [number, number, number] | null {
  const hex = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(color.trim())?.[1];
  if (!hex) return null;
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255) as [number, number, number];
}

/**
 * A 4x5 `feColorMatrix` in column-major row order (20 values), or null when
 * the axis is the identity — callers skip a zero-effect copy.
 */
export function pageColorMatrix(fg: string, bg: string): number[] | null {
  const f = unitChannels(fg);
  const b = unitChannels(bg);
  if (!f || !b) return null;
  // Black ink on white paper needs no remapping at all.
  if (f.every((v) => v === 0) && b.every((v) => v === 1)) return null;
  const matrix: number[] = [];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      matrix.push((i === j ? 1 : 0) + (b[i]! - f[i]! - 1) * LUMA[j]!);
    }
    matrix.push(0, f[i]!);
  }
  matrix.push(0, 0, 0, 1, 0);
  return matrix;
}

/** Applies the matrix in place to RGBA bytes; alpha is deliberately untouched.
 *  `Uint8ClampedArray` clamps the result, matching the SVG filter's sRGB
 *  clamping. Split out from the canvas so the arithmetic is testable in jsdom. */
export function remapPixels(data: Uint8ClampedArray, matrix: number[]): void {
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]!;
    const g = data[i + 1]!;
    const b = data[i + 2]!;
    data[i] = matrix[0]! * r + matrix[1]! * g + matrix[2]! * b + matrix[4]! * 255;
    data[i + 1] = matrix[5]! * r + matrix[6]! * g + matrix[7]! * b + matrix[9]! * 255;
    data[i + 2] = matrix[10]! * r + matrix[11]! * g + matrix[12]! * b + matrix[14]! * 255;
  }
}

/** A raster image's rectangle in bitmap pixels: `[left, top, right, bottom]`. */
export type ImageRect = readonly [number, number, number, number];

/**
 * pdf.js `recordImages` reports each raster as three normalised points — the
 * transformed corners of the image's unit square — not as a rectangle. Its
 * bounding box is the device rectangle, and because the values are divided by
 * the canvas size they describe the same place at any zoom or dpr. That is
 * what lets one record survive every later re-render of the page.
 */
export function imageRectsOf(
  coords: ArrayLike<number> | null | undefined,
  width: number,
  height: number,
): ImageRect[] {
  if (!coords || coords.length < 6) return [];
  const rects: ImageRect[] = [];
  for (let i = 0; i + 5 < coords.length; i += 6) {
    const xs = [coords[i]!, coords[i + 2]!, coords[i + 4]!];
    const ys = [coords[i + 1]!, coords[i + 3]!, coords[i + 5]!];
    rects.push([
      Math.min(...xs) * width,
      Math.min(...ys) * height,
      Math.max(...xs) * width,
      Math.max(...ys) * height,
    ]);
  }
  return rects;
}

/** A raster covering most of the page is a scan of it: re-ink it with the
 *  paper, or a scanned book would glare white in a dark theme. A book plate
 *  can legitimately take over half the page — the three-woman photograph in
 *  the reported book measures 0.52 of its page (724x941 on 1006x1302) — so
 *  the cut is at 0.7. A whole-page scan still measures ~1 and is dropped;
 *  `isWhiteDocument` stays as the second, content-based gate for anything a
 *  large raster turns out to be. */
const MAX_KEPT_IMAGE_COVERAGE = 0.7;

export function keptImageRectsOf(
  coords: ArrayLike<number> | null | undefined,
  width: number,
  height: number,
): ImageRect[] {
  return imageRectsOf(coords, width, height).filter(
    ([x0, y0, x1, y1]) => (x1 - x0) * (y1 - y0) < width * height * MAX_KEPT_IMAGE_COVERAGE,
  );
}

/**
 * Which recorded rasters the chosen mode wants restored. Kept out of the
 * render effect so the three modes are testable without a canvas: `photo`
 * drops full-page scans, `keep` takes every raster including those scans, and
 * `ink` restores none.
 */
export function imageRectsForMode(
  mode: PdfImageNight,
  coords: ArrayLike<number> | null | undefined,
  width: number,
  height: number,
): ImageRect[] {
  if (mode === "ink") return [];
  if (mode === "keep") return imageRectsOf(coords, width, height);
  return keptImageRectsOf(coords, width, height);
}

const near = (a: number, b: number) => Math.abs(a - b) < 0.5;

/** Two rectangles that meet along an edge are one image split into strips. */
function joinRects(a: ImageRect, b: ImageRect): ImageRect | null {
  const [ax0, ay0, ax1, ay1] = a;
  const [bx0, by0, bx1, by1] = b;
  if (near(ax0, bx0) && near(ax1, bx1) && ay0 <= by1 + 0.5 && by0 <= ay1 + 0.5)
    return [Math.max(ax0, bx0), Math.min(ay0, by0), Math.min(ax1, bx1), Math.max(ay1, by1)];
  if (near(ay0, by0) && near(ay1, by1) && ax0 <= bx1 + 0.5 && bx0 <= ax1 + 0.5)
    return [Math.min(ax0, bx0), Math.max(ay0, by0), Math.max(ax1, bx1), Math.min(ay1, by1)];
  return null;
}

function joinAdjacentRects(rects: ImageRect[]): ImageRect[] {
  const joined = [...rects];
  for (let i = 0; i < joined.length; i++) {
    for (let j = 0; j < joined.length; j++) {
      if (i === j) continue;
      const rect = joinRects(joined[i]!, joined[j]!);
      if (!rect) continue;
      joined[i] = rect;
      joined.splice(j, 1);
      // A joined strip can now meet another one; compare it from the start.
      i = -1;
      break;
    }
  }
  return joined;
}

/** The parts of pixel rect `r` outside pixel rect `c`. */
function subtractRect(r: ImageRect, c: ImageRect): ImageRect[] {
  const [x0, y0, x1, y1] = r;
  const [cx0, cy0, cx1, cy1] = c;
  if (cx0 >= x1 || cx1 <= x0 || cy0 >= y1 || cy1 <= y0) return [r];
  const top = Math.max(y0, cy0);
  const bottom = Math.min(y1, cy1);
  const parts: ImageRect[] = [
    [x0!, y0!, x1!, top],
    [x0!, bottom, x1!, y1!],
    [x0!, top, Math.max(x0!, cx0!), bottom],
    [Math.min(x1!, cx1!), top, x1!, bottom],
  ];
  return parts.filter(([a, b, e, f]) => e! > a! && f! > b!);
}

/**
 * Photograph rectangles, rounded inward and de-duplicated. A boundary pixel
 * an image only partly covers is blended with the paper; keeping it would
 * outline the photo in night-paper colour. Strips that meet edge to edge are
 * joined first, then each strip's overhang beyond the join is kept on its own.
 */
export function photoRects(
  rects: readonly ImageRect[],
  width: number,
  height: number,
): ImageRect[] {
  const toPixels = ([x0, y0, x1, y1]: ImageRect): ImageRect => [
    Math.max(0, Math.ceil(x0)),
    Math.max(0, Math.ceil(y0)),
    Math.min(width, Math.floor(x1)),
    Math.min(height, Math.floor(y1)),
  ];
  const empty = ([x0, y0, x1, y1]: ImageRect) => x1 <= x0 || y1 <= y0;
  const joined = joinAdjacentRects([...rects])
    .map(toPixels)
    .filter((r) => !empty(r));
  const rest = rects
    .map(toPixels)
    .flatMap((rect) =>
      joined.reduce((parts, j) => parts.flatMap((part) => subtractRect(part, j)), [rect]),
    );
  return [...joined, ...rest].filter((r) => !empty(r));
}

/**
 * `recordImages` reports every raster, but a raster is not necessarily a
 * photograph: a publisher often paints a white text block (a chapter title,
 * a pull quote) as one bitmap too. Keeping its original pixels would leave a
 * white rectangle with black lettering on a dark page. The two kinds separate
 * cleanly by how much of the rectangle is near-white paper: a text block is
 * mostly blank paper (measured 81% on a real chapter-opener), while a photo —
 * including a black-and-white one — is mostly midtones (8% white on the same
 * page). A pure colour swatch is 0%. 0.6 sits far from either, so jpeg noise
 * and zoom resampling cannot flip the verdict.
 *
 * A whole-block test misses one common case: a line drawing on white paper
 * (a cartoon, a diagram) carries enough grey interior to pull its near-white
 * below 0.6 — measured 0.286 on a book illustration — yet its *edges* are the
 * paper it was drawn on (0.687), where a photograph's edges are the picture
 * (0.04). So a near-white border is a second, independent signal: the image
 * is ink on paper, not a window onto a photograph. The border band is 8% of
 * the shorter side; 0.5 separates the measured 0.687 / 0.34 (illustration /
 * greyscale keyboard) with room to spare.
 *
 * That border test has one false positive: a portrait cut out and placed on
 * a white page has the same paper-white frame, but re-inking it would turn
 * the person into a negative. A tonal-range gate settles it — line drawings
 * and title rasters have few grey levels (entropy 0.68–1.48), photographs
 * span many (2.17–3.26). See `PHOTO_ENTROPY_THRESHOLD`.
 */
const WHITE_DOCUMENT_THRESHOLD = 0.6;
const WHITE_EDGE_THRESHOLD = 0.5;
const EDGE_BAND_FRACTION = 0.08;

/**
 * The edge test alone cannot tell a line drawing from a *photograph with a
 * white backdrop* — a cut-out portrait has the same paper-white border, but
 * re-inking it turns the person into a negative. The two differ in tonal
 * range: a drawing has a handful of flat ink tones (Shannon entropy measured
 * 0.68–1.48 over 16 luminance bins, 0–6% dark pixels on real book pages),
 * while a portrait spans skin, shadow and clothing (2.17–3.26, 14–26% dark).
 * 1.8 sits clear of both. Only the edge branch needs it: a whole-page white
 * block with sparse lettering is still a title raster whatever its entropy.
 */
const PHOTO_ENTROPY_THRESHOLD = 1.8;

/** Shannon entropy over 16 luminance bins, in bits per pixel. */
function shannonEntropy(histogram: Uint32Array, count: number): number {
  let entropy = 0;
  for (const n of histogram) {
    if (!n) continue;
    const p = n / count;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/**
 * The whole-block white test has the same false positive as the edge test: a
 * cut-out portrait on white paper can be mostly paper too (measured 0.61 on a
 * dark-suit figure). What separates it from a title raster or a class diagram
 * is how much *dark ink* it carries — the figure's clothing covers 0.32 of its
 * box, while document rasters stay at or below 0.20 (measured 0.065–0.20).
 * 0.25 sits clear of both.
 */
const PHOTO_DARK_THRESHOLD = 0.25;

/** Share of near-white pixels in a raster's border band. A cut-out portrait
 *  and a line drawing both sit on paper, so their edges are white; a real
 *  photograph's edges are the photograph, whatever its interior contains. */
function nearWhiteEdgeFraction(data: Uint8ClampedArray, width: number, height: number): number {
  const band = Math.max(2, Math.floor(Math.min(width, height) * EDGE_BAND_FRACTION));
  let edge = 0;
  let edgeCount = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x >= band && x < width - band && y >= band && y < height - band) continue;
      edgeCount++;
      const i = (y * width + x) * 4;
      const lum = 0.2126 * data[i]! + 0.7152 * data[i + 1]! + 0.0722 * data[i + 2]!;
      if (lum > 235) edge++;
    }
  }
  return edgeCount > 0 ? edge / edgeCount : 0;
}

export function isWhiteDocument(data: Uint8ClampedArray, width: number, height: number): boolean {
  const count = width * height;
  if (count <= 0 || data.length < count * 4) return false;
  const lumAt = (i: number) => 0.2126 * data[i]! + 0.7152 * data[i + 1]! + 0.0722 * data[i + 2]!;

  const histogram = new Uint32Array(16);
  let whole = 0;
  let dark = 0;
  for (let i = 0; i < data.length; i += 4) {
    const lum = lumAt(i);
    if (lum > 235) whole++;
    if (lum < 80) dark++;
    histogram[Math.min(15, Math.floor(lum / 16))]!++;
  }
  if (whole / count > WHITE_DOCUMENT_THRESHOLD) return dark / count <= PHOTO_DARK_THRESHOLD;

  if (!(nearWhiteEdgeFraction(data, width, height) > WHITE_EDGE_THRESHOLD)) return false;

  // A white-backed photograph passed the border test too; keep it out of the
  // document class when its tonal range says it is a continuous-tone image.
  return shannonEntropy(histogram, count) < PHOTO_ENTROPY_THRESHOLD;
}

const MIN_CALLOUT_AREA = 8;
const CALLOUT_FILL_RATIO = 0.78;
const MIN_CALLOUT_INK = 12;
const ENCLOSED_WHITE_NEIGHBOURS = 3;

/**
 * Is a pure-white blob inside a photograph really a callout painted on it?
 * Size alone is not enough: a white collar, a hatband and a printed badge all
 * clear eight pixels, and re-inking them turns them dark against the restored
 * photograph. A callout is a compact paper patch — its own pixels fill nearly
 * the whole bounding box — and it carries dark lettering *surrounded by that
 * white*, rather than dark pixels merely touching its edge.
 *
 * Measured on the reported book: hat crown 4128px / fill 0.59, hatband 2912px
 * / 0.70, shirt front 6490px / 0.36, badge 547px / 0.42. The vector callout
 * in `night-archival-photo.pdf` fills 0.96 of its box; its rendered lettering
 * has 35 dark pixels with at least three pure-white neighbours, against at
 * most one for the collar. Anti-aliased glyph edges are grey rather than
 * paper-white, so demanding five neighbours misses real text: three is the
 * separation that survives rasterisation. 0.78, 12px and 3 sit clear of both
 * groups, with the fill gate doing most of the work.
 */
export function isCalloutComponent(
  cells: readonly number[],
  data: Uint8ClampedArray,
  white: Uint8Array,
  width: number,
  height: number,
): boolean {
  if (cells.length < MIN_CALLOUT_AREA) return false;
  let minX = width;
  let minY = height;
  let maxX = 0;
  let maxY = 0;
  for (const at of cells) {
    const col = at % width;
    const row = (at - col) / width;
    if (col < minX) minX = col;
    if (col > maxX) maxX = col;
    if (row < minY) minY = row;
    if (row > maxY) maxY = row;
  }
  const boxArea = (maxX - minX + 1) * (maxY - minY + 1);
  if (cells.length / boxArea < CALLOUT_FILL_RATIO) return false;

  let ink = 0;
  for (let row = minY; row <= maxY; row++) {
    for (let col = minX; col <= maxX; col++) {
      const at = row * width + col;
      if (white[at]) continue;
      const i = at * 4;
      const lum = 0.2126 * data[i]! + 0.7152 * data[i + 1]! + 0.0722 * data[i + 2]!;
      if (lum >= 80) continue;
      let neighbours = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = row + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = col + dx;
          if ((dx === 0 && dy === 0) || nx < 0 || nx >= width) continue;
          if (white[ny * width + nx]) neighbours++;
        }
      }
      if (neighbours >= ENCLOSED_WHITE_NEIGHBOURS && ++ink >= MIN_CALLOUT_INK) return true;
    }
  }
  return false;
}

/** Re-inks one finished raster. The alpha of a rounded corner or a transparent
 *  SMask stays exactly as pdf.js left it. Photographs are put back in the
 *  colours the publisher printed; a scan covering the page is absent from the
 *  recorded boxes and re-inks with the paper.
 *
 *  A publisher also paints white callouts — as rasters or vector ink — *on
 *  top of* photographs. A raster callout is classified as document ink by
 *  `isWhiteDocument`; a vector one shows up as a large patch of paper white
 *  inside the photograph's own snapshot. Both are masked out of the photo
 *  restoration, so the bubble and its lettering follow the night axis instead
 *  of coming back as a white block on the dark page. In `keep` mode that
 *  judgement is deliberately skipped: every recorded raster — and everything
 *  painted on it — is put back exactly as published, white blocks included.
 *
 *  A photograph on white paper is kept whole — backdrop, pale shirt, face
 *  highlights and all. Earlier versions tried to re-ink only the white frame
 *  around a cut-out figure (gated on dark-pixel share, then on entropy), but
 *  a real portrait's white shirt, held paper and face highlights are the same
 *  white as the backdrop and connected to it in the composited bitmap. Every
 *  such gate eventually punched night-coloured holes in the figure (Head
 *  First, dark-suit portraits). A kept photo is therefore all-or-nothing;
 *  the price is that its white backdrop stays white on the dark page, like a
 *  printed photograph pasted onto it. `pdfImageNight=keep` gives the same
 *  result for every raster; this is the `photo` default for the small ones.
 */
export function remapBitmap(
  canvas: HTMLCanvasElement,
  matrix: number[],
  imageRects: readonly ImageRect[] = [],
  mode: PdfImageNight = "photo",
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx || canvas.width === 0 || canvas.height === 0) return;
  const width = canvas.width;
  const height = canvas.height;
  const keepAll = mode === "keep";

  // One page-sized mask of published document ink: a raster's paper and
  // lettering, and callouts painted over photographs. Its anti-aliased glyph
  // edges need the growth pass below. A kept photograph contributes nothing
  // here — its whites are restored whole from the snapshot — so a white
  // shirt or held paper never gets mistaken for page paper.
  const ink = new Uint8Array(width * height);
  const photos: Array<{ x: number; y: number; image: ImageData }> = [];
  for (const [x, y, x1, y1] of photoRects(imageRects, width, height)) {
    const image = ctx.getImageData(x, y, x1 - x, y1 - y);
    const d = image.data;
    if (keepAll || !isWhiteDocument(d, image.width, image.height)) {
      photos.push({ x, y, image });
      continue;
    }
    for (let row = 0; row < image.height; row++) {
      for (let col = 0; col < image.width; col++) {
        const i = (row * image.width + col) * 4;
        const lum = 0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]!;
        if (lum > 235 || lum < 80) ink[(y + row) * width + x + col] = 1;
      }
    }
  }

  if (!keepAll) {
    // A callout's white fill can be vector ink painted straight onto a
    // photograph: its lettering is then inside the photograph's own snapshot.
    // Pure paper white does not occur in a printed photograph, so those pixels
    // mark the callout too. Grow both masks by a few pixels for anti-aliased
    // glyph edges, which are grey rather than black and would otherwise come
    // back as a dark ghost under the re-inked text.
    for (const { x, y, image: photo } of photos) {
      const p = photo.data;
      const pw = photo.width;
      const ph = photo.height;
      const white = new Uint8Array(pw * ph);
      for (let i = 0; i < white.length; i++) {
        const j = i * 4;
        if (p[j]! > 245 && p[j + 1]! > 245 && p[j + 2]! > 245) white[i] = 1;
      }
      // A callout's fill is one large patch; a blown-out highlight in a photo
      // is a few pixels. `isCalloutComponent` additionally rejects white
      // clothing and hatbands, which are large but neither rectangular nor
      // wrapped around dark lettering.
      const seen = new Uint8Array(white.length);
      const stack: number[] = [];
      for (let start = 0; start < white.length; start++) {
        if (!white[start] || seen[start]) continue;
        const component: number[] = [];
        stack.push(start);
        seen[start] = 1;
        while (stack.length) {
          const at = stack.pop()!;
          component.push(at);
          const col = at % pw;
          const row = (at - col) / pw;
          for (const [nx, ny] of [
            [col - 1, row],
            [col + 1, row],
            [col, row - 1],
            [col, row + 1],
          ] as Array<[number, number]>) {
            if (nx < 0 || nx >= pw || ny < 0 || ny >= ph) continue;
            const next = ny * pw + nx;
            if (!white[next] || seen[next]) continue;
            seen[next] = 1;
            stack.push(next);
          }
        }
        if (!isCalloutComponent(component, p, white, pw, ph)) continue;
        for (const at of component) {
          const col = at % pw;
          ink[(y + (at - col) / pw) * width + x + col] = 1;
        }
      }
    }

    // A raster's lettering is anti-aliased: its grey edges are neither paper
    // white nor ink black, and would come back as a ghost of the published text
    // over the now-light vector lettering. Grow the ink mask so those edges
    // stay on the night axis with the glyphs they belong to.
    const grown = new Uint8Array(ink.length);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (!ink[y * width + x]) continue;
        for (let dy = -3; dy <= 3; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) continue;
          for (let dx = -3; dx <= 3; dx++) {
            const nx = x + dx;
            if (nx >= 0 && nx < width) grown[ny * width + nx] = 1;
          }
        }
      }
    }
    ink.set(grown);
  }

  const image = ctx.getImageData(0, 0, width, height);
  remapPixels(image.data, matrix);
  ctx.putImageData(image, 0, 0);

  for (const { x, y, image: photo } of photos) {
    const out = ctx.getImageData(x, y, photo.width, photo.height);
    const d = out.data;
    const p = photo.data;
    for (let row = 0; row < photo.height; row++) {
      for (let col = 0; col < photo.width; col++) {
        const i = (row * photo.width + col) * 4;
        if (ink[(y + row) * width + x + col]) continue;
        d[i] = p[i]!;
        d[i + 1] = p[i + 1]!;
        d[i + 2] = p[i + 2]!;
      }
    }
    ctx.putImageData(out, x, y);
  }
}
