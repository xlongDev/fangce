import { expect, test, type Page } from "@playwright/test";

/**
 * Two independent misclassifications turned book plates into negatives:
 *
 *  - a plate that takes 52% of the page was dropped as a "page scan" (the old
 *    cutoff was 0.5), so the whole raster was re-inked; and
 *  - white clothing and hatbands inside a kept photograph were mistaken for
 *    callouts painted over it, because only the white blob's area mattered.
 *
 * `public/demo/night-archival-photo.pdf` puts both in one page: a 310x420
 * greyscale plate on a 420x595 page (0.52 coverage) with a triangular white
 * collar and a white hatband, plus a real white vector callout with black
 * type-like squares inside it. Night mode must keep the photograph's own tones —
 * including the collar — while re-inking the callout and the paper.
 */

/** Sample points as fractions of the canvas, so zoom and dpr changes are safe. */
const PLATE = { fx: 0.2, fy: 0.72 }; // plate midtone, outside the dark figure
const COLLAR = { fx: 210 / 420, fy: 225 / 595 };
const FIGURE = { fx: 210 / 420, fy: 385 / 595 };
const CALLOUT = { fx: 295 / 420, fy: 380 / 595 };
const PAPER = { fx: 0.02, fy: 0.02 };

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

test("a large greyscale plate stays published while its white callout follows night", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "导入书籍" }).first().click(),
  ]);
  await chooser.setFiles("public/demo/night-archival-photo.pdf");

  const card = page
    .getByRole("button", { name: /Night Archival Photo|night-archival-photo/i })
    .first();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.click();
  await expect(page.locator('[data-pdf-page="1"]')).toHaveAttribute(
    "data-pdf-raster",
    /^(cached|rendered)$/,
    { timeout: 15_000 },
  );

  const plateDay = await readPixel(page, PLATE.fx, PLATE.fy);
  const collarDay = await readPixel(page, COLLAR.fx, COLLAR.fy);
  const figureDay = await readPixel(page, FIGURE.fx, FIGURE.fy);
  const calloutDay = await readPixel(page, CALLOUT.fx, CALLOUT.fy);
  const paperDay = await readPixel(page, PAPER.fx, PAPER.fy);
  expect(brightness(plateDay)).toBeGreaterThan(80);
  expect(brightness(collarDay)).toBeGreaterThan(230);
  expect(brightness(figureDay)).toBeLessThan(90);
  expect(brightness(calloutDay)).toBeGreaterThan(230);
  expect(brightness(paperDay)).toBeGreaterThan(230);

  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.getByRole("button", { name: "夜间反色", exact: true }).click();
  await page.keyboard.press("Escape");

  // A theme flip re-rasterises the page: `PdfPageView` clears
  // `data-pdf-raster` until the re-inked bitmap lands. Sampling immediately
  // reads the day canvas on a loaded runner, so wait for the paper itself to
  // take the night axis before taking the rest of the samples.
  await expect
    .poll(async () => brightness(await readPixel(page, PAPER.fx, PAPER.fy)), { timeout: 15_000 })
    .toBeLessThan(60);

  const plateNight = await readPixel(page, PLATE.fx, PLATE.fy);
  const collarNight = await readPixel(page, COLLAR.fx, COLLAR.fy);
  const figureNight = await readPixel(page, FIGURE.fx, FIGURE.fy);
  const calloutNight = await readPixel(page, CALLOUT.fx, CALLOUT.fy);
  const paperNight = await readPixel(page, PAPER.fx, PAPER.fy);

  // Paper and the vector callout take the night axis.
  expect(brightness(paperNight)).toBeLessThan(60);
  expect(brightness(calloutNight)).toBeLessThan(60);

  // The plate, its dark figure and its white collar keep the published pixels.
  expect(Math.abs(brightness(plateNight) - brightness(plateDay))).toBeLessThan(14);
  expect(Math.abs(brightness(figureNight) - brightness(figureDay))).toBeLessThan(14);
  expect(Math.abs(brightness(collarNight) - brightness(collarDay))).toBeLessThan(14);
});
