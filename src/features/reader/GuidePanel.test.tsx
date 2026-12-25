import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";

import { GuidePanel } from "./GuidePanel";

// The hook and the query are the seams: the panel either reads a cached guide
// or waits for the reader to ask. Both are cheap to state here.
const { chat, state, queryClient, warmSpeechTexts } = vi.hoisted(() => ({
  chat: {
    text: "",
    streaming: false,
    error: null as string | null,
    citations: [],
    sendDigest: vi.fn(async () => {}),
    cancel: vi.fn(),
  },
  state: {
    guide: null as { text: string; stale: boolean } | null,
    spoilerSafe: false,
  },
  queryClient: { invalidateQueries: vi.fn() },
  warmSpeechTexts: vi.fn(),
}));
vi.mock("@/hooks/useAi", () => ({
  useAiConfig: () => ({ data: { spoilerSafe: state.spoilerSafe } }),
}));
vi.mock("@/features/reader/tts", () => ({
  useSpeechVoices: () => ({
    voices: [{ uri: "edge:zh-CN-YunjianNeural", name: "云健", lang: "zh-CN", engine: "edge" }],
    edgeError: null,
  }),
}));
vi.mock("@/features/reader/nextChapterSpeech", () => ({
  warmSpeechTexts: (...args: unknown[]) => warmSpeechTexts(...args),
}));
vi.mock("@tanstack/react-query", () => ({
  // Keyed, because the panel renders the guide cards too: one blanket `data`
  // fed the outline a list of guide rows and React complained about missing
  // keys. Only the single-book guide query answers here.
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) =>
    queryKey[0] === "ai" && queryKey[1] === "guide" ? { data: state.guide } : { data: [] },
  useQueryClient: () => queryClient,
}));

/** Where the reader ended up, hash included — the hash is the whole point. */
function Probe() {
  const location = useLocation();
  return <span data-testid="location">{location.pathname + location.hash}</span>;
}

function mount() {
  render(
    <MemoryRouter initialEntries={["/reader"]}>
      <GuidePanel bookId="b1" chapterIdx={4} chat={chat} onOpenPanel={() => {}} />
      <Probe />
    </MemoryRouter>,
  );
}

const location = () => screen.getByTestId("location").textContent;

describe("GuidePanel", () => {
  beforeEach(() => {
    chat.text = "";
    chat.streaming = false;
    chat.error = null;
    chat.sendDigest.mockClear();
    chat.cancel.mockClear();
    state.guide = null;
    state.spoilerSafe = false;
    queryClient.invalidateQueries.mockClear();
    warmSpeechTexts.mockClear();
  });

  it("separates the provider's verdict from its advice", () => {
    // The backend writes failures as "结论，建议"; a red paragraph of both at
    // once is what the reader was squinting at.
    chat.error = "API Key 被拒绝，检查 Key 是否正确或已过期（HTTP 401）";
    mount();

    expect(screen.getByText("API Key 被拒绝")).toBeTruthy();
    expect(screen.getByText("检查 Key 是否正确或已过期（HTTP 401）")).toBeTruthy();
  });

  it("sends the reader to the AI group rather than the top of settings", async () => {
    // A key error that lands on 外观 is a link that only half works: the field
    // it is about is four groups down.
    const user = userEvent.setup();
    chat.error = "还没有配置 AI 模型，先到设置里填写接口地址与模型名称";
    mount();

    await user.click(screen.getByRole("button", { name: /去设置/ }));

    expect(location()).toBe("/settings#ai");
  });

  it("keeps a failure with no advice in one piece", () => {
    chat.error = "接口地址或模型名称不存在";
    mount();

    expect(screen.getByText("接口地址或模型名称不存在")).toBeTruthy();
  });

  it("waits for the reader to ask when nothing is cached", async () => {
    const user = userEvent.setup();
    mount();

    expect(screen.getByText("尚未生成导读")).toBeTruthy();
    expect(chat.sendDigest).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "生成导读" }));

    expect(chat.sendDigest).toHaveBeenCalledWith("b1", false);
    await waitFor(() => {
      expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
        queryKey: ["ai", "guide", "b1"],
      });
    });
  });

  it("renders a cached guide on open without a second request", () => {
    state.guide = { text: "缓存的导读。", stale: false };
    mount();

    expect(screen.getByText("缓存的导读。")).toBeTruthy();
    expect(chat.sendDigest).not.toHaveBeenCalled();
  });

  it("offers to stop a generation that is already in flight", async () => {
    const user = userEvent.setup();
    chat.streaming = true;
    mount();

    await user.click(await screen.findByRole("button", { name: "取消生成" }));

    expect(chat.cancel).toHaveBeenCalledOnce();
  });

  it("states the spoiler boundary instead of silently filtering the guide", () => {
    state.spoilerSafe = true;
    mount();

    expect(screen.getByText(/防剧透只作用于对话与人物/)).toBeTruthy();
    // The guide itself is still the whole-book artifact.
    expect(chat.sendDigest).not.toHaveBeenCalledWith("b1", true);
  });

  it("says the guide is behind without spending tokens to fix it", () => {
    chat.text = "旧导读";
    state.guide = { text: "旧导读", stale: true };
    mount();

    expect(screen.getByText(/重新生成才跟得上/)).toBeTruthy();
    // Opening a stale guide is not consent to regenerate it.
    expect(chat.sendDigest).not.toHaveBeenCalledWith("b1", true);
  });

  it("warms the opening units of a cached guide so the short heading does not pause before the first sentence", () => {
    state.guide = {
      text: "# 一句话概括\n\n《脉络：小我与大势》沿着时间轴线与空间维度，把历史串成宏观脉络。\n\n这本书讲什么",
      stale: false,
    };
    mount();

    expect(warmSpeechTexts).toHaveBeenCalledWith("edge:zh-CN-YunjianNeural", [
      "一句话概括",
      "《脉络：小我与大势》沿着时间轴线与空间维度，把历史串成宏观脉络。",
    ]);
  });

  it("does not warm a guide that is still streaming", () => {
    chat.text = "# 一句话概括";
    chat.streaming = true;
    mount();

    expect(warmSpeechTexts).not.toHaveBeenCalled();
  });

  it("only calls refresh when the reader already has a guide", async () => {
    const user = userEvent.setup();
    chat.text = "缓存的导读。";
    mount();

    await user.click(screen.getByRole("button", { name: "重新生成" }));

    expect(chat.sendDigest).toHaveBeenCalledWith("b1", true);
  });
});
