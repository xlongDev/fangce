import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * The rail is a jump table, not a highlight.
 *
 * Every entry has to land its own group at the top of the pane. The failure
 * this pins is a rail that lit up the entry you clicked while the pane stayed
 * where it was (or moved somewhere else entirely) — which reads as the page
 * ignoring you, because the one thing that visibly changed is the pill.
 */

const SCROLLER = "[data-settings-scroll]";

/** Rail label → the group it names. */
const ENTRIES: [label: string, id: string][] = [
  ["外观", "appearance"],
  ["AI 助手", "ai"],
  ["词典", "dictionary"],
  ["字体", "fonts"],
  ["同步", "sync"],
  ["重置", "reset"],
  ["关于", "about"],
];

// The router is a memory router that always boots on the shelf, so `?demo=1`
// rides in on the first navigation and the route is reached by clicking —
// see `e2e/notes-page.spec.ts`. Settings is a chrome button rather than a rail
// link, and it is labelled 设置 in both of the places it can sit.
async function openSettings(page: Page): Promise<void> {
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.getByRole("button", { name: "设置", exact: true }).first().click();
  await expect(page.getByRole("heading", { name: "设置", level: 1 })).toBeVisible();
  await page.waitForTimeout(600);
  // Nothing below is meaningful until the pane stops growing: `AI 助手` and
  // `同步` render nothing at all until their configs resolve, and they sit above
  // most of the page, so every offset below them is a different number on each
  // pass until the last one arrives. Asked of the page rather than written down,
  // because how tall a group is is a font metric.
  await expect
    .poll(async () => {
      const before = await page.locator(SCROLLER).evaluate((el) => el.scrollHeight);
      await page.waitForTimeout(150);
      return (await page.locator(SCROLLER).evaluate((el) => el.scrollHeight)) === before;
    })
    .toBe(true);
}

test("each rail entry shows the group it names, and stays lit on it", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openSettings(page);

  const pane = (await page.locator(SCROLLER).boundingBox())!;
  const rail = page.locator('nav[aria-label="设置分类"]');

  for (const [label, id] of ENTRIES) {
    await page.getByRole("button", { name: label, exact: true }).click();
    // The scroll is smooth; on a loaded CI runner a fixed 900ms can expire
    // before it starts. Wait for the group to land near the top, or for the
    // pane to reach its bottom (where the last two groups stop).
    await expect
      .poll(
        async () => {
          const atEnd = await page
            .locator(SCROLLER)
            .evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 2);
          const box = (await page.locator(`[data-section="${id}"]`).boundingBox())!;
          const off = box.y - pane.y;
          return atEnd || (off >= -8 && off <= 40);
        },
        { timeout: 10_000 },
      )
      .toBe(true);

    const group = (await page.locator(`[data-section="${id}"]`).boundingBox())!;
    const off = group.y - pane.y;
    // The group it names has to be fully in view. It lands 16px below the
    // pane's top — the jump aims at `offsetTop - 16` — except for the last
    // two, which the pane runs out of scroll for and stops at the bottom with.
    expect(off, `${label} → ${id}: top at ${Math.round(off)}px`).toBeGreaterThan(-8);
    // A group taller than the pane cannot be fully in view — the AI section's
    // first card is — and for those the guarantee is only that the top landed
    // at the pane's top, which is what the jump aims at.
    if (group.height <= pane.height - 16) {
      expect(
        off + group.height,
        `${label} → ${id}: bottom at ${Math.round(off + group.height)}px of ${Math.round(pane.height)}`,
      ).toBeLessThan(pane.height + 8);
    }

    // And the rail still says it is there. This is the bug: a jump used to end
    // with the highlight on the *last* group while the pane showed the one
    // that was clicked — the pane stopping at the bottom reads as "at the end"
    // to the sight-line rules, and they handed the highlight on.
    await expect(rail.locator('[aria-current="true"]'), `after ${label}`).toHaveText(label);
  }
});

/**
 * And a jump that runs out of scroll still owns the highlight.
 *
 * The rule at the bottom of the pane is that the *last* group is the one being
 * read — but a jump to a group the pane has no scroll left for ends at that same
 * bottom, and its own smooth scroll goes on emitting events from there. Read as
 * "the reader scrolled to the end", those events handed the highlight to 关于
 * while the pane was showing 同步: the rail lit an entry nobody clicked.
 *
 * The trigger is layout, not timing — the runner's CJK font measures wide enough
 * that 同步 is the first entry whose jump bottoms the pane out — so it is staged
 * here instead of waited for, and the same jump is then asked for from a pane
 * that is already at its bottom, which is the state that made it visible.
 */
