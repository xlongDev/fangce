import { expect, test, type Page } from "@playwright/test";

/**
 * Switching between the sidebar's pages.
 *
 * Two contracts, neither of which the unit suite can see — both only exist for
 * the third of a second a route change takes.
 *
 * 1. The four shelf views (书库 / 最近 / 收藏 / 标签) are one page with four
 *    filters, so a swap between them must not mount the shelf twice. A remount
 *    put two of them on screen for the length of every swap, on the switches a
 *    reader makes most.
 * 2. A swap between pages travels the way the reader moved down the sidebar:
 *    the page they left carries on, the one they asked for comes in from the
 *    other side. Read off the wrapper's own offset, which is why the shell
 *    tags it (`data-page-swap`).
 *
 * `?demo=1&books=500` sizes the sample shelf like the library this is for. With
 * the fixture's default three books neither contract could fail.
 */
const SHELF = "/?demo=1&books=500";

/** Peaks of everything that must not double up while pages are swapped. */
async function watchPeaks(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { peak?: { shelves: number; covers: number } };
    w.peak = { shelves: 0, covers: 0 };
    const sample = () => {
      w.peak!.shelves = Math.max(
        w.peak!.shelves,
        document.querySelectorAll("[data-shelf-scroller]").length,
      );
      w.peak!.covers = Math.max(
        w.peak!.covers,
        document.querySelectorAll("[data-book-cover]").length,
      );
    };
    sample();
    window.setInterval(sample, 16);
  });
}

test("the four shelf views never mount two shelves", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(SHELF);
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await watchPeaks(page);

  for (const label of ["最近", "收藏", "标签", "书库"]) {
    await page.getByRole("link", { name: label }).first().click();
    await page.waitForTimeout(450);
  }

  const watched = await page.evaluate(() => {
    const w = window as unknown as { peak: { shelves: number; covers: number } };
    return {
      peak: w.peak,
      covers: document.querySelectorAll("[data-book-cover]").length,
    };
  });
  // The shelf is one element and stays one: this is the line that catches a
  // second shelf being mounted, because that is exactly what the old
  // `key={pathname}` did.
  expect(watched.peak.shelves, "one shelf at a time").toBe(1);
  // And the shelf renders a window rather than the library (see
  // `useShelfWindow`), so the count belongs to the viewport: 500 books, and the
  // peak stays within a window of them however often the view is switched. A
  // second shelf would put twice the window on screen — which is still far
  // under 500, so this line alone would not see it; the one above does.
  expect(watched.covers, "a window, not the library").toBeLessThan(500);
  expect(watched.peak.covers, "never two windows of them").toBeLessThan(watched.covers * 2);
});

/**
 * The largest offset each wrapper took while the swap ran: for the arriving
 * page that is where it came in from, for the leaving one how far it went.
 *
 * Read off the inline style motion writes each frame, rather than sampled on a
 * timer. A timer's samples are as sparse as the main thread is busy, and a route
 * change is the busiest moment this app has: on WebKit in CI every sample of a
 * swap fell outside the 150ms an exit lasts, so the outgoing page read 0 and the
 * test failed on a page that had visibly moved. A mutation callback runs in the
 * frame the value is written, so this sees every value the animation produced —
 * including the one the arriving page is born with.
 */
