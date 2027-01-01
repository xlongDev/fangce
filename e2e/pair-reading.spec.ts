import { expect, test, type Page } from "@playwright/test";

import { useScrollLayout } from "./layout";

/**
 * 对照阅读: two books, one window.
 *
 * The whole wiring only exists across a route change and a store round trip —
 * which book opens beside which, that the pair survives a trip to the shelf,
 * and that closing it leaves one reader — so this lives here rather than in
 * the unit suite. `?demo=1` supplies the fixture books (see
 * `e2e/notes-page.spec.ts` for why it rides in on the boot navigation), and
 * `&epub=1` adds the one multi-chapter book on that shelf, which is what the
 * keyboard test needs.
 *
 * The demo shelf ignores the search box (the fixture answers every query the
 * same way), so books are pinned by title rather than by filtering.
 */

const VIEWPORT = { width: 1280, height: 800 };

/**
 * Turns one book by a chapter. The top bar only names the two books; the
 * chapter steppers live in the bottom bar and belong to the active book, so
 * the book to turn is made active first (which is also what arms 联动).
 */
async function stepBook(page: Page, index: number, name: "上一章" | "下一章") {
  await page.locator("[data-pair-block]").nth(index).locator('button[title^="切换到"]').click();
  await page.locator("[data-pair-bottom]").getByRole("button", { name, exact: true }).click();
}

/** The fixture EPUB: the demo shelf's only multi-chapter book. */
const EPUB_COVER = 'button:has([data-book-cover]):has-text("页码样书")';

test("对照阅读 puts a second book beside the first, and the pair is remembered", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => {
    // webkit reports the split view's paired ResizeObservers as an uncaught
    // "loop completed with undelivered notifications" error — the browser's
    // own depth guard, not the app's: nothing is lost, and the assertion
    // below stays meaningful for everything else.
    if (/ResizeObserver loop/.test(error.message)) return;
    pageErrors.push(error.message);
  });

  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1&epub=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.locator(EPUB_COVER).click();

  // The reader is open, and its header carries the way in.
  await expect(page.locator("[data-reader-title]")).toHaveText("页码样书");
  await page.getByRole("button", { name: "对照阅读", exact: true }).click();

  // The picker names the book it would open beside this one, and never this
  // one itself.
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: /页码样书/ })).toHaveCount(0);
  await dialog.getByRole("button", { name: /金色梦乡/ }).click();

  // Two panes, both reading, under one bar above and one bar below. The top
  // bar names both books at once — one block each, no switching — and the
  // controls live in the bar at the bottom.
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);
  await expect(page.locator("[data-pair-pane] [data-reading-viewport]")).toHaveCount(2);
  const blocks = page.locator("[data-pair-block]");
  await expect(blocks).toHaveCount(2);
  await expect(blocks.nth(0).locator("[data-reader-title]")).toHaveText("页码样书");
  await expect(blocks.nth(1).locator("[data-reader-title]")).toHaveText("金色梦乡");
  await expect(page.getByRole("button", { name: "更换对照书" })).toBeVisible();

  // The shared bottom bar holds the footer on one row: the full set measures
  // ~1109px and `flex-wrap` turns it into a three-line pile otherwise. The row
  // is probed by vertical centre — the progress readout is text-height while
  // the controls are 32px, so a raw `offsetTop` differs by design on one line.
  const footerRows = await page.locator("[data-pair-bottom] footer > *").evaluateAll((nodes) => {
    const centres = nodes.map((node) => {
      const rect = node.getBoundingClientRect();
      return rect.top + rect.height / 2;
    });
    return Math.max(...centres) - Math.min(...centres);
  });
  expect(footerRows, "the pair's footer must be a single row").toBeLessThan(4);

  // The pair is a relationship between books, not a mode one of them is in:
  // back to the shelf, open the same book, and the companion is there again.
  await page.getByRole("button", { name: "返回书库" }).click();
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.locator(EPUB_COVER).click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);

  // Closing the pair leaves one reader, and the header offers the way back in.
  // The exit handle rides the seam and only appears while the pointer is near
  // it, so the hover is part of using it — not a test convenience.
  await page.locator("[data-pair-divider]").hover();
  await page.getByRole("button", { name: "退出对照" }).click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "对照阅读", exact: true })).toBeVisible();

  expect(pageErrors, "page errors must stay empty").toEqual([]);
});

/**
 * The keyboard belongs to the pane the reader is working in.
 *
 * Two mounted readers would otherwise both turn a page per keypress. The
 * failure this pins is the gate, not the paging: with the companion active,
 * a page key must move the companion and leave the primary where it was.
 */
