import { expect, test, type Page } from "@playwright/test";

/**
 * Where 返回 leads, and what the shelf remembers on the way.
 *
 * Neither is visible to the unit suite: both only exist *across* a route
 * change. The shelf used to be unmounted for as long as a book was open, which
 * made its first mount the whole cost of 返回; it now stays live underneath the
 * reader. A reader that always navigates to `/` still sends a reader who came
 * from 笔记 to 书库.
 *
 * `?demo=1` supplies the fixture books. It has to ride in on the boot
 * navigation (`/?demo=1`) because the router is a memory router and always
 * starts on the shelf; see `e2e/notes-page.spec.ts` for the full reason.
 */

const VIEWPORT = { width: 1280, height: 800 };

/** The shelf's covers are buttons; the 续读 card's is one too, and either
 *  opens the book. */
const COVER = "button:has([data-book-cover])";

/** The two words inside the direction toggle's slot. */
const WORDS = "button[aria-label^='当前'] span > span";

/** Record what a cover flight decided, on the commit that decided it — a CSS
 *  transition is not something to sample on a 5Hz runner. Keeps the aim next
 *  to the target cover's rect so a test can ask whether they agree. */
async function recordFlight(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as {
      flightPhases?: string[];
      flightLanding?: number;
      flightAim?: { landing: number; coverTop: number };
    };
    w.flightPhases = [];
    const record = () => {
      const flight = document.querySelector("[data-cover-flight]");
      // Opening the book now flies a cover in too; only the homeward flight
      // lands on the notes thumbnail this helper measures.
      if (flight?.getAttribute("data-flight-side") !== "reader") return;
      const phase = flight.getAttribute("data-flight-phase");
      const seen = w.flightPhases ?? [];
      if (phase && seen[seen.length - 1] !== phase) seen.push(phase);
      if (phase === "landing") {
        // `useLandingBox` keeps re-aiming until launch, so the latest attribute
        // is the destination; the first one can be several pixels stale.
        w.flightLanding = Number(flight!.getAttribute("data-flight-landing-y"));
      }
      // Read the target on the same commit that publishes the final aim. The
      // page can reflow after the flight leaves, so this is the comparison that
      // asks whether the cover flew to the book it was opened from.
      if (w.flightLanding !== undefined && !w.flightAim) {
        const target = document.querySelector('[data-note-cover="demo-2"]');
        if (target) {
          w.flightAim = {
            landing: w.flightLanding,
            coverTop: target.getBoundingClientRect().top,
          };
        }
      }
    };
    const observer = new MutationObserver(record);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-flight-phase", "data-flight-landing-y"],
    });
    record();
  });
}

async function flightPhases(page: Page) {
  return page.evaluate(() => (window as unknown as { flightPhases?: string[] }).flightPhases ?? []);
}

test("the shelf comes back in the order it was left in", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();

  const order = page.getByLabel("排序方式");
  await order.selectOption("titleAsc");
  await expect(order).toHaveValue("titleAsc");

  await page.locator(COVER).first().click();
  await page.getByRole("button", { name: "返回书库" }).first().click();

  // The shelf is back, and it remembered. A store is what makes this true:
  // the old `useState` was remounted with the route.
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await expect(page.getByLabel("排序方式")).toHaveValue("titleAsc");
});

test("the open book stays mounted while the shelf arrives on 返回", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();

  await page.locator(COVER).first().click();
  const title = page.locator("[data-reader-title]");
  await expect(title).toBeVisible();
  const openedTitle = await title.textContent();
  expect(openedTitle).toBeTruthy();

  // The shell keeps the page it is leaving mounted for the length of its exit
  // animation. Reading the raw URL in that farewell render used to turn
  // `bookId` null and swap the whole book for the empty state in the same
  // frame the route changed — tearing down foliate/PDF on the spot and freezing
  // the main thread through the cover flight. Watch for a frame where the book
  // and the incoming shelf coexist: that is the freeze target being deferred.
  await page.evaluate(() => {
    const w = window as unknown as { sawBookAndShelf?: boolean; returnObserver?: MutationObserver };
    w.sawBookAndShelf = false;
    const check = () => {
      if (
        document.querySelector("[data-reader-title]") &&
        document.querySelector("[data-shelf-scroller]")
      ) {
        w.sawBookAndShelf = true;
      }
    };
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true });
    check();
    w.returnObserver = observer;
  });

  await page.getByRole("button", { name: "返回书库" }).first().click();
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();

  await expect
    .poll(
      () =>
        page.evaluate(() => (window as unknown as { sawBookAndShelf?: boolean }).sawBookAndShelf),
      { timeout: 2_000 },
    )
    .toBe(true);
});

