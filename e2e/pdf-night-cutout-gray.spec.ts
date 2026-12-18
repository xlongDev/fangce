import { expect, test, type Page } from "@playwright/test";

/**
 * Two white-backed figures on one page, sorted by `isWhiteDocument`: the
 * continuous-tone figure with dark clothing (entropy 2.38, 21% dark) is a
 * photograph and keeps every published pixel — including its white shirt and
 * the sheet in its hand. The flat dark silhouette (white 0.56, entropy 0.99)
 * skips the whole-block short-circuit, reaches the low-entropy branch and is
 * document ink: its black figure and white ground swap ends like a line
 * drawing. Holding both on one page keeps the two paths from drifting apart.
 */

/** Sample points as canvas fractions. PDF's y grows upward from the bottom,
 *  so a raster placed at `(x, 150)` of a 300pt page sits at canvas y = 15..150. */
const GRAY_FIGURE = { fx: 110 / 420, fy: 40 / 300 }; // midtone upper figure
const GRAY_SHIRT = { fx: 110 / 420, fy: 80 / 300 }; // white shirt inside figure
const GRAY_SHEET = { fx: 145 / 420, fy: 100 / 300 }; // white sheet in hand
const GRAY_PAPER = { fx: 30 / 420, fy: 25 / 300 }; // page around the figure
const SIL_FIGURE = { fx: 310 / 420, fy: 75 / 300 }; // flat dark silhouette
const SIL_PAPER = { fx: 230 / 420, fy: 25 / 300 }; // page around silhouette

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
const distance = (a: Rgb, b: Rgb) => Math.max(...a.map((v, i) => Math.abs(v - b[i]!))) as number;

test("grey figure keeps its whites while a flat silhouette's paper follows night", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "导入书籍" }).first().click(),
  ]);
  await chooser.setFiles("public/demo/night-cutout-gray.pdf");

  const card = page.getByRole("button", { name: /night-cutout-gray/i }).first();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.click();
  await expect(page.locator('[data-pdf-page="1"]')).toHaveAttribute(
    "data-pdf-raster",
    /^(cached|rendered)$/,
    { timeout: 15_000 },
  );

  const day = {
    figure: await readPixel(page, GRAY_FIGURE.fx, GRAY_FIGURE.fy),
    shirt: await readPixel(page, GRAY_SHIRT.fx, GRAY_SHIRT.fy),
    sheet: await readPixel(page, GRAY_SHEET.fx, GRAY_SHEET.fy),
    paper: await readPixel(page, GRAY_PAPER.fx, GRAY_PAPER.fy),
    sil: await readPixel(page, SIL_FIGURE.fx, SIL_FIGURE.fy),
    silPaper: await readPixel(page, SIL_PAPER.fx, SIL_PAPER.fy),
  };
  expect(brightness(day.shirt)).toBeGreaterThan(200); // white shirt in the source
  expect(brightness(day.sheet)).toBeGreaterThan(200); // white sheet in the source
  expect(brightness(day.paper)).toBeGreaterThan(200);
  expect(brightness(day.sil)).toBeLessThan(60); // flat dark silhouette

  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.getByRole("button", { name: "夜间反色", exact: true }).click();
  await page.keyboard.press("Escape");

  await expect
    .poll(async () => brightness(await readPixel(page, SIL_PAPER.fx, SIL_PAPER.fy)) < 60, {
      timeout: 15_000,
    })
    .toBe(true);

  const night = {
    figure: await readPixel(page, GRAY_FIGURE.fx, GRAY_FIGURE.fy),
    shirt: await readPixel(page, GRAY_SHIRT.fx, GRAY_SHIRT.fy),
    sheet: await readPixel(page, GRAY_SHEET.fx, GRAY_SHEET.fy),
    sil: await readPixel(page, SIL_FIGURE.fx, SIL_FIGURE.fy),
    silPaper: await readPixel(page, SIL_PAPER.fx, SIL_PAPER.fy),
  };
  // The greyscale figure's own tones — including paper-bright whites — come
  // back from the snapshot instead of being remapped into night-coloured holes.
  expect(distance(night.figure, day.figure)).toBeLessThan(8);
  expect(distance(night.shirt, day.shirt)).toBeLessThan(8);
  expect(distance(night.sheet, day.sheet)).toBeLessThan(8);
  // The flat silhouette is document ink on paper (white <0.6, entropy 0.99):
  // like a line drawing, its black figure and white ground swap ends on the
  // night axis. A cut-out photograph never takes this path.
  expect(brightness(night.sil)).toBeGreaterThan(150);
  expect(brightness(night.silPaper)).toBeLessThan(60);
});
