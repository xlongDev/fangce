import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The engine choice is driven entirely by whether a DeepL key is configured.
// A hoisted mutable slot lets the mock follow each case without remounting.
const env = vi.hoisted(() => ({ deeplKey: "" }));

vi.mock("@/hooks/useAi", () => ({
  useAiConfig: () => ({ data: { deeplKey: env.deeplKey }, isPending: false }),
  useAiChat: () => ({
    text: "来自 AI 的译文",
    streaming: false,
    error: null,
    send: vi.fn(),
    reset: vi.fn(),
  }),
}));

vi.mock("@/hooks/useGlossary", () => ({
  useGlossary: () => ({ data: [] }),
}));

vi.mock("@/lib/ipc", () => ({
  isDesktopRuntime: true,
  ipc: {
    lookupTranslate: vi.fn(async () => ({ text: "来自 DeepL 的译文", detectedLang: "EN" })),
  },
}));

// The speech helpers reach for TTS state that has nothing to do with labeling.
vi.mock("@/components/common/AiSpeechButton", () => ({ AiSpeechButton: () => null }));
vi.mock("@/components/common/AiSpeechText", () => ({
  AiSpeechText: ({ text }: { text: string }) => <span>{text}</span>,
}));

import { TranslateLookup } from "./SelectionToolbar";

function renderLookup() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TranslateLookup text="bank" context="" bookId="b1" x={400} y={300} onClose={vi.fn()} />
    </QueryClientProvider>,
  );
}

/** The source is a dedicated span so labeling can be asserted directly. */
const titled = (source: string) => {
  const el = document.querySelector("[data-lookup-source]");
  expect(el).toHaveTextContent(source);
  return el;
};

describe("TranslateLookup source and engine switch", () => {
  beforeEach(() => {
    env.deeplKey = "";
  });

  it("labels the AI path and offers no DeepL switch without a key", async () => {
    renderLookup();
    expect(titled("AI")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "换 DeepL 重译" })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("来自 AI 的译文")).toBeInTheDocument());
  });

  it("labels the DeepL path and offers a switch back to AI", async () => {
    env.deeplKey = "a-key";
    renderLookup();
    expect(titled("DeepL")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("来自 DeepL 的译文")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "换 AI 重译" })).toBeInTheDocument();
  });

  it("flips to the other engine when the reader asks for a second opinion", async () => {
    env.deeplKey = "a-key";
    const user = userEvent.setup();
    renderLookup();
    await user.click(await screen.findByRole("button", { name: "换 AI 重译" }));
    const source = titled("AI");
    expect(source).not.toHaveTextContent("DeepL");
    expect(screen.getByRole("button", { name: "换 DeepL 重译" })).toBeInTheDocument();
  });

  it("shows detection only for DeepL, next to the glossary note", async () => {
    env.deeplKey = "a-key";
    renderLookup();
    await waitFor(() => expect(screen.getByText("来自 DeepL 的译文")).toBeInTheDocument());
    expect(screen.getByText(/检测语言：EN/)).toBeInTheDocument();
  });
});
