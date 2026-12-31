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
 * 4. Clicking empty space does NOT leave the mode — a stray press on the
 *    header or the shelf's air must not drop a selection. Only Escape and the
 *    bar's 完成 exit. See the test at the bottom of this file.
 */
/**
 * The shelf count folds its *height* shut on entering manage mode, using the
 * same 0fr/1fr track the run pills use. Its width must not shrink: on a pane
 * where the count owns a second line, a narrowing column fits back onto the
 * controls' line for a couple of frames, sliding the search field and 完成
 * sideways before they snap back. What matters here is that the fold is a
 * transition (not a swap), that no control moves during it, and that the row
 * opens again on exit.
 */
test("the shelf count folds open and shut around manage mode", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?demo=1");
  const count = page.locator("[data-shelf-count]");
  const toggle = page.getByRole("button", { name: "选择", exact: true });
  await expect(count).toBeVisible();
  await expect(count).toContainText(/共 \d+ 本/);

  const read = () =>
    page.evaluate(() => {
      const el = document.querySelector("[data-shelf-count]") as HTMLElement;
      const bar = document.querySelector("[data-shelf-toolbar]") as HTMLElement;
      const button = bar.querySelector("button:last-of-type") as HTMLElement;
      const style = getComputedStyle(el);
      return {
        rows: style.gridTemplateRows,
        columns: style.gridTemplateColumns,
        transition: style.transitionProperty,
        hidden: el.getAttribute("aria-hidden"),
        // Distance from the toolbar's right padding edge to the last control.
        rightGap: bar.getBoundingClientRect().right - button.getBoundingClientRect().right,
      };
    });

  const open = await read();
  expect(open.rows).not.toBe("0px");
  expect(open.transition).toContain("grid-template-rows");
  expect(open.hidden).toBe("false");

  await toggle.click();
  // The 0fr track is a 220ms transition, not a swap: poll until it lands. A
  // single read catches it mid-fold (18px in Chromium, 12px in WebKit).
  await expect
    .poll(read, { message: "entering manage mode folds the count shut" })
    .toMatchObject({ hidden: "true", rows: "0px" });
  const shut = await read();
  // The slot keeps its width, so no control slides across during the fold.
  expect(shut.columns).toBe(open.columns);
  expect(shut.rightGap).toBe(open.rightGap);

  // Two 完成 buttons exist in manage mode: the toolbar toggle and the one on
  // the batch bar. Click the toolbar's — it is the one that folds the count.
  await page.locator("[data-shelf-toolbar]").getByRole("button", { name: "完成" }).click();
  await expect
    .poll(read, { message: "leaving manage mode folds the count back open" })
    .toMatchObject({ hidden: "false" });
  await expect.poll(read, { message: "the fold settles back open" }).not.toMatchObject({
    rows: "0px",
  });
});

/**
 * At panes around 1200px the controls fit on one line and the count wraps to
 * a second one. Folding the count used to remove that 44px line in a single
 * frame: the toolbar blinked and the cover grid jumped up. The shell now
 * animates to the measured height, so both the toolbar and the cards glide.
 * Narrowing the count's column also used to rewrap it onto the controls' line
 * for a couple of frames, twitching the search field and 完成 sideways. Only
 * the row folds now. Sampling every geometry throughout catches a two-frame
 * twitch of the search field or 完成 that a settled read would miss; the
 * settled ends pin the shell's shrink and the cover's climb to one movement.
 */
test("the shelf glides up when the count's second line folds away", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 768 });
  await page.goto("/?demo=1&books=84");
  const bar = page.locator("[data-shelf-toolbar]");
  await expect(bar).toContainText(/共 \d+ 本/);
  await page.waitForTimeout(400);

  const sample = await page.evaluate(async () => {
    const inner = document.querySelector("[data-shelf-toolbar]") as HTMLElement;
    const shell = inner.parentElement as HTMLElement;
    const cover = document.querySelector("[data-book-cover]") as HTMLElement;
    const search = document.querySelector("[data-shelf-toolbar] input") as HTMLElement;
    const heights: number[] = [];
    const tops: number[] = [];
    const searchWidths: number[] = [];
    const buttonXs: number[] = [];
    const take = () => {
      heights.push(Math.round(shell.getBoundingClientRect().height));
      tops.push(Math.round(cover.getBoundingClientRect().top));
      searchWidths.push(Math.round(search.getBoundingClientRect().width));
      buttonXs.push(
        Math.round(
          [...shell.querySelectorAll("button")]
            .find((b) => b.textContent?.includes("完成") || b.textContent?.includes("选择"))!
            .getBoundingClientRect().x,
        ),
      );
    };
    // The count pill arrives with the stats query, and on a slow runner the
    // shell's animated height can still be catching up when the click lands —
    // starting from 36px instead of the two-line 80px makes the fold look like
    // growth. Wait until the shell and its measured inner row agree.
    const ready = performance.now() + 10_000;
    while (performance.now() < ready) {
      if (
        Math.abs(shell.getBoundingClientRect().height - inner.getBoundingClientRect().height) < 1
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    take();
    const toggle = [...shell.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("选择"),
    )!;
    toggle.click();
    // On a slow runner React's re-render can land well after the click, and the
    // shell can briefly grow before the count's second line folds away. Wait
    // until the shell has reached its measured target AND neither it nor the
    // cover has changed for longer than a CI frame (~200ms in WebKit): three
    // consecutive 16ms reads can all land inside one frame and call a 3px
    // movement "settled".
    const deadline = performance.now() + 10_000;
    let lastChange = performance.now();
    let prev = `${heights.at(-1)}:${tops.at(-1)}`;
    while (performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 16));
      take();
      const cur = `${heights.at(-1)}:${tops.at(-1)}`;
      if (cur !== prev) {
        prev = cur;
        lastChange = performance.now();
      }
      const atTarget =
        Math.abs(shell.getBoundingClientRect().height - inner.getBoundingClientRect().height) < 1;
      if (atTarget && performance.now() - lastChange >= 250) break;
    }
    return { heights, tops, searchWidths, buttonXs };
  });

  expect(
    new Set(sample.searchWidths).size,
    `the search field never changes width (${[...new Set(sample.searchWidths)].join(",")})`,
  ).toBe(1);
  expect(
    new Set(sample.buttonXs).size,
    `选择/完成 never slides sideways (${[...new Set(sample.buttonXs)].join(",")})`,
  ).toBe(1);
  const h0 = sample.heights[0]!;
  const h1 = sample.heights.at(-1)!;
  const c0 = sample.tops[0]!;
  const c1 = sample.tops.at(-1)!;
  expect(h0 - h1, `the count's line is removed (${h0} → ${h1})`).toBeGreaterThan(20);
  expect(c0 - c1, `the shelf climbs by the same amount (${c0} → ${c1})`).toBeGreaterThan(20);
  // The cover's climb and the shell's shrink are the same movement, not two
  // independent animations. Counting intermediate spring frames would measure
  // CI's frame rate (~5Hz in WebKit, where a 200ms spring may render once),
  // so the relationship between the two settled ends is the invariant here.
  expect(
    Math.abs(h0 - h1 - (c0 - c1)),
    `the cover's climb (${c0 - c1}) matches the shell's shrink (${h0 - h1})`,
  ).toBeLessThanOrEqual(4);
});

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

