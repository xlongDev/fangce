import { afterEach, describe, expect, it } from "vitest";

import { applyThemeNow } from "@/lib/themeMode";

const settle = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );

describe("applyThemeNow", () => {
  afterEach(() => {
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-theme-switching");
  });

  it("suppresses colour transitions only for the frame that paints the new theme", async () => {
    applyThemeNow("dark");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(document.documentElement.hasAttribute("data-theme-switching")).toBe(true);

    await settle();
    expect(document.documentElement.hasAttribute("data-theme-switching")).toBe(false);
  });

  it("does not restart the transition window when the theme did not change", async () => {
    applyThemeNow("dark");
    await settle();
    applyThemeNow("dark");
    expect(document.documentElement.hasAttribute("data-theme-switching")).toBe(false);
  });
});