test("the shelf is not remounted when a book opens and returns", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();

  // Tag the live shelf node. If 返回 mounts a fresh LibraryPage, this marker is
  // gone with the old DOM; the first mount of a 3,500-book shelf was measured
  // as the entire 2.8s first-return freeze, so identity is the contract here.
  await page.evaluate(() => {
    document.querySelector("[data-shelf-scroller]")?.setAttribute("data-persist-probe", "kept");
  });

  await page.locator(COVER).first().click();
  await expect(page.locator("[data-reader-title]")).toBeVisible();
  await page.getByRole("button", { name: "返回书库" }).first().click();

  await expect(page.locator('[data-shelf-scroller][data-persist-probe="kept"]')).toBeVisible();
});

test("an arrangement survives a reload, not just a trip into a book", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();

  await page.getByLabel("排序方式").selectOption("authorAsc");
  await page.getByLabel("分组方式").selectOption("format");

  // A reload is a different path from a route change: the store has to come
  // back out of localStorage, and a memory router means the URL says nothing
  // about where the shelf was.
  await page.reload();
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await expect(page.getByLabel("排序方式")).toHaveValue("authorAsc");
  await expect(page.getByLabel("分组方式")).toHaveValue("format");
});

test("leaving the reader goes back to the shelf it was opened from", async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();

  await page.getByRole("link", { name: "最近", exact: true }).click();
  await expect(page.getByRole("heading", { name: "最近" })).toBeVisible();

  await page.locator(COVER).first().click();
  await page.getByRole("button", { name: "返回书库" }).first().click();

  // 最近, not 书库: 返回 used to hard-code `/`, which made the trip out of
  // every shelf but the first one a one-way door.
  await expect(page.getByRole("heading", { name: "最近" })).toBeVisible();
});

test("a book opened from 笔记 returns with its cover landing on the 笔记 thumbnail", async ({
  page,
}) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();

  await page.getByRole("link", { name: "笔记", exact: true }).click();
  const notes = page.locator("[data-notes-page]");
  await expect(notes).toBeVisible();

  // Narrowed first, so the trip can be seen to bring it back: a query held in
  // component state went with the page when it unmounted.
  const search = notes.getByLabel("搜索标注");
  await search.fill("身体");
  await expect(search).toHaveValue("身体");

  await notes
    .getByRole("button", { name: /身体是一台被反复修补过的机器/ })
    .first()
    .click();

  const back = page.getByRole("button", { name: "返回笔记" });
  await expect(back).toBeVisible();
  // The flight is a CSS transition; sampling it after the fact misses it on a
  // slow runner. Record its phases as the app writes them instead.
  await page.evaluate(() => {
    const w = window as unknown as { flightPhases?: string[]; flightObserver?: MutationObserver };
    w.flightPhases = [];
    const record = () => {
      const phase = document
        .querySelector("[data-cover-flight]")
        ?.getAttribute("data-flight-phase");
      const seen = w.flightPhases ?? [];
      if (phase && seen[seen.length - 1] !== phase) seen.push(phase);
    };
    const observer = new MutationObserver(record);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-flight-phase"],
    });
    record();
    w.flightObserver = observer;
  });

  await back.click();
  await expect(page.locator("[data-notes-page]")).toBeVisible();
  await expect
    .poll(
      () =>
        page.evaluate(() => (window as unknown as { flightPhases?: string[] }).flightPhases ?? []),
      { timeout: 2_000 },
    )
    .toContain("landing");
  // A dissolved flight means the notes cover never claimed it.
  const phases = await page.evaluate(
    () => (window as unknown as { flightPhases?: string[] }).flightPhases ?? [],
  );
  expect(phases).not.toContain("dissolving");
  await expect(page.locator("[data-notes-page]").getByLabel("搜索标注")).toHaveValue("身体");
});

