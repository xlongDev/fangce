import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { ReaderToolButtons } from "./ReaderChrome";

function mount(guideStreaming?: boolean) {
  const onTogglePanel = vi.fn();
  render(
    <ReaderToolButtons
      isPdf={false}
      onTogglePanel={onTogglePanel}
      pdfZoom={1}
      onZoom={() => {}}
      fontSize={16}
      onFontSize={() => {}}
      atBookmark={false}
      onToggleBookmark={() => {}}
      bookmarkPending={false}
      fullscreen={false}
      onToggleFullscreen={() => {}}
      rulerOn={false}
      onToggleRuler={() => {}}
      zhAvailable
      zhConvert="off"
      onZhConvert={() => {}}
      zhButton
      onHideZhButton={() => {}}
      guideStreaming={guideStreaming}
    />,
  );
  return onTogglePanel;
}

describe("ReaderToolButtons", () => {
  it("marks the AI 导读 button live while a guide generates with the drawer closed", async () => {
    const user = userEvent.setup();
    const onTogglePanel = mount(true);
    const button = screen.getByRole("button", { name: "AI 导读" });

    expect(button.className).toContain("ai-live");
    expect(button.querySelector(".ai-halo")).not.toBeNull();
    expect(button.getAttribute("title")).toBe("导读正在后台生成，点击查看进度");

    await user.click(button);
    expect(onTogglePanel).toHaveBeenCalledWith("guide");
  });

  it("draws no spectrum at rest", () => {
    mount(false);
    const button = screen.getByRole("button", { name: "AI 导读" });

    expect(button.className).not.toContain("ai-live");
    expect(button.querySelector(".ai-halo")).toBeNull();
    expect(button.getAttribute("title")).toBeNull();
  });
});
