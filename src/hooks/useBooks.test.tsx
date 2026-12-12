import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BookQuery, BookSummary } from "@/types/ipc";
import type * as Ipc from "@/lib/ipc";

// The bug this guards: `useBooks` used to spell out every narrowing field in
// its key, and a new one (无标签) was forgotten — the chip lit up while the
// grid kept showing the previous query's books.
const probe = vi.hoisted(() => ({ calls: [] as BookQuery[], rows: [] as BookSummary[] }));

vi.mock("@/lib/ipc", async () => {
  const actual = await vi.importActual<typeof Ipc>("@/lib/ipc");
  return {
    ...actual,
    // `useBooks` calls `ipc.bookList`, not the bare generated export.
    ipc: {
      ...actual.ipc,
      bookList: (query: BookQuery) => {
        probe.calls.push(query);
        return Promise.resolve(probe.rows);
      },
    },
  };
});

import { useBooks } from "@/hooks/useLibrary";

function wrapper({ children }: { children: React.ReactNode }) {
  return (
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {children}
    </QueryClientProvider>
  );
}

beforeEach(() => {
  probe.calls.length = 0;
  probe.rows = [];
});

describe("useBooks — 筛选变化要重查", () => {
  it("refetches when the 无标签 narrowing changes", async () => {
    const { rerender } = renderHook(({ untagged }) => useBooks({ untagged }), {
      wrapper,
      initialProps: { untagged: false },
    });
    await waitFor(() => expect(probe.calls).toHaveLength(1));

    rerender({ untagged: true });
    await waitFor(() => expect(probe.calls).toHaveLength(2));
    expect(probe.calls[1]?.untagged).toBe(true);
  });

  it("narrows a cached shelf for 收藏 and 最近 without refetching", async () => {
    probe.rows = [
      { id: "a", favorite: true, lastReadAt: 1 },
      { id: "b", favorite: false, lastReadAt: null },
    ] as unknown as BookSummary[];
    const { rerender, result } = renderHook(({ filter }) => useBooks({ filter }), {
      wrapper,
      initialProps: { filter: "all" as BookQuery["filter"] },
    });
    await waitFor(() => expect(result.current.data).toHaveLength(2));

    rerender({ filter: "favorites" });
    await waitFor(() => expect(result.current.data?.map((book) => book.id)).toEqual(["a"]));
    rerender({ filter: "recent" });
    await waitFor(() => expect(result.current.data?.map((book) => book.id)).toEqual(["a"]));

    expect(probe.calls).toHaveLength(1);
    expect(probe.calls[0]?.filter).toBe("all");
  });
});
