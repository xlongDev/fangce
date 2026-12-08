import { act, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ipc", () => ({
  ipc: {},
  onAiStream: vi.fn(() => () => {}),
}));

import { GuideBatchPill } from "@/features/library/GuideBatchPill";
import { useGuideBatch, type GuideBatchRun } from "@/stores/guideBatch";

const running: GuideBatchRun = {
  total: 7,
  index: 1,
  title: "样书",
  generated: 0,
  failed: [],
  status: "running",
};

function pill(): HTMLElement | null {
  return document.querySelector("[data-guide-batch-pill]");
}

beforeEach(() => {
  act(() => {
    useGuideBatch.setState({ run: { ...running }, collapsed: false });
  });
});

describe("批量导读胶囊的霞光", () => {
  it("展开态有进度线，sparkle 退回次要墨色", () => {
    render(<GuideBatchPill />);
    const host = pill()!;
    const fill = host.querySelector<HTMLElement>(".spectrum-fill");
    expect(fill).not.toBeNull();
    expect(fill?.style.getPropertyValue("--spectrum-progress")).toBe("0%");

    const sparkle = host.querySelector("svg");
    expect(sparkle?.classList.contains("text-text-2")).toBe(true);
    expect(sparkle?.classList.contains("text-accent")).toBe(false);
  });

  it("进度取已完成数，不是当前序号", () => {
    act(() => {
      useGuideBatch.setState({ run: { ...running, index: 3, generated: 2 } });
    });
    render(<GuideBatchPill />);

    const fill = pill()!.querySelector<HTMLElement>(".spectrum-fill")!;
    const percent = parseFloat(fill.style.getPropertyValue("--spectrum-progress"));
    expect(percent).toBeCloseTo((2 / 7) * 100, 1);
  });

  it("折叠态保持原样：没有进度线，sparkle 仍是强调色", () => {
    act(() => {
      useGuideBatch.setState({ collapsed: true });
    });
    render(<GuideBatchPill />);
    const host = pill()!;

    expect(host.querySelector(".spectrum-track")).toBeNull();
    const sparkle = host.querySelector("svg");
    expect(sparkle?.classList.contains("text-accent")).toBe(true);
  });
});
