import { expect, test } from "@playwright/test";

/**
 * Batch-manage mode.
 *
 * Four things are worth pinning down here:
 *
 * 1. The action bar sits centred on the shelf, not 150px off to the right of
 *    centre. A previous `motion.div` used `x: "-50%"` inside its own animate
 *    values; motion's transform overrode the inline `-50%` as soon as the
 *    spring settled, which left the bar visually off-centre. That fix used
 *    Tailwind v4's `-translate-x-1/2` (the `translate` property, not
 *    `transform`), which motion does not touch — but it centred the bar on
 *    the *window*, and the shelf is not the window: the sidebar pushes the
 *    reading pane ~130px right of centre, so the bar still read as off-centre
 *    to anyone looking at the shelf. It is now placed against the pane's
 *    measured centre.
 *
 *    Note what this test used to measure: the bar was reached through
 *    `getByRole("button", { name: "退出批量管理" })`, which was the *scrim* —
 *    a `fixed inset-0` button whose centre is the window's by construction.
 *    The assertion held regardless of where the bar sat.
 *
 * 2. A card click selects, and does not open the book. This is the whole
 *    mode, and it was broken: the scrim covered the shelf, so every click on
 *    a book landed on the dismiss layer and exited the mode instead. Both
 *    engines showed the same topmost element at a card's centre — the scrim,
 *    not the card. Playwright's own actionability check is the assertion:
 *    `click()` fails outright if the target does not receive the pointer.
 *
 * 3. Escape leaves the mode and drops the selection. With the scrim gone the
 *    keyboard needed its own way out; the bar's 完成 is the pointer one.
 *
 * 4. Clicking empty space also leaves the mode — but "empty" is defined
 *    negatively, by what was *not* pressed, because a press on the shelf is
 *    the mode's whole purpose. See the test at the bottom of this file.
 */
test("batch-manage bar is centred on the shelf", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();

  await page.getByRole("button", { name: "选择", exact: true }).click();

  // The bar, not the scrim — see the note above.
  const bar = page.locator("[data-batch-bar]");
  await expect(bar).toBeVisible();

  // The pane the bar is centred in is the shelf scroller's own parent — the
  // exact element the placement effect measures (`scrollerRef`'s
  // `parentElement`), so the assertion and the implementation cannot drift
  // apart. It is not the window: that is the bug this replaced.
  const pane = (await page.locator("[data-shelf-scroller]").locator("xpath=..").boundingBox())!;
  const box = (await bar.boundingBox())!;
  const paneCentre = pane.x + pane.width / 2;
  const barCentre = box.x + box.width / 2;
  // ±2px slack — the spring lands within a couple of pixels at this size.
  expect(Math.abs(barCentre - paneCentre)).toBeLessThan(2);
  // And the pane's centre is not the window's, which is what the bar used to
  // be placed against — with the sidebar open they are ~130px apart. Without
  // this the assertion above would still pass if both had drifted together.
  expect(Math.abs(barCentre - 1280 / 2)).toBeGreaterThan(20);
});

test("cards select instead of opening, and Escape leaves the mode", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();

  await page.getByRole("button", { name: "选择", exact: true }).click();
  const bar = page.locator("[data-batch-bar]");
  await expect(bar).toContainText("已选 0 本");

  // `click()` rather than a coordinate: Playwright refuses to click an element
  // that does not receive the pointer at its own centre, which is exactly the
  // regression this covers.
  //
  // The two books are picked around the continue-reading card, which shows
  // demo-2 (the most recently read of the fixture) under its own button with
  // that title. demo-1 and demo-3 exist only on the shelf.
  const first = page.getByRole("button", { name: /我们为什么会生病/ }).first();
  await first.click();
  await expect(bar).toContainText("已选 1 本");

  await page
    .getByRole("button", { name: /长日将尽/ })
    .first()
    .click();
  await expect(bar).toContainText("已选 2 本");

  // Clicking a selected card again takes it back out.
  await first.click();
  await expect(bar).toContainText("已选 1 本");

  await page.keyboard.press("Escape");
  await expect(bar).toBeHidden();

  // Re-entering starts from nothing rather than from the last selection.
  await page.getByRole("button", { name: "选择", exact: true }).click();
  await expect(page.locator("[data-batch-bar]")).toContainText("已选 0 本");
});

