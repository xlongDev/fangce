import { expect, test } from "@playwright/test";

/**
 * The shelf renders a window of the list, not the list.
 *
 * A 500-book library is what this is for, and the shelf's cost is linear in the
 * number of tiles on screen — so the grid renders the rows the viewport can
 * reach plus two either side, and holds the rest open with two spacers. Three
 * things have to hold for that to be invisible:
 *
 * - the scrollbar: the two spacers and the grid must add up to the height the
 *   full list would have had, or the end of the list stops where the scroll
 *   does and the last row is cut off;
 * - the scroll: the window has to follow it, and stay a window while it moves;
 * - the motion: a tile that arrives because the window slid under it must not
 *   fade in, or scrolling would look like a filter change.
 */
const SHELF = "/?demo=1&books=500";

/** Tiles the window is allowed to hold. Two rows of overscan either side of a
 *  viewport that shows two, at six columns, is 36 — the bound is loose on
 *  purpose, and a shelf that ignores the window renders 500. */
const WINDOW_LIMIT = 60;

test("the shelf renders a window of the list, and holds its true height", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(SHELF);

  const shelf = page.locator("[data-shelf-scroller]");
  await expect(shelf).toBeVisible();
  await expect(page.locator("[data-book-cover]").first()).toBeVisible();
  // The shelf is mounted for the life of the shell now, so its first tiles can
  // still be in their staggered entrance when `toBeVisible` resolves. The
  // sampler below is about tiles arriving *from a scroll*; letting the entrance
  // bleed into it would read that first opacity:0 as a scroll fade-in.
  await expect
    .poll(() =>
      page.evaluate(() =>
        [...document.querySelectorAll("[data-book-cover]")].every((cover) => {
          const card = cover.parentElement?.parentElement;
          return card ? Number.parseFloat(getComputedStyle(card).opacity) > 0.99 : true;
        }),
      ),
    )
    .toBe(true);

  // Counts the tiles and the palest a card ever gets, sampled inside the page:
  // both exist for the length of a scroll frame.
  await page.evaluate(() => {
    const w = window as unknown as { seen?: { peak: number; palest: number } };
    w.seen = { peak: 0, palest: 1 };
    const sample = () => {
      const covers = document.querySelectorAll("[data-book-cover]");
      w.seen!.peak = Math.max(w.seen!.peak, covers.length);
      for (const cover of covers) {
        const card = cover.parentElement?.parentElement;
        if (!card) continue;
        const opacity = Number.parseFloat(getComputedStyle(card).opacity);
        w.seen!.palest = Math.min(w.seen!.palest, opacity);
      }
    };
    sample();
    window.setInterval(sample, 16);
  });

  const band = await shelf.boundingBox();
  if (!band) throw new Error("the shelf has to have a box");
  await page.mouse.move(band.x + band.width / 2, band.y + band.height / 2);
  for (let step = 0; step < 10; step += 1) {
    await page.mouse.wheel(0, 1500);
    await page.waitForTimeout(70);
  }

  const seen = await page.evaluate(
    () => (window as unknown as { seen: { peak: number; palest: number } }).seen,
  );
  expect(seen.peak, "a window, not the list").toBeLessThan(WINDOW_LIMIT);
  expect(
    seen.palest,
    "tiles scrolled into view are already there — no fade-in for a scroll",
  ).toBeGreaterThan(0.9);

  // The end of the list: the last row has to sit exactly at the end of the
  // scroll, which is the whole point of computing the spacers instead of
  // guessing them. Measured against the tile — not the cover inside it, which is
  // a text block shorter — and against the scroller's padding box, which its own
  // padding sits inside.
  await shelf.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          const scroller = document.querySelector("[data-shelf-scroller]");
          const covers = document.querySelectorAll("[data-book-cover]");
          const card = covers[covers.length - 1]?.parentElement?.parentElement;
          if (!scroller || !card) return 999;
          const padding = Number.parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
          return Math.abs(
            Math.round(
              scroller.getBoundingClientRect().bottom -
                card.getBoundingClientRect().bottom -
                padding,
            ),
          );
        }),
      { message: "the last row ends where the scroll does" },
    )
    .toBeLessThanOrEqual(2);

  // And the window is still a window down there: 500 books, no more than a
  // couple of screens' worth rendered.
  expect(await page.locator("[data-book-cover]").count()).toBeLessThan(WINDOW_LIMIT);
});

/**
 * Favouriting is a mark on one book, not a state of the shelf. It used to go
 * through the same `busy` flag as deleting: every card's open button was
 * disabled — and therefore 50% opaque — for the length of one write, which
 * read as the whole shelf blinking. Sample every frame of the gesture instead
 * of looking at the end state, where the flash is already over.
 */
