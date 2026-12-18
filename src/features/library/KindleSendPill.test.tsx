import { act, fireEvent, render, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ipc", () => ({
  ipc: {},
  onKindleSendProgress: vi.fn(() => () => {}),
}));

import { KindleSendPill } from "@/features/library/KindleSendPill";
import { useKindleSend } from "@/stores/kindleSend";

const sending = {
  token: 1,
  requestId: "probe",
  total: 11,
  done: 3,
  messages: 1,
  status: "sending" as const,
  summary: null,
  error: null,
};

function pill(): HTMLElement | null {
  return document.querySelector("[data-kindle-send-pill]");
}

beforeEach(() => {
  act(() => {
    useKindleSend.setState({ run: { ...sending }, collapsed: false });
  });
});

describe("批量发送 Kindle 胶囊", () => {
  it("展开态显示进度线与已发封数，计数取已处理数", () => {
    render(<KindleSendPill />);
    const host = pill()!;
    const fill = host.querySelector<HTMLElement>(".spectrum-fill")!;

    expect(fill.style.getPropertyValue("--spectrum-progress")).toBe(`${(3 / 11) * 100}%`);
    expect(host.textContent).toContain("正在发送到 Kindle");
    expect(host.querySelector("[data-kindle-send-count]")?.textContent).toContain("3 / 11");
    expect(host.textContent).toContain("已发 1 封");
  });

  it("折叠后进度线消失、计数收起，只留纸飞机强调色", () => {
    act(() => {
      useKindleSend.setState({ collapsed: true });
    });
    render(<KindleSendPill />);
    const host = pill()!;

    expect(host.querySelector(".spectrum-track")).toBeNull();
    // 折叠靠 0fr + opacity，DOM 文本还在；断言样式而不是 textContent。
    const count = host.querySelector("[data-kindle-send-count]") as HTMLElement;
    expect(count.style.gridTemplateColumns).toBe("0fr");
    expect(host.querySelector("svg")?.classList.contains("text-accent")).toBe(true);
  });

  it("点折叠按钮收起，点胶囊本体展开", () => {
    render(<KindleSendPill />);
    fireEvent.click(within(pill()!).getByRole("button", { name: "折叠发送进度" }));
    expect(useKindleSend.getState().collapsed).toBe(true);

    fireEvent.click(pill()!.querySelector("[data-kindle-send-surface]")!);
    expect(useKindleSend.getState().collapsed).toBe(false);
  });

  it("终态显示摘要并能关闭，关闭后胶囊消失", () => {
    act(() => {
      useKindleSend.setState({
        run: {
          ...sending,
          status: "done",
          done: 11,
          messages: 2,
          summary: {
            total: 11,
            unique: 11,
            sent: 10,
            invalid: 1,
            failed: 0,
            duplicate: 0,
            messages: 2,
            configError: null,
            outcomes: [],
          },
        },
      });
    });
    render(<KindleSendPill />);
    const host = pill()!;

    expect(host.textContent).toContain("10 本已发送，分 2 封，1 本无效");
    // 摘要自带「已发送」语义，前面不许再拼一次；副行也不该复述计数。
    expect(host.textContent?.match(/已发送/g)).toHaveLength(1);
    expect(host.textContent).not.toContain("已处理");
    expect(host.getAttribute("data-kindle-send-done")).toBe("true");

    fireEvent.click(within(host).getByRole("button", { name: /关闭/ }));
    // AnimatePresence 会让退场节点多挂一帧；与 GuideBatchPill 一样断言 store。
    expect(useKindleSend.getState().run).toBeNull();
  });
});
