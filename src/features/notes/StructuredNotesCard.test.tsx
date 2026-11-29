import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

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
});