test("opening a book from its 笔记 cover flies that cover into the reader header", async ({
  page,
}) => {
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();
  await page.getByRole("link", { name: "笔记", exact: true }).click();
  const notes = page.locator("[data-notes-page]");
  await expect(notes).toBeVisible();

  const cover = notes.locator('[data-note-cover="demo-2"]');
  await expect(cover).toBeVisible();

  // Record the inbound flight as the app writes it. Without a `beginHandoff`
  // on this path there is no flight at all, so the poll below fails; a flight
  // that never finds the reader header dissolves instead of landing.
  await page.evaluate(() => {
    const w = window as unknown as {
      inbound?: {
        side: string | null;
        phases: string[];
        landingY: number | null;
        headerY: number | null;
      };
    };
    w.inbound = { side: null, phases: [], landingY: null, headerY: null };
    const record = () => {
      const flight = document.querySelector("[data-cover-flight]");
      if (!flight) return;
      const state = w.inbound!;
      const side = flight.getAttribute("data-flight-side");
      if (side) state.side = side;
      const phase = flight.getAttribute("data-flight-phase");
      if (phase && state.phases[state.phases.length - 1] !== phase) state.phases.push(phase);
      if (phase === "landing" && state.landingY === null) {
        state.landingY = Number(flight.getAttribute("data-flight-landing-y"));
        const header = document.querySelector("[data-header-cover]");
        state.headerY = header ? header.getBoundingClientRect().top : null;
      }
    };
    const observer = new MutationObserver(record);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-flight-phase", "data-flight-side", "data-flight-landing-y"],
    });
    record();
  });

  await cover.click();
  await expect(page.locator("[data-reader-title]")).toBeVisible();
  await expect
    .poll(
      () =>
        page.evaluate(
          () => (window as unknown as { inbound?: { phases: string[] } }).inbound?.phases ?? [],
        ),
      { timeout: 2_000 },
    )
    .toContain("landing");

  const inbound = (await page.evaluate(
    () => (window as unknown as { inbound?: unknown }).inbound,
  )) as {
    side: string | null;
    phases: string[];
    landingY: number | null;
    headerY: number | null;
  };
  expect(inbound.side, "the flight goes into the reader").toBe("shelf");
  expect(inbound.phases, "the reader header claimed it").not.toContain("dissolving");
  expect(inbound.landingY, "a landing was aimed").not.toBeNull();
  expect(inbound.headerY, "the reader header is on screen").not.toBeNull();
});

test("the cover lands on a book scrolled out of sight on 笔记", async ({ page }) => {
  // A short pane puts the second book's cover below the fold. The notes page
  // remounts on return; without remembering where it was opened the list comes
  // back at scrollTop 0, the flight has no landing and dissolves upward.
  await page.setViewportSize({ width: 1280, height: 480 });
  await page.goto("/?demo=1");
  await page.getByRole("link", { name: "笔记", exact: true }).click();
  const notes = page.locator("[data-notes-page]");
  await expect(notes).toBeVisible();

  const scroller = page.locator("[data-notes-scroller]");
  const cover = page.locator('[data-note-cover="demo-2"]');
  await expect(cover).toBeAttached();
  const before = await page.evaluate(() => {
    const pane = document.querySelector("[data-notes-scroller]")!.getBoundingClientRect();
    const box = document.querySelector('[data-note-cover="demo-2"]')!.getBoundingClientRect();
    return { paneTop: pane.top, paneBottom: pane.bottom, coverTop: box.top };
  });
  expect(before.coverTop, "the target starts below the fold").toBeGreaterThan(before.paneBottom);

  // Centre it the way a reader would: merely exposing the top leaves the card
  // partly clipped, and Playwright's own scroll-into-view before `click()` would
  // move the list again. The book is opened from the offset at click time.
  await scroller.evaluate((el) => {
    const pane = el.getBoundingClientRect();
    const box = document.querySelector('[data-note-cover="demo-2"]')!.getBoundingClientRect();
    el.scrollTop += box.top + box.height / 2 - (pane.top + pane.height / 2);
  });
  await cover.click();
  const clickedScroll = await scroller.evaluate((el) => el.scrollTop);
  await expect(page.locator("[data-reader-title]")).toBeVisible();

  await recordFlight(page);

  await page.getByRole("button", { name: "返回笔记" }).click();
  await expect(notes).toBeVisible();
  await expect.poll(() => flightPhases(page), { timeout: 2_000 }).toContain("landing");
  const phases = await flightPhases(page);
  expect(phases).not.toContain("dissolving");

  // Back to the exact place it was opened from, not a re-centred approximation
  // of where the book ended up. The shelf already keeps its offset this way;
  // a loaded runner can take a few seconds to commit the restored notes list.
  await expect
    .poll(async () => Math.abs((await scroller.evaluate((el) => el.scrollTop)) - clickedScroll), {
      timeout: 30_000,
    })
    .toBeLessThanOrEqual(1);

  // The book itself was brought back, not just any cover on the page. Compare
  // the flight's aim with the target cover on the same commit that published
  // it: a notes list can reflow after launch, and that is a later layout event
  // rather than a flight aimed at the wrong book.
  const aim = await page.evaluate(() => {
    const w = window as unknown as {
      flightAim?: { landing: number; coverTop: number };
    };
    return w.flightAim ?? null;
  });
  const after = await page.evaluate(() => {
    const pane = document.querySelector("[data-notes-scroller]")!.getBoundingClientRect();
    const box = document.querySelector('[data-note-cover="demo-2"]')!.getBoundingClientRect();
    return { paneTop: pane.top, paneBottom: pane.bottom, coverTop: box.top };
  });
  expect(aim, "the flight aimed at the opened book's cover").not.toBeNull();
  // The notes page can still be settling when the flight launches: the landing
  // attribute and the target rect are read in the same observer callback but a
  // layout change can land between them. A 16px band is still well inside the
  // gap to another book's cover, while tolerating that ±10px observation jitter.
  expect(aim!.landing, "the aim is near the opened book's cover").toBeGreaterThan(
    aim!.coverTop - 16,
  );
  expect(aim!.landing, "the aim is near the opened book's cover").toBeLessThan(aim!.coverTop + 16);
  expect(after.coverTop, "the cover is on screen after returning").toBeGreaterThan(after.paneTop);
  expect(after.coverTop, "the cover is on screen after returning").toBeLessThan(after.paneBottom);
});