async function watchOffsets(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { seen?: Record<string, number> };
    w.seen = {};
    /**
     * The inline transform when motion wrote one, the computed one otherwise.
     *
     * The arriving page is now born *already wearing* its offset (`initial=
     * false`, so React puts it in the `style` attribute as the element is
     * created) and asked to animate one frame later. That is deliberate — see
     * the comment in `AppShell` — but it means an insertion carries no style
     * mutation, and a computed read at that instant still answers identity
     * because the animation has not been created yet. Reading the inline value
     * is also the more direct measurement of what the comment below promises:
     * the offset the element is born with.
     */
    const read = (element: Element) => {
      const path = element.getAttribute("data-page-swap");
      if (path === null) return;
      const inline = (element as HTMLElement).style.transform;
      const source = inline && inline !== "none" ? inline : getComputedStyle(element).transform;
      const y = Math.round(new DOMMatrix(source).m42);
      if (Math.abs(y) > Math.abs(w.seen![path] ?? 0)) w.seen![path] = y;
    };
    const scan = (node: Node) => {
      if (!(node instanceof Element)) return;
      read(node);
      for (const inner of node.querySelectorAll("[data-page-swap]")) read(inner);
    };
    new MutationObserver((records) => {
      for (const record of records) {
        // Insertions, because the offset above arrives with the element.
        if (record.type === "childList") {
          for (const node of record.addedNodes) scan(node);
          continue;
        }
        const target = record.target;
        if (target instanceof Element && target.hasAttribute("data-page-swap")) read(target);
      }
    }).observe(document.body, {
      attributes: true,
      attributeFilter: ["style"],
      childList: true,
      subtree: true,
    });
  });
}

async function swapOffsets(page: Page, click: string) {
  await watchOffsets(page);
  await page.getByRole("link", { name: click }).first().click();
  await page.waitForTimeout(420);
  return page.evaluate(() => (window as unknown as { seen: Record<string, number> }).seen);
}

/**
 * How far the arriving page must have come for this test to call it a step in
 * that direction — not the full `PAGE_SHIFT`. The offset it is born with is
 * written in its first frame and captured exactly (measured: 28, on every run
 * and both engines), so this is an unmistakable margin under a value that is
 * always there. The contract is the direction the two pages travel in; how far
 * they got is the transition's own business, pinned where `PAGE_SHIFT` is.
 */
const MOVED = 8;

test("a swap travels the way the reader moved down the sidebar", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(SHELF);
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  // Warm the stats chunk: a cold fetch would land inside the measurement.
  await page.getByRole("link", { name: "统计" }).first().click();
  await page.waitForTimeout(700);
  await page.getByRole("link", { name: "书库" }).first().click();
  await page.waitForTimeout(700);

  // Down the list: the arriving page comes from below, the leaving one goes up.
  const down = await swapOffsets(page, "统计");
  const seenDown = JSON.stringify(down);
  expect(down["/stats"], `统计 arrives from below — saw ${seenDown}`).toBeGreaterThan(MOVED);
  // The outgoing page carries on upward. Only its *direction* is asserted, and
  // only against the other way: an exit lasts 150ms, and a loaded runner can
  // spend the whole of it mounting the page arriving next — on CI the outgoing
  // page was written exactly one value, -1 of its -28, before it was removed.
  // Nothing can require a machine to draw a frame it has no time to draw; what
  // is never allowed is the outgoing page travelling the way the incoming one
  // does, which is what "no direction at all" looks like — a missing `custom`
  // on `AnimatePresence` produces exactly that (measured: +28 instead of -28).
  expect(down["/"] ?? 0, `书库 must not leave downward — saw ${seenDown}`).toBeLessThanOrEqual(0);
  await page.waitForTimeout(300);

  // Up the list: mirrored, or the two pages would read as moving together.
  const up = await swapOffsets(page, "书库");
  const seenUp = JSON.stringify(up);
  expect(up["/"], `书库 arrives from above — saw ${seenUp}`).toBeLessThan(-MOVED);
  expect(up["/stats"] ?? 0, `统计 must not leave upward — saw ${seenUp}`).toBeGreaterThanOrEqual(0);
});

test("the bin's batch bar does not follow the reader to another page", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?demo=1&books=3");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();

  await page.getByRole("link", { name: "回收站" }).first().click();
  await expect(page.locator("[data-batch-bar]")).toBeVisible();

  // The persistent shelf stays mounted (hidden) behind every other page, and
  // the bar is portalled outside it — so it must be gated on the shelf being
  // the page on screen, not merely on the bin's always-selecting mode.
  await page.getByRole("link", { name: "统计" }).first().click();
  await expect(page.getByRole("heading", { level: 1, name: "阅读统计" })).toBeVisible();
  await expect(page.locator("[data-batch-bar]")).toHaveCount(0);
});
