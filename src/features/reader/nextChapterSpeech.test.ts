import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { speak } = vi.hoisted(() => ({
  speak: vi.fn(async () => ({ audio: "x", words: [] })),
}));

vi.mock("@/lib/ipc", () => ({
  ipc: {
    ttsEdgeSpeak: speak,
  },
}));

import { openingSpeechTexts, useNextChapterSpeech, warmSpeechTexts } from "./nextChapterSpeech";

describe("next chapter speech warm-up", () => {
  beforeEach(() => {
    speak.mockClear();
  });

  it("takes the first two spoken units of a chapter", () => {
    expect(openingSpeechTexts(["第一句。第二句。第三句。"])).toEqual(["第一句。", "第二句。"]);
  });

  it("warms the next chapter's opening units once for an Edge voice", () => {
    const { rerender } = renderHook(
      ({ active, paragraphs }: { active: boolean; paragraphs: string[] }) =>
        useNextChapterSpeech(active, "book:2", "edge:zh-CN-YunjianNeural", paragraphs),
      { initialProps: { active: false, paragraphs: ["第一句。第二句。第三句。"] } },
    );
    expect(speak).not.toHaveBeenCalled();

    rerender({ active: true, paragraphs: ["第一句。第二句。第三句。"] });
    expect(speak).toHaveBeenCalledTimes(2);
    expect(speak).toHaveBeenNthCalledWith(1, "第一句。", "zh-CN-YunjianNeural");
    expect(speak).toHaveBeenNthCalledWith(2, "第二句。", "zh-CN-YunjianNeural");

    // A new array identity (a re-render) must not warm the same chapter twice.
    rerender({ active: true, paragraphs: ["第一句。第二句。第三句。"] });
    expect(speak).toHaveBeenCalledTimes(2);
  });

  it("does not warm for a system voice", () => {
    renderHook(() => useNextChapterSpeech(true, "book:2", "Samantha", ["第一句。"]));
    expect(speak).not.toHaveBeenCalled();
  });

  it("warms explicit texts through warmSpeechTexts for Edge and custom voices", () => {
    warmSpeechTexts("edge:zh-CN-YunjianNeural", ["第一句。", "第二句。"]);
    expect(speak).toHaveBeenCalledTimes(2);
    expect(speak).toHaveBeenNthCalledWith(1, "第一句。", "zh-CN-YunjianNeural");
    warmSpeechTexts("edge:custom", ["第三句。"]);
    expect(speak).toHaveBeenNthCalledWith(3, "第三句。", "custom");
    speak.mockClear();
    warmSpeechTexts("Samantha", ["第四句。"]);
    expect(speak).not.toHaveBeenCalled();
  });
});
