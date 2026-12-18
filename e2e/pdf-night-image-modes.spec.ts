import { expect, test, type Page } from "@playwright/test";

/**
 * The reader can choose what happens to recorded rasters on a night PDF:
 * 照片保色 (the default), 全部保色, 全部反色. `night-doc-image.pdf` carries a
 * white title bitmap, an orange swatch and bare paper in one page, so every
 * mode has a pixel that distinguishes it from the other two:
 *
 *  - photo: title dark, swatch in its published colour;
 *  - keep:  title white again, swatch unchanged;
 *  - ink:   title dark, swatch re-inked with the paper.
 *
 * Switching modes must also invalidate both the prefetch cache and the
 * page's own "already painted" signature — otherwise the panel changes and
 * the canvas stays on the previous mode's bitmap.
 */

/** Sample points as fractions of the page box. */
const TITLE = { fx: 140 / 240, fy: 75 / 300 };
const SWATCH = { fx: 195 / 240, fy: 185 / 300 };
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

async function setMode(page: Page, label: string) {
  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.getByRole("button", { name: label, exact: true }).click();
  await page.keyboard.press("Escape");
}

test("the PDF image-night chips change the rendered bitmap in both directions", async ({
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

  const titleDay = await readPixel(page, TITLE.fx, TITLE.fy);
  const swatchDay = await readPixel(page, SWATCH.fx, SWATCH.fy);
  const paperDay = await readPixel(page, PAPER.fx, PAPER.fy);
  expect(brightness(titleDay)).toBeGreaterThan(200);
  expect(brightness(paperDay)).toBeGreaterThan(200);

  // 夜间反色, with the shipped 照片保色 policy still in force.
  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.getByRole("button", { name: "夜间反色", exact: true }).click();
  await expect(page.getByRole("button", { name: "照片保色", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect
    .poll(async () => brightness(await readPixel(page, PAPER.fx, PAPER.fy)) < 60, {
      timeout: 15_000,
    })
    .toBe(true);
  expect(brightness(await readPixel(page, TITLE.fx, TITLE.fy))).toBeLessThan(60);
  expect(distance(await readPixel(page, SWATCH.fx, SWATCH.fy), swatchDay)).toBeLessThan(8);

  // 全部保色: the white title raster comes back; the photograph is still the
  // published colour and the vector paper is still dark.
  await setMode(page, "全部保色");
  await expect
    .poll(async () => brightness(await readPixel(page, TITLE.fx, TITLE.fy)) > 200, {
      timeout: 15_000,
    })
    .toBe(true);
  expect(distance(await readPixel(page, SWATCH.fx, SWATCH.fy), swatchDay)).toBeLessThan(8);
  expect(brightness(await readPixel(page, PAPER.fx, PAPER.fy))).toBeLessThan(60);

  // 全部反色: the swatch joins the paper on the night axis.
  await setMode(page, "全部反色");
  await expect
    .poll(async () => distance(await readPixel(page, SWATCH.fx, SWATCH.fy), swatchDay), {
      timeout: 15_000,
    })
    .toBeGreaterThan(30);
  expect(brightness(await readPixel(page, TITLE.fx, TITLE.fy))).toBeLessThan(60);

  // And back to the default: same page, same cache, different pixels.
  await setMode(page, "照片保色");
  await expect
    .poll(async () => distance(await readPixel(page, SWATCH.fx, SWATCH.fy), swatchDay), {
      timeout: 15_000,
    })
    .toBeLessThan(8);
  expect(brightness(await readPixel(page, TITLE.fx, TITLE.fy))).toBeLessThan(60);
});
