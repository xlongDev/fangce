import { expect, test, type Page } from "@playwright/test";

/**
 * A PDF paints its vector ink *after* its photographs: captions, callouts and
 * speech bubbles can sit on top of a raster. When night mode snapshots the
 * photograph from the finished page, those late overlays come along with it —
 * a white bubble with black lettering survives on an otherwise dark page.
 *
 * `public/demo/night-overlay.pdf` is that case in miniature: a grey photograph
 * with a white, black-outlined text box drawn over its right half. Night mode
 * must re-ink the box (and the lettering in it) while the photograph's own
 * pixels stay exactly as published.
 */

/** Sample points as fractions of the page box, so zoom changes are safe. */
const PHOTO = { fx: 100 / 240, fy: 100 / 300 }; // photograph, no overlay
const BOX = { fx: 175 / 240, fy: 140 / 300 }; // white box over the photograph
const TEXT = { fx: 108 / 240, fy: 145 / 300, w: 40 / 240, h: 16 / 300 };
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

/** Brightest pixel in a patch — the lettering, whichever glyph lands where. */
const brightest = (page: Page, patch: typeof TEXT): Promise<number> =>
  page.evaluate(({ fx, fy, w, h }) => {
    const canvas = document.querySelector('[data-pdf-page="1"] canvas') as HTMLCanvasElement;
    const ctx = canvas.getContext("2d")!;
    const x = Math.round(canvas.width * fx);
    const y = Math.round(canvas.height * fy);
    const data = ctx.getImageData(
      x,
      y,
      Math.max(1, Math.round(canvas.width * w)),
      Math.max(1, Math.round(canvas.height * h)),
    ).data;
    let max = 0;
    for (let i = 0; i < data.length; i += 4) {
      const lum = (data[i]! + data[i + 1]! + data[i + 2]!) / 3;
      if (lum > max) max = lum;
    }
    return max;
  }, patch);

const brightness = ([r, g, b]: Rgb) => (r + g + b) / 3;
const distance = (a: Rgb, b: Rgb) => Math.max(...a.map((v, i) => Math.abs(v - b[i]!))) as number;

test("ink painted over a photograph follows the night axis without re-inking the photo", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "导入书籍" }).first().click(),
  ]);
  await chooser.setFiles("public/demo/night-overlay.pdf");

  const card = page.getByRole("button", { name: /Night Overlay|night-overlay/i }).first();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.click();
  await expect(page.locator('[data-pdf-page="1"]')).toHaveAttribute(
    "data-pdf-raster",
    /^(cached|rendered)$/,
    { timeout: 15_000 },
  );

  const photoDay = await readPixel(page, PHOTO.fx, PHOTO.fy);
  const boxDay = await readPixel(page, BOX.fx, BOX.fy);
  const paperDay = await readPixel(page, PAPER.fx, PAPER.fy);
  expect(brightness(photoDay)).toBeGreaterThan(60);
  expect(brightness(photoDay)).toBeLessThan(230);
  expect(brightness(boxDay)).toBeGreaterThan(200);
  expect(brightness(paperDay)).toBeGreaterThan(200);

  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.getByRole("button", { name: "夜间反色", exact: true }).click();
  await page.keyboard.press("Escape");

  await expect
    .poll(async () => brightness(await readPixel(page, PAPER.fx, PAPER.fy)) < 60, {
      timeout: 15_000,
    })
    .toBe(true);

  const photoNight = await readPixel(page, PHOTO.fx, PHOTO.fy);
  const boxNight = await readPixel(page, BOX.fx, BOX.fy);
  expect(brightness(boxNight)).toBeLessThan(60);
  expect(distance(photoNight, photoDay)).toBeLessThan(8);
  // The lettering that was black on that white box must now be readable.
  expect(await brightest(page, TEXT)).toBeGreaterThan(brightness(boxNight) + 60);
});
