import { expect, test, type Page } from "@playwright/test";

/**
 * Fullscreen double-page PDFs can be narrower-bound than they are tall: the
 * two fixed pages fit the width, leaving vertical letterboxing. The old layout
 * centred only horizontally, so all of that slack landed under the pages —
 * the reader saw a top-flush sheet and a bare strip at the bottom.
 *
 * The fixture is two landscape pages (420×300), which guarantees width is the
 * limiting axis in a fullscreen spread. Assertions relate the two gaps instead
 * of pinning a pixel height: the contract is that the page is centred, not
 * that a given CI screen has a particular amount of spare room.
 */

async function openLandscape(page: Page) {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "导入书籍" }).first().click(),
  ]);
  await chooser.setFiles("public/demo/landscape-spread.pdf");

  const card = page.getByRole("button", { name: /landscape spread geometry fixture/i }).first();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.click();

  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.getByRole("button", { name: "双页", exact: true }).click();
  await page.keyboard.press("Escape");

  for (const n of [1, 2]) {
    await expect(page.locator(`[data-pdf-page="${n}"]`)).toHaveAttribute(
      "data-pdf-raster",
      /^(cached|rendered)$/,
      { timeout: 15_000 },
    );
  }
}

/** Top and bottom clearance of every visible page from the reading viewport. */
function verticalGaps(page: Page): Promise<{ top: number; bottom: number }[]> {
  return page.evaluate(() => {
    const host = document.querySelector("[data-reading-viewport]");
    if (!host) throw new Error("没有阅读视口");
    const box = host.getBoundingClientRect();
    return Array.from(host.querySelectorAll("[data-pdf-page] canvas")).map((canvas) => {
      const rect = canvas.getBoundingClientRect();
      return { top: rect.top - box.top, bottom: box.bottom - rect.bottom };
    });
  });
}

test("a fullscreen spread centres its letterboxing on both axes", async ({ page }) => {
  await openLandscape(page);
  await page.getByRole("button", { name: "全屏阅读" }).first().click();
  await expect(page.getByRole("button", { name: "退出全屏" }).first()).toBeVisible();

  for (const n of [1, 2]) {
    await expect(page.locator(`[data-pdf-page="${n}"]`)).toHaveAttribute(
      "data-pdf-raster",
      /^(cached|rendered)$/,
      { timeout: 15_000 },
    );
  }

  // Wait for the resize-driven relayout rather than guessing when the browser
  // has finished entering fullscreen.
  await expect
    .poll(
      async () =>
        (await verticalGaps(page)).every(
          (gap) => gap.top > 0 && gap.bottom > 0 && Math.abs(gap.top - gap.bottom) < 0.5,
        ),
      { timeout: 15_000 },
    )
    .toBe(true);

  const gaps = await verticalGaps(page);
  expect(gaps).toHaveLength(2);
  for (const gap of gaps) {
    expect(gap.top).toBeGreaterThan(0);
    expect(gap.bottom).toBeGreaterThan(0);
    expect(gap.top).toBeCloseTo(gap.bottom, 0);
  }
});
