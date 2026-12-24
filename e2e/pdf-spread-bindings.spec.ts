import { expect, test, type Page } from "@playwright/test";

/** Opens the 6-page demo PDF with the given layout. */
async function openDemoPdf(page: Page, layout: "单页显示" | "双页显示") {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/?demo=1&pdf=1");
  await page.getByRole("button", { name: "PDF 样书" }).first().click();
  await expect(page.getByRole("button", { name: "阅读设置" }).first()).toBeVisible({
    timeout: 15_000,
  });
  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.getByRole("button", { name: layout, exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-pdf-page]").first()).toHaveAttribute(
    "data-pdf-raster",
    /^(cached|rendered)$/,
    { timeout: 15_000 },
  );
}

/** Picks a chip inside the PDF 页面 settings group. */
async function pickPdfSetting(page: Page, label: string) {
  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.getByRole("button", { name: label, exact: true }).click();
  await page.keyboard.press("Escape");
}

test("a double-page spread starts with the cover alone, then pairs even left pages", async ({
  page,
}) => {
  await openDemoPdf(page, "双页显示");
  await expect(page.locator("[data-pdf-page]")).toHaveCount(1);
  await expect(page.locator('[data-pdf-page="1"]')).toBeVisible();

  await page.keyboard.press("ArrowRight");
  await expect(page.locator('[data-pdf-page="2"]')).toBeVisible();
  await expect(page.locator('[data-pdf-page="3"]')).toBeVisible();
  await expect(page.locator("[data-pdf-page]")).toHaveCount(2);
  // A spread's two halves meet at a square spine; rounded corners would leave
  // a notch where the reader's background shows through.
  const radii = await page
    .locator("[data-pdf-page] canvas")
    .evaluateAll((canvases) => canvases.map((c) => getComputedStyle(c).borderRadius));
  expect(radii).toEqual(["0px", "0px"]);

  await page.keyboard.press("ArrowRight");
  await expect(page.locator('[data-pdf-page="4"]')).toBeVisible();
  await expect(page.locator('[data-pdf-page="5"]')).toBeVisible();

  await page.keyboard.press("ArrowRight");
  await expect(page.locator('[data-pdf-page="6"]')).toBeVisible();
  await expect(page.locator("[data-pdf-page]")).toHaveCount(1);
});

test("typing a page number jumps to its spread without shifting the spine", async ({ page }) => {
  await openDemoPdf(page, "双页显示");
  await page.locator("[data-reader-chapter]").click();
  await page.getByRole("spinbutton", { name: "跳转页码" }).fill("5");
  await page.getByRole("spinbutton", { name: "跳转页码" }).press("Enter");
  await expect(page.locator('[data-pdf-page="4"]')).toBeVisible();
  await expect(page.locator('[data-pdf-page="5"]')).toBeVisible();
});

