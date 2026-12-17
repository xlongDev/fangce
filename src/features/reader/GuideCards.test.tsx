import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { GuideCards } from "./GuideCards";
import type * as Ipc from "@/lib/ipc";
import type { ChapterSummary, GraphEntity, Timeline_Serialize } from "@/types/ipc";

// The hooks are the seam. Everything the cards do is: read what the library
// already has, say what is missing, open the panel that owns it, or run the one
// job that costs a call.
const { summaries, graph, timeline } = vi.hoisted(() => ({
  summaries: { data: [] as ChapterSummary[], isPending: false },
  graph: {
    queryArgs: [] as unknown[],
    status: { data: { entities: 0, relations: 0, model: "" } },
    view: { data: { entities: [] as GraphEntity[], relations: [] } },
  },
  timeline: {
    timeline: null as Timeline_Serialize | null,
    stale: false,
    pending: false,
    running: false,
    error: null as string | null,
    generate: vi.fn(),
    cancel: vi.fn(),
  },
}));
vi.mock("@/hooks/useSummary", () => ({ useChapterSummaries: () => summaries }));
vi.mock("@/hooks/useGraph", () => ({
  useGraphStatus: () => graph.status,
  useGraphQuery: (...args: unknown[]) => {
    graph.queryArgs = args;
    return graph.view;
  },
}));
vi.mock("@/hooks/useTimeline", () => ({ useTimeline: () => timeline }));
// The card only offers 生成 where a model can actually be called.
vi.mock("@/lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof Ipc>()),
  isDesktopRuntime: true,
}));

function mount() {
  const open = vi.fn();
  render(<GuideCards bookId="b1" maxChapter={null} onOpenPanel={open} />);
  return open;
}

function rows(): ChapterSummary[] {
  return [
    { idx: 0, title: "第一章", summary: "林昭进了大殿。", createdAt: 1, chars: 3000 },
    { idx: 1, title: "第二章", summary: "", createdAt: 0, chars: 2800 },
    { idx: 2, title: "第三章", summary: "他离开了。", createdAt: 1, chars: 2500 },
    { idx: 3, title: "第四章", summary: "雨停了。", createdAt: 1, chars: 2100 },
  ];
}

function events(count: number): Timeline_Serialize {
  return {
    events: Array.from({ length: count }, (_, index) => ({
      event: `事件${index + 1}`,
      chapterRef: `第 ${index + 1} 章`,
      descriptions: [`细节${index + 1}`],
    })),
  };
}

function people(): GraphEntity[] {
  return [
    { name: "林昭", kind: "人物", mentions: 40 },
    { name: "沈砚", kind: "人物", mentions: 22 },
    { name: "大殿", kind: "地点", mentions: 18 },
    { name: "阿禾", kind: "人物", mentions: 9 },
  ];
}

describe("GuideCards", () => {
  beforeEach(() => {
    summaries.data = [];
    summaries.isPending = false;
    graph.status.data = { entities: 0, relations: 0, model: "" };
    graph.view.data = { entities: [], relations: [] };
    graph.queryArgs = [];
    timeline.timeline = null;
    timeline.stale = false;
    timeline.running = false;
    timeline.error = null;
    timeline.generate.mockClear();
    timeline.cancel.mockClear();
  });

  it("counts the summaries the library has and previews the outline in order", () => {
    summaries.data = rows();
    mount();

    expect(screen.getByText("3 / 4 章")).toBeTruthy();
    expect(screen.getByText("1. 第一章")).toBeTruthy();
    expect(screen.getByText("2. 第二章")).toBeTruthy();
    // The fourth chapter is past the preview; the count still says it exists.
    expect(screen.queryByText("4. 第四章")).toBeNull();
  });

  it("keeps a chapter with no summary in the outline rather than hiding it", () => {
    summaries.data = rows();
    mount();

    // Hiding the hole would make 「3 / 4 章」 look like a full outline.
    expect(screen.getByText("还没有摘要")).toBeTruthy();
    expect(screen.getByText("2. 第二章")).toBeTruthy();
  });

  it("says there are no summaries instead of three blank rows", () => {
    const blank = rows();
    for (const row of blank) {
      row.summary = "";
      row.createdAt = 0;
    }
    summaries.data = blank;
    mount();

    expect(screen.getByText("章节摘要完成后生成全书大纲。")).toBeTruthy();
  });

  it("lists the cast by mentions and skips the places", () => {
    summaries.data = rows();
    graph.status.data = { entities: 4, relations: 6, model: "m" };
    graph.view.data = { entities: people(), relations: [] };
    mount();

    expect(screen.getByText("3 人")).toBeTruthy();
    expect(screen.getByText("林昭 · 沈砚 · 阿禾")).toBeTruthy();
  });

  it("sends the reader to the panel that owns each card", async () => {
    const user = userEvent.setup();
    summaries.data = rows();
    graph.status.data = { entities: 4, relations: 6, model: "m" };
    graph.view.data = { entities: people(), relations: [] };
    const open = mount();

    await user.click(screen.getByRole("button", { name: /打开章节摘要/ }));
    expect(open).toHaveBeenCalledWith("summary");

    await user.click(screen.getByRole("button", { name: /打开角色卡/ }));
    expect(open).toHaveBeenCalledWith("characters");
  });

  it("caps the cast at the reader's chapter when 防剧透 is on", () => {
    graph.status.data = { entities: 4, relations: 6, model: "m" };
    graph.view.data = { entities: people(), relations: [] };

    render(<GuideCards bookId="b1" maxChapter={3} onOpenPanel={vi.fn()} />);

    // The character panel uses the same inclusive cap; its query key contains
    // the chapter, so turning a page refetches rather than replaying a cast
    // that was read at a later boundary.
    expect(graph.queryArgs).toEqual(["b1", null, 3]);
  });

  it("offers extraction, not an empty character wall, when there is no graph", async () => {
    const user = userEvent.setup();
    summaries.data = rows();
    const open = mount();

    expect(screen.getByText(/知识图谱构建完成后展示角色卡与人物关系/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /去抽取/ }));
    expect(open).toHaveBeenCalledWith("graph");
  });

  it("states the rule before it spends a call: no dates are invented", () => {
    mount();
    expect(screen.getByText(/日期仅取自原文/)).toBeTruthy();
  });

  it("counts the events and shows the chapter each one came from", () => {
    timeline.timeline = events(3);
    mount();

    expect(screen.getByText("3 个事件")).toBeTruthy();
    expect(screen.getByText("事件1")).toBeTruthy();
    expect(screen.getByText("第 1 章")).toBeTruthy();
    expect(screen.getByText("细节1")).toBeTruthy();
  });

  it("folds the tail of a long timeline instead of burying the cards below", () => {
    timeline.timeline = events(7);
    mount();

    expect(screen.queryByText("事件7")).toBeNull();
    expect(screen.getByRole("button", { name: /展开全部 7 个/ })).toBeTruthy();
  });

  it("wears 霞 while it runs, and the same control stops it", async () => {
    const user = userEvent.setup();
    timeline.running = true;
    mount();

    const stop = screen.getByRole("button", { name: /停止/ });
    // The rim is the signal that a job is running; it must be on this control
    // and not on the card, which has no rim to light.
    expect(stop.className).toContain("ai-live");
    expect(screen.getByText("正在读章节开头…")).toBeTruthy();

    await user.click(stop);
    expect(timeline.cancel).toHaveBeenCalled();
  });

  it("shows the provider's own words when the call fails", () => {
    timeline.error = "时间线的格式不对：expected value at line 1";
    mount();
    expect(screen.getByText(/时间线的格式不对/)).toBeTruthy();
  });
});
