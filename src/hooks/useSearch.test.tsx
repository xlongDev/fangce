import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ipc } from "@/lib/ipc";
import { useSearch } from "./useSearch";

vi.mock("@/lib/ipc", () => ({
  ipc: { searchQuery: vi.fn().mockResolvedValue([]) },
}));

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe("useSearch 检索范围", () => {
  beforeEach(() => {
    vi.mocked(ipc.searchQuery).mockClear();
  });

  it("null 表示全库，照常检索", async () => {
    const { result } = renderHook(() => useSearch("命中", null, null), { wrapper });
    await waitFor(() => expect(result.current.isFetching).toBe(false));
    expect(ipc.searchQuery).toHaveBeenCalledWith("命中", null, null, null);
  });

  it("空数组表示范围内没有书，绝不退回全库", async () => {
    const { result } = renderHook(() => useSearch("命中", null, []), { wrapper });
    await waitFor(() => expect(result.current.fetchStatus).toBe("idle"));
    expect(ipc.searchQuery).not.toHaveBeenCalled();
  });
});