test("对照阅读 hands the keyboard to the pane that was clicked", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1&epub=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.locator(EPUB_COVER).click();
  await expect(page.locator("[data-reader-title]")).toHaveText("页码样书");

  await page.getByRole("button", { name: "对照阅读", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /金色梦乡/ })
    .click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);

  const primary = page.locator("[data-pair-pane]").first();
  const companion = page.locator("[data-pair-pane]").nth(1);
  // The book just opened is the active pane.
  await expect(primary).toHaveAttribute("data-pair-active", "true");

  // Both books are named at once — one block each in the bar above them, in
  // the order of the panes below. Each block's readout is its own book's, so
  // this test can always tell which reader moved.
  const blocks = page.locator("[data-pair-block]");
  const primaryBlock = blocks.nth(0);
  const companionBlock = blocks.nth(1);
  const primaryChapter = primaryBlock.locator("[data-reader-chapter]");
  const companionChapter = companionBlock.locator("[data-reader-chapter]");
  await expect(primaryChapter).toContainText("第 1 /");

  // A page key turns the active pane. The press is retried inside the poll
  // because foliate's own opening position lands asynchronously — a press that
  // beats it is undone by it, and that looks exactly like a dead key. The gate
  // under test is *which pane moves*, and a press loop cannot fake that.
  await expect
    .poll(
      async () => {
        await page.keyboard.press("ArrowRight");
        const text = await primaryChapter.textContent();
        return /第 (\d+) \//.exec(text ?? "")?.[1] ?? "1";
      },
      { timeout: 10_000, intervals: [400] },
    )
    .toMatch(/^[2-4]$/);

  // The poll's last press can still be landing — foliate loads a section
  // asynchronously, and the readout moves when that load lands, so a sample
  // taken mid-flight would blame the gate for the catch-up. Sample once the
  // readout holds still across two reads.
  let before = await primaryChapter.textContent();
  await expect
    .poll(
      async () => {
        await page.waitForTimeout(300);
        const now = await primaryChapter.textContent();
        const settled = now === before;
        before = now;
        return settled;
      },
      { timeout: 5000, intervals: [300] },
    )
    .toBe(true);

  // The top bar names both books but carries no page steppers: turning is on
  // the paper (hover arrows, keys) and in the bottom bar, which belongs to the
  // active book.
  await expect(companionBlock.getByRole("button", { name: "下一章" })).toHaveCount(0);
  await expect(primaryBlock.getByRole("button", { name: "下一章" })).toHaveCount(0);

  // Hand the window to the companion by clicking the block that names it.
  await companionBlock.locator('button[title^="切换到"]').click();
  await expect(companion).toHaveAttribute("data-pair-active", "true");

  // Now the keyboard turns the companion and the primary's readout is frozen.
  const frozen = await primaryChapter.textContent();
  const companionNow = await companionChapter.textContent();
  await expect
    .poll(
      async () => {
        await page.keyboard.press("ArrowRight");
        return companionChapter.textContent();
      },
      { timeout: 10_000, intervals: [400] },
    )
    .not.toBe(companionNow);
  expect(await primaryChapter.textContent()).toBe(frozen);

  // And clicking a pane's paper hands it back — the pointer path, which the
  // block must not be the only way to take. The book's text lives in a
  // foliate iframe, so this is the one click path the pane cannot hear itself
  // (see `PairPane`); it has to arrive through the section document.
  await primary.locator("[data-reading-viewport]").click({ position: { x: 12, y: 12 } });
  await expect(primary).toHaveAttribute("data-pair-active", "true");
  const frozenIndex = /第 (\d+) \//.exec(frozen ?? "")?.[1];
  await expect(primaryChapter).toContainText(`第 ${frozenIndex} /`);
});

/**
 * A pair's chrome acts on the book that owns it.
 *
 * Three things used to disagree here. The drawer found its host by "first
 * reading viewport in the document", which is always the left book's, so a
 * panel opened from the right book appeared over the left one. The 简繁 menu
 * opened downward from a button that now sits in the bottom bar, so its
 * options fell off the window. And the only way out of a pair was an ✕ on the
 * seam that stays invisible until the pointer finds the middle of a 1px line.
 */
