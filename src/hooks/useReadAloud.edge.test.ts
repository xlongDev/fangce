import { act, renderHook } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";

/**
 * The Edge engine and the chapter roll-over, wired together for real.
 *
 * A mocked `Tts` cannot catch the bug this file is here for: the reader handed
 * its roll-over to `play`, and the Edge path kept it in a ref the engine never
 * read, so the last clip ended and nothing rolled. Only the platform path had
 * a test — and it passed, which is why the reader still went silent on the
 * default Yunjian voice. Here the queue ends through a real `AudioContext`
 * source's `ended`, and the assertion is that the *next* chapter is asked for.
 */

const { speak, voices } = vi.hoisted(() => ({
  speak: vi.fn(),
  voices: vi.fn(async () => []),
}));

vi.mock("@/lib/ipc", () => ({
  ipc: {
    ttsEdgeSpeak: speak,
    ttsEdgeVoices: voices,
  },
}));

import type { FoliateHandle } from "@/features/reader/FoliateBookView";
import type { SpeechUnit } from "@/features/reader/speech";
import { useTts } from "@/features/reader/tts";
import { useReadAloud, type ReadAloudOptions } from "@/hooks/useReadAloud";

class FakeSource {
  listeners = new Map<string, () => void>();
  connect() {}
  disconnect() {}
  addEventListener(type: string, cb: () => void) {
    this.listeners.set(type, cb);
  }
  start() {
    // The browser fires `ended` on the source node when the clip runs out.
    setTimeout(() => this.listeners.get("ended")?.(), 0);
  }
  stop() {}
}

function fakeContext() {
  return {
    state: "running",
    currentTime: 0,
    destination: {},
    async resume() {
      this.state = "running";
    },
    async suspend() {
      this.state = "suspended";
    },
    async decodeAudioData() {
      return {
        numberOfChannels: 1,
        sampleRate: 24000,
        getChannelData: () => new Float32Array(1),
      };
    },
    createBufferSource() {
      return new FakeSource();
    },
    createBuffer() {
      return { numberOfChannels: 1, copyToChannel() {} };
    },
  };
}