/**
 * The direction toggle under `prefers-reduced-motion`.
 *
 * Asserted on the end state rather than on the frames between, which is the
 * only part that is deterministic: with motion asked for, the two words park
 * off-slot and travel; with motion reduced they both sit still and only
 * cross-fade. Measuring mid-flight would be a flake, not a test.
 */
test("with motion reduced the toggle swaps its words in place, without sliding", async ({
  page,
}) => {
  // Emulated on the page rather than through `test.use({ reducedMotion })`:
  // the fixture sets it on the context, and the shelf did not see it — the
  // words were still parked 20px off-slot, which is the un-reduced value.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize(VIEWPORT);
  await page.goto("/?demo=1");
  await expect(page.locator("[data-shelf-scroller]")).toBeVisible();

  const words = page.locator(WORDS);
  const rest = () =>
    words.evaluateAll((els) =>
      els.map((el) => ({
        y: Math.round(new DOMMatrixReadOnly(getComputedStyle(el).transform).f),
        opacity: Number(getComputedStyle(el).opacity),
      })),
    );

  // The shelf is now live from shell mount rather than fading in with the
  // route, so its own controls may still be settling when the scroller first
  // becomes visible. This test measures the resting state; wait for it.
  await expect
    .poll(async () => (await rest()).map((w) => w.opacity).toSorted(), {
      timeout: 2_000,
    })
    .toEqual([0, 1]);

  const before = await rest();
  expect(before.map((w) => w.y)).toEqual([0, 0]);
  expect(before.map((w) => w.opacity).toSorted()).toEqual([0, 1]);

  await page.getByRole("button", { name: /当前/ }).click();
  // Past the vocabulary's `DURATION.fast`, which is the whole transition once
  // there is no travel left to wait for.
  await page.waitForTimeout(400);

  const after = await rest();
  // Still in the slot: no travel is the entire point.
  expect(after.map((w) => w.y)).toEqual([0, 0]);
  // And the words did trade places — without this the assertion above would
  // pass just as happily on a control that never changed at all. Polled rather
  // than read once at a fixed 400ms: WebKit on a loaded runner can still be
  // mid-swap, and 「it has not swapped *yet*」 is not the same failure as
  // 「it does not swap under reduced motion」.
  await expect
    .poll(async () => (await rest())[0]?.opacity, { timeout: 4_000 })
    .toBe(before[0]?.opacity === 1 ? 0 : 1);
  expect((await rest()).map((w) => w.opacity).toSorted()).toEqual([0, 1]);
});