test("对照阅读 keeps a panel in the book that opened it, and the picker closes the pair", async ({
  page,
}) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1&epub=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.locator(EPUB_COVER).click();
  await expect(page.locator("[data-reader-title]")).toHaveText("页码样书");
  await page.getByRole("button", { name: "对照阅读", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /金色梦乡/ })
    .click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);

  const companion = page.locator("[data-pair-pane]").nth(1);
  await companion.locator("[data-reading-viewport]").click({ position: { x: 24, y: 24 } });
  await expect(companion).toHaveAttribute("data-pair-active", "true");

  // 简繁转换 lives in the bottom bar in a pair: its menu has to open upward,
  // or every option is below the window's edge.
  await page.getByRole("button", { name: "简繁转换" }).click();
  const menu = page.getByRole("menu", { name: "简繁转换" });
  await expect(menu).toBeVisible();
  const menuBox = await menu.boundingBox();
  const zhButtonBox = await page.getByRole("button", { name: "简繁转换" }).boundingBox();
  expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(zhButtonBox!.y + 1);
  await page.keyboard.press("Escape");

  // Every panel opens in the selected book's half, not in the left one. The
  // drawer is portaled into a reading viewport, so its box tells which.
  const paneBox = await companion.boundingBox();
  for (const name of ["目录与书签", "搜索", "标注", "知识图谱", "AI 导读", "阅读设置"]) {
    await page.getByRole("button", { name, exact: true }).click();
    const drawer = page.locator("[data-reading-viewport] aside").first();
    await expect(drawer).toBeVisible();
    const drawerBox = await drawer.boundingBox();
    expect(drawerBox!.x, `${name} must open in the selected book`).toBeGreaterThanOrEqual(
      paneBox!.x - 1,
    );
    expect(drawerBox!.x + drawerBox!.width).toBeLessThanOrEqual(paneBox!.x + paneBox!.width + 1);
    // Toggle it shut from the same button: deterministic, unlike Escape, which
    // a panel with a focused input may swallow.
    await page.getByRole("button", { name, exact: true }).click();
    await expect(page.locator("[data-reading-viewport] aside")).toHaveCount(0);
  }

  // A panel belongs to the book being read: handing the window to the other
  // book closes it. Left open, the drawer kept dimming a page nobody was
  // working on, and the bar's buttons — which now drive the other book —
  // could not close it; that leftover is what read as "the panel opened in
  // the wrong book".
  await page.getByRole("button", { name: "目录与书签", exact: true }).click();
  await expect(page.locator("[data-reading-viewport] aside")).toHaveCount(1);
  await page
    .locator("[data-pair-pane]")
    .nth(0)
    .locator("[data-reading-viewport]")
    .click({ position: { x: 24, y: 24 } });
  await expect(page.locator("[data-pair-pane]").nth(0)).toHaveAttribute("data-pair-active", "true");
  await expect(page.locator("[data-reading-viewport] aside")).toHaveCount(0);

  // And the picker carries the way out, for anyone who never finds the seam.
  await page.getByRole("button", { name: "更换对照书" }).click();
  await page.getByRole("button", { name: "退出对照阅读" }).click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "对照阅读", exact: true })).toBeVisible();
});

/**
 * 联动翻页: the pair moves together only when asked, keeping the section gap
 * it had when the link was switched on.
 *
 * Off by default — turning the left book leaves the right one where it was.
 * Switching it on records where each book is (readest's Enter Parallel Sync)
 * without moving either; every turn after that carries the other along at the
 * same chapter distance. Switching it off, moving one book and switching it on
 * again takes a new gap.
 */
test("联动翻页 keeps the chapter gap recorded when switched on", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  // Two demo prose books share the same four-chapter table, so a chapter step
  // in one maps to the same chapter in the other without rounding surprises.
  await page.locator('button:has([data-book-cover]):has-text("金色梦乡")').click();
  await expect(page.locator("[data-reader-title]")).toHaveText("金色梦乡");
  await page.getByRole("button", { name: "对照阅读", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /长日将尽/ })
    .click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);

  const primaryBlock = page.locator("[data-pair-block]").nth(0);
  const companionBlock = page.locator("[data-pair-block]").nth(1);
  const primaryChapter = primaryBlock.locator("[data-reader-chapter]");
  const companionChapter = companionBlock.locator("[data-reader-chapter]");
  const chapterOf = async (loc: typeof primaryChapter) => {
    const text = await loc.textContent();
    return Number(/第 (\d+) \//.exec(text ?? "")?.[1] ?? "0");
  };
  // Demo books remember their own progress; bring the primary back to chapter 1
  // so the steps below start from a known place.
  await expect(primaryChapter).toContainText("章");
  await expect(companionChapter).toContainText("章");
  for (let i = 0; i < 3; i += 1) {
    const before = await chapterOf(primaryChapter);
    if (before <= 1) break;
    await stepBook(page, 0, "上一章");
    await expect.poll(() => chapterOf(primaryChapter)).toBe(before - 1);
  }
  await expect(primaryChapter).toContainText("第 1 / 4 章");
  const startCompanion = await chapterOf(companionChapter);

  const toggle = page.getByRole("button", { name: "联动翻页" });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");

  // Off: turning the primary book leaves the companion where it was.
  await stepBook(page, 0, "下一章");
  await expect(primaryChapter).toContainText("第 2 / 4 章");
  expect(await chapterOf(companionChapter)).toBe(startCompanion);

  // On: nothing jumps — the gap between the two books is recorded as-is.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await page.waitForTimeout(200);
  expect(await chapterOf(companionChapter)).toBe(startCompanion);

  // The next turn carries the companion along at that same gap (primary 2 → 3).
  const afterFirstTurn = Math.min(4, startCompanion + 1);
  await stepBook(page, 0, "下一章");
  await expect(primaryChapter).toContainText("第 3 / 4 章");
  await expect.poll(() => chapterOf(companionChapter)).toBe(afterFirstTurn);

  // Exit, move the companion on its own, re-enter: the new gap is what syncs.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  if (afterFirstTurn < 4) {
    await stepBook(page, 1, "下一章");
    await expect.poll(() => chapterOf(companionChapter)).toBe(afterFirstTurn + 1);
  }
  const newCompanion = await chapterOf(companionChapter);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await stepBook(page, 0, "下一章");
  await expect(primaryChapter).toContainText("第 4 / 4 章");
  await expect.poll(() => chapterOf(companionChapter)).toBe(Math.min(4, newCompanion + 1));
});