test("a jump that runs out of scroll keeps the highlight on the group it named", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openSettings(page);

  const rail = page.locator('nav[aria-label="设置分类"]');
  // Park the pane at its bottom first, so the rule's own answer (关于) is on
  // screen before the jump — otherwise a passing test could not say whether the
  // highlight came from the rule or from the click.
  await page.locator(SCROLLER).evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(rail.locator('[aria-current="true"]'), "the pane starts at its end").toHaveText(
    "关于",
  );

  await page.getByRole("button", { name: "同步", exact: true }).click();
  await page.waitForTimeout(900);
  await expect(rail.locator('[aria-current="true"]'), "after 同步").toHaveText("同步");
});

/**
 * And the sight-line names the group the pane is actually showing.
 *
 * The rule is "the last group whose top has passed a line 15% down the pane",
 * and it reads the groups' offsets from a cache — for good reason, since reading
 * them per scroll frame would force a layout per frame. The cache was built
 * once, when `AI 助手` and `同步` had not rendered yet, and nothing ever rebuilt
 * it: those two groups arriving *moved* every offset below them without resizing
 * anything, and a `ResizeObserver` reports sizes, not positions. 关于 was cached
 * at 1414 against a real 2562 — the whole lower half of the page was held higher
 * than it is — so from 词典 down, every group answered as having passed the line
 * and the rail read 关于 wherever the reader scrolled to.
 */
test("the highlight follows a scroll the reader made", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openSettings(page);

  const rail = page.locator('nav[aria-label="设置分类"]');
  // Aimed by the group's own offset rather than at a remembered `scrollTop`: the
  // line is 15% down the pane and a group's height is a font metric, so a fixed
  // number would be a different question in each engine.
  const top = await page
    .locator('[data-section="fonts"]')
    .evaluate((el) => (el as HTMLElement).offsetTop);
  await page.locator(SCROLLER).evaluate((el, y) => {
    el.scrollTop = y;
  }, top - 10);

  await expect(rail.locator('[aria-current="true"]'), "the pane is over 字体").toHaveText("字体");
});

/**
 * A link from somewhere else in the app lands on the group it names.
 *
 * `去设置` beside a failed AI guide is the case that exists today: the reader
 * is four groups from the field the error is about, and arriving at the top of
 * the page would leave them to find it. The guide fails in the browser build
 * for its own reason (no backend), which is enough to get the button on screen
 * — the test presses it rather than quoting the message, since that reason is
 * engine-specific and this is not a test of it.
 */
test("去设置 lands on the AI group, not the top of the page", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/?demo=1");
  await page
    .getByRole("button", { name: /我们为什么会生病/ })
    .first()
    .click();
  await expect(page.getByRole("button", { name: "阅读设置" }).first()).toBeVisible({
    timeout: 15_000,
  });
  await page.waitForTimeout(800);

  await page.getByRole("button", { name: "AI 导读" }).first().click();
  const drawer = page.locator("[data-reading-viewport] aside");
  const generate = drawer.getByRole("button", { name: "生成导读" });
  await expect(generate).toBeVisible();
  await expect(drawer.getByRole("button", { name: /去设置/ })).toHaveCount(0);
  await generate.click();
  await drawer.getByRole("button", { name: /去设置/ }).click();

  await expect(page.getByRole("heading", { name: "设置", level: 1 })).toBeVisible();
  await page.waitForTimeout(900);

  const pane = (await page.locator(SCROLLER).boundingBox())!;
  const group = (await page.locator('[data-section="ai"]').boundingBox())!;
  const off = Math.round(group.y - pane.y);
  // The jump aims at `offsetTop - 16`, so the group sits just under the pane's
  // top edge — not "somewhere in view", which is what arriving at 0 would be.
  expect(off, `AI 助手 landed at ${off}px`).toBeGreaterThanOrEqual(-8);
  expect(off, `AI 助手 landed at ${off}px`).toBeLessThan(60);
  await expect(page.locator('nav[aria-label="设置分类"] [aria-current="true"]')).toHaveText(
    "AI 助手",
  );
});

/**
 * The AI section is several groups behind one rail entry.
 *
 * It was one, and it grew past the point where one card was readable: connecting,
 * tuning and checking the cost are three different jobs. The rail still has a
 * single "AI 助手" row — the groups share the section id and carry their own
 * anchors — so the two things this pins are that all three actually render, and
 * that the rail's jump lands on the *first* of them rather than on whichever
 * one happens to be nearest the scroll position.
 */
