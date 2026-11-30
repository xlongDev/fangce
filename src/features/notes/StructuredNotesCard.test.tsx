import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { useSpeechSession } from "@/stores/speech";
import { StructuredNotesCard } from "./StructuredNotesCard";

const { card } = vi.hoisted(() => ({
  card: {
    chat: {
      text: "",
      streaming: false,
      sendNotesStructured: vi.fn(),
      cancel: vi.fn(),
    },
    saved: null as string | null,
  },
}));
vi.mock("@/hooks/useAi", () => ({ useAiChat: () => card.chat }));
vi.mock("@/hooks/useAiNotes", () => ({ useSavedStructured: () => ({ data: card.saved }) }));
vi.mock("@/lib/ipc", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  isDesktopRuntime: true,
}));
vi.mock("@/components/common/AiSpeechButton", () => ({
  AiSpeechButton: ({ label, id }: { label: string; id: string }) => (
    <button type="button" aria-label={label} data-testid={id} />
  ),
}));

function mount(disabled = false) {
  return render(
    <StructuredNotesCard bookId="b1" title="三体" coverUrl="/cover.png" disabled={disabled} />,
  );
}

describe("StructuredNotesCard", () => {
  it("asks for the book's structured notes when pressed", async () => {
    const user = userEvent.setup();
    card.chat.text = "";
    card.chat.streaming = false;
    card.saved = null;
    mount();

    await user.click(screen.getByRole("button", { name: "AI 整理成数节" }));

    expect(card.chat.sendNotesStructured).toHaveBeenCalledWith("b1");
  });

  it("turns into a stop button while streaming and keeps the partial text speakable", async () => {
    const user = userEvent.setup();
    card.chat.text = "## 伏笔\n\n> 原文";
    card.chat.streaming = true;
    card.saved = null;
    mount();

    expect(screen.getByText(/伏笔/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "停止" }));
    expect(card.chat.cancel).toHaveBeenCalled();
    expect(screen.getByTestId("notes-structured:b1")).toBeTruthy();
    card.chat.streaming = false;
    card.chat.text = "";
  });

  it("shows the completed answer from the cache and offers to redo it", () => {
    card.chat.text = "";
    card.chat.streaming = false;
    card.saved = "## 已保存\n\n> 划线";
    mount();

    expect(screen.getByText(/已保存/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "重新结构化" })).toBeTruthy();
    card.saved = null;
  });

  it("stays disabled when the book has nothing to arrange", () => {
    card.chat.text = "";
    card.chat.streaming = false;
    card.saved = null;
    mount(true);

    expect(screen.getByRole("button", { name: "AI 整理成数节" })).toBeDisabled();
  });

  it("folds a long answer into markup-free preview text and expands on demand", async () => {
    const user = userEvent.setup();
    card.chat.text = "";
    card.chat.streaming = false;
    // Long enough to fold; the heading and quote markers must not leak into
    // the collapsed reading, which is plain text rather than the parser.
    card.saved = `## 系统思维\n\n> ${"引文".repeat(90)}`;
    mount();

    const toggle = screen.getByRole("button", { name: "展开" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // Collapsed text is stripped: no markdown markers leak, and it is one
    // clamped paragraph rather than the parser's styled blocks.
    expect(screen.queryByText(/##/)).toBeNull();
    expect(document.querySelector("p.line-clamp-4")?.textContent).toContain("系统思维");

    await user.click(toggle);

    expect(screen.getByRole("button", { name: "收起" }).getAttribute("aria-expanded")).toBe("true");
    // Expanded uses the parser: the heading becomes its own styled block, and
    // the clamp is gone.
    expect(document.querySelector("p.font-medium")?.textContent).toBe("系统思维");
    expect(document.querySelector("p.line-clamp-4")).toBeNull();
    card.saved = null;
  });

  it("opens the answer while its own voice is speaking and hides the fold", () => {
    card.chat.text = "";
    card.chat.streaming = false;
    card.saved = `## 已保存\n\n> ${"引文".repeat(90)}`;
    useSpeechSession
      .getState()
      .startAi({ id: "notes-structured:b1", title: "三体", chapter: "批注回顾", units: [] });
    mount();

    expect(screen.queryByRole("button", { name: "展开" })).toBeNull();
    expect(screen.getByText(/已保存/)).toBeTruthy();
    useSpeechSession.getState().endAi();
    card.saved = null;
  });
});