/**
 * Two foliate books sync by spine section + section fraction, not by
 * whole-book progress: the paginator's own relocate reason tells a reader's
 * move from a programmatic `navigation` (so the seek cannot bounce back), and
 * the top-bar stepper counts as the reader's move through the user-jump mark.
 */
test("联动翻页 syncs two foliate books by section", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1&epub=1&kindle=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.locator(EPUB_COVER).click();
  await expect(page.locator("[data-reader-title]")).toHaveText("页码样书");
  await page.getByRole("button", { name: "对照阅读", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /Kindle 样书/ })
    .click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);

  const primaryBlock = page.locator("[data-pair-block]").nth(0);
  const companionBlock = page.locator("[data-pair-block]").nth(1);
  const primaryChapter = primaryBlock.locator("[data-reader-chapter]");
  const companionChapter = companionBlock.locator("[data-reader-chapter]");
  // The MOBI6 fixture has no TOC, so its block counts the importer's four
  // chapters off the foliate fraction instead of its own spine.
  await expect(primaryChapter).toContainText("第 1 / 4 章");
  await expect(companionChapter).toContainText("第 1 / 4 章");

  const companionBefore = await companionChapter.textContent();
  await page.getByRole("button", { name: "联动翻页" }).click();
  await stepBook(page, 0, "下一章");
  await expect(primaryChapter).toContainText("第 2 / 4 章");
  // The companion jumped to its own second spine section; its block reads the
  // importer's chapter off that fraction, so assert the readout moved rather
  // than naming a chapter the MOBI6 TOC does not carry.
  await expect.poll(async () => await companionChapter.textContent()).not.toBe(companionBefore);
});

/**
 * The divider resizes the two books (20–80%), the top bar follows the same
 * split so each book block stays over its pane, and 联动 still works after a
 * drag. Keyboard users reach the same slider with Tab and the arrow keys.
 */
test("拖动分隔条调整比例，顶栏跟随，联动仍可用", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.locator('button:has([data-book-cover]):has-text("金色梦乡")').click();
  await expect(page.locator("[data-reader-title]")).toHaveText("金色梦乡");
  await page.getByRole("button", { name: "对照阅读", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /长日将尽/ })
    .click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);

  const slider = page.getByRole("slider", { name: "调整对照比例" });
  await expect(slider).toHaveAttribute("aria-orientation", "horizontal");
  await expect(slider).toHaveAttribute("aria-valuenow", "50");

  const panes = page.locator("[data-pair-pane]");
  const blocks = page.locator("[data-pair-block]");
  const ratio = async () => {
    const a = (await panes.nth(0).boundingBox())!;
    const b = (await panes.nth(1).boundingBox())!;
    return a.width / (a.width + b.width);
  };
  const aligned = async () => {
    const block = (await blocks.nth(0).boundingBox())!;
    const pane = (await panes.nth(0).boundingBox())!;
    const block2 = (await blocks.nth(1).boundingBox())!;
    const pane2 = (await panes.nth(1).boundingBox())!;
    return (
      Math.abs(block.x + block.width - (pane.x + pane.width)) < 2 &&
      Math.abs(block2.x - pane2.x) < 2
    );
  };

  // Drag far past the minimum: clamps at 20%, and the top bar tracks the seam.
  // The picker's scrim lingers through its exit animation and would swallow
  // the pointer-down; wait it out before grabbing the divider.
  await expect(page.locator("[data-dialog-overlay]")).toHaveCount(0);
  const box = (await slider.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(8, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(slider).toHaveAttribute("aria-valuenow", "20");
  expect(await ratio()).toBeLessThan(0.24);
  expect(await aligned()).toBe(true);

  // Keyboard: 5% a step, clamped at the same bounds.
  await slider.focus();
  await page.keyboard.press("ArrowRight");
  await expect(slider).toHaveAttribute("aria-valuenow", "25");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await expect(slider).toHaveAttribute("aria-valuenow", "20");
  for (let i = 0; i < 14; i += 1) await page.keyboard.press("ArrowRight");
  await expect(slider).toHaveAttribute("aria-valuenow", "80");
  expect(await ratio()).toBeGreaterThan(0.76);
  expect(await aligned()).toBe(true);

  // 联动 still carries the other book after the split moved.
  const companionChapter = blocks.nth(1).locator("[data-reader-chapter]");
  const before = await companionChapter.textContent();
  await page.getByRole("button", { name: "联动翻页" }).click();
  await stepBook(page, 0, "下一章");
  await expect.poll(async () => await companionChapter.textContent()).not.toBe(before);
});

