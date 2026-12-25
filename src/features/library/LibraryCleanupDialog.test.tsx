import { act, fireEvent, render, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ipc", () => ({
  ipc: {},
  isDesktopRuntime: true,
  onLibraryCleanupProgress: vi.fn(() => () => {}),
}));
vi.mock("@/stores/toasts", () => ({ showToast: vi.fn() }));

import { LibraryCleanupDialog, LibraryCleanupPill } from "@/features/library/LibraryCleanupDialog";
import { useLibraryCleanup, type LibraryCleanupRun } from "@/stores/libraryCleanup";

const running: LibraryCleanupRun = {
  token: 1,
  requestId: "probe",
  total: 10,
  done: 3,
  title: "三体",
  bytes: 2048,
  status: "running",
  outcome: null,
  error: null,
};

function dialog(): HTMLElement | null {
  return document.querySelector("[role='dialog']");
}

beforeEach(() => {
  act(() => {
    useLibraryCleanup.setState({
      preview: {
        cleanable: 10,
        bytes: 1024 * 1024,
        skipped: 1,
        reasons: ["失联的书：外置文件缺失或大小不符"],
      },
      inspecting: false,
      confirmOpen: true,
      foregroundOpen: false,
      background: false,
      run: null,
    });
  });
});

describe("书库副本清理界面", () => {
  it("确认页展示可清理数量、释放大小与跳过原因", () => {
    render(<LibraryCleanupDialog />);
    const host = dialog()!;
    expect(host.textContent).toContain("可清理 10 本");
    expect(host.textContent).toContain("失联的书");
    expect(within(host).getByRole("button", { name: /清理 10 本/ })).toBeTruthy();
  });

  it("无预检通过的书时禁用清理按钮", () => {
    act(() => {
      useLibraryCleanup.setState({ preview: { cleanable: 0, bytes: 0, skipped: 2, reasons: [] } });
    });
    render(<LibraryCleanupDialog />);
    expect(
      (within(dialog()!).getByRole("button", { name: /清理 0 本/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("前台进度可切后台，胶囊可返回前台", () => {
    act(() => {
      useLibraryCleanup.setState({ confirmOpen: false, foregroundOpen: true, run: { ...running } });
    });
    render(
      <>
        <LibraryCleanupDialog />
        <LibraryCleanupPill />
      </>,
    );
    const host = dialog()!;
    expect(host.textContent).toContain("正在清理书库副本");
    expect(host.textContent).toContain("三体");
    expect(host.textContent).toContain("3 / 10");

    fireEvent.click(within(host).getByRole("button", { name: "后台运行" }));
    expect(useLibraryCleanup.getState()).toMatchObject({ foregroundOpen: false, background: true });

    const pill = document.querySelector("[data-library-cleanup-pill]")!;
    fireEvent.click(
      within(pill as HTMLElement).getByRole("button", { name: "返回前台", hidden: true }),
    );
    expect(useLibraryCleanup.getState()).toMatchObject({ foregroundOpen: true, background: false });
  });
});
