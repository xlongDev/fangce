import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ImportSummary } from "@/features/library/ImportSummary";
import type { ImportOutcome } from "@/types/ipc";

const imported: ImportOutcome = { kind: "imported", path: "/books/a.epub", id: "a", title: "A" };
const failed: ImportOutcome = { kind: "failed", path: "/books/broken.epub", message: "文件损坏" };
const duplicate: ImportOutcome = {
  kind: "duplicate",
  path: "/books/三体.epub",
  id: "d1",
  title: "三体",
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ImportSummary — 导入结果", () => {
  it("stays until dismissed, even when everything landed", () => {
    const onClose = vi.fn();
    render(<ImportSummary outcomes={[imported]} onClose={onClose} />);

    expect(screen.getByText("1 本已导入")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(60_000));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("stays while there is a file that did not make it", () => {
    const onClose = vi.fn();
    render(<ImportSummary outcomes={[imported, failed]} onClose={onClose} />);

    act(() => vi.advanceTimersByTime(60_000));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText("broken.epub：文件损坏")).toBeInTheDocument();
  });

  it("opens the detail list of books already on the shelf", () => {
    const onClose = vi.fn();
    render(<ImportSummary outcomes={[imported, duplicate]} onClose={onClose} />);

    expect(screen.queryByText("三体")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看明细" }));
    expect(screen.getByText("三体")).toBeInTheDocument();
    // The summary already says 「1 本已在书架上」; no second heading for it.
    expect(screen.queryByText(/已在书架上 · /)).not.toBeInTheDocument();

    act(() => vi.advanceTimersByTime(60_000));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "收起明细" }));
    expect(screen.getByRole("button", { name: "查看明细" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("shows only the shelf title in the detail row, with the full path on hover", () => {
    const noisy: ImportOutcome = {
      kind: "duplicate",
      path: "/books/三国前夜_z_library_sk,1lib_sk,.epub",
      id: "d2",
      title: "三国前夜",
    };
    render(<ImportSummary outcomes={[noisy]} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "查看明细" }));

    const row = screen.getByTitle(/三国前夜/);
    expect(row).toHaveAttribute("title", "三国前夜\n/books/三国前夜_z_library_sk,1lib_sk,.epub");
    expect(row).toHaveTextContent("三国前夜");
    expect(screen.queryByText(/z_library_sk/)).not.toBeInTheDocument();
  });

  it("lists every failed book once expanded, not just the first three", () => {
    const failures: ImportOutcome[] = [1, 2, 3, 4].map((n) => ({
      kind: "failed",
      path: `/books/broken${n}.epub`,
      message: `原因${n}`,
    }));
    render(<ImportSummary outcomes={failures} onClose={vi.fn()} />);

    expect(screen.queryByText("broken4.epub：原因4")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看明细" }));
    expect(screen.getByText("broken4.epub：原因4")).toBeInTheDocument();
  });
});
