import { expect, test, type Page } from "@playwright/test";

/**
 * The 筛选 panel: it opens, it counts, and a chip it cannot honour is not
 * offered.
 *
 * The counts themselves are covered in Rust (`repository::facets`, nine cases)
 * and in the pure-function tests; what only a browser can say is that the panel
 * renders from `demoFacets`, that a chip is a checkbox rather than a button
 * that lies about its state, and that the panel stays open while you pick —
 * a filter sheet that closes on the first choice is a sheet you open six times.
 *
 * `?demo=1` is all-txt, all-covered and has no publisher, which is enough to
 * exercise a value that exists, a value that does not, and a whole section that
 * has nothing to say.
 */
const SHELF = "/?demo=1&books=24";

test("the filter panel counts, toggles and clears", async ({ page }) => {
  await page.goto(SHELF);
  await expect(page.locator("[data-book-cover]").first()).toBeVisible();

  await page.getByRole("button", { name: "筛选" }).click();
  const panel = page.getByRole("menu", { name: "筛选书库" });
  await expect(panel).toBeVisible();

  // Every sample book is a txt with a cover, so this is the one format the
  // panel should offer, and 无封面 is a value with nothing behind it.
  const txt = panel.getByRole("menuitemcheckbox", { name: /TXT/ });
  await expect(txt).toBeVisible();
  await expect(txt).toHaveAttribute("aria-checked", "false");

  const none = panel.getByRole("menuitemcheckbox", { name: /无封面/ });
  await expect(none).toBeDisabled();

  // No publisher anywhere in the fixture means no publisher section at all —
  // an empty heading would read as a broken panel. Exact text: the 资料
  // section's 缺出版社 chip also carries the word.
  await expect(panel.getByText("出版社", { exact: true })).toHaveCount(0);

  // Two demo samples are in place (one with a gone file); the rest live inside
  // the library. Both sources are countable and the in-place chip is selectable.
  await expect(panel.getByRole("menuitemcheckbox", { name: /原地读/ })).toContainText("2");
  await expect(panel.getByRole("menuitemcheckbox", { name: /复制进书库/ })).toContainText("22");

  await txt.click();
  await expect(txt).toHaveAttribute("aria-checked", "true");
  // The panel survives the pick: narrowing is a sequence, not a single choice.
  await expect(panel).toBeVisible();
  // The badge counts dimensions, not values.
  await expect(page.getByRole("button", { name: /筛选/ })).toContainText("1");

  await panel.getByRole("menuitem", { name: "清空筛选" }).click();
  await expect(txt).toHaveAttribute("aria-checked", "false");

  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
});

test("a missing in-place file flags itself on the shelf", async ({ page }) => {
  await page.goto(SHELF);
  const covers = page.locator("[data-book-cover]");
  const badge = covers.nth(0).locator("[data-missing-source]");
  await expect(badge).toBeVisible();
  // An intact in-place book and a copied one stay quiet: only the anomaly is
  // flagged on the cover, the source itself is a filter dimension.
  await expect(covers.nth(1).locator("[data-missing-source]")).toHaveCount(0);
  await expect(covers.nth(2).locator("[data-missing-source]")).toHaveCount(0);

  // Upper-right, yielding to the hover toolbar on hover.
  const cover = (await covers.nth(0).boundingBox())!;
  const mark = (await badge.boundingBox())!;
  expect(mark.x).toBeGreaterThan(cover.x + cover.width / 2);
  expect(mark.y).toBeLessThan(cover.y + cover.height / 2);
  await covers.nth(0).hover();
  await expect(badge).toHaveCSS("opacity", "0");
  // The relink action itself needs the Tauri file dialog, so it is desktop
  // only — BookCard.test.tsx covers the button and its click.
});

/**
 * The panel floats over the cover grid, so its material is a balance: dense
 * enough that labels stay readable over bright artwork, but still liquid —
 * blur and a lit rim, not an opaque slab. It used to be `glass-2` with a padded
 * inner edge, which showed as a second rectangle around the chips.
 */
test("the filter panel is one liquid pane, legible over covers", async ({ page }) => {
  await page.goto(SHELF);
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.getByRole("button", { name: "筛选" }).click();
  const panel = page.getByRole("menu", { name: "筛选书库" });
  await expect(panel).toBeVisible();

  const style = await panel.evaluate((el) => {
    const s = getComputedStyle(el);
    // The panel's own padding was the second rectangle: a 6px bare ring
    // between its rim and the chips. Padding now lives inside the scroll area.
    return {
      padding: parseFloat(s.paddingLeft),
      bg: s.backgroundColor,
      rim: s.borderTopColor,
    };
  });

  expect(style.padding).toBe(0);
  // The fill is surface-3 mixed at 84%: translucent enough for the covers to
  // colour the glass, dense enough to keep the labels clear of them. WebKit
  // serialises the colour as `color(srgb … / 0.76)`, Chromium as `rgba(…, 0.76)`,
  // so compare the alpha rather than the string.
  const alpha = parseFloat(style.bg.match(/([\d.]+)\)$/)?.[1] ?? "0");
  expect(alpha).toBeGreaterThan(0.7);
  expect(alpha).toBeLessThan(0.85);
  expect(style.rim).not.toBe("rgba(0, 0, 0, 0)");
});

