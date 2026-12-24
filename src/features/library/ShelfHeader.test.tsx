import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ipc", () => ({
  isDesktopRuntime: () => true,
}));

vi.mock("@/stores/settings", () => ({
  useSettings: (selector: (state: { keyOverrides: Record<string, string> }) => unknown) =>
    selector({ keyOverrides: {} }),
}));

import { ShelfHeader } from "@/features/library/ShelfHeader";

const baseProps = {
  filter: "all" as const,
  meta: { title: "书库", subtitle: "" },
  importing: false,
  onClippings: vi.fn(),
  onSource: vi.fn(),
  onImport: vi.fn(),
  onImportFolder: vi.fn(),
  onCalibre: vi.fn(),
  onInPlaceChange: vi.fn(),
};

function header(inPlace: boolean) {
  return <ShelfHeader {...baseProps} inPlace={inPlace} />;
}

function modeMark() {
  return document.querySelector<HTMLElement>("[data-import-in-place-mark]");
}

describe("导入按钮的原地读状态", () => {
  it("打开时展开标记，关闭时缩回且不进入按钮的可读名称", () => {
    const { rerender } = render(header(false));

    expect(modeMark()?.getAttribute("aria-hidden")).toBe("true");
    expect(modeMark()?.style.gridTemplateColumns).toBe("0fr");
    expect(modeMark()?.style.marginLeft).toBe("-8px");
    expect(screen.getByRole("button", { name: /导入书籍/ })).toBeTruthy();

    rerender(header(true));

    expect(modeMark()?.getAttribute("aria-hidden")).toBe("false");
    expect(modeMark()?.style.gridTemplateColumns).toBe("1fr");
    expect(modeMark()?.style.marginLeft).toBe("0px");
    expect(modeMark()?.textContent).toContain("· 原地");
    expect(screen.getByRole("button", { name: /导入书籍.*原地/ })).toBeTruthy();
  });

  it("图标动画挂在导入按钮内部，不额外占一个控件", () => {
    render(header(false));

    const icon = document.querySelector<HTMLElement>("[data-import-mode-icon]");
    expect(icon).toBeTruthy();
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(icon?.closest("button")).toBe(screen.getByRole("button", { name: /导入书籍/ }));
  });

  it("导入菜单与分段轨道用局部类提密度，不改全局玻璃 token", () => {
    render(header(false));

    fireEvent.click(screen.getByRole("button", { name: /导入书籍/ }));
    const menu = screen.getByRole("menu", { name: "导入书籍" });
    expect(menu.className).toContain("glass backdrop-blur-xl");
    expect(menu.className).toContain("import-menu-legible");
    expect(menu.querySelector(".import-mode-track")).toBeTruthy();
  });

  it("导入方式是对等的二选一，说明随模式切换", () => {
    const onInPlaceChange = vi.fn();
    render(<ShelfHeader {...baseProps} inPlace={false} onInPlaceChange={onInPlaceChange} />);

    fireEvent.click(screen.getByRole("button", { name: /导入书籍/ }));
    const menu = within(screen.getByRole("menu", { name: "导入书籍" }));
    expect(menu.getByRole("menuitem", { name: "选择书籍文件（可多选）" })).toBeTruthy();
    expect(menu.getByRole("menuitem", { name: "选择整个文件夹" })).toBeTruthy();

    const copy = menu.getByRole("menuitemradio", { name: "复制进书库" });
    const inPlace = menu.getByRole("menuitemradio", { name: "原地读" });
    expect(copy.getAttribute("aria-checked")).toBe("true");
    expect(inPlace.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("menu", { name: "导入书籍" }).textContent).toContain("独立副本");

    fireEvent.click(inPlace);
    expect(onInPlaceChange).toHaveBeenCalledWith(true);
  });
});

describe("书库入口的折叠标签", () => {
  it("默认收起，聚焦展开，失焦收回；收起时仍保留按钮名", () => {
    render(header(false));
    const button = screen.getByRole("button", { name: "在线找书" });
    const label = button.querySelector<HTMLElement>("[data-fold-label]");
    const iconSlot = button.querySelector<HTMLElement>("[data-icon-slot]");

    expect(label?.style.gridTemplateColumns).toBe("0fr");
    expect(label?.style.opacity).toBe("0");
    expect(iconSlot?.style.width).toBe("16px");

    fireEvent.focus(button);
    expect(label?.style.gridTemplateColumns).toBe("1fr");
    expect(label?.style.opacity).toBe("1");
    // The slot has a real initial width (so hover can grow it); the glyph is
    // never stretched via a transform. jsdom does not advance the spring, so
    // the 20px target is checked in the browser e2e instead.
    expect(iconSlot?.style.transform ?? "").not.toContain("scale");

    fireEvent.blur(button);
    expect(label?.style.gridTemplateColumns).toBe("0fr");
  });
});