test("the AI settings are several groups behind one rail entry", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openSettings(page);

  for (const name of ["AI 阅读助手", "AI 提示词", "AI 生成参数", "AI 检索与用量"]) {
    await expect(page.getByRole("heading", { name, level: 2 }), name).toBeVisible();
  }

  const rail = page.locator('nav[aria-label="设置分类"]');
  await expect(rail.getByRole("button", { name: "AI 助手", exact: true })).toHaveCount(1);

  // Jump away and back: the landing is the first group, near the pane's top.
  await page.getByRole("button", { name: "关于", exact: true }).click();
  await page.waitForTimeout(900);
  await page.getByRole("button", { name: "AI 助手", exact: true }).click();
  await page.waitForTimeout(900);

  const pane = (await page.locator(SCROLLER).boundingBox())!;
  const group = (await page.locator('[data-section="ai"]').boundingBox())!;
  expect(Math.round(group.y - pane.y), "AI 助手 lands at the top").toBeLessThan(60);
  await expect(rail.locator('[aria-current="true"]')).toHaveText("AI 助手");
});

test("关于 carries the app icon, the author and the full repository URL", async ({ page }) => {
  await openSettings(page);
  const about = page.locator('[data-section="about"]');

  await expect(about.locator('img[alt="方册品牌标"]')).toBeVisible();
  await expect(about).toContainText("xlongDev");
  await expect(about.getByRole("button", { name: /github\.com\/xlongDev\/fangce/ })).toBeVisible();
});

/**
 * The highlight is one glass pane that travels, placed from the lit entry's own
 * box — not a fill per entry. Two things follow from that and neither can be
 * seen by the tests above: it must *land* on the entry the pane lights (a pane
 * placed from a stale measurement is a decorative rectangle), and it must keep
 * working when the rail is a scrolling row, where it carries a width and an x
 * offset instead of just a y.
 *
 * Both boxes are read from one snapshot of the live DOM, and the wait is
 * `expect.poll` against a 420ms transition — a fixed wait samples the glide.
 */
const TOUCHING = 1;

async function railBoxes(page: Page) {
  return page.evaluate(() => {
    const rail = document.querySelector<HTMLElement>("nav[aria-label='设置分类'] ul");
    const entry = rail?.querySelector<HTMLElement>('button[aria-current="true"]');
    const pane = document.querySelector<HTMLElement>("[data-settings-rail-pane]");
    if (!rail || !entry || !pane) return null;
    const read = (el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      const round = (n: number) => Math.round(n * 10) / 10;
      return {
        top: round(r.top),
        left: round(r.left),
        width: round(r.width),
        height: round(r.height),
      };
    };
    return { entry: read(entry), pane: read(pane) };
  });
}

/** How far the pane's nearest edge is from the entry's, in px. */
async function railDrift(page: Page) {
  const b = await railBoxes(page);
  if (!b) return "no rail";
  return Math.max(
    Math.abs(b.pane.top - b.entry.top),
    Math.abs(b.pane.left - b.entry.left),
    Math.abs(b.pane.width - b.entry.width),
    Math.abs(b.pane.height - b.entry.height),
  );
}

/** Pick an entry, wait until the rail calls it current, then until the pane
 *  has landed on it. The first wait is not decoration: a click that never
 *  reached the button leaves the rail on the previous entry, and a drift poll
 *  alone would then pass on a pane that never had to move. */
async function pick(page: Page, rail: Locator, label: string) {
  await rail.getByRole("button", { name: label, exact: true }).click();
  await expect(rail.locator('[aria-current="true"]'), `rail lit on ${label}`).toHaveText(label);
  // On a loaded WebKit runner the 420ms spring can stop rendering a couple of
  // pixels short of its end when rAF goes quiet; waiting for the pane's
  // transition clock to finish, then checking alignment, keeps TOUCHING exact
  // without mistaking a dropped frame for a misplaced pane.
  await page.evaluate(async () => {
    const pane = document.querySelector("[data-settings-rail-pane]");
    await Promise.all((pane?.getAnimations() ?? []).map((anim) => anim.finished.catch(() => {})));
  });
  await expect
    .poll(() => railDrift(page), { message: `highlight on ${label}` })
    .toBeLessThanOrEqual(TOUCHING);
}

test("the highlight lands on the entry the rail lights", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openSettings(page);

  const rail = page.locator('nav[aria-label="设置分类"]');
  // Identity is the contract: a pane that is replaced per entry is the
  // shared-layout version this replaced, with a fresh raster at every stop.
  await page.evaluate(() => {
    (window as unknown as { pane?: Element | null }).pane = document.querySelector(
      "[data-settings-rail-pane]",
    );
  });

  for (const label of ["字体", "同步", "关于", "外观"]) {
    await pick(page, rail, label);

    const same = await page.evaluate(() => {
      const el = document.querySelector("[data-settings-rail-pane]");
      return el !== null && el === (window as unknown as { pane?: Element | null }).pane;
    });
    expect(same, `the same pane after ${label}`).toBe(true);
  }
});