/**
 * A portrait window stacks the panes: the divider turns vertical and the top
 * bar keeps both book blocks. The split keeps working on the vertical axis.
 */
test("竖屏窗口上下堆叠，分隔条转为纵向", async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 1000 });
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.locator('button:has([data-book-cover]):has-text("金色梦乡")').click();
  await expect(page.locator("[data-reader-title]")).toHaveText("金色梦乡");
  await page.getByRole("button", { name: "对照阅读", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /长日将尽/ })
    .click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);

  const slider = page.getByRole("slider", { name: "调整对照比例" });
  await expect(slider).toHaveAttribute("aria-orientation", "vertical");
  const panes = page.locator("[data-pair-pane]");
  const top = (await panes.nth(0).boundingBox())!;
  const bottom = (await panes.nth(1).boundingBox())!;
  expect(top.y + top.height).toBeLessThanOrEqual(bottom.y + 1);
  await expect(page.locator("[data-pair-block]")).toHaveCount(2);

  await slider.focus();
  await page.keyboard.press("ArrowDown");
  await expect(slider).toHaveAttribute("aria-valuenow", "55");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(slider).toHaveAttribute("aria-valuenow", "45");
  const movedTop = (await panes.nth(0).boundingBox())!;
  const movedBottom = (await panes.nth(1).boundingBox())!;
  expect(movedTop.height).toBeLessThan(top.height);
  expect(movedBottom.height).toBeGreaterThan(bottom.height);
});

/**
 * 连续滚动 mode: scrolling one prose book moves the other to the same section
 * fraction. The scroll container is the pane's own `[data-reading-content]`.
 */
test("滚动模式下两本文字书联动", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.locator('button:has([data-book-cover]):has-text("金色梦乡")').click();
  await expect(page.locator("[data-reader-title]")).toHaveText("金色梦乡");
  await page.getByRole("button", { name: "对照阅读", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /长日将尽/ })
    .click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);

  const panes = page.locator("[data-pair-pane]");
  const primaryScroll = panes.nth(0).locator("[data-reading-content]");
  const companionScroll = panes.nth(1).locator("[data-reading-content]");

  // Put both panes in 连续滚动, each through its own settings panel.
  for (const index of [0, 1]) {
    await panes
      .nth(index)
      .locator("[data-reading-viewport]")
      .click({ position: { x: 24, y: 24 } });
    await useScrollLayout(page);
  }
  await expect
    .poll(async () => await primaryScroll.evaluate((el) => el.scrollHeight > el.clientHeight))
    .toBe(true);
  await expect
    .poll(async () => await companionScroll.evaluate((el) => el.scrollHeight > el.clientHeight))
    .toBe(true);

  await panes
    .nth(0)
    .locator("[data-reading-viewport]")
    .click({ position: { x: 24, y: 24 } });
  await page.getByRole("button", { name: "联动翻页" }).click();

  const box = (await panes.nth(0).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 600);

  await expect
    .poll(async () => await companionScroll.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(0);
  // The passive pane followed without taking the active side or the keyboard.
  await expect(panes.nth(0)).toHaveAttribute("data-pair-active", "true");
  await expect(panes.nth(1)).not.toHaveAttribute("data-pair-active", "true");
});

/**
 * Cross-mode: one book in 单页显示 and the other in 连续滚动 still sync by
 * section — a chapter step in the paged book jumps the scrolled one to the
 * matching chapter.
 */
