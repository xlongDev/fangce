import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";

import { GuidePanel } from "./GuidePanel";

// The hook and the query are the seams: the panel either replays a cached guide
// or waits for the reader to ask. Both are cheap to state here.
const { chat, state, queryClient } = vi.hoisted(() => ({
  chat: {
    text: "",
    streaming: false,
    error: null as string | null,
    citations: [],
    sendDigest: vi.fn(async () => {}),
    cancel: vi.fn(),
  },
  state: {
    guides: [] as { bookId: string; stale: boolean }[],
    spoilerSafe: false,
  },
  queryClient: { invalidateQueries: vi.fn() },
}));
vi.mock("@/hooks/useAi", () => ({
  useAiChat: () => chat,
  useAiConfig: () => ({ data: { spoilerSafe: state.spoilerSafe } }),
}));
vi.mock("@tanstack/react-query", () => ({
  // Keyed, because the panel now renders the guide cards too: one blanket
  // `data: guides` fed the outline a list of guide rows and React complained
  // about missing keys. Only the guide-status query answers here; everything
  // else reads as an empty library.
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) =>
    queryKey[0] === "ai" ? { data: state.guides } : { data: [] },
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
      <GuidePanel bookId="b1" chapterIdx={4} onOpenPanel={() => {}} />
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
    state.guides = [];
    state.spoilerSafe = false;
    queryClient.invalidateQueries.mockClear();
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
        queryKey: ["ai", "guide-status"],
      });
    });
  });

  it("replays a cached guide on open without asking the model", () => {
    state.guides = [{ bookId: "b1", stale: false }];
    mount();

    expect(chat.sendDigest).toHaveBeenCalledWith("b1");
    expect(chat.sendDigest).not.toHaveBeenCalledWith("b1", true);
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
    state.guides = [{ bookId: "b1", stale: true }];
    mount();

    expect(screen.getByText(/重新生成才跟得上/)).toBeTruthy();
    // Opening a stale guide is not consent to regenerate it.
    expect(chat.sendDigest).not.toHaveBeenCalledWith("b1", true);
  });

  it("only calls refresh when the reader already has a guide", async () => {
    const user = userEvent.setup();
    chat.text = "缓存的导读。";
    mount();

    await user.click(screen.getByRole("button", { name: "重新生成" }));

    expect(chat.sendDigest).toHaveBeenCalledWith("b1", true);
  });
});
