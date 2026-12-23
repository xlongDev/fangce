import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";

import { GlassDialog, OverlayPortal } from "./overlay";

/**
 * The reading pane carries a `backdrop-filter`, which makes it the containing
 * block for `position: fixed` descendants — and it has `overflow: hidden` on
 * top. Floating UI rendered inside it is therefore positioned from the pane's
 * own origin and sliced at the pane's edge, so it is portalled to the shell's
 * host instead.
 */
describe("OverlayPortal", () => {
  it("renders into the shell's overlay host", () => {
    const host = document.createElement("div");
    host.setAttribute("data-overlay-host", "");
    document.body.append(host);

    render(
      <OverlayPortal>
        <p>toolbar</p>
      </OverlayPortal>,
    );

    expect(host.contains(screen.getByText("toolbar"))).toBe(true);
    host.remove();
  });

  it("renders in place when there is no host to portal into", () => {
    const { container } = render(
      <OverlayPortal>
        <p>inline</p>
      </OverlayPortal>,
    );
    expect(container.contains(screen.getByText("inline"))).toBe(true);
  });
});

describe("GlassDialog", () => {
  it("animateSize 跟随内容高度变化，卸载时断开观察", async () => {
    let height = 100;
    const hook = { fire: null as (() => void) | null };
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();
    class TestRO {
      constructor(cb: ResizeObserverCallback) {
        hook.fire = () => cb([], this as unknown as ResizeObserver);
      }
      observe = observeSpy;
      disconnect = disconnectSpy;
      unobserve = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", TestRO);
    const offset = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(() => height);
    try {
      const view = render(
        <GlassDialog open title="弹窗" animateSize onOpenChange={() => {}}>
          <p>内容</p>
        </GlassDialog>,
      );
      const pane = screen.getByRole("dialog");
      expect(observeSpy).toHaveBeenCalled();
      await waitFor(() => expect(pane.style.height).toBe("100px"));

      height = 200;
      hook.fire?.();
      await waitFor(() => expect(pane.style.height).toBe("200px"));

      view.unmount();
      expect(disconnectSpy).toHaveBeenCalled();
    } finally {
      offset.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("默认不观察内容高度，也不裁切绝对浮层", () => {
    const observe = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = observe;
        disconnect = vi.fn();
        unobserve = vi.fn();
      },
    );
    try {
      render(
        <GlassDialog open title="弹窗" onOpenChange={() => {}}>
          <p>内容</p>
        </GlassDialog>,
      );
      const pane = screen.getByRole("dialog");
      expect(observe).not.toHaveBeenCalled();
      expect(pane.className).not.toContain("overflow-hidden");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
