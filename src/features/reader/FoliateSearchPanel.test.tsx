import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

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

  it("offers a clear-marks button once there are hits, and disables it after clearing", async () => {
    const onClearMarks = vi.fn();
    const props = {
      onSearch: vi
        .fn()
        .mockResolvedValue([
          { cfi: "epubcfi(/6/1)", label: "第 1 节", pre: "前文", match: "命中", post: "后文" },
        ]),
      onPick: vi.fn(),
      onClearMarks,
      initialQuery: "命中",
    };
    const { unmount } = render(<FoliateSearchPanel {...props} />);
    await screen.findByText("命中");
    const button = screen.getByRole("button", { name: "清除标记" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    button.click();
    expect(onClearMarks).toHaveBeenCalledTimes(1);

    unmount();
    render(<FoliateSearchPanel {...props} marksHidden />);
    await screen.findByText("命中");
    expect((screen.getByRole("button", { name: "清除标记" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("does not show clear-marks before a query, even when the callback exists", () => {
    render(<FoliateSearchPanel onSearch={vi.fn()} onPick={vi.fn()} onClearMarks={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "清除标记" })).toBeNull();
  });

  it("reports the query so a closed-and-reopened drawer can restore it", async () => {
    const user = userEvent.setup();
    const onNeedleChange = vi.fn();
    const onSearch = vi
      .fn()
      .mockResolvedValue([
        { cfi: "epubcfi(/6/1)", label: "第 1 节", pre: "前文", match: "系统思维", post: "后文" },
      ]);
    const { unmount } = render(
      <FoliateSearchPanel
        onSearch={onSearch}
        onPick={vi.fn()}
        onNeedleChange={onNeedleChange}
        onClearMarks={vi.fn()}
      />,
    );
    await user.type(screen.getByRole("textbox", { name: "搜索正文" }), "系统思维");
    expect(onNeedleChange).toHaveBeenLastCalledWith("系统思维");
    await screen.findByText("系统思维");

    // 抽屉关闭即卸载；页面把回传的词作为 initialQuery 交给新挂载的面板。
    unmount();
    render(
      <FoliateSearchPanel
        onSearch={onSearch}
        onPick={vi.fn()}
        onNeedleChange={onNeedleChange}
        onClearMarks={vi.fn()}
        initialQuery="系统思维"
      />,
    );
    expect((screen.getByRole("textbox", { name: "搜索正文" }) as HTMLInputElement).value).toBe(
      "系统思维",
    );
    expect(await screen.findByText("系统思维")).toBeTruthy();
    expect(screen.getByRole("button", { name: "清除标记" })).toBeTruthy();
  });
});
