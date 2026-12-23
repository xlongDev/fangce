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
  // an empty heading would read as a broken panel.
  await expect(panel.getByText("出版社")).toHaveCount(0);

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
 * Both the filter menu and the duplicate sheet ease in and out. The sampler is
 * installed BEFORE the click: Playwright's own actionability wait can outlast
 * a 200ms tween on a slow CI frame grid, so starting after `click()` resolves
 * used to miss the fade entirely. A lazy chunk (the duplicate sheet) is fine —
 * the rAF loop simply waits for the element to appear.
 */
interface OpacitySample {
  t: number;
  o: number;
}

async function sampleOpacity(
  page: Page,
  selector: string,
  direction: "in" | "out",
  trigger: () => Promise<void>,
): Promise<OpacitySample[]> {
  await page.evaluate((sel) => {
    const state = {
      samples: [] as OpacitySample[],
      raf: 0,
      stop: false,
      startedAt: performance.now(),
    };
    (window as unknown as Record<string, unknown>).opacityProbe = state;
    const tick = () => {
      if (state.stop) return;
      const el = document.querySelector(sel);
      if (el) {
        const o = Math.round(parseFloat(getComputedStyle(el).opacity) * 100) / 100;
        if (state.samples.at(-1)?.o !== o) state.samples.push({ t: performance.now(), o });
      }
      state.raf = requestAnimationFrame(tick);
    };
    state.raf = requestAnimationFrame(tick);
  }, selector);

  await trigger();

  // Stop once the panel has travelled to the other end AFTER the click, so a
  // resting state from before the trigger cannot end the sample too early.
  await page
    .waitForFunction(
      (arg: { sel: string; direction: "in" | "out" }) => {
        const probe = (
          window as unknown as { opacityProbe?: { samples: OpacitySample[]; startedAt: number } }
        ).opacityProbe;
        if (!probe) return false;
        const after = probe.samples.filter((s) => s.t >= probe.startedAt);
        if (arg.direction === "in") {
          return after.some((s) => s.o >= 0.99) && probe.samples.some((s) => s.o < 0.2);
        }
        // On exit the panel may already be at 0.98 when the sampler starts,
        // so do not require a literal 1.0 — just wait for the fade to near zero.
        return after.some((s) => s.o < 0.2);
      },
      { sel: selector, direction },
      { timeout: 10_000 },
    )
    .catch(() => {});

  return page.evaluate(() => {
    const probe = (
      window as unknown as {
        opacityProbe: { stop: boolean; raf: number; samples: OpacitySample[] };
      }
    ).opacityProbe;
    probe.stop = true;
    cancelAnimationFrame(probe.raf);
    return probe.samples;
  });
}

/** A snap either mounts at opacity 1 or jumps 0 → 1 inside one frame; a tween
 *  has to spend real time between the transparent and opaque ends. Counting
 *  distinct intermediate frames instead would measure the CI frame rate (~5Hz
 *  in WebKit), which is why entrance checks the elapsed fade time. */
function expectFadeIn(samples: OpacitySample[], label: string): void {
  const low = samples.find((s) => s.o < 0.2);
  const high = samples.find((s) => s.o > 0.9);
  const seen = [...new Set(samples.map((s) => s.o))].join(",");
  expect(low, `${label}: never started near transparent (${seen})`).toBeTruthy();
  expect(high, `${label}: never reached opaque (${seen})`).toBeTruthy();
  expect(
    Math.abs(high!.t - low!.t),
    `${label}: fade was instantaneous (${seen})`,
  ).toBeGreaterThanOrEqual(60);
}

/** Exit uses a short fixed-duration tween rather than a spring, so on a fast
 *  frame it can cross 1 → 0 in two frames; what distinguishes it from a snap
 *  is that the panel actually fades through a visible and a near-transparent
 *  frame before being removed. */
function expectFadeOut(samples: OpacitySample[], label: string): void {
  const visible = samples.find((s) => s.o > 0.5);
  const faded = samples.find((s) => s.o < 0.2);
  const seen = [...new Set(samples.map((s) => s.o))].join(",");
  expect(visible, `${label}: never started visible (${seen})`).toBeTruthy();
  expect(faded, `${label}: never faded out (${seen})`).toBeTruthy();
}

test("the filter panel eases in and out instead of snapping", async ({ page }) => {
  await page.goto(SHELF);
  await expect(page.locator("[data-book-cover]").first()).toBeVisible();
  const selector = '[role="menu"][aria-label="筛选书库"]';

  const opening = await sampleOpacity(page, selector, "in", () =>
    page.getByRole("button", { name: "筛选" }).click(),
  );
  expectFadeIn(opening, "open");

  const closing = await sampleOpacity(page, selector, "out", () => page.keyboard.press("Escape"));
  expectFadeOut(closing, "close");
  await expect(page.getByRole("menu", { name: "筛选书库" })).toHaveCount(0);
});

test("the duplicate sheet eases in and out instead of snapping", async ({ page }) => {
  await page.goto(SHELF);
  await expect(page.locator("[data-book-cover]").first()).toBeVisible();
  const selector = '[role="dialog"]';

  const opening = await sampleOpacity(page, selector, "in", () =>
    page.getByRole("button", { name: "查找疑似重复" }).click(),
  );
  expectFadeIn(opening, "open");

  const closing = await sampleOpacity(page, selector, "out", () =>
    page.getByRole("button", { name: "关闭", exact: true }).click(),
  );
  expectFadeOut(closing, "close");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});
