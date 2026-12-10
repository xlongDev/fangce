import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ipc", () => ({
  onBackupProgress: vi.fn(() => Promise.resolve(undefined)),
}));

import { BackupRunPill } from "@/features/settings/BackupRunPill";
import { useBackupRun } from "@/stores/backupRun";
import type { BackupProgress } from "@/lib/bindings";

const event = (total: number): BackupProgress => ({
  runId: "run",
  phase: "files",
  done: 4,
  total,
  bytesDone: 40,
  bytesTotal: total > 0 ? 100 : 0,
  label: "正在打包书库文件…",
});

beforeEach(() => {
  useBackupRun.setState({ progress: null, result: null, collapsed: false, ignoredRunIds: [] });
});

describe("备份进度胶囊", () => {
  it("显示阶段、计数和字节，可数阶段走确定进度", () => {
    act(() => useBackupRun.getState().report(event(10)));
    render(<BackupRunPill />);

    expect(screen.getByText("正在打包书库文件…")).toBeTruthy();
    expect(screen.getByText("4 / 10")).toBeTruthy();
    expect(screen.getByText("40 B / 100 B")).toBeTruthy();
    const bar = document.querySelector("progress");
    expect(bar?.getAttribute("value")).toBe("4");
    expect(bar?.getAttribute("max")).toBe("10");
  });

  it("没有分子的阶段保持不定进度，不编一个百分比", () => {
    act(() => useBackupRun.getState().report(event(0)));
    render(<BackupRunPill />);

    const bar = document.querySelector("progress");
    expect(bar?.getAttribute("value")).toBeNull();
    expect(bar?.getAttribute("max")).toBeNull();
  });

  it("文字与计数宽度固定，数字增长只换文字不撑宽胶囊", () => {
    act(() => useBackupRun.getState().report(event(10)));
    render(<BackupRunPill />);

    expect(screen.getByText("正在打包书库文件…").parentElement?.style.width).toBe("188px");
    expect(screen.getByText("4 / 10").className).toContain("w-[64px]");

    act(() => useBackupRun.getState().report(event(6699)));
    expect(screen.getByText("4 / 6699")).toBeTruthy();
    expect(screen.getByText("正在打包书库文件…").parentElement?.style.width).toBe("188px");
    expect(screen.getByText("4 / 6699").className).toContain("w-[64px]");
  });

  it("完成后变成可关闭的结果条，不再显示进度", () => {
    act(() => useBackupRun.getState().report(event(10)));
    const { rerender } = render(<BackupRunPill />);

    act(() =>
      useBackupRun
        .getState()
        .finish({ tone: "success", title: "备份完成", detail: "已备份 4 个文件。" }),
    );
    rerender(<BackupRunPill />);

    expect(screen.getByText("备份完成")).toBeTruthy();
    expect(screen.getByText("已备份 4 个文件。")).toBeTruthy();
    expect(document.querySelector("progress")).toBeNull();
    expect(document.querySelector("[data-backup-run-done]")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(useBackupRun.getState().result).toBeNull();
  });

  it("书单导出复用同一胶囊时，文案说书单不说备份", () => {
    act(() => useBackupRun.getState().report({ ...event(0), label: "正在导出书单…" }));
    render(<BackupRunPill />);

    expect(screen.getByRole("button", { name: "折叠书单进度" })).toBeTruthy();
    act(() =>
      useBackupRun
        .getState()
        .finish({ tone: "success", title: "书单已导出", detail: "已导出 3 本书。" }),
    );
    expect(screen.getByRole("button", { name: "折叠书单结果" })).toBeTruthy();
  });

  it("与其它通知条一样可折叠，点折叠徽章可展开", () => {
    act(() => useBackupRun.getState().report(event(10)));
    render(<BackupRunPill />);

    // Fixed width sits on the inner box; the grid child itself must stay free
    // to collapse to 0fr, otherwise the badge stays a long empty rectangle.
    expect(screen.getByText("正在打包书库文件…").parentElement?.parentElement?.style.width).toBe(
      "",
    );

    fireEvent.click(screen.getByRole("button", { name: "折叠备份进度" }));
    expect(useBackupRun.getState().collapsed).toBe(true);
    const surface = document.querySelector("[data-backup-run-surface]");
    expect(surface?.getAttribute("role")).toBe("button");
    expect(surface?.getAttribute("aria-label")).toBe("展开备份进度");

    if (surface) {
      fireEvent.mouseEnter(surface);
      // Hover peek must hug the icon like the other badges; the 64px column is
      // only for the expanded pill's stable width.
      expect(screen.getByText("4 / 10").className).not.toContain("w-[64px]");
      fireEvent.click(surface);
    }
    expect(useBackupRun.getState().collapsed).toBe(false);
    expect(screen.getByRole("button", { name: "折叠备份进度" })).toBeTruthy();
  });
});