/**
 * A one-author card has a shortcut into the shelf search. It must land back on
 * the shelf, not open the book: the author line sits inside the card's own
 * button, so the click is discriminated by where it landed.
 */
test("clicking a single author searches the shelf instead of opening the book", async ({
  page,
}) => {
  await page.goto(SHELF);
  await expect(page.locator("[data-book-cover]").first()).toBeVisible();

  const author = page.locator('[data-marquee-kind="author"]', { hasText: "伊坂幸太郎" }).first();
  await expect(author).toHaveAttribute("title", /筛选/);
  await author.click();

  await expect(page.getByLabel("搜索书名或作者")).toHaveValue("伊坂幸太郎");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
});

/** The grid's author line scrolls, so a click cannot mean "the visible name".
 *  It asks instead; the chosen name goes through the same search callback. */
test("a multi-author grid card asks which author to search", async ({ page }) => {
  await page.goto(SHELF);
  await expect(page.locator("[data-book-cover]").first()).toBeVisible();

  await page.locator('[data-marquee-kind="author"]', { hasText: "伦道夫·尼斯" }).first().click();

  const dialog = page.getByRole("dialog", { name: "选择作者" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "乔治·威廉斯" }).click();
  await expect(page.getByLabel("搜索书名或作者")).toHaveValue("乔治·威廉斯");
});

/** The list has room for whole names, so it skips the picker and makes each
 *  author its own click target. */
test("a multi-author list card searches the name that was clicked", async ({ page }) => {
  await page.goto(SHELF);
  await expect(page.locator("[data-book-cover]").first()).toBeVisible();
  await page.getByRole("button", { name: "列表视图" }).click();

  const first = page.locator('[data-author="伦道夫·尼斯"]').first();
  const second = page.locator('[data-author="乔治·威廉斯"]').first();
  await first.hover();
  // Only the name under the pointer takes the accent; the sibling keeps the
  // line's resting colour.
  await expect
    .poll(
      async () => {
        const [a, b] = await Promise.all([
          first.evaluate((el) => getComputedStyle(el).color),
          second.evaluate((el) => getComputedStyle(el).color),
        ]);
        return a !== b;
      },
      { timeout: 3000 },
    )
    .toBe(true);

  await second.click();

  await expect(page.getByLabel("搜索书名或作者")).toHaveValue("乔治·威廉斯");
});

/**
 * 出版社 is the one filter dimension that grows past a screenful. It starts
 * folded at eight rows, a picked house below the fold stays visible so it can
 * be turned off again, and expanding adds a field that narrows the chips in
 * place. The name of the house below the fold is read from the DOM rather than
 * written down: the tail order comes from `localeCompare("zh")`, which the two
 * engines need not agree on.
 */
test("publisher chips fold, keep picks visible, and search when expanded", async ({ page }) => {
  await page.goto("/?demo=1&books=24&publishers=1");
  await expect(page.locator("[data-book-cover]").first()).toBeVisible();

  await page.getByRole("button", { name: "筛选" }).click();
  const panel = page.getByRole("menu", { name: "筛选书库" });
  const section = panel.getByText("出版社", { exact: true }).locator("..");
  const chips = section.getByRole("menuitemcheckbox");

  // Closed: eight chips and a way out. No field until asked for.
  await expect(chips).toHaveCount(8);
  await expect(section.getByLabel("搜索出版社")).toHaveCount(0);
  const expand = section.getByRole("menuitem", { name: /展开其余/ });
  await expect(expand).toBeVisible();

  await expand.click();
  await expect(chips).toHaveCount(12);
  const search = section.getByLabel("搜索出版社");
  await expect(search).toBeVisible();

  // The ninth chip is the first one the fold was hiding. Pick it, then fold
  // again: it must still be there and still checked.
  const names = (await chips.allTextContents()).map((text) => text.replace(/\d+$/, "").trim());
  const foldedOut = names[8]!;
  await search.fill(foldedOut);
  await expect(chips).toHaveCount(1);
  await chips.first().click();
  await expect(chips.first()).toHaveAttribute("aria-checked", "true");

  await section.getByRole("menuitem", { name: "收起" }).click();
  await expect(section.getByLabel("搜索出版社")).toHaveCount(0);
  await expect(chips).toHaveCount(9);
  const kept = section.getByRole("menuitemcheckbox", { name: new RegExp(foldedOut) });
  await expect(kept).toBeVisible();
  await expect(kept).toHaveAttribute("aria-checked", "true");

  // An empty search says so instead of looking like the shelf lost its houses.
  await section.getByRole("menuitem", { name: /展开其余/ }).click();
  await section.getByLabel("搜索出版社").fill("没有这家出版社");
  await expect(chips).toHaveCount(0);
  await expect(section.getByText("没有匹配的出版社")).toBeVisible();
});