test("一边单页一边滚动也能联动", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.locator('button:has([data-book-cover]):has-text("金色梦乡")').click();
  await expect(page.locator("[data-reader-title]")).toHaveText("金色梦乡");
  await page.getByRole("button", { name: "对照阅读", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /长日将尽/ })
    .click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);
  await expect(page.locator("[data-dialog-overlay]")).toHaveCount(0);

  const panes = page.locator("[data-pair-pane]");
  const blocks = page.locator("[data-pair-block]");
  const companionChapter = blocks.nth(1).locator("[data-reader-chapter]");

  // Companion into 连续滚动; primary stays on its default 单页显示.
  await panes
    .nth(1)
    .locator("[data-reading-viewport]")
    .click({ position: { x: 24, y: 24 } });
  await useScrollLayout(page);
  await expect
    .poll(async () =>
      panes
        .nth(1)
        .locator("[data-reading-content]")
        .evaluate((el) => el.scrollHeight > el.clientHeight),
    )
    .toBe(true);

  await blocks.nth(0).locator('button[title^="切换到"]').click();
  await page.getByRole("button", { name: "联动翻页" }).click();
  const before = await companionChapter.textContent();
  await stepBook(page, 0, "下一章");
  await expect.poll(async () => await companionChapter.textContent()).not.toBe(before);
});

/**
 * Mixed formats (EPUB beside prose) fall back to whole-book progress: the
 * toggle says so in a toast, and a chapter step still moves the other book.
 */
test("跨格式联动按全书进度同步并提示", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1&epub=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.locator(EPUB_COVER).click();
  await expect(page.locator("[data-reader-title]")).toHaveText("页码样书");
  await page.getByRole("button", { name: "对照阅读", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /金色梦乡/ })
    .click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);
  await expect(page.locator("[data-dialog-overlay]")).toHaveCount(0);

  const blocks = page.locator("[data-pair-block]");
  const primaryChapter = blocks.nth(0).locator("[data-reader-chapter]");
  const companionChapter = blocks.nth(1).locator("[data-reader-chapter]");
  const chapterOf = async (loc: typeof primaryChapter) => {
    const text = await loc.textContent();
    return Number(/第 (\d+) \//.exec(text ?? "")?.[1] ?? "0");
  };
  for (let i = 0; i < 3; i += 1) {
    const before = await chapterOf(companionChapter);
    if (before <= 1) break;
    await stepBook(page, 1, "上一章");
    await expect.poll(() => chapterOf(companionChapter)).toBe(before - 1);
  }
  await expect(companionChapter).toContainText("第 1 / 4 章");

  const toggle = page.getByRole("button", { name: "联动翻页" });
  await toggle.click();
  await expect(page.getByText("联动已开启：跨格式按全书进度同步，可能不精确")).toBeVisible();
  await expect(toggle).toHaveAttribute("title", /跨格式/);

  await stepBook(page, 0, "下一章");
  await expect(primaryChapter).toContainText("第 2 / 4 章");
  await expect.poll(() => chapterOf(companionChapter)).toBe(2);
  await expect(page.locator("[data-pair-pane]").nth(0)).toHaveAttribute("data-pair-active", "true");
});

/**
 * A foliate book in 连续滚动 reports its own scrolled relocate; the mixed
 * prose companion follows by whole-book progress without stealing focus.
 */
test("滚动模式下 EPUB 带动文字书", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1&epub=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.locator(EPUB_COVER).click();
  await expect(page.locator("[data-reader-title]")).toHaveText("页码样书");
  await page.getByRole("button", { name: "对照阅读", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /金色梦乡/ })
    .click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);

  const panes = page.locator("[data-pair-pane]");
  const blocks = page.locator("[data-pair-block]");
  const companionScroll = panes.nth(1).locator("[data-reading-content]");

  // Primary (EPUB) is active on arrival; put it in 连续滚动.
  await useScrollLayout(page);
  // Companion (prose) gets the same layout through its own panel.
  await panes
    .nth(1)
    .locator("[data-reading-viewport]")
    .click({ position: { x: 24, y: 24 } });
  await useScrollLayout(page);
  await expect
    .poll(async () => await companionScroll.evaluate((el) => el.scrollHeight > el.clientHeight))
    .toBe(true);

  // Hand the window back to the EPUB and switch 联动 on.
  await blocks.nth(0).locator('button[title^="切换到"]').click();
  await page.getByRole("button", { name: "联动翻页" }).click();

  const box = (await panes.nth(0).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 700);
  await expect
    .poll(async () => await companionScroll.evaluate((el) => el.scrollTop), { timeout: 8000 })
    .toBeGreaterThan(0);
  await expect(panes.nth(0)).toHaveAttribute("data-pair-active", "true");
});

/**
 * Hovering the book's text reveals that pane's flip arrows. A foliate section
 * is an iframe and swallows pointer moves, so the reveal is relayed from the
 * section document; without it the arrows only appeared when the pointer
 * crossed the margin around the page, which in a pair is easy to miss.
 */