/**
 * The bar is shrink-to-fit, so selecting every book changes its width — the
 * count gains digits and 全选 becomes 取消全选. It used to snap to that width
 * under the pointer. Now `layout` FLIPs the edges out from the centre while
 * the number rolls inside; motion's scale correction keeps the glyphs and the
 * rim undistorted. What matters is the *path*: the edges expand from the
 * centre, so the bar's own centre never moves. Counting intermediate widths
 * would measure CI's frame rate (~5Hz in WebKit, where a 700ms FLIP can show
 * a single intermediate — or stop short of its final frame), so read the
 * layout width for the size change and sample the *visual* centre for the
 * path: a snap from one side or a layout that shifts the bar would break that
 * invariant, and a bar pinned by `max-w-full` would never grow at all.
 */
test("the batch bar glides to its new width when the count changes", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?demo=1&books=84");
  await page.getByRole("button", { name: "选择", exact: true }).click();
  const bar = page.locator("[data-batch-bar]");
  await expect(bar).toContainText("已选 0 本");
  await page.waitForTimeout(400);

  const sampleData = await page.evaluate(async () => {
    const el = document.querySelector("[data-batch-bar]") as HTMLElement;
    const wrapper = el.parentElement as HTMLElement;
    const layoutWidths: number[] = [];
    const offsets: number[] = [];
    const until = performance.now() + 700;
    const sample = () => {
      const r = el.getBoundingClientRect();
      const w = wrapper.getBoundingClientRect();
      layoutWidths.push(el.offsetWidth);
      offsets.push(Math.round((r.left + r.right) / 2 - (w.left + w.right) / 2));
    };
    sample();
    const trigger = [...el.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "全选",
    )!;
    trigger.click();
    while (performance.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 16));
      sample();
    }
    return { layoutWidths, offsets };
  });

  const start = sampleData.layoutWidths[0]!;
  const end = sampleData.layoutWidths.at(-1)!;
  expect(end, "全选 has to actually change the count").toBeGreaterThan(start + 8);
  expect(
    new Set(sampleData.offsets).size,
    `the bar stayed centred while gliding (${[...new Set(sampleData.offsets)].join(",")})`,
  ).toBe(1);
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
  // The selection circle sits at top-2 left-2 (24px, centre 20,20) as a
  // sibling of the button. Clicking its centre has to select too — a hit test
  // on the circle itself used to swallow the click.
  await first.click({ position: { x: 20, y: 20 } });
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
  expect(beforeFavorite).toContain("转为原地读");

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
 * A stray press on bare header text or the shelf's air must not drop a
 * selection: there is no undo for a cleared multi-book selection, and the
 * 完成 button + Escape are explicit ways out. Cards, bar buttons and dialog
 * scrims all keep the mode too.
 */
test("clicking empty space does not leave the mode; Escape and 完成 do", async ({ page }) => {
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

  // Bare header text is empty space: the mode and the selection stay put.
  await page.getByText("所有导入的书籍").first().click();
  await expect(bar).toBeVisible();
  await expect(bar).toContainText(/已选 \d+ 本/);

  // Escape is the explicit way out, and re-entering starts from nothing.
  await page.keyboard.press("Escape");
  await expect(bar).toBeHidden();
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
  await expect(menu.getByRole("menuitem", { name: "复制进书库" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "转为原地读" })).toBeVisible();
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
  await expect(bar.getByRole("button", { name: "复制进书库" })).toBeVisible();
  await expect(bar.getByRole("button", { name: "转为原地读" })).toBeVisible();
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
