import { expect, test } from "@playwright/test";

/**
 * The header used to offer four equally glassy pills, with the main action
 * marked only by coloured text. It now ends with one quiet accent-glass entry:
 * the lit material of the other panes, a thin tint and accent ink — not the
 * strong primary used for dialog confirmations. This pins that difference, the
 * far-right position, the web-only drag hint and the divider.
 */
test("the shelf header ends with one quiet accent-glass entry", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?demo=1");

  const entry = page.getByRole("button", { name: /导入书籍/ });
  const secondary = page.getByRole("button", { name: /导入摘录/ });
  await expect(entry).toBeVisible();

  const material = await entry.evaluate((el) => ({
    background: getComputedStyle(el).backgroundColor,
    sheen: getComputedStyle(el).backgroundImage,
    ink: getComputedStyle(el).color,
    last: el.parentElement?.lastElementChild === el,
  }));
  const neutral = await secondary.evaluate((el) => ({
    background: getComputedStyle(el).backgroundColor,
    ink: getComputedStyle(el).color,
  }));

  expect(material.sheen, "the entry catches light like every other pane").not.toBe("none");
  expect(material.background, "a thin accent tint, not the neutral surface").not.toBe(
    neutral.background,
  );
  expect(material.ink, "accent ink, not the strong primary's composite ink").not.toBe(neutral.ink);
  expect(material.last, "the entry ends the row").toBe(true);

  await expect(entry).toContainText("可拖入文件");
  await expect(page.locator("[data-shelf-header-divider]")).toBeVisible();
});

test("the three slower paths unfold their label on hover", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?demo=1");

  const button = page.getByRole("button", { name: "在线找书" });
  const label = button.locator("[data-fold-label]");
  const iconSlot = button.locator("[data-icon-slot]");
  const foldedWidth = (await button.boundingBox())?.width ?? 0;
  const slotWidth = (await iconSlot.boundingBox())?.width ?? 0;
  expect(await label.evaluate((el) => getComputedStyle(el).opacity)).toBe("0");

  await button.hover();

  // The button grows and its label fades in; read the settled state so a slow
  // first frame cannot be mistaken for a missing animation.
  await expect
    .poll(async () => (await button.boundingBox())?.width ?? 0)
    .toBeGreaterThan(foldedWidth);
  await expect.poll(() => label.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");

  // The icon's slot grows, but the glyph is never scaled: scaling the SVG made
  // every icon look stretched in the real app.
  await expect
    .poll(async () => (await iconSlot.boundingBox())?.width ?? 0)
    .toBeGreaterThan(slotWidth);
  const transform = await iconSlot.evaluate((el) => getComputedStyle(el).transform);
  expect(transform === "none" || /^matrix\(1, 0, 0, 1, 0, 0\)$/.test(transform)).toBe(true);
});
