import { act, fireEvent, render, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ipc", () => ({
  ipc: {},
  isDesktopRuntime: false,
  onLibraryMigrationProgress: vi.fn(() => () => {}),
  onLibraryCleanupProgress: vi.fn(() => () => {}),
}));
vi.mock("@/stores/toasts", () => ({ showToast: vi.fn() }));

import { LibraryMigrationPill } from "@/features/library/LibraryMigrationPill";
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

function pill(): HTMLElement | null {
  return document.querySelector("[data-library-migration-pill]");
}

function mount(client: QueryClient) {
  return render(
    <QueryClientProvider client={client}>
      <LibraryMigrationPill />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  act(() => {
    useLibraryMigration.setState({
      run: { ...running },
      background: true,
      foregroundOpen: false,
      collapsed: false,
      detailsOpen: false,
    });
  });
});

describe("书库迁移进度胶囊", () => {
  it("没点后台运行时不显示：进度留在前台对话框", () => {
    act(() => {
      useLibraryMigration.setState({ background: false });
    });
    mount(new QueryClient());
    expect(pill()).toBeNull();
  });

  it("展开态按内容自适应、显示计数与进度，不显示逐本变化的书名", () => {
    const client = new QueryClient();
    mount(client);
    const host = pill()!;
    const fill = host.querySelector<HTMLElement>(".spectrum-fill")!;

    expect(fill.style.getPropertyValue("--spectrum-progress")).toBe(`${(3 / 11) * 100}%`);
    expect(host.textContent).toContain("正在复制进书库");
    expect(host.textContent).not.toContain("三体");
    expect(host.querySelector("[data-library-migration-count]")?.textContent).toContain("3 / 11");
    expect(host.querySelector("[data-library-migration-surface]")?.className).toContain(
      "max-w-[min(86vw,440px)]",
    );
  });

  it("转为原地读时显示对应标题，运行中可返回前台", () => {
    act(() => {
      useLibraryMigration.setState({ run: { ...running, kind: "out" } });
    });
    mount(new QueryClient());
    const host = pill()!;
    expect(host.textContent).toContain("正在转为原地读");

    fireEvent.click(within(host).getByRole("button", { name: "返回前台" }));
    expect(useLibraryMigration.getState()).toMatchObject({
      foregroundOpen: true,
      background: false,
    });
  });

  it("折叠后进度线消失、计数收起，点胶囊本体展开", () => {
    act(() => {
      useLibraryMigration.setState({ collapsed: true });
    });
    mount(new QueryClient());
    const host = pill()!;

    expect(host.querySelector(".spectrum-track")).toBeNull();
    const count = host.querySelector("[data-library-migration-count]") as HTMLElement;
    expect(count.style.gridTemplateColumns).toBe("0fr");
    expect(host.querySelector("svg")?.classList.contains("text-accent")).toBe(true);

    fireEvent.click(host.querySelector("[data-library-migration-surface]")!);
    expect(useLibraryMigration.getState().collapsed).toBe(false);
  });

  it("终态显示摘要、刷新书架并可关闭，有失败时给详情入口", () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    act(() => {
      useLibraryMigration.setState({ run: { ...running, status: "running", done: 11 } });
    });
    const view = mount(client);
    act(() => {
      useLibraryMigration.setState({
        run: {
          ...running,
          status: "done",
          done: 11,
          outcome: { copied: 8, skipped: 0, missing: [], failed: ["斯通纳：目标位置已有同名文件"] },
        },
      });
    });
    const host = pill()!;

    expect(host.textContent).toContain("已复制进书库");
    expect(host.textContent).toContain("1 本失败");
    expect(host.getAttribute("data-library-migration-done")).toBe("true");
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["books"] });

    fireEvent.click(within(host).getByRole("button", { name: /查看详情/ }));
    expect(useLibraryMigration.getState().detailsOpen).toBe(true);

    fireEvent.click(within(host).getByRole("button", { name: /关闭/ }));
    expect(useLibraryMigration.getState().run).toBeNull();
    view.unmount();
  });
});