/**
 * Both the filter menu and the duplicate sheet ease in and out. Rather than
 * sampling `getComputedStyle` on a rAF loop — which measures the CI frame rate
 * (~5Hz in WebKit) and can miss a whole 200ms tween — observe the DOM mutations
 * motion itself writes: the initial inline `opacity: 0.001` on insertion, the
 * inline style updates during the tween, and the removal after exit. Those
 * happen on every commit regardless of how slowly the runner paints.
 */
interface InlineStyle {
  opacity: number | null;
  transform: string | null;
}

interface PanelProbe {
  styles: InlineStyle[];
  removed: boolean;
}

async function observePanel(
  page: Page,
  selector: string,
  direction: "in" | "out",
  trigger: () => Promise<void>,
): Promise<PanelProbe> {
  await page.evaluate((sel) => {
    const state: PanelProbe = { styles: [], removed: false };
    const w = window as unknown as Record<string, unknown>;
    w.panelProbe = state;
    const read = (el: Element): InlineStyle => {
      const style = (el as HTMLElement).style;
      return {
        opacity: style.opacity ? Number.parseFloat(style.opacity) : null,
        transform: style.transform || null,
      };
    };
    const obs = new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.type === "childList") {
          for (const n of m.addedNodes) {
            if (n.nodeType === 1 && (n as Element).matches(sel))
              state.styles.push(read(n as Element));
          }
          for (const n of m.removedNodes) {
            if (n.nodeType === 1 && (n as Element).matches(sel)) state.removed = true;
          }
        } else if (m.type === "attributes") {
          const el = m.target as Element;
          if (el.matches(sel)) state.styles.push(read(el));
        }
      }
    });
    obs.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style"],
    });
    w.panelProbeObs = obs;
  }, selector);

  await trigger();

  await page
    .waitForFunction(
      (arg: { sel: string; direction: "in" | "out" }) => {
        const probe = (window as unknown as { panelProbe?: PanelProbe }).panelProbe;
        if (!probe) return false;
        if (arg.direction === "in") {
          return probe.styles.some((s) => s.opacity !== null && s.opacity >= 0.99);
        }
        return probe.removed;
      },
      { sel: selector, direction },
      { timeout: 10_000 },
    )
    .catch(() => {});

  return page.evaluate(() => {
    const w = window as unknown as { panelProbe: PanelProbe; panelProbeObs: MutationObserver };
    w.panelProbeObs.disconnect();
    return w.panelProbe;
  });
}

/** Motion mounts the panel at `opacity: 0.001` and drives it to 1; a snap
 *  mounts it already opaque with no inline opacity at all. */
function expectFadeIn(probe: PanelProbe, label: string): void {
  const first = probe.styles[0];
  expect(first, `${label}: no panel was inserted`).toBeTruthy();
  expect(first!.opacity ?? 1, `${label}: no transparent initial style`).toBeLessThan(0.2);
  expect(
    probe.styles.some((s) => s.opacity !== null && s.opacity >= 0.99),
    `${label}: never reached opaque`,
  ).toBe(true);
}

/** Exit tweens inline opacity/transform before AnimatePresence removes the
 *  node; a plain conditional unmount has no style updates at all. */
function expectFadeOut(probe: PanelProbe, label: string): void {
  expect(probe.removed, `${label}: panel never unmounted`).toBe(true);
  expect(
    probe.styles.some(
      (s) =>
        (s.opacity !== null && s.opacity < 0.9) || (s.transform !== null && s.transform !== "none"),
    ),
    `${label}: no fade or transform before unmount`,
  ).toBe(true);
}

test("the filter panel eases in and out instead of snapping", async ({ page }) => {
  await page.goto(SHELF);
  await expect(page.locator("[data-book-cover]").first()).toBeVisible();
  const selector = '[role="menu"][aria-label="筛选书库"]';

  const opening = await observePanel(page, selector, "in", () =>
    page.getByRole("button", { name: "筛选" }).click(),
  );
  expectFadeIn(opening, "open");

  const closing = await observePanel(page, selector, "out", () => page.keyboard.press("Escape"));
  expectFadeOut(closing, "close");
  await expect(page.getByRole("menu", { name: "筛选书库" })).toHaveCount(0);
});

test("the duplicate sheet eases in and out instead of snapping", async ({ page }) => {
  await page.goto(SHELF);
  await expect(page.locator("[data-book-cover]").first()).toBeVisible();
  const selector = '[role="dialog"]';

  const opening = await observePanel(page, selector, "in", () =>
    page.getByRole("button", { name: "查找疑似重复" }).click(),
  );
  expectFadeIn(opening, "open");

  const closing = await observePanel(page, selector, "out", () =>
    page.getByRole("button", { name: "关闭", exact: true }).click(),
  );
  expectFadeOut(closing, "close");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});
