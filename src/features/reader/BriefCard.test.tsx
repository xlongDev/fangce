import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";

import { useReaderSettings } from "@/stores/reader";

import { BriefCard } from "./BriefCard";

const io = vi.hoisted(() => ({
  stream: null as ((delta: Record<string, unknown>) => void) | null,
  brief: vi.fn(async (_requestId: string, _bookId: string, _upto: number) => null),
  cancel: vi.fn(async (_requestId: string) => undefined),
  ready: [] as { summary: string }[],
}));

vi.mock("@/lib/ipc", () => ({
  isDesktopRuntime: true,
  ipc: { chapterBrief: io.brief, aiCancel: io.cancel },
  onAiStream: vi.fn(async (handler: (delta: Record<string, unknown>) => void) => {
    io.stream = handler;
    return undefined;
  }),
}));

vi.mock("@/hooks/useSummary", () => ({
  useChapterSummaries: () => ({ data: io.ready }),
}));

// The real control hides itself without a TtsHost; a stand-in lets the layout
// test see where the button actually sits.
vi.mock("@/components/common/AiSpeechButton", () => ({
  AiSpeechButton: ({ label }: { label?: string }) => <button type="button" aria-label={label} />,
}));

function delta(requestId: string, text: string | null, done = false, error: string | null = null) {
  return { requestId, text, done, error, citations: null };
}

beforeEach(() => {
  io.brief.mockClear();
  io.cancel.mockClear();
  io.stream = null;
  io.ready = [{ summary: "第 3 章的摘要。" }];
  useReaderSettings.setState({ briefAutoEnabled: true });
});

describe("BriefCard", () => {
  it("只在打开书和跨章时请求，同章进度变化不重烧", async () => {
    const { rerender } = render(<BriefCard bookId="b1" upto={3} />);
    await waitFor(() => expect(io.brief).toHaveBeenCalledTimes(1));
    expect(io.brief).toHaveBeenCalledWith(expect.any(String), "b1", 3);

    // A progress tick inside chapter 3 must not issue a second billed call.
    rerender(<BriefCard bookId="b1" upto={3} />);
    expect(io.brief).toHaveBeenCalledTimes(1);

    // Crossing into chapter 4 is a new question.
    rerender(<BriefCard bookId="b1" upto={4} />);
    await waitFor(() => expect(io.brief).toHaveBeenCalledTimes(2));
    expect(io.brief).toHaveBeenLastCalledWith(expect.any(String), "b1", 4);
  });

  it("摘要补齐后自动请求一次，不必手动翻章", async () => {
    io.ready = [];
    const { rerender } = render(<BriefCard bookId="b1" upto={3} />);
    expect(io.brief).not.toHaveBeenCalled();

    // The summary build publishes new rows; the card must wake up on its own.
    io.ready = [{ summary: "" }, { summary: "第 3 章的摘要。" }];
    rerender(<BriefCard bookId="b1" upto={3} />);
    await waitFor(() => expect(io.brief).toHaveBeenCalledTimes(1));
    expect(io.brief).toHaveBeenCalledWith(expect.any(String), "b1", 3);

    // A refresh with the same count is not new material.
    rerender(<BriefCard bookId="b1" upto={3} />);
    expect(io.brief).toHaveBeenCalledTimes(1);
  });

  it("卡片用高密度玻璃，正文不能透上来", async () => {
    render(<BriefCard bookId="b1" upto={0} />);
    await waitFor(() => expect(io.stream).not.toBeNull());
    const requestId = io.brief.mock.calls[0]![0];
    act(() => io.stream?.(delta(requestId, "三句前情。", true)));
    const card = await screen.findByText("续读简报");
    const pane = card.closest(".glass-liquid");
    expect(pane).not.toBeNull();
    expect(pane?.className).toContain("[--liquid-density:96%]");
  });

  it("朗读与关闭按钮只在标题行，正文独占整行", async () => {
    render(<BriefCard bookId="b1" upto={0} />);
    await waitFor(() => expect(io.stream).not.toBeNull());
    const requestId = io.brief.mock.calls[0]![0];
    act(() => io.stream?.(delta(requestId, "三句前情。", true)));

    const label = await screen.findByText("续读简报");
    const speech = screen.getByLabelText("朗读续读简报");
    const close = screen.getByLabelText("关闭续读简报");
    const body = screen.getByText("三句前情。");
    // Both controls sit on the title row, never in the paragraph's row:
    // that gutter was the whole reason the text was hard to read.
    expect(speech.parentElement?.parentElement).toBe(label.parentElement);
    expect(close.parentElement?.parentElement).toBe(label.parentElement);
    expect(body.parentElement).not.toBe(speech.parentElement);
    expect(body.parentElement).not.toBe(close.parentElement);
  });

  it("关掉自动简报就不发请求，重新打开才发一次", async () => {
    act(() => useReaderSettings.setState({ briefAutoEnabled: false }));
    render(<BriefCard bookId="b1" upto={3} />);
    expect(io.brief).not.toHaveBeenCalled();

    act(() => useReaderSettings.setState({ briefAutoEnabled: true }));
    await waitFor(() => expect(io.brief).toHaveBeenCalledTimes(1));

    const requestId = io.brief.mock.calls[0]![0];
    act(() => io.stream?.(delta(requestId, "三句前情。", true)));
    expect(await screen.findByText("续读简报")).toBeTruthy();

    // Switching off also takes down a card that is already on screen.
    act(() => useReaderSettings.setState({ briefAutoEnabled: false }));
    await waitFor(() => expect(screen.queryByText("续读简报")).toBeNull());
    expect(io.brief).toHaveBeenCalledTimes(1);
  });

  it("关掉开关立刻断流，且不会误杀下一次请求", async () => {
    const { rerender } = render(<BriefCard bookId="b1" upto={3} />);
    await waitFor(() => expect(io.brief).toHaveBeenCalledTimes(1));
    const first = io.brief.mock.calls[0]![0];

    // Still streaming when the reader switches it off.
    act(() => useReaderSettings.setState({ briefAutoEnabled: false }));
    expect(io.cancel).toHaveBeenCalledWith(first);

    // Re-opening starts a new turn; a late delta from the old one must not
    // have its id reused to cancel this new one.
    act(() => useReaderSettings.setState({ briefAutoEnabled: true }));
    await waitFor(() => expect(io.brief).toHaveBeenCalledTimes(2));
    const second = io.brief.mock.calls[1]![0];
    act(() => useReaderSettings.setState({ briefAutoEnabled: false }));
    expect(io.cancel).toHaveBeenLastCalledWith(second);

    rerender(<BriefCard bookId="b1" upto={3} />);
    expect(io.cancel).toHaveBeenCalledTimes(2);
  });

  it("模型未配置时静默，不弹错误卡", async () => {
    render(<BriefCard bookId="b1" upto={0} />);
    await waitFor(() => expect(io.stream).not.toBeNull());
    const requestId = io.brief.mock.calls[0]![0];
    // An unconfigured command arrives as done+error on the same stream.
    io.stream?.(delta(requestId, null, true, "还没有配置"));
    await waitFor(() => expect(screen.queryByText("续读简报")).toBeNull());
  });
});
