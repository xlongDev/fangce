import { expect, test, type Page } from "@playwright/test";

/**
 * A line drawing on white paper is another raster that `recordImages` cannot
 * tell from a photograph: its grey interior drags the near-white average down
 * (measured 0.286 on a real book illustration), so an area-only test keeps it
 * in published colour and leaves a white block on the dark page. Its border,
 * though, is the paper it was drawn on (0.687), where a photo's border is the
 * picture (0.04) — see `isWhiteDocument` in pdfNightFilter.ts.
 *
 * `public/demo/night-line-art.pdf` is the two cases side by side: a white-
 * bordered line drawing and a greyscale photo with no white border. Night mode
 * must re-ink the drawing with the page and keep the photo's published pixels.
 */

/** Sample points as fractions of the 240×300 page box. PDF y runs up, canvas
 *  y runs down, so a drawing placed at PDF y=170..290 sits at canvas y=10..130. */
const LINE_BORDER = { fx: 30 / 240, fy: 20 / 300 }; // white paper edge of the drawing
const LINE_INK = { fx: 60 / 240, fy: 60 / 300 }; // dark stroke inside it
const PHOTO = { fx: 50 / 240, fy: 210 / 300 }; // greyscale photo centre
const PAPER = { fx: 0.97, fy: 0.97 };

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

test("a white-paper line drawing follows the night axis while a greyscale photo keeps its colour", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "导入书籍" }).first().click(),
  ]);
  await chooser.setFiles("public/demo/night-line-art.pdf");

  const card = page.getByRole("button", { name: /Night Line Art|night-line-art/i }).first();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.click();
  await expect(page.locator('[data-pdf-page="1"]')).toHaveAttribute(
    "data-pdf-raster",
    /^(cached|rendered)$/,
    { timeout: 15_000 },
  );
  // The sample points below are fractions of the fitted-to-box page; pin the
  // basis so a change to the default zoom basis cannot move them.
  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.getByRole("button", { name: "适应页面", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect
    .poll(
      () =>
        page.locator('[data-pdf-page="1"] canvas').evaluate((c) => c.getBoundingClientRect().width),
      { timeout: 15_000 },
    )
    .toBeLessThan(600);

  // Day sanity: the drawing has a white paper border and dark strokes; the
  // photo is mid-grey with no white border.
  const borderDay = await readPixel(page, LINE_BORDER.fx, LINE_BORDER.fy);
  const inkDay = await readPixel(page, LINE_INK.fx, LINE_INK.fy);
  const photoDay = await readPixel(page, PHOTO.fx, PHOTO.fy);
  expect(brightness(borderDay)).toBeGreaterThan(200);
  expect(brightness(inkDay)).toBeLessThan(100);
  expect(brightness(photoDay)).toBeGreaterThan(80);
  expect(brightness(photoDay)).toBeLessThan(200);

  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.getByRole("button", { name: "夜间反色", exact: true }).click();
  await page.keyboard.press("Escape");

  await expect
    .poll(async () => brightness(await readPixel(page, PAPER.fx, PAPER.fy)) < 60, {
      timeout: 15_000,
    })
    .toBe(true);

  const borderNight = await readPixel(page, LINE_BORDER.fx, LINE_BORDER.fy);
  const inkNight = await readPixel(page, LINE_INK.fx, LINE_INK.fy);
  const photoNight = await readPixel(page, PHOTO.fx, PHOTO.fy);

  // Regression: the drawing's white border must darken like the page and its
  // strokes must lighten — the paper edge is the signal an area-only test
  // misses. The greyscale photo still comes back byte-for-byte.
  expect(brightness(borderNight)).toBeLessThan(60);
  expect(brightness(inkNight) - brightness(borderNight)).toBeGreaterThan(80);
  expect(distance(photoNight, photoDay)).toBeLessThan(8);
});
