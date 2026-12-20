import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";

import { FoliateSearchPanel } from "./FoliateSearchPanel";

describe("FoliateSearchPanel", () => {
  it("opens with the caret in the field, ready to type", async () => {
    render(<FoliateSearchPanel onSearch={vi.fn()} onPick={vi.fn()} />);
    const input = screen.getByRole("textbox", { name: "搜索正文" });
    await waitFor(() => expect(document.activeElement).toBe(input));
  });

  it("focuses without scrolling the sliding drawer into view", async () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    try {
      render(<FoliateSearchPanel onSearch={vi.fn()} onPick={vi.fn()} />);
      const input = screen.getByRole("textbox", { name: "搜索正文" });
      await waitFor(() => expect(document.activeElement).toBe(input));
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    } finally {
      focus.mockRestore();
    }
  });

  it("uses a professional description before any query", () => {
    render(<FoliateSearchPanel onSearch={vi.fn()} onPick={vi.fn()} />);
    expect(screen.getByText(/检索当前书籍/)).toBeTruthy();
    expect(screen.getByText(/定位至对应位置/)).toBeTruthy();
  });

  it("marks a hit with the liquid-glass search class", async () => {
    render(
      <FoliateSearchPanel
        onSearch={vi
          .fn()
          .mockResolvedValue([
            { cfi: "epubcfi(/6/1)", label: "第 1 节", pre: "前文", match: "命中", post: "后文" },
          ])}
        onPick={vi.fn()}
        initialQuery="命中"
      />,
    );
    const mark = await screen.findByText("命中");
    expect(mark.tagName).toBe("MARK");
    expect(mark.className).toContain("search-hit");
  });
});
