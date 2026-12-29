import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { GeneratedCover } from "@/features/library/GeneratedCover";

function groundOf(container: HTMLElement): string {
  return (
    container.querySelector<HTMLElement>("[data-generated-cover]")?.style.backgroundColor ?? ""
  );
}

describe("a typographic cover for a book without one", () => {
  it("paints the title once and stays out of the accessibility tree", () => {
    const { container } = render(<GeneratedCover id="book-1" title="冲问奇点的助跑" />);
    const cover = container.querySelector<HTMLElement>("[data-generated-cover]");
    expect(cover?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getAllByText("冲问奇点的助跑").length).toBe(1);
    // The narrow fallback is in the same DOM and hidden by a container query.
    expect(screen.getByText("冲")).toBeTruthy();
  });

  it("keeps a book's ground colour when its title changes", () => {
    const a = render(<GeneratedCover id="book-1" title="旧书名" />);
    const b = render(<GeneratedCover id="book-1" title="新书名" />);
    expect(groundOf(a.container)).toBe(groundOf(b.container));
  });

  it("spreads ids across every tone", () => {
    const tones = new Set(
      Array.from({ length: 40 }, (_, i) =>
        groundOf(render(<GeneratedCover id={`b-${i}`} title="书" />).container),
      ),
    );
    expect(tones.size).toBe(6);
  });
});
