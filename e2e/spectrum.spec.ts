import { expect, test, type Page } from "@playwright/test";

/**
 * 霞 is a status language, so its contract is a computed style, not a screenshot
 * of one lucky dialog. No AI backend is needed: the carriers are plain classes,
 * and what breaks is the CSS tokens and pseudo-elements themselves.
 */
const PROBE = "#spectrum-probe";

async function mountProbe(page: Page): Promise<void> {
  await page.goto("/?demo=1");
  await page.evaluate(() => {
    document.documentElement.setAttribute("data-theme", "dark");
    const probe = document.createElement("div");
    probe.id = "spectrum-probe";
    probe.innerHTML = `
      <button class="ai-live"><span class="ai-halo" aria-hidden="true"></span>生成中</button>
      <span class="ai-rail"></span>
      <div class="spectrum-track"><div class="spectrum-fill"></div></div>
    `;
    document.body.append(probe);
  });
}

function luminance(hex: string): number {
  const channels = hex.replace("#", "").match(/../g) ?? [];
  const [red = 0, green = 0, blue = 0] = channels.map((part) => {
    const value = parseInt(part, 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(foreground: string, background: string): number {
  const [lighter = 0, darker = 0] = [luminance(foreground), luminance(background)].toSorted(
    (a, b) => b - a,
  );
  return (lighter + 0.05) / (darker + 0.05);
}

test("the rim spins, the halo holds still, and light paper stays legible", async ({ page }) => {
  await mountProbe(page);

  const dark = await page.evaluate((selector) => {
    // The app's theme effect can overwrite the attribute set in mountProbe.
    document.documentElement.setAttribute("data-theme", "dark");
    const rim = document.querySelector(`${selector} .ai-live`)!;
    const halo = document.querySelector(`${selector} .ai-halo`)!;
    return {
      rim: getComputedStyle(rim, "::after").animationName,
      halo: getComputedStyle(halo, "::before").animationName,
      bloom: Number(getComputedStyle(halo).opacity),
    };
  }, PROBE);

  expect(dark.rim).toBe("spectrum-spin");
  expect(dark.halo).toBe("none");
  expect(dark.bloom).toBeGreaterThan(0.5);

  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

  const light = await page.evaluate((selector) => {
    const halo = document.querySelector(`${selector} .ai-halo`)!;
    const root = getComputedStyle(document.documentElement);
    return {
      bloom: Number(getComputedStyle(halo).opacity),
      stops: [4, 5, 6].map((number) => root.getPropertyValue(`--spectrum-${number}`).trim()),
    };
  }, PROBE);

  expect(light.bloom).toBeLessThan(dark.bloom);
  // The near-white a light-theme hairline actually sits on, not pure white.
  for (const stop of light.stops) {
    expect(contrast(stop, "#fcfdfe")).toBeGreaterThanOrEqual(3);
  }
});

test("the rim's gradient advances, not just its animation clock", async ({ page }) => {
  await mountProbe(page);
  const background = () =>
    page.evaluate(
      (selector) =>
        getComputedStyle(document.querySelector(`${selector} .ai-live`)!, "::after")
          .backgroundImage,
      PROBE,
    );

  const before = await background();
  expect(before).toContain("conic-gradient");
  // A fixed 500ms wait can land between frames on a loaded WebKit runner
  // (~5Hz there), so poll for the gradient to actually advance instead.
  await expect.poll(background, { message: "the rim's gradient advances" }).not.toBe(before);
});

test("reduced motion stops the rim but keeps the rail breathing", async ({ page }) => {
  await mountProbe(page);
  await page.emulateMedia({ reducedMotion: "reduce" });

  const state = await page.evaluate(
    (selector) => ({
      rim: getComputedStyle(document.querySelector(`${selector} .ai-live`)!, "::after")
        .animationName,
      rail: getComputedStyle(document.querySelector(`${selector} .ai-rail`)!, "::after")
        .animationName,
    }),
    PROBE,
  );

  expect(state.rim).toBe("none");
  expect(state.rail).toBe("spectrum-breathe");
});

test("the comet travels as a soft window over that same spectrum", async ({ page }) => {
  await mountProbe(page);
  const read = () =>
    page.evaluate((selector) => {
      const style = getComputedStyle(document.querySelector(`${selector} .ai-rail`)!, "::after");
      return { image: style.maskImage, position: style.maskPosition };
    }, PROBE);

  const before = await read();
  expect(before.image).toContain("linear-gradient");
  expect(before.position).toMatch(/%/);
  await expect.poll(() => read().then((value) => value.position)).not.toBe(before.position);
});

test("the loading sweep keeps a visible tint on light paper", async ({ page }) => {
  await mountProbe(page);
  const sheen = async (theme: "dark" | "light") => {
    await page.evaluate(
      (value) => document.documentElement.setAttribute("data-theme", value),
      theme,
    );
    return page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--skeleton-sheen").trim(),
    );
  };

  const dark = await sheen("dark");
  const light = await sheen("light");
  expect(dark).not.toBe(light);
  // A white sweep over a near-white tile is the bug this token replaces.
  expect(light).not.toMatch(/255[,\s]+255[,\s]+255/);
});

test("the rail reads the same six stops as every other 霞 carrier", async ({ page }) => {
  await mountProbe(page);

  // Compare computed gradients, not source text: each engine serializes
  // `linear-gradient` differently, but both resolve `var()` the same way for
  // the rail and for an explicitly built reference on the same page.
  const read = () =>
    page.evaluate((selector) => {
      const rail = document.querySelector(`${selector} .ai-rail`)!;
      const reference = document.createElement("div");
      reference.style.backgroundImage =
        "linear-gradient(180deg, var(--spectrum-1), var(--spectrum-2), var(--spectrum-3), var(--spectrum-4), var(--spectrum-5), var(--spectrum-6))";
      document.body.append(reference);
      const expected = getComputedStyle(reference).backgroundImage;
      reference.remove();
      return {
        track: getComputedStyle(rail, "::before").backgroundImage,
        comet: getComputedStyle(rail, "::after").backgroundImage,
        expected,
      };
    }, PROBE);

  const dark = await read();
  expect(dark.track).toBe(dark.expected);
  expect(dark.comet).toBe(dark.expected);

  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
  const light = await read();
  expect(light.track).toBe(light.expected);
  expect(light.comet).toBe(light.expected);
  // Light paper darkens the same six stops; the rail has to follow the tokens,
  // not keep the dark palette baked into its gradient.
  expect(light.track).not.toBe(dark.track);
});
