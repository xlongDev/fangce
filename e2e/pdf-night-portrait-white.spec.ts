import { expect, test, type Page } from "@playwright/test";

/**
 * A dark-suit cut-out on white paper can be MORE than half paper (measured
 * 0.61 on the facing page of the real book). It is still a photograph: the
 * whole recorded rectangle — dark clothing and white backdrop alike — keeps
 * the pixels the publisher printed. Earlier the white frame followed night
 * via a dark-pixel gate, but the same white belongs to a pale shirt or a held
 * sheet on other pages, and re-inking it punched holes in the figure.
 * `public/demo/night-portrait-white.pdf` locks the whole-raster contract: 0.31
 * dark clothing against 0.67 white paper, all of it preserved.
 */

/** Sample points as fractions of the page box, so zoom changes are safe. */
const FIGURE = { fx: 120 / 240, fy: 100 / 300 };
const BACKDROP = { fx: 50 / 240, fy: 100 / 300 };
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

test("an over-half-white dark-suit portrait keeps every published pixel at night", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "导入书籍" }).first().click(),
  ]);
  await chooser.setFiles("public/demo/night-portrait-white.pdf");

  const card = page.getByRole("button", { name: /night-portrait-white/i }).first();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.click();
  await expect(page.locator('[data-pdf-page="1"]')).toHaveAttribute(
    "data-pdf-raster",
    /^(cached|rendered)$/,
    { timeout: 15_000 },
  );

  const figureDay = await readPixel(page, FIGURE.fx, FIGURE.fy);
  const backdropDay = await readPixel(page, BACKDROP.fx, BACKDROP.fy);
  const paperDay = await readPixel(page, PAPER.fx, PAPER.fy);
  expect(brightness(figureDay)).toBeLessThan(60); // solid dark suit
  expect(brightness(backdropDay)).toBeGreaterThan(200); // white paper backdrop
  expect(brightness(paperDay)).toBeGreaterThan(200);

  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.getByRole("button", { name: "夜间反色", exact: true }).click();
  await page.keyboard.press("Escape");

  await expect
    .poll(async () => brightness(await readPixel(page, PAPER.fx, PAPER.fy)) < 60, {
      timeout: 15_000,
    })
    .toBe(true);

  const figureNight = await readPixel(page, FIGURE.fx, FIGURE.fy);
  const backdropNight = await readPixel(page, BACKDROP.fx, BACKDROP.fy);
  // Every published pixel survives — the dark suit and its white ground.
  expect(distance(figureNight, figureDay)).toBeLessThan(8);
  expect(distance(backdropNight, backdropDay)).toBeLessThan(8);
});
