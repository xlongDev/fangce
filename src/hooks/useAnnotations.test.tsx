import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Annotation } from "@/lib/bindings";
import type * as Ipc from "@/lib/ipc";

// The notes page used to issue one `annotation_list` per book — N serial IPC
// reads for a shelf whose highlights live in a handful of books. One bulk read
// must answer the whole page, then group locally.
const probe = vi.hoisted(() => ({ calls: 0, rows: [] as Annotation[] }));

vi.mock("@/lib/ipc", async () => {
  const actual = await vi.importActual<typeof Ipc>("@/lib/ipc");
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      annotationListAll: () => {
        probe.calls += 1;
        return Promise.resolve(probe.rows);
      },
    },
  };
});

import { ALL_ANNOTATIONS_KEY, useAnnotationsByBook } from "@/hooks/useAnnotations";

function wrapper({ children }: { children: React.ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const row = (id: string, bookId: string): Annotation => ({
  id,
  bookId,
  chapterIdx: 0,
  startChar: 0,
  endChar: 4,
  text: id,
  cfi: null,
  color: null,
  style: null,
  note: null,
  createdAt: 0,
});

beforeEach(() => {
  probe.calls = 0;
  probe.rows = [];
});

describe("useAnnotationsByBook — one bulk read, grouped locally", () => {
  it("calls annotationListAll once and groups rows by bookId", async () => {
    probe.rows = [row("a1", "b1"), row("a2", "b2"), row("a3", "b1")];
    const { result } = renderHook(() => useAnnotationsByBook(["b1", "b2"]), { wrapper });
    await waitFor(() => expect(result.current.byBook.get("b1")).toHaveLength(2));
    expect(probe.calls).toBe(1);
    expect(result.current.byBook.get("b2")).toHaveLength(1);
  });

  it("ignores rows from books not on the shelf", async () => {
    probe.rows = [row("a1", "b1"), row("gone", "trashed")];
    const { result } = renderHook(() => useAnnotationsByBook(["b1"]), { wrapper });
    await waitFor(() => expect(result.current.byBook.get("b1")).toHaveLength(1));
    expect(result.current.byBook.has("trashed")).toBe(false);
  });

  it("returns a stable Map across rerenders", async () => {
    probe.rows = [row("a1", "b1")];
    const { result, rerender } = renderHook(() => useAnnotationsByBook(["b1"]), { wrapper });
    await waitFor(() => expect(result.current.byBook.size).toBe(1));
    const first = result.current.byBook;
    rerender();
    expect(result.current.byBook).toBe(first);
    expect(ALL_ANNOTATIONS_KEY[1]).toBe("all");
  });
});
