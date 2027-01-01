import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { demoBooks } from "@/lib/demo";

import { PairPicker } from "./PairPicker";

/** The shelf fixture answers the one read the picker makes. */
vi.mock("@/hooks/useLibrary", () => ({ useBooks: () => ({ data: demoBooks }) }));

function show(onPick = vi.fn()) {
  render(
    <PairPicker
      open
      currentId={demoBooks[0]!.id}
      partnerId={null}
      onPick={onPick}
      onClose={() => {}}
    />,
  );
  return onPick;
}

describe("对照阅读 picker search", () => {
  it("filters by author and by title, never offering the current book", async () => {
    const onPick = show();
    // The book being read is never a candidate.
    expect(screen.queryByRole("button", { name: /我们为什么会生病/ })).toBeNull();
    expect(screen.getByRole("button", { name: /金色梦乡/ })).toBeInTheDocument();

    const search = screen.getByRole("textbox", { name: "搜索书名或作者" });
    await userEvent.type(search, "伊坂");
    expect(screen.queryByRole("button", { name: /长日将尽/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /金色梦乡/ }));
    expect(onPick).toHaveBeenCalledWith(demoBooks[1]!.id);

    await userEvent.clear(search);
    await userEvent.type(search, "不存在的书");
    expect(screen.getByText("没有找到「不存在的书」")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "清除搜索" }));
    expect(screen.getByRole("button", { name: /长日将尽/ })).toBeInTheDocument();
  });

  it("matches pinyin, opens the first match on Enter, and ignores IME Enter", async () => {
    const onPick = show();
    const search = screen.getByRole("textbox", { name: "搜索书名或作者" });

    await userEvent.type(search, "js");
    expect(screen.getByRole("button", { name: /金色梦乡/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /长日将尽/ })).toBeNull();

    await userEvent.clear(search);
    await userEvent.type(search, "长日");
    fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onPick).toHaveBeenCalledWith(demoBooks[2]!.id);
  });

  it("matches pinyin with IME separators and hides the empty state while composing", () => {
    show();
    const search = screen.getByRole("textbox", { name: "搜索书名或作者" });

    fireEvent.compositionStart(search);
    fireEvent.change(search, { target: { value: "jin'se" } });
    expect(screen.getByRole("button", { name: /金色梦乡/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /长日将尽/ })).toBeNull();

    // Still composing: a miss is not yet "not found".
    fireEvent.change(search, { target: { value: "zz'zz" } });
    expect(screen.queryByText(/没有找到/)).toBeNull();

    fireEvent.compositionEnd(search);
    expect(screen.getByText("没有找到「zz'zz」")).toBeInTheDocument();
  });
});
