import { expect, test, type Page } from "@playwright/test";

/**
 * Night mode keeps photographs in their published colours while re-inking
 * the page around them.
 *
 * The demo PDF's page 1 carries a saturated orange raster block, so one
 * pixel tells the two failure modes apart:
 *
 *  - a dark paper with the image also re-inked (P0, before photo protection),
 *    which turns a colour photograph into a negative; and
 *  - an image dropped or displaced by a bad copy, which reads as bare paper.
 *
 * pdf.js records image rectangles on the page; the night pass snapshots the
 * small ones and pastes them back after re-inking. A raster covering the page
 * is treated as a scan and re-inked with it — see pdf-night-ink.spec.ts.
 */

/** Centre of the orange block, and a corner that is always bare paper. Both
 *  as fractions of the page box, so the numbers survive a change of zoom. */
const IMAGE = { fx: 100 / 420, fy: 465 / 595 };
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
const chroma = ([r, g, b]: Rgb) => Math.max(r, g, b) - Math.min(r, g, b);
const distance = (a: Rgb, b: Rgb) => Math.max(...a.map((v, i) => Math.abs(v - b[i]!))) as number;

test("night mode keeps the demo PDF's image in its published colours", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/?demo=1&pdf=1");
  await page.getByRole("button", { name: "PDF 样书" }).first().click();
  await expect(page.locator('[data-pdf-page="1"]')).toHaveAttribute(
    "data-pdf-raster",
    /^(cached|rendered)$/,
    { timeout: 15_000 },
  );

  const before = await readPixel(page, IMAGE.fx, IMAGE.fy);
  const paperBefore = await readPixel(page, PAPER.fx, PAPER.fy);
  // Sanity on the fixture: the block is there and it is saturated.
  expect(chroma(before)).toBeGreaterThan(40);
  expect(brightness(paperBefore)).toBeGreaterThan(200);

  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.getByRole("button", { name: "夜间反色", exact: true }).click();
  await page.keyboard.press("Escape");

  // Polled rather than waited on: the reader keeps the old bitmap on screen
  // until the new one lands, so the paper itself is the only signal that the
  // reader is looking at the night page.
  await expect
    .poll(
      async () =>
        brightness(await readPixel(page, PAPER.fx, PAPER.fy)) < brightness(paperBefore) / 2,
      {
        timeout: 15_000,
      },
    )
    .toBe(true);

  const after = await readPixel(page, IMAGE.fx, IMAGE.fy);
  const paper = await readPixel(page, PAPER.fx, PAPER.fy);
  // The point of the whole exercise: the photograph is byte-for-byte the
  // colour it was published in, not inverted with the paper under it. A
  // misplaced copy would leave bare paper here instead.
  expect(distance(after, before)).toBeLessThan(8);
  expect(chroma(after)).toBeGreaterThan(40);
  expect(brightness(after) - brightness(paper)).toBeGreaterThan(40);

  // And the page around it is still drawn: an aborted render would leave no
  // light pixels at all.
  const ink = await page.evaluate(() => {
    const canvas = document.querySelector('[data-pdf-page="1"] canvas') as HTMLCanvasElement;
    const ctx = canvas.getContext("2d")!;
    const corner = ctx.getImageData(
      Math.round(canvas.width * 0.02),
      Math.round(canvas.height * 0.02),
      1,
      1,
    ).data;
    const floor = (corner[0]! + corner[1]! + corner[2]!) / 3;
    let lit = 0;
    for (let i = 1; i < 20; i++) {
      for (let j = 1; j < 20; j++) {
        const d = ctx.getImageData(
          Math.round((canvas.width * i) / 20),
          Math.round((canvas.height * j) / 20),
          1,
          1,
        ).data;
        if ((d[0]! + d[1]! + d[2]!) / 3 > floor + 60) lit += 1;
      }
    }
    return lit;
  });
  expect(ink).toBeGreaterThan(0);
});
