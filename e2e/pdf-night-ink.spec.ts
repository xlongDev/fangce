import { expect, test, type Page } from "@playwright/test";

/**
 * A scanned page is often one transparent image: the ink is a black SMask
 * over white paper, with no text operators at all. A context wrapper that
 * only rewrites `fillStyle` leaves that ink black on a dark paper, which is
 * exactly the unreadable page a reader reported.
 *
 * `public/demo/smask-ink.pdf` is that page in miniature: a transparent
 * bitmap with one black square in the middle. Night mode has to send the
 * paper to the dark end and the ink to the light end while leaving the
 * transparent corner alone.
 */

const INK = { fx: 0.5, fy: 0.5 };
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

test("a transparent black-ink PDF becomes readable on the night axis", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "导入书籍" }).first().click(),
  ]);
  await chooser.setFiles("public/demo/smask-ink.pdf");

  const card = page.getByRole("button", { name: /SMask Ink|smask-ink/i }).first();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.click();
  await expect(page.locator('[data-pdf-page="1"]')).toHaveAttribute(
    "data-pdf-raster",
    /^(cached|rendered)$/,
    { timeout: 15_000 },
  );

  // Day: published colours. White paper, black ink — the fixture itself is
  // the thing under test, so pin it before flipping the axis.
  const inkDay = await readPixel(page, INK.fx, INK.fy);
  const paperDay = await readPixel(page, PAPER.fx, PAPER.fy);
  expect(brightness(paperDay) - brightness(inkDay)).toBeGreaterThan(100);

  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.getByRole("button", { name: "夜间反色", exact: true }).click();
  await page.keyboard.press("Escape");

  // The re-render keeps the old bitmap up until the new one lands; the pixel
  // is the only witness that the reader is looking at the night page.
  await expect
    .poll(
      async () => brightness(await readPixel(page, INK.fx, INK.fy)) > brightness(inkDay) + 100,
      {
        timeout: 15_000,
      },
    )
    .toBe(true);

  const inkNight = await readPixel(page, INK.fx, INK.fy);
  const paperNight = await readPixel(page, PAPER.fx, PAPER.fy);
  expect(brightness(inkNight) - brightness(paperNight)).toBeGreaterThan(100);
  // The transparent corner must stay paper, not the grey block a compositing
  // inversion would leave behind.
  expect(brightness(paperNight)).toBeLessThan(brightness(inkNight) / 2);
});
