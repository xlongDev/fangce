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
  await page.waitForTimeout(500);
  expect(await background()).not.toBe(before);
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
