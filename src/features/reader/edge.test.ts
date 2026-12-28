import { beforeEach, describe, expect, it, vi } from "vitest";

const { speak, stretch } = vi.hoisted(() => ({
  speak: vi.fn(),
  stretch: vi.fn((input: Float32Array) => input.slice()),
}));

vi.mock("@/lib/ipc", () => ({
  ipc: {
    ttsEdgeSpeak: speak,
  },
}));

vi.mock("./timeStretch", () => ({
  timeStretch: stretch,
}));

import { createEdgeEngine } from "./edge";

const VOICE = "zh-CN-YunjianNeural";

class FakeSource {
  listeners = new Map<string, () => void>();
  buffer: unknown = null;
  connect() {}
  disconnect() {}
  addEventListener(type: string, cb: () => void) {
    this.listeners.set(type, cb);
  }
  start() {
    setTimeout(() => this.listeners.get("ended")?.(), 0);
  }
  stop() {}
}

function fakeContext() {
  const sources: FakeSource[] = [];
  return {
    sources,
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
      const source = new FakeSource();
      sources.push(source);
      return source;
    },
    createBuffer() {
      return { numberOfChannels: 1, copyToChannel() {} };
    },
  };
}

function events() {
  return {
    status: vi.fn(),
    unit: vi.fn(),
    boundary: vi.fn(),
    loading: vi.fn(),
    fail: vi.fn(),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  speak.mockReset();
  stretch.mockClear();
  vi.stubGlobal("AudioContext", function () {
    return fakeContext();
  });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("atob", (s: string) => s);
});