test("a quarter rotation swaps every visible page's aspect, including both halves of a spread", async ({
  page,
}) => {
  await openDemoPdf(page, "单页显示");
  // Fit the box first so a quarter turn has room to grow the width.
  await pickPdfSetting(page, "适应页面");
  const boxes = () =>
    page.locator("[data-pdf-page] canvas").evaluateAll((canvases) =>
      canvases.map((canvas) => {
        const rect = canvas.getBoundingClientRect();
        return { w: rect.width, h: rect.height };
      }),
    );
  const before = await boxes();
  expect(before).toHaveLength(1);
  expect(before[0]!.h).toBeGreaterThan(before[0]!.w);
  // A single page keeps its rounded paper corners.
  const singleRadius = await page
    .locator("[data-pdf-page] canvas")
    .evaluate((c) => getComputedStyle(c).borderRadius);
  expect(singleRadius).not.toBe("0px");

  await pickPdfSetting(page, "90°");
  await expect
    .poll(async () => (await boxes())[0]!.w, { timeout: 15_000 })
    .toBeGreaterThan(before[0]!.w * 1.2);
  const afterSingle = await boxes();
  expect(afterSingle[0]!.w).toBeGreaterThan(afterSingle[0]!.h);

  // The right-hand page of a spread has its own PdfPageView: rotation must
  // reach it too, or only the left half turns.
  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.getByRole("button", { name: "双页显示", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("[data-pdf-page]")).toHaveCount(2);
  await expect.poll(async () => (await boxes()).length, { timeout: 15_000 }).toBe(2);
  const spread = await boxes();
  for (const box of spread) {
    expect(box.w).toBeGreaterThan(box.h);
  }
});

test("实际大小 reports the real scale instead of calling a fitted page 100%", async ({ page }) => {
  await openDemoPdf(page, "单页显示");
  const readout = () => page.getByRole("button", { name: "重置缩放" }).innerText();
  const fitted = Number.parseInt(await readout(), 10);
  expect(fitted).not.toBe(100);

  await pickPdfSetting(page, "实际大小");
  await expect
    .poll(async () => Number.parseInt(await readout(), 10), { timeout: 15_000 })
    .toBe(100);
});

test("适应宽度 lets a single page scroll to its bottom instead of clipping it", async ({
  page,
}) => {
  await openDemoPdf(page, "单页显示");
  await pickPdfSetting(page, "适应宽度");
  const host = page.locator("[data-reading-content]");
  // The overflow class is applied before the new bitmap lands, so wait for the
  // re-raster to actually make the page taller than the box.
  await expect
    .poll(
      async () =>
        host.evaluate((el) => ({
          overflowY: getComputedStyle(el).overflowY,
          scrollH: el.scrollHeight,
          clientH: el.clientHeight,
        })),
      { timeout: 15_000 },
    )
    .toMatchObject({ overflowY: "auto" });
  await expect
    .poll(() => host.evaluate((el) => el.scrollHeight > el.clientHeight), { timeout: 15_000 })
    .toBe(true);
  await host.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect.poll(() => host.evaluate((el) => el.scrollTop > 0), { timeout: 10_000 }).toBe(true);
});

test("a fresh PDF defaults to 单页显示 and 适应页面", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/?demo=1&pdf=1");
  await page.getByRole("button", { name: "PDF 样书" }).first().click();
  await expect(page.getByRole("button", { name: "阅读设置" }).first()).toBeVisible({
    timeout: 15_000,
  });
  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await expect(page.getByRole("button", { name: "单页显示", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByRole("button", { name: "适应页面", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

test("chapter nav never stalls on a spread and follows the PDF outline when present", async ({
  page,
}) => {
  // No outline: in a spread, 下一章 must still advance rather than canonicalise
  // back onto the same spread.
  await openDemoPdf(page, "双页显示");
  await page.keyboard.press("ArrowRight"); // [1] -> [2,3]
  await expect(page.locator('[data-pdf-page="3"]')).toBeVisible();
  await page.getByRole("button", { name: "下一章" }).click();
  await expect(page.locator('[data-pdf-page="5"]')).toBeVisible({ timeout: 10_000 });
  await page.getByRole("button", { name: "上一章" }).click();
  await expect(page.locator('[data-pdf-page="3"]')).toBeVisible({ timeout: 10_000 });

  // With an outline at pages 1, 4, 6: 下一章 jumps to 4, then 6; 上一章 back to 4.
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "导入书籍" }).first().click(),
  ]);
  await chooser.setFiles("public/demo/pdf-outline.pdf");
  await page
    .getByRole("button", { name: /pdf-outline/i })
    .first()
    .click();
  await expect(page.locator('[data-pdf-page="1"]')).toHaveAttribute(
    "data-pdf-raster",
    /^(cached|rendered)$/,
    { timeout: 15_000 },
  );
  await page.getByRole("button", { name: "下一章" }).click();
  await expect(page.locator('[data-pdf-page="4"]')).toBeVisible({ timeout: 10_000 });
  await page.getByRole("button", { name: "下一章" }).click();
  await expect(page.locator('[data-pdf-page="6"]')).toBeVisible({ timeout: 10_000 });
  await page.getByRole("button", { name: "上一章" }).click();
  await expect(page.locator('[data-pdf-page="4"]')).toBeVisible({ timeout: 10_000 });
});

test("embedded PDF links navigate and author highlights are drawn", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "导入书籍" }).first().click(),
  ]);
  await chooser.setFiles("public/demo/pdf-links.pdf");
  const card = page.getByRole("button", { name: /pdf-links/i }).first();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.click();
  await expect(page.getByRole("button", { name: "阅读设置" }).first()).toBeVisible();

  const links = page.locator('[data-pdf-page="1"] [data-pdf-annotations] .linkAnnotation');
  await expect(links).toHaveCount(2, { timeout: 15_000 });
  await expect(
    page.locator('[data-pdf-page="1"] [data-pdf-annotations] .highlightAnnotation'),
  ).toHaveCount(1);

  // The first annotation is an internal /Dest link to page 3.
  await links.first().locator("a").click();
  await expect(page.locator('[data-pdf-page="3"]')).toBeVisible({ timeout: 10_000 });
});