/**
 * 收藏 and 取消收藏 collapsed into one icon-only toggle. A mixed selection is
 * the easy case to get wrong: the first click must add the missing books,
 * never clear the ones already marked.
 */
test("batch favourite is one icon toggle that adds before it removes", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?demo=1");
  await page.getByRole("button", { name: "选择", exact: true }).click();
  const bar = page.locator("[data-batch-bar]");
  const favorite = bar.locator("[data-batch-favorite]");
  await expect(favorite).toHaveCount(1);
  await expect(favorite).toHaveText("");
  const beforeFavorite = await bar.evaluate((el) => {
    const buttons = Array.from(el.querySelectorAll("button"));
    const index = buttons.findIndex((button) => button.hasAttribute("data-batch-favorite"));
    return buttons[index - 1]?.textContent?.trim() ?? "";
  });
  expect(beforeFavorite).toContain("生成导读");

  // demo-0 is already favourited; demo-2 is on the shelf, not under the
  // continue-reading card, so its button belongs to a selectable tile.
  await page
    .getByRole("button", { name: /我们为什么会生病/ })
    .first()
    .click();
  await page
    .getByRole("button", { name: /长日将尽/ })
    .first()
    .click();
  await expect(bar).toContainText("已选 2 本");
  await expect(favorite).toHaveAttribute("aria-label", "全部收藏");
  await expect(favorite).toHaveAttribute("title", "全部收藏（2 本，其中 1 本已收藏）");
  await expect(favorite).toHaveAttribute("aria-pressed", "false");

  // Mixed adds the missing one; it does not remove the favourite.
  await favorite.click();
  await expect(favorite).toHaveAttribute("aria-label", "取消收藏");
  await expect(favorite).toHaveAttribute("aria-pressed", "true");

  // Only an all-favourited selection offers the removing click.
  await favorite.click();
  await expect(favorite).toHaveAttribute("aria-label", "全部收藏");
  await expect(favorite).toHaveAttribute("aria-pressed", "false");
});

/**
 * Clicking empty space also leaves the mode — but "empty" is defined
 * negatively, by what was *not* pressed, because a press on the shelf is the
 * mode's whole purpose. A card, a bar button, a dialog scrim all keep the
 * mode; bare header text does not.
 */
test("clicking empty space leaves the mode; pressing controls does not", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  const bar = page.locator("[data-batch-bar]");
  await page.getByRole("button", { name: "选择", exact: true }).click();
  await expect(bar).toContainText("已选 0 本");

  // A card press is a selection, not an exit — the reason this is a window
  // listener rather than a scrim.
  const first = page.getByRole("button", { name: /我们为什么会生病/ }).first();
  await first.click();
  await expect(bar).toContainText("已选 1 本");

  // A bar button keeps the mode (and here grows the selection).
  await bar.getByRole("button", { name: "全选" }).click();
  await expect(bar).toContainText(/已选 \d+ 本/);

  // A dialog's scrim dismisses the dialog, not the mode behind it.
  await bar.getByRole("button", { name: "打标签" }).click();
  const overlay = page.locator("[data-dialog-overlay]");
  await expect(overlay).toBeVisible();
  // Off to the left edge: the dialog content owns the middle of the screen.
  await overlay.click({ position: { x: 10, y: 300 } });
  await expect(overlay).toHaveCount(0);
  await expect(bar).toContainText(/已选 \d+ 本/);

  // Bare header text is empty space: mode and selection both go.
  await page.getByText("所有导入的书籍").first().click();
  await expect(bar).toBeHidden();

  // Re-entering starts from nothing.
  await page.getByRole("button", { name: "选择", exact: true }).click();
  await expect(bar).toContainText("已选 0 本");
});

/**
 * Shelf layout switch.
 *
 * The shelf has two layouts: `grid` (cover-on-top tiles, two-to-six columns
 * by breakpoint) and `list` (single-column rows with a 64×88 cover).
 * Switching between them is a user-visible change, so a regression in
 * the segmented control or in `BookCard`'s `variant` prop breaks this.
 */