describe("Edge engine", () => {
  it("calls onFinish once the last clip ends", async () => {
    const ctx = fakeContext();
    vi.stubGlobal("AudioContext", function () {
      return ctx;
    });
    speak.mockImplementation(async () => ({ audio: "x", words: [] }));

    const done = vi.fn();
    const engine = createEdgeEngine(events());
    engine.play(["第一句。", "第二句。"], 0, {
      voice: VOICE,
      rate: 1,
      onFinish: done,
    });
    await wait(100);
    expect(done).toHaveBeenCalledTimes(1);
    expect(ctx.sources).toHaveLength(2);
  });

  it("requests the current clip and its followers together on play", () => {
    const pending = new Map<string, ReturnType<typeof deferred<{ audio: string; words: [] }>>>();
    speak.mockImplementation((text: string) => {
      const task = deferred<{ audio: string; words: [] }>();
      pending.set(text, task);
      return task.promise;
    });
    const engine = createEdgeEngine(events());
    engine.play(["一。", "二。", "三。", "四。", "五。"], 0, { voice: VOICE, rate: 1 });
    // Current + AHEAD(2) are in flight before any of them resolves: enough to
    // stay ahead, without bursting the free endpoint into resets and 429s.
    expect(pending.size).toBe(3);
    for (const text of ["一。", "二。", "三。"]) {
      expect(pending.has(text), `missing ${text}`).toBe(true);
    }
    engine.stop();
  });

  it("does not end the session when a prefetched clip fails once", async () => {
    let secondCalls = 0;
    speak.mockImplementation(async (text: string) => {
      if (text === "第二句。") {
        secondCalls += 1;
        if (secondCalls === 1) throw "Edge 语音连接中断，请检查网络后重试";
      }
      return { audio: "x", words: [] };
    });
    const ev = events();
    const done = vi.fn();
    const engine = createEdgeEngine(ev);
    engine.play(["第一句。", "第二句。"], 0, { voice: VOICE, rate: 1, onFinish: done });
    await wait(80);
    expect(secondCalls).toBe(2);
    expect(ev.fail).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("reports a failure for the clip the voice is waiting for", async () => {
    speak.mockImplementation(async () => {
      throw "网络断了";
    });
    const ev = events();
    const engine = createEdgeEngine(ev);
    engine.play(["第一句。"], 0, { voice: VOICE, rate: 1 });
    await wait(20);
    expect(ev.fail).toHaveBeenCalledWith("网络断了");
  });

  it("skips one stalled sentence and keeps speaking the rest", async () => {
    speak.mockImplementation(async (text: string) => {
      if (text === "第二句。") throw "Edge 语音请求超时，请检查网络后重试";
      return { audio: "x", words: [] };
    });
    const ev = events();
    const done = vi.fn();
    const engine = createEdgeEngine(ev);
    engine.play(["第一句。", "第二句。", "第三句。"], 0, {
      voice: VOICE,
      rate: 1,
      onFinish: done,
    });
    await wait(120);
    expect(ev.fail).not.toHaveBeenCalled();
    expect(ev.unit).toHaveBeenLastCalledWith(2);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("gives up when two sentences in a row fail", async () => {
    speak.mockImplementation(async () => {
      throw "网络断了";
    });
    const ev = events();
    const engine = createEdgeEngine(ev);
    engine.play(["第一句。", "第二句。", "第三句。"], 0, { voice: VOICE, rate: 1 });
    await wait(60);
    expect(ev.fail).toHaveBeenCalledWith("网络断了");
  });

  it("pre-stretches clips while prefetching and reuses them at playout", async () => {
    speak.mockImplementation(async () => ({ audio: "x", words: [] }));
    const done = vi.fn();
    const engine = createEdgeEngine(events());
    engine.play(["第一句。", "第二句。"], 0, {
      voice: VOICE,
      rate: 1.5,
      onFinish: done,
    });
    await wait(80);
    expect(done).toHaveBeenCalledTimes(1);
    // One stretch per clip during synthesis; starting a clip hits the cache.
    expect(stretch).toHaveBeenCalledTimes(2);
  });

  it("keeps the same clips when the rate changes mid-session", async () => {
    speak.mockImplementation(async () => ({ audio: "x", words: [] }));
    const done = vi.fn();
    const engine = createEdgeEngine(events());
    engine.play(["第一句。", "第二句。"], 0, {
      voice: VOICE,
      rate: 1,
      onFinish: done,
    });
    engine.setRate(1.5);
    await wait(80);
    expect(speak).toHaveBeenCalledTimes(2);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("extends the live queue with append without ending at the old last clip", async () => {
    speak.mockImplementation(async () => ({ audio: "x", words: [] }));
    const ev = events();
    const done = vi.fn();
    const engine = createEdgeEngine(ev);
    engine.play(["第一页句。"], 0, { voice: VOICE, rate: 1, onFinish: done });
    // The caller appends the next page while the first clip is still in flight.
    engine.append(["第二页句。", "第三页句。"]);
    expect(done).not.toHaveBeenCalled();
    await wait(120);
    expect(done).toHaveBeenCalledTimes(1);
    expect(ev.unit.mock.calls.map(([index]) => index)).toEqual([0, 1, 2]);
    expect(speak.mock.calls.map(([text]) => text)).toEqual([
      "第一页句。",
      "第二页句。",
      "第三页句。",
    ]);
  });

  it("warms the appended opening immediately and ignores append after stop", () => {
    const pending = new Map<string, ReturnType<typeof deferred<{ audio: string; words: [] }>>>();
    speak.mockImplementation((text: string) => {
      const task = deferred<{ audio: string; words: [] }>();
      pending.set(text, task);
      return task.promise;
    });
    const engine = createEdgeEngine(events());
    engine.play(["第一页句。"], 0, { voice: VOICE, rate: 1 });
    engine.append(["第二页句。", "第三页句。", "第四页句。"]);
    // AHEAD(2) from the first appended index, before the current clip resolves.
    expect([...pending.keys()]).toEqual(["第一页句。", "第二页句。", "第三页句。"]);
    engine.stop();
    speak.mockClear();
    engine.append(["第五页句。"]);
    expect(speak).not.toHaveBeenCalled();
  });

  it("synthesises a stitched cross-page sentence as one request", async () => {
    // Hold the first clip so the page's open tail is prefetched but not yet
    // speaking when the next page arrives.
    const first = deferred<{ audio: string; words: [] }>();
    speak.mockImplementation((text: string) =>
      text === "第一句。" ? first.promise : Promise.resolve({ audio: "x", words: [] }),
    );
    const ev = events();
    const done = vi.fn();
    const engine = createEdgeEngine(ev);
    engine.play(["第一句。", "这看起来像"], 0, { voice: VOICE, rate: 1, onFinish: done });
    await wait(20);
    expect(speak.mock.calls.map(([text]) => text).toSorted()).toEqual(["第一句。", "这看起来像"]);
    expect(engine.extendTail("汽车生产链一样有美感。", ["下一段。"])).toBe(true);
    await wait(40);
    expect(speak.mock.calls.map(([text]) => text)).toEqual(
      expect.arrayContaining(["这看起来像汽车生产链一样有美感。", "下一段。"]),
    );
    first.resolve({ audio: "x", words: [] });
    await wait(120);
    // The discarded tail never speaks; only the joined clip does.
    expect(ev.unit.mock.calls.map(([index]) => index)).toEqual([0, 1, 2]);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("stitches while the tail is still synthesising, but not once it speaks", async () => {
    const gates = new Map<string, () => void>();
    speak.mockImplementation(
      (text: string) =>
        new Promise<{ audio: string; words: [] }>((resolve) => {
          gates.set(text, () => resolve({ audio: "x", words: [] }));
        }),
    );
    const engine = createEdgeEngine(events());
    engine.play(["第一句。"], 0, { voice: VOICE, rate: 1 });
    // `start` is already awaiting this clip, but no audio has been scheduled.
    expect(engine.extendTail("接下去。", [])).toBe(true);
    gates.get("第一句。接下去。")?.();
    await wait(30);
    expect(engine.extendTail("太晚了。", [])).toBe(false);
    engine.stop();
  });

  it("resumes after a stop whose suspend lands after a cache-hit start", async () => {
    const ctx = fakeContext();
    // A real AudioContext suspends asynchronously; keep `state` at "running"
    // for a beat so a cached next chapter reaches `live()` before it flips.
    ctx.suspend = async function () {
      await new Promise((resolve) => setTimeout(resolve, 20));
      this.state = "suspended";
    };
    vi.stubGlobal("AudioContext", function () {
      return ctx;
    });
    speak.mockImplementation(async () => ({ audio: "x", words: [] }));
    const ev = events();
    const engine = createEdgeEngine(ev);
    engine.play(["第一句。"], 0, { voice: VOICE, rate: 1, onFinish: vi.fn() });
    await wait(60);
    // Chapter rollover: play() stops (async suspend) and immediately starts the
    // cached next chapter.
    engine.play(["第二句。"], 0, { voice: VOICE, rate: 1, onFinish: vi.fn() });
    await wait(80);
    expect(ev.fail).not.toHaveBeenCalled();
    expect(ctx.state).toBe("running");
    expect(ev.unit).toHaveBeenLastCalledWith(0);
  });
});
