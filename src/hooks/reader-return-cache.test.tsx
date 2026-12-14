import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as Ipc from "@/lib/ipc";
import type { BookQuery, BookSummary } from "@/types/ipc";

/**
 * The shelf unmounts for the whole time a book is open. Its list query used to
 * go stale after 10s and refetch the whole library on every 返回 — 3000 rows
 * over IPC in the same commit that rebuilds the grid. The replacement is two
 * halves, and both need pinning:
 *
 * 1. a remount does not refetch (invalidation still does);
 * 2. the one row reading changed is patched into every cached list, so the
 *    progress bar and 最近 order are still honest without that refetch.
 */

const probe = vi.hoisted(() => ({
  listCalls: 0,
  progressCalls: [] as { id: string; progress: number; location: string | null }[],
  rows: [] as BookSummary[],
}));

vi.mock("@/lib/ipc", async () => {
  const actual = await vi.importActual<typeof Ipc>("@/lib/ipc");
  return {
    ...actual,
    isDesktopRuntime: true,
    ipc: {
      ...actual.ipc,
      bookList: (_query: BookQuery) => {
        probe.listCalls += 1;
        return Promise.resolve(probe.rows);
      },
      bookFacets: () => Promise.resolve({} as never),
      bookStats: () => Promise.resolve({} as never),
      readerSetProgress: (id: string, progress: number, location: string | null) => {
        probe.progressCalls.push({ id, progress, location });
        return Promise.resolve();
      },
    },
  };
});

import { useBooks } from "@/hooks/useLibrary";
import { useSetProgress } from "@/hooks/useReader";

let client: QueryClient;
function wrapper({ children }: { children: React.ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  probe.listCalls = 0;
  probe.progressCalls = [];
  probe.rows = [
    { id: "a", progress: 0.2, lastReadAt: 1, location: "old" },
    { id: "b", progress: 0, lastReadAt: null, location: null },
  ] as unknown as BookSummary[];
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

describe("the shelf after a reader trip", () => {
  it("does not refetch the whole library when the shelf remounts", async () => {
    const first = renderHook(() => useBooks({}), { wrapper });
    await waitFor(() => expect(probe.listCalls).toBe(1));
    first.unmount();

    const second = renderHook(() => useBooks({}), { wrapper });
    await waitFor(() => expect(second.result.current.data).toHaveLength(2));
    expect(probe.listCalls, "one list read, not one per return").toBe(1);
    second.unmount();
  });

  it("does refetch when a write invalidates the list", async () => {
    const mounted = renderHook(() => useBooks({}), { wrapper });
    await waitFor(() => expect(probe.listCalls).toBe(1));
    mounted.unmount();

    await client.invalidateQueries({ queryKey: ["books"] });
    renderHook(() => useBooks({}), { wrapper });
    await waitFor(() => expect(probe.listCalls).toBe(2));
  });

  it("patches the row reading changed into cached lists", async () => {
    const shelf = renderHook(() => useBooks({}), { wrapper });
    const writer = renderHook(() => useSetProgress("b"), { wrapper });
    await waitFor(() => expect(shelf.result.current.data).toHaveLength(2));

    await act(async () => {
      await writer.result.current.mutateAsync({ progress: 0.65, location: "cfi(/1/2)" });
    });

    expect(probe.progressCalls).toEqual([{ id: "b", progress: 0.65, location: "cfi(/1/2)" }]);
    const patched = client.getQueryData<BookSummary[]>(["books", "list", {}]);
    expect(patched?.[1]).toMatchObject({ id: "b", progress: 0.65, location: "cfi(/1/2)" });
    expect(patched?.[1]?.lastReadAt).toBeGreaterThan(0);
    expect(patched?.[0]?.progress, "the other book is untouched").toBe(0.2);
    expect(probe.listCalls, "no list read was needed").toBe(1);
  });
});