test("the highlight keeps up when the rail is a scrolling row", async ({ page }) => {
  // Below `lg` the rail is a row that scrolls sideways, so a click moves the
  // rail under the pane: the pane has to be placed in the rail's content
  // coordinates, with its own width.
  await page.setViewportSize({ width: 700, height: 900 });
  await openSettings(page);
  const rail = page.locator('nav[aria-label="设置分类"]');

  await pick(page, rail, "外观");
  await pick(page, rail, "操作记录");

  // Without a width difference this case would pass on a pane that only ever
  // learned to move vertically. Measure the two buttons directly, by name —
  // not through `railBoxes`, which reads whatever `aria-current` points at.
  // Clicking 操作记录 scrolls the long pane to its bottom, and the sight-line
  // rule can move `aria-current` back onto a neighbour before this line runs
  // (measured: sometimes 75px instead of 操作记录's 101px). That is a timing
  // race in the guard, not in the feature — `pick` already pinned the real
  // highlight above. `offsetWidth` is layout width, so a press-scale in flight
  // cannot change it either.
  const widthOf = (label: string) =>
    rail
      .getByRole("button", { name: label, exact: true })
      .evaluate((el) => (el as HTMLElement).offsetWidth);
  expect(
    Math.abs((await widthOf("操作记录")) - (await widthOf("外观"))) > 1,
    "the two entries differ in width, so the pane has to carry one",
  ).toBe(true);
  // And a rail that scrolls under the pane keeps it: the placement is in the
  // rail's content coordinates, so the entry and the pane move together. This
  // is the line that catches a pane placed from viewport coordinates — it
  // would line up at scrollLeft 0 and drift by exactly the scroll amount here.
  // The scroll box is the `ul`, not the `nav` around it.
  const row = rail.locator("ul");
  await row.evaluate((el) => {
    el.scrollLeft = 140;
  });
  await expect
    .poll(() => row.evaluate((el) => el.scrollLeft), { message: "the row really scrolled" })
    .toBeGreaterThan(0);
  await expect
    .poll(() => railDrift(page), { message: "row scrolled under the pane" })
    .toBeLessThanOrEqual(TOUCHING);

  await pick(page, rail, "外观");
});

/**
 * A rail click inside the previous jump's 120ms arrival window used to inherit
 * its arrival timer. That timer released the *new* jump's claim mid-flight, so
 * the sight-line rule lit the groups being scrolled through — from 外观 to 词典
 * it went 词典 → 外观 → AI 助手 → 词典 (measured in WebKit at a 20ms second
 * click). The highlight must stay on the clicked entry from the instant of the
 * click until the pane arrives.
 */
test("a second rail click keeps the claim through its arrival window", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openSettings(page);

  for (const delay of [40, 80]) {
    const seen = await page.evaluate(async (waitMs) => {
      const rail = document.querySelector<HTMLElement>('nav[aria-label="设置分类"] ul')!;
      const root = document.querySelector<HTMLElement>("[data-settings-scroll]")!;
      const button = (name: string) =>
        [...rail.querySelectorAll("button")].find((b) => b.textContent?.trim() === name)!;
      const current = () => rail.querySelector('button[aria-current="true"]')?.textContent?.trim();

      root.scrollTop = root.scrollHeight;
      await new Promise((r) => setTimeout(r, 200));
      button("外观").click();
      const target = Math.max(
        document.querySelector<HTMLElement>('[data-section="appearance"]')!.offsetTop - 16,
        0,
      );
      const t0 = performance.now();
      while (Math.abs(root.scrollTop - target) > 2 && performance.now() - t0 < 5000) {
        await new Promise((r) => requestAnimationFrame(r));
      }
      // The first jump has arrived and its arrival timer is now armed.
      await new Promise((r) => setTimeout(r, waitMs));

      const labels: (string | undefined)[] = [];
      const observe = new MutationObserver(() => {
        const value = current();
        if (labels[labels.length - 1] !== value) labels.push(value);
      });
      observe.observe(rail, { subtree: true, attributes: true, attributeFilter: ["aria-current"] });
      button("词典").click();
      await new Promise((r) => setTimeout(r, 900));
      observe.disconnect();
      return labels;
    }, delay);

    expect(seen, `second click after ${delay}ms`).toEqual(["词典"]);
  }
});
