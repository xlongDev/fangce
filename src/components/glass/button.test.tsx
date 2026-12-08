import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { GlassButton } from "./button";

/**
 * 霞 has exactly one contract at this level, and it is the one both carriers
 * depend on: the halo is drawn only when the caller says a model is working.
 *
 * The rim itself is CSS (`ai-live::after`) and the bloom is CSS
 * (`ai-halo::before`), so a jsdom test cannot see either pixel. What it can
 * see — and what would silently rot — is the pairing: a live button must carry
 * the host class *and* mount the extra node, because `mask` is applied after
 * `filter` and the two cannot be collapsed back into one element. Drop the
 * span and the glow disappears with every test still green.
 */
describe("GlassButton", () => {
  it("draws no spectrum at rest", () => {
    render(<GlassButton>生成导读</GlassButton>);
    const button = screen.getByRole("button", { name: "生成导读" });
    expect(button.className).not.toContain("ai-live");
    expect(button.querySelector(".ai-halo")).toBeNull();
  });

  it("mounts the bloom layer and the rim class while live", () => {
    const { container } = render(<GlassButton live>停止</GlassButton>);
    const button = screen.getByRole("button", { name: "停止" });
    expect(button.className).toContain("ai-live");
    // Decorative only: it must never reach the accessibility tree, and it must
    // never become a second flex child that shifts the label.
    const halo = button.querySelector(".ai-halo");
    expect(halo).not.toBeNull();
    expect(halo?.getAttribute("aria-hidden")).toBe("true");
    expect(container.textContent).toBe("停止");
  });
});