test("悬浮在书页文字上时显示该侧翻页按钮", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1&epub=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.locator(EPUB_COVER).click();
  await expect(page.locator("[data-reader-title]")).toHaveText("页码样书");
  await page.getByRole("button", { name: "对照阅读", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /金色梦乡/ })
    .click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);
  await expect(page.locator("[data-dialog-overlay]")).toHaveCount(0);

  const panes = page.locator("[data-pair-pane]");
  const nextIn = (index: number) => panes.nth(index).getByRole("button", { name: "下一页" });
  const opacityOf = async (index: number) =>
    nextIn(index).evaluate((el) => getComputedStyle(el).opacity);
  await expect.poll(() => opacityOf(0)).toBe("0");

  const left = (await panes.nth(0).boundingBox())!;
  await page.mouse.move(left.x + left.width / 2 - 60, left.y + left.height / 2 - 40);
  await page.mouse.move(left.x + left.width / 2, left.y + left.height / 2, { steps: 6 });
  await expect.poll(() => opacityOf(0)).toBe("1");
  // Only the pane under the pointer shows its arrows.
  expect(await opacityOf(1)).toBe("0");

  const right = (await panes.nth(1).boundingBox())!;
  await page.mouse.move(right.x + right.width / 2 - 60, right.y + right.height / 2 - 40);
  await page.mouse.move(right.x + right.width / 2, right.y + right.height / 2, { steps: 6 });
  await expect.poll(() => opacityOf(1)).toBe("1");
});

/**
 * 双页显示 is not available while paired: each pane is half a window and
 * lays out one page. The option is shown disabled with a note rather than
 * hidden, the active chip reflects what is on screen, and the book's stored
 * 双页 choice comes back when the pair closes.
 */
test("对照阅读时双页显示置灰，退出后恢复原排版", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.locator('button:has([data-book-cover]):has-text("金色梦乡")').click();
  await expect(page.locator("[data-reader-title]")).toHaveText("金色梦乡");

  // Pick 双页显示 in single reading first, so the pair has a stored spread to
  // fall back from.
  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.waitForTimeout(700);
  await page.getByRole("button", { name: "双页显示", exact: true }).click();
  await page.waitForTimeout(400);
  await expect(page.getByRole("button", { name: "双页显示", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(500);

  await page.getByRole("button", { name: "对照阅读", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /长日将尽/ })
    .click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);
  await expect(page.locator("[data-dialog-overlay]")).toHaveCount(0);

  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.waitForTimeout(700);
  const doubleChip = page.getByRole("button", { name: "双页显示", exact: true });
  await expect(doubleChip).toBeDisabled();
  await expect(doubleChip).toHaveAttribute("title", "对照阅读时每本书按单页显示");
  await expect(
    page.getByText("对照阅读时两本书并排，每本按单页显示；退出对照后恢复原排版。"),
  ).toBeVisible();
  // What is highlighted is what is rendered: the stored 双页 shows as 单页.
  await expect(page.getByRole("button", { name: "单页显示", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(500);

  // Closing the pair restores the stored spread.
  await page.locator("[data-pair-divider]").hover();
  await page.getByRole("button", { name: "退出对照" }).click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(0);
  await page.getByRole("button", { name: "阅读设置" }).first().click();
  await page.waitForTimeout(700);
  await expect(doubleChip).toBeEnabled();
  await expect(doubleChip).toHaveAttribute("aria-pressed", "true");
});

/**
 * 全屏 in a pair: the button lives in the shared bottom bar (the tool cluster
 * single reading keeps in its header) and leaves both books side by side with
 * the shell chrome gone. Pressing it again, or the browser leaving fullscreen
 * on its own, brings the normal window back.
 */
test("对照阅读底栏可进入和退出全屏", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1&epub=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.locator(EPUB_COVER).click();
  await expect(page.locator("[data-reader-title]")).toHaveText("页码样书");
  await page.getByRole("button", { name: "对照阅读", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /金色梦乡/ })
    .click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);
  await expect(page.locator("[data-dialog-overlay]")).toHaveCount(0);

  const isFullscreen = () => page.evaluate(() => document.fullscreenElement !== null);
  const bottom = page.locator("[data-pair-bottom]");
  expect(await isFullscreen()).toBe(false);

  await bottom.getByRole("button", { name: "全屏阅读" }).click();
  await page.waitForTimeout(700);
  expect(await isFullscreen()).toBe(true);
  await expect(bottom.getByRole("button", { name: "退出全屏" })).toBeVisible();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);

  // Left by the browser rather than the button (Esc in a real window): the
  // button has to follow.
  await page.evaluate(() => document.exitFullscreen().catch(() => {}));
  await page.waitForTimeout(700);
  expect(await isFullscreen()).toBe(false);
  await expect(bottom.getByRole("button", { name: "全屏阅读" })).toBeVisible();

  await bottom.getByRole("button", { name: "全屏阅读" }).click();
  await page.waitForTimeout(700);
  expect(await isFullscreen()).toBe(true);
  await bottom.getByRole("button", { name: "退出全屏" }).click();
  await page.waitForTimeout(700);
  expect(await isFullscreen()).toBe(false);
});

/**
 * The active book is marked by the same 1px rule as the inactive one — the
 * accent replaces the bar's bottom hairline over the active block instead of
 * stacking under the pane and reading as a 2px band.
 */
test("激活侧下划线是 1px 细线并跟随激活书名块", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.locator('button:has([data-book-cover]):has-text("金色梦乡")').click();
  await expect(page.locator("[data-reader-title]")).toHaveText("金色梦乡");
  await page.getByRole("button", { name: "对照阅读", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /长日将尽/ })
    .click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);
  await expect(page.locator("[data-dialog-overlay]")).toHaveCount(0);

  const blocks = page.locator("[data-pair-block]");
  const probe = (index: number) =>
    page.evaluate((i) => {
      const block = document.querySelectorAll<HTMLElement>("[data-pair-block]")[i]!;
      const line = document.querySelector<HTMLElement>("[data-pair-active-line]")!;
      const b = block.getBoundingClientRect();
      const l = line.getBoundingClientRect();
      return {
        height: l.height,
        dx: Math.abs(l.left - b.left),
        dw: Math.abs(l.width - b.width),
      };
    }, index);

  const aligned = async (index: number) => {
    const p = await probe(index);
    return p.height === 1 && p.dx < 0.5 && p.dw < 0.5;
  };
  await expect.poll(() => aligned(0)).toBe(true);

  await blocks.nth(1).locator('button[title^="切换到"]').click();
  await expect.poll(() => aligned(1)).toBe(true);
});