beforeAll(() => {
  Object.defineProperty(window, "speechSynthesis", {
    writable: true,
    value: {
      cancel: vi.fn(),
      speak: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      getVoices: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  });
  const ctx = fakeContext();
  vi.stubGlobal("AudioContext", function () {
    return ctx;
  });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("atob", (s: string) => s);
});

describe("read-aloud with the Edge engine", () => {
  it("reads the next chapter after the last Edge clip", async () => {
    speak.mockImplementation(async () => ({ audio: "x", words: [] }));
    let section = 0;
    const units: SpeechUnit[] = [{ text: "第一章句。", source: 0, start: 0, end: 5 }];
    const next: SpeechUnit[] = [{ text: "第二章句。", source: 0, start: 0, end: 5 }];
    const handle = {
      readFrom: vi.fn(async () => (section === 0 ? units : next)),
      readFromSelection: vi.fn(async () => []),
      bookEnd: () => false,
      ttsSection: () => section,
      sectionCount: () => 2,
      goToSection: vi.fn(),
      goToNextChapter: vi.fn(async (from: number) => {
        section = from + 1;
        return section;
      }),
      section: vi.fn(),
      clearTts: vi.fn(),
      focusUnit: vi.fn(),
      paintSpan: vi.fn(),
      followUnit: vi.fn(),
    } as unknown as FoliateHandle;
    const options: Omit<ReadAloudOptions, "tts"> = {
      useFoliate: true,
      isPdf: false,
      paragraphs: null,
      scrollRef: { current: null },
      foliateRef: { current: handle },
      storedVoice: "edge:zh-CN-YunjianNeural",
      rate: 1,
      granularity: "sentence",
      updateSettings: vi.fn(),
      onChapterEnd: vi.fn(),
    };
    const view = renderHook(
      (props: Omit<ReadAloudOptions, "tts">) => useReadAloud({ ...props, tts: useTts() }),
      { initialProps: options },
    );
    await act(async () => {
      view.result.current.toggle();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(speak.mock.calls.map((c) => c[0])).toContain("第二章句。");
    expect(handle.goToNextChapter).toHaveBeenCalledWith(0);
  });

  it("carries a PDF voice across a page boundary in one Edge queue", async () => {
    speak.mockReset();
    // Hold each clip so the test can append the next page while page 1 is
    // still speaking, then cross the boundary deliberately.
    const gates = new Map<string, () => void>();
    speak.mockImplementation(
      (text: string) =>
        new Promise<{ audio: string; words: [] }>((resolve) => {
          gates.set(text, () => resolve({ audio: "x", words: [] }));
        }),
    );
    const onChapterEnd = vi.fn();
    const options: Omit<ReadAloudOptions, "tts"> = {
      useFoliate: false,
      isPdf: true,
      chapterIdx: 0,
      paragraphs: ["第一页句。"],
      scrollRef: { current: null },
      foliateRef: { current: null },
      storedVoice: "edge:zh-CN-YunjianNeural",
      rate: 1,
      granularity: "sentence",
      updateSettings: vi.fn(),
      onChapterEnd,
    };
    const view = renderHook(
      (props: Omit<ReadAloudOptions, "tts">) => useReadAloud({ ...props, tts: useTts() }),
      { initialProps: options },
    );
    await act(async () => {
      view.result.current.toggle();
    });
    // The reader appends the next page while the first page is still speaking.
    // The appended opening is warmed before the boundary, not on arrival.
    await act(async () => {
      view.result.current.appendPdfPage(1, ["第二页甲。", "第二页乙。"]);
    });
    expect([...gates.keys()]).toEqual(["第一页句。", "第二页甲。", "第二页乙。"]);

    await act(async () => {
      gates.get("第一页句。")?.();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    // The old page's end is not the queue's end: no roll-over, no restart.
    expect(onChapterEnd).not.toHaveBeenCalled();
    expect(view.result.current.pdfTailPage).toBe(1);

    await act(async () => {
      gates.get("第二页甲。")?.();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(onChapterEnd).not.toHaveBeenCalled();
    expect(view.result.current.pdfVoicePage).toBe(1);

    await act(async () => {
      gates.get("第二页乙。")?.();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(onChapterEnd).toHaveBeenCalledTimes(1);
  });

  it("synthesises a sentence split across a PDF page boundary as one request", async () => {
    speak.mockReset();
    const gates = new Map<string, () => void>();
    speak.mockImplementation(
      (text: string) =>
        new Promise<{ audio: string; words: [] }>((resolve) => {
          gates.set(text, () => resolve({ audio: "x", words: [] }));
        }),
    );
    const onChapterEnd = vi.fn();
    const options: Omit<ReadAloudOptions, "tts"> = {
      useFoliate: false,
      isPdf: true,
      chapterIdx: 0,
      paragraphs: ["上一句。", "这看起来像"],
      scrollRef: { current: null },
      foliateRef: { current: null },
      storedVoice: "edge:zh-CN-YunjianNeural",
      rate: 1,
      granularity: "sentence",
      updateSettings: vi.fn(),
      onChapterEnd,
    };
    const view = renderHook(
      (props: Omit<ReadAloudOptions, "tts">) => useReadAloud({ ...props, tts: useTts() }),
      { initialProps: options },
    );
    await act(async () => {
      view.result.current.toggle();
    });
    await act(async () => {
      view.result.current.appendPdfPage(1, ["汽车生产链一样有美感。", "后面还有一句。"]);
    });
    // The joined sentence replaces the open tail as one synthesis request.
    expect(speak.mock.calls.map((c) => c[0])).toContain("这看起来像汽车生产链一样有美感。");

    await act(async () => {
      gates.get("上一句。")?.();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await act(async () => {
      gates.get("这看起来像汽车生产链一样有美感。")?.();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(onChapterEnd).not.toHaveBeenCalled();
    // The word-level page switch inside the joined clip is covered by the
    // `useReadAloud` unit test; this one proves the single Edge request.
    expect(view.result.current.units.map((at) => at.text)).toContain(
      "这看起来像汽车生产链一样有美感。",
    );
  });
});
