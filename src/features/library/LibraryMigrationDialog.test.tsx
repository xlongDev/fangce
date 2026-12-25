import { act, fireEvent, render, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ipc", () => ({
  ipc: {},
  isDesktopRuntime: false,
  onLibraryMigrationProgress: vi.fn(() => () => {}),
  onLibraryCleanupProgress: vi.fn(() => () => {}),
}));
vi.mock("@/stores/toasts", () => ({ showToast: vi.fn() }));

import { LibraryMigrationDialog } from "@/features/library/LibraryMigrationDialog";
import { useLibraryMigration, type LibraryMigrationRun } from "@/stores/libraryMigration";

const running: LibraryMigrationRun = {
  token: 1,
  requestId: "probe",
  kind: "into",
  total: 11,
  done: 3,
  title: "三体",
  status: "running",
  outcome: null,
  error: null,
};

function dialog(): HTMLElement | null {
  return document.querySelector("[role='dialog']");
}

beforeEach(() => {
  act(() => {
    useLibraryMigration.setState({
      run: { ...running },
      foregroundOpen: true,
      background: false,
      collapsed: false,
      detailsOpen: false,
    });
  });
});

describe("书库迁移前台对话框", () => {
  it("默认显示逐本进度与当前书名，点后台运行把进度交给胶囊", () => {
    render(<LibraryMigrationDialog />);
    const host = dialog()!;
    const fill = host.querySelector<HTMLElement>(".spectrum-fill")!;

    expect(fill.style.getPropertyValue("--spectrum-progress")).toBe(`${(3 / 11) * 100}%`);
    expect(host.textContent).toContain("正在复制进书库");
    expect(host.textContent).toContain("三体");
    expect(host.textContent).toContain("3 / 11");

    fireEvent.click(within(host).getByRole("button", { name: "后台运行" }));
    expect(useLibraryMigration.getState()).toMatchObject({
      foregroundOpen: false,
      background: true,
    });
  });

  it("终态列出失败明细", () => {
    act(() => {
      useLibraryMigration.setState({
        run: {
          ...running,
          status: "done",
          done: 11,
          outcome: {
            copied: 8,
            skipped: 0,
            missing: ["失联的书"],
            failed: ["斯通纳：目标位置已有同名文件", "百年孤独：目标位置已有同名文件"],
          },
        },
      });
    });
    render(<LibraryMigrationDialog />);
    fireEvent.click(within(dialog()!).getByRole("button", { name: /查看详情/ }));

    expect(useLibraryMigration.getState().detailsOpen).toBe(true);
    const details = document.querySelectorAll("[role='dialog']")[1]!;
    expect(details.textContent).toContain("失联的书");
    expect(details.textContent).toContain("斯通纳：目标位置已有同名文件");
    expect(details.textContent).toContain("百年孤独：目标位置已有同名文件");
  });
});