test("favouriting a book leaves the rest of the shelf opaque", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?demo=1");
  const covers = page.locator("[data-shelf-grid] [data-book-cover]");
  await covers.nth(1).hover();
  const star = page.getByRole("button", { name: "收藏", exact: true }).first();

  await page.evaluate(() => {
    const probe = window as unknown as { palest: number; frames: number; stop: boolean };
    probe.palest = 1;
    probe.frames = 0;
    probe.stop = false;
    const sample = () => {
      for (const button of document.querySelectorAll<HTMLElement>(
        "[data-shelf-grid] > div > button",
      )) {
        probe.palest = Math.min(probe.palest, Number.parseFloat(getComputedStyle(button).opacity));
      }
      probe.frames += 1;
      if (!probe.stop) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });

  await star.click();
  // A frame count, not a fixed wait: the point is to have watched the whole
  // mutation, however long the machine takes to run it.
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { frames: number }).frames))
    .toBeGreaterThan(12);
  const palest = await page.evaluate(() => {
    const probe = window as unknown as { palest: number; stop: boolean };
    probe.stop = true;
    return probe.palest;
  });
  expect(palest, "no card dims while one book is favourited").toBe(1);
});

/**
 * The toolbar sticks from the first frame, but the row itself never grows a
 * background — an opaque band read as a pasted rectangle against the
 * wallpaper, and a fading `::before` left a dark tail under the first row of
 * covers that read as a block. So the row stays transparent at every scroll
 * position, and each pill (whose `glass` material has no filter of its own)
 * dims only the artwork it covers. This asserts both halves of that trade,
 * plus the row docking to the scroller's top edge once covers are behind it.
 */
test("the toolbar docks with no band, only dimmed pills", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?demo=1&books=84");
  const shelf = page.locator("[data-shelf-scroller]");
  const toolbar = page.locator("[data-shelf-toolbar]");
  await expect(shelf).toBeVisible();
  await expect(toolbar).toBeVisible();
  await expect(page.locator("[data-book-cover]").first()).toBeVisible();

  const read = () =>
    page.evaluate(() => {
      const bar = document.querySelector("[data-shelf-toolbar]") as HTMLElement;
      const scroller = document.querySelector("[data-shelf-scroller]") as HTMLElement;
      const pill = bar.querySelector<HTMLElement>(".glass");
      const pillStyle = pill ? getComputedStyle(pill) : null;
      // The build folds `backdrop-filter` into its -webkit alias, and Chromium
      // honours neither the alias nor a computed `backdropFilter` here. Read
      // the custom property the declaration is written through instead: it is
      // emitted unchanged, so this proves the dimming rule actually matched
      // the pill in both engines.
      const filter = pillStyle?.getPropertyValue("--shelf-toolbar-filter") ?? "";
      return {
        // Any band on the row — a solid fill or a gradient — is the regression
        // this test guards. `glass` on the pills is fine; `glass` on the row is not.
        filled: getComputedStyle(bar).backgroundColor !== "rgba(0, 0, 0, 0)",
        banded: getComputedStyle(bar).backgroundImage.includes("gradient"),
        pseudoBanded: getComputedStyle(bar, "::before").backgroundImage.includes("gradient"),
        pillDimmed: filter.includes("blur") && filter.includes("brightness"),
        gap: bar.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
        atTop: scroller.scrollTop < 8,
      };
    });

  // At rest: transparent row, no band, dimmed pills, still in flow.
  await expect
    .poll(read, { message: "at the top the row is transparent with no band" })
    .toMatchObject({
      atTop: true,
      filled: false,
      banded: false,
      pseudoBanded: false,
      pillDimmed: true,
    });

  await shelf.evaluate((el) => {
    el.scrollTop = 600;
  });
  // Stuck to the scroller's top edge, still no fill on the row. The gap is
  // compared to the scroller rather than to a pixel constant so a different
  // header height cannot make this fail while the bar is still docked.
  await expect.poll(read, { message: "scrolled: docked, still no band" }).toMatchObject({
    atTop: false,
    filled: false,
    banded: false,
    pseudoBanded: false,
    pillDimmed: true,
  });
  expect(Math.abs((await read()).gap)).toBeLessThanOrEqual(2);

  await shelf.evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect
    .poll(read, { message: "back at the top still no band" })
    .toMatchObject({ atTop: true, filled: false, banded: false, pseudoBanded: false });
});
