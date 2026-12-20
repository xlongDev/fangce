import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BookCoverFlight } from "@/components/motion/BookCoverFlight";
import { useBookHandoff } from "@/stores/book-handoff";

/**
 * The 200ms dissolve fallback must be patient *after* the destination route is
 * up, not since the click. On a first return from a large book the navigation
 * commit can take longer than 200ms; counting from the click made the cover
 * dissolve before the shelf tile registered a landing box, so no flight was
 * ever visible. The second return was fast and looked fine — the reported
 * "第一次看不到飞回动画，第二次正常".
 */

const FROM = { x: 100, y: 40, w: 27, h: 36, radius: 14 };
const TO = { x: 300, y: 320, w: 138, h: 184, radius: 18 };

beforeEach(() => {
  vi.useFakeTimers();
  useBookHandoff.getState().begin({ id: "book", coverUrl: null, from: FROM, side: "reader" });
});

afterEach(() => {
  vi.useRealTimers();
  useBookHandoff.getState().end();
});

function flight() {
  return document.querySelector("[data-cover-flight]");
}

const phase = () =>
  document.querySelector("[data-cover-flight]")?.getAttribute("data-flight-phase");

describe("the cover flight's dissolve fallback", () => {
  it("stays aimed while navigation is still on the reader route", async () => {
    render(<BookCoverFlight pathname="/reader" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    // 600ms from the click, but the shelf never arrived: still waiting.
    expect(phase()).toBe("aiming");
  });

  it("flies to a tile that registers after the destination arrives", async () => {
    const view = render(<BookCoverFlight pathname="/reader" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(phase()).toBe("aiming");

    // Navigation commits; the landing pad reports its box a beat later.
    view.rerender(<BookCoverFlight pathname="/" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60);
      useBookHandoff.getState().land("book", TO);
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(phase()).toBe("landing");
    expect(flight()).not.toBeNull();
  });

  it("dissolves when the destination is up but no tile claims the cover", async () => {
    render(<BookCoverFlight pathname="/" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(phase()).toBe("dissolving");
  });

  it("has an absolute ceiling so a failed navigation cannot park the cover", async () => {
    render(<BookCoverFlight pathname="/reader" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(phase()).toBe("dissolving");
  });

  it("cancels the flight when returning to a page with no cover to land on", () => {
    render(<BookCoverFlight pathname="/settings" />);
    expect(flight()).toBeNull();
    expect(useBookHandoff.getState().id).toBeNull();
  });

  it("flies home to a search result, now that hits carry landing covers", async () => {
    render(<BookCoverFlight pathname="/search" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60);
      useBookHandoff.getState().land("book", TO);
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(phase()).toBe("landing");
    expect(flight()).not.toBeNull();
  });

  it("flies to a notes cover instead of cancelling on arrival", async () => {
    render(<BookCoverFlight pathname="/notes" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60);
      useBookHandoff.getState().land("book", TO);
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(phase()).toBe("landing");
  });
});