/**
 * The reading ruler is a reading aid for the page being read, not a property
 * of the window: a pair shows it in the book the reader is working in, and
 * switching books moves it.
 */
test("对照阅读 keeps the reading ruler with the book that turned it on", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1&epub=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.locator(EPUB_COVER).click();
  await expect(page.locator("[data-reader-title]")).toHaveText("页码样书");
  await page.getByRole("button", { name: "对照阅读", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /金色梦乡/ })
    .click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);

  const panes = page.locator("[data-pair-pane]");
  await page.getByRole("button", { name: "开启阅读标尺" }).click();
  await expect(panes.nth(0).locator("[data-reading-ruler]")).toHaveCount(1);
  await expect(panes.nth(1).locator("[data-reading-ruler]")).toHaveCount(0);

  // The ruler is this book's setting, not the window's: handing the window
  // over does not hand the band over with it.
  await panes
    .nth(1)
    .locator("[data-reading-viewport]")
    .click({ position: { x: 24, y: 24 } });
  await expect(panes.nth(1)).toHaveAttribute("data-pair-active", "true");
  await expect(panes.nth(0).locator("[data-reading-ruler]")).toHaveCount(0);
  await expect(panes.nth(1).locator("[data-reading-ruler]")).toHaveCount(0);

  // Its own switch turns it on there, and the other book stays without one.
  await page.getByRole("button", { name: "开启阅读标尺" }).click();
  await expect(panes.nth(1).locator("[data-reading-ruler]")).toHaveCount(1);
  await expect(panes.nth(0).locator("[data-reading-ruler]")).toHaveCount(0);
});

/**
 * Typography belongs to the book, not to the window.
 *
 * 对照阅读 puts two books side by side; enlarging one of them is a statement
 * about that book, and the neighbour keeps the page it had.
 */
test("对照阅读 keeps typography per book", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1&epub=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.locator(EPUB_COVER).click();
  await expect(page.locator("[data-reader-title]")).toHaveText("页码样书");
  await page.getByRole("button", { name: "对照阅读", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /金色梦乡/ })
    .click();
  await expect(page.locator("[data-pair-pane]")).toHaveCount(2);
  await page.waitForTimeout(800);

  const companion = page.locator("[data-pair-pane]").nth(1);
  const size = () =>
    companion
      .locator("article")
      .first()
      .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));

  const before = await size();
  // The left book owns the window: two steps up must leave the right one alone.
  await page.getByRole("button", { name: "放大字号" }).click();
  await page.getByRole("button", { name: "放大字号" }).click();
  await page.waitForTimeout(300);
  expect(await size()).toBe(before);

  // Its own stepper still works once it has the window.
  await companion.locator("[data-reading-viewport]").click({ position: { x: 24, y: 24 } });
  await expect(companion).toHaveAttribute("data-pair-active", "true");
  await page.getByRole("button", { name: "放大字号" }).click();
  await expect.poll(size, { timeout: 4000 }).toBeGreaterThan(before);
});
