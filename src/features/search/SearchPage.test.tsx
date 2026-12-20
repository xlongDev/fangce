import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

import { SearchPage } from "./SearchPage";

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

function currentPath() {
  return screen.getByTestId("location").textContent ?? "";
}

vi.mock("@/hooks/useLibrary", () => ({
  useBooks: () => ({
    data: [
      { id: "a", title: "A", favorite: true, lastReadAt: 1, coverUrl: null, tags: ["科幻"] },
      { id: "b", title: "B", favorite: false, lastReadAt: 2, coverUrl: null, tags: ["历史"] },
    ],
  }),
}));

vi.mock("@/hooks/useTags", () => ({
  useTags: () => ({
    data: [
      { id: "t1", name: "科幻", count: 1 },
      { id: "t2", name: "历史", count: 1 },
    ],
  }),
}));

vi.mock("@/hooks/useSearch", () => ({
  useSearch: () => ({ data: [], isPending: false, isError: false, error: null, refetch: vi.fn() }),
}));

vi.mock("@/hooks/useRag", () => ({
  useSemanticSearch: () => ({
    data: [],
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
}));

function renderSearch(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <LocationProbe />
      <Routes>
        <Route path="/search" element={<SearchPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("SearchPage 检索范围", () => {
  it("范围和标签写进 URL，返回后还选着同一组", async () => {
    const user = userEvent.setup();
    const first = renderSearch("/search?q=%E4%B9%94%E5%B8%83%E6%96%AF");

    await user.click(screen.getByRole("button", { name: "收藏" }));
    await user.click(screen.getByRole("button", { name: "检索标签" }));
    await user.click(screen.getByRole("button", { name: /科幻1/ }));
    await user.click(screen.getByRole("button", { name: /历史1/ }));

    const returnPath = currentPath();
    let query = new URLSearchParams(returnPath.split("?")[1]);
    expect(query.get("q")).toBe("乔布斯");
    expect(query.get("scope")).toBe("favorites");
    expect(query.getAll("tag")).toEqual(["科幻", "历史"]);

    first.unmount();
    renderSearch(returnPath);
    expect(screen.getByRole("button", { name: "收藏" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "检索标签" }).textContent).toContain("标签 · 2");

    query = new URLSearchParams(currentPath().split("?")[1]);
    expect(query.getAll("tag")).toEqual(["科幻", "历史"]);
  });
});
