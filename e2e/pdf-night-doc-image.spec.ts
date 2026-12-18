import { expect, test, type Page } from "@playwright/test";

/**
 * `recordImages` reports every raster on a page, but not every raster is a
 * photograph: publishers also draw white text blocks (chapter titles, pull
 * quotes) as bitmaps. Keeping such a block in its published colour leaves a
 * white rectangle with black lettering on a dark page — the unreadable page
 * a reader reported in Head First 设计模式 (ch. 1 opener, page 39).
 *
 * `public/demo/night-doc-image.pdf` is that page in miniature: a white title
 * bitmap with dark bars, a grey photograph, a saturated colour swatch, and
 * bare paper around them. Night mode must re-ink the title block and the
 * paper while keeping the photograph and the swatch in their published
 * colours. All three rasters are the same size order, so coverage alone
 * cannot tell them apart — the near-white predicate is what separates them.
 */

/** Sample points as fractions of the page box, so zoom changes are safe. */
const TITLE = { fx: 140 / 240, fy: 75 / 300 }; // white paper inside the title bitmap
const TITLE_INK = { fx: 70 / 240, fy: 24 / 300 }; // dark bar inside that bitmap
const PHOTO = { fx: 50 / 240, fy: 160 / 300 }; // grey photograph centre
const SWATCH = { fx: 195 / 240, fy: 185 / 300 }; // orange raster centre
const PAPER = { fx: 0.97, fy: 0.97 }; // never a raster

type Rgb = [number, number, number];

const readPixel = (page: Page, fx: number, fy: number): Promise<Rgb> =>
  page.evaluate(
    ([x, y]) => {
      const canvas = document.querySelector('[data-pdf-page="1"] canvas') as HTMLCanvasElement;
      const [r = 0, g = 0, b = 0] = canvas
        .getContext("2d")!
        .getImageData(Math.round(canvas.width * x!), Math.round(canvas.height * y!), 1, 1).data;
      return [r, g, b] as Rgb;
    },
    [fx, fy],
  );

const brightness = ([r, g, b]: Rgb) => (r + g + b) / 3;
const chroma = ([r, g, b]: Rgb) => Math.max(r, g, b) - Math.min(r, g, b);
const distance = (a: Rgb, b: Rgb) => Math.max(...a.map((v, i) => Math.abs(v - b[i]!))) as number;

test("a white title raster follows the night axis while photos keep their colour", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "导入书籍" }).first().click(),
  ]);
  await chooser.setFiles("public/demo/night-doc-image.pdf");

  const card = page.getByRole("button", { name: /Night Doc Image|night-doc-image/i }).first();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.click();
  await expect(page.locator('[data-pdf-page="1"]')).toHaveAttribute(
    "data-pdf-raster",
    /^(cached|rendered)$/,
    { timeout: 15_000 },
  );

  // Day: sanity on the fixture — a white title block, dark lettering in it,
  // a neutral-grey photograph and a saturated colour swatch.
  const titleDay = await readPixel(page, TITLE.fx, TITLE.fy);
  const titleInkDay = await readPixel(page, TITLE_INK.fx, TITLE_INK.fy);
  const photoDay = await readPixel(page, PHOTO.fx, PHOTO.fy);
  const swatchDay = await readPixel(page, SWATCH.fx, SWATCH.fy);
  const paperDay = await readPixel(page, PAPER.fx, PAPER.fy);
  expect(brightness(titleDay)).toBeGreaterThan(200);
  expect(brightness(titleInkDay)).toBeLessThan(60);
  expect(chroma(swatchDay)).toBeGreaterThan(40);
  expect(brightness(paperDay)).toBeGreaterThan(200);

  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.getByRole("button", { name: "夜间反色", exact: true }).click();
  await page.keyboard.press("Escape");

  // The reader keeps the old bitmap up until the new one lands; the paper is
  // the witness that we are looking at the re-inked page.
  await expect
    .poll(async () => brightness(await readPixel(page, PAPER.fx, PAPER.fy)) < 60, {
      timeout: 15_000,
    })
    .toBe(true);

  const titleNight = await readPixel(page, TITLE.fx, TITLE.fy);
  const titleInkNight = await readPixel(page, TITLE_INK.fx, TITLE_INK.fy);
  const photoNight = await readPixel(page, PHOTO.fx, PHOTO.fy);
  const swatchNight = await readPixel(page, SWATCH.fx, SWATCH.fy);
  const paperNight = await readPixel(page, PAPER.fx, PAPER.fy);

  // The regression: the white title raster must go dark like the paper, and
  // its lettering must go light — not stay a white block with black text.
  expect(brightness(titleNight)).toBeLessThan(60);
  expect(brightness(titleInkNight) - brightness(titleNight)).toBeGreaterThan(80);
  // Photographs and colour swatches still come back byte-for-byte.
  expect(distance(photoNight, photoDay)).toBeLessThan(8);
  expect(distance(swatchNight, swatchDay)).toBeLessThan(8);
  expect(chroma(swatchNight)).toBeGreaterThan(40);
  expect(brightness(paperNight)).toBeLessThan(60);
});