test("shelf layout switches between grid and list", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();

  // Grid is the default: the first card uses an aspect-ratio cover, not a
  // fixed 64×88 list cover. The difference between the two is the whole
  // point of the switch, so a strict > 100 vs < 80 pair is enough — the
  // absolute width depends on the breakpoint (measured: 138 on a 6-column
  // 1280-wide shelf).
  const gridCover = page.locator("[data-book-cover]").first();
  const gridWidth = (await gridCover.boundingBox())!.width;
  expect(gridWidth).toBeGreaterThan(100);

  await page.getByRole("button", { name: "列表视图" }).click();
  const listCover = page.locator("[data-book-cover]").first();
  const listWidth = (await listCover.boundingBox())!.width;
  // The list cover is `w-16` (64px) — a narrower cover than the grid's.
  expect(listWidth).toBeLessThan(80);

  // Back to grid: the cover widens again.
  await page.getByRole("button", { name: "网格视图" }).click();
  const restoredWidth = (await page.locator("[data-book-cover]").first().boundingBox())!.width;
  expect(restoredWidth).toBeGreaterThan(100);
});

/**
 * The scope chip made the full bar wider than the pane with the sidebar open.
 * Fold first, then measure: this test would have failed on the old one-line bar
 * at 1080 with a filter applied, and it also pins the way back to full when the
 * pane grows again. The box is measured against the pane, not the window — the
 * window-centred bar was the previous bug.
 */
test("batch bar folds secondary actions before it outgrows the pane", async ({ page }) => {
  await page.setViewportSize({ width: 1080, height: 800 });
  await page.goto("/?demo=1");
  await page.getByRole("button", { name: "筛选" }).click();
  const panel = page.getByRole("menu", { name: "筛选书库" });
  await panel.getByRole("menuitemcheckbox", { name: /TXT/ }).click();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "选择", exact: true }).click();
  const bar = page.locator("[data-batch-bar]");
  await expect(bar).toHaveAttribute("data-density", "compact");
  await expect(bar).toContainText(/范围：格式/);

  const pane = (await page.locator("[data-shelf-scroller]").locator("xpath=..").boundingBox())!;
  const box = (await bar.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(pane.x - 1);
  expect(box.x + box.width).toBeLessThanOrEqual(pane.x + pane.width + 1);

  // The high-priority actions never leave the bar; the secondary ones are one
  // menu away rather than clipped outside the pane.
  await expect(bar.getByRole("button", { name: "全选" })).toBeVisible();
  await expect(bar.getByRole("button", { name: "删除" })).toBeVisible();
  await expect(bar.getByRole("button", { name: "完成" })).toBeVisible();
  await expect(bar.getByRole("button", { name: "打标签" })).toHaveCount(0);

  await bar.getByRole("button", { name: "更多", exact: true }).click();
  const menu = page.getByRole("menu", { name: "更多批量操作" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "打标签" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "补全信息" })).toBeVisible();
  // Escape would leave manage mode as well as close the menu (the global key
  // handler owns Escape). Toggle the trigger so the mode stays up for the
  // resize below.
  await bar.getByRole("button", { name: "更多", exact: true }).click();
  await expect(menu).toBeHidden();

  // A wider pane restores the full row. The filter stays on, so the chip is
  // still there — only the available width changed.
  await page.setViewportSize({ width: 1440, height: 800 });
  await expect(bar).toHaveAttribute("data-density", "full");
  await expect(bar.getByRole("button", { name: "打标签" })).toBeVisible();
  await expect(bar.getByRole("button", { name: "更多", exact: true })).toHaveCount(0);
});

test("list hover actions clear the format/size line", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?demo=1");
  await page.getByRole("button", { name: "列表视图" }).click();

  const card = page.locator("[data-book-cover]").first().locator("xpath=../..");
  const format = card.getByText(/· \d+\.\d+ (KB|MB)/);
  const actions = card.locator("[data-book-actions]");

  // The row's last meta line used to end at the right edge under an absolutely
  // positioned toolbar. Measure the boxes with the actions in place — they are
  // transparent until hover but still hold their flex cell — and require no
  // intersection and no spill past the row.
  const a = (await format.boundingBox())!;
  const b = (await actions.boundingBox())!;
  const row = (await card.boundingBox())!;
  expect(a.x + a.width).toBeLessThanOrEqual(b.x + 1);
  expect(b.x + b.width).toBeLessThanOrEqual(row.x + row.width + 1);
});
