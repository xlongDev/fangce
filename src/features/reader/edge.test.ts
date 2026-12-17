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
    // Current + AHEAD(3) are in flight before any of them resolves.
    expect(pending.size).toBe(4);
    for (const text of ["一。", "二。", "三。", "四。"]) {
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
