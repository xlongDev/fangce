import { expect, test, type Page } from "@playwright/test";

/**
 * A photograph keeps every published pixel at night — its white backdrop
 * included. The backdrop sits inside the recorded image rectangle and its
 * white is connected to the figure's face, shirt and held paper, so there is
 * no pixel-level test that can darken the backdrop without punching holes in
 * the person. `night-portrait.pdf` locks that whole-raster contract; a flat,
 * low-tone cut-out drawn with document ink is a different class and does let
 * its paper follow night (`night-portrait-white.spec.ts`).
 */

/** Sample points as fractions of the page box, so zoom changes are safe. */
const FIGURE = { fx: 100 / 240, fy: 100 / 300 };
const BACKDROP = { fx: 45 / 240, fy: 45 / 300 };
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

test("a white-backed portrait keeps every published pixel at night", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "导入书籍" }).first().click(),
  ]);
  await chooser.setFiles("public/demo/night-portrait.pdf");

  const card = page.getByRole("button", { name: /Night Portrait|night-portrait/i }).first();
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
  // The figure is a real midtone, not paper white.
  expect(brightness(figureDay)).toBeLessThan(200);
  expect(brightness(figureDay)).toBeGreaterThan(30);
  expect(brightness(backdropDay)).toBeGreaterThan(200);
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
  // Every published pixel survives: the figure's greys and its white ground
  // alike. Re-inking the ground would punch the same hole through a pale
  // face or shirt, which is the reported Head First regression.
  expect(distance(figureNight, figureDay)).toBeLessThan(8);
  expect(distance(backdropNight, backdropDay)).toBeLessThan(8);
});
