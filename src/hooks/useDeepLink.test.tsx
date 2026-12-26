import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";

import { useDeepLink } from "./useDeepLink";

// The plugin is the OS seam: what it is handed is what the app acts on.
const { getCurrent, onOpenUrl, bookImport, showToast } = vi.hoisted(() => ({
  getCurrent: vi.fn(),
  onOpenUrl: vi.fn(),
  bookImport: vi.fn(),
  showToast: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-deep-link", () => ({ getCurrent, onOpenUrl }));
vi.mock("@/lib/ipc", () => ({ isDesktopRuntime: true, ipc: { bookImport } }));
vi.mock("@/stores/toasts", () => ({ showToast }));

const BOOK = "6f1d2c3e-0000-4000-8000-000000000001";
const NOTE = "9a2b4c6d-0000-4000-8000-000000000002";

// `vi.fn()` call logs survive `restoreAllMocks` (which only covers `spyOn`), so
// each case starts from a clean registration.
beforeEach(() => {
  getCurrent.mockReset();
  onOpenUrl.mockReset();
  bookImport.mockReset();
  showToast.mockReset();
  getCurrent.mockResolvedValue(null);
  onOpenUrl.mockResolvedValue(() => {});
});

/** Where the app ended up, as the reader's own query parameters. */
function Probe() {
  const location = useLocation();
  return <span data-testid="location">{location.pathname + location.search}</span>;
}

function mount() {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return renderHook(() => useDeepLink(), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/"]}>
          {children}
          <Probe />
        </MemoryRouter>
      </QueryClientProvider>
    ),
  });
}

const location = () => screen.getByTestId("location").textContent;

describe("useDeepLink", () => {
  it("follows the link the app was launched with", async () => {
    getCurrent.mockResolvedValue([`fangce://book/${BOOK}?annotation=${NOTE}`]);
    mount();

    await waitFor(() => expect(location()).toBe(`/reader?book=${BOOK}&annotation=${NOTE}`));
  });

  it("follows a link that arrives while the app is running", async () => {
    mount();
    await waitFor(() => expect(onOpenUrl).toHaveBeenCalled());
    expect(location()).toBe("/");

    const [handler] = onOpenUrl.mock.calls[0] as [(urls: string[]) => void];
    handler([`fangce://book/${BOOK}`]);

    await waitFor(() => expect(location()).toBe(`/reader?book=${BOOK}`));
  });

  it("opens the app normally when the link is not one of ours", async () => {
    getCurrent.mockResolvedValue([`https://example.com/book/${BOOK}`]);
    mount();
    await waitFor(() => expect(getCurrent).toHaveBeenCalled());

    expect(location()).toBe("/");
  });

  it("stays put when there is no link at all", async () => {
    mount();
    await waitFor(() => expect(onOpenUrl).toHaveBeenCalled());

    expect(location()).toBe("/");
  });

  it("imports and opens the file Finder handed over on launch", async () => {
    const path = "/Users/xiaolong/下载/深入推进 AI Agent.epub";
    getCurrent.mockResolvedValue([
      `file:///Users/xiaolong/%E4%B8%8B%E8%BD%BD/%E6%B7%B1%E5%85%A5%E6%8E%A8%E8%BF%9B%20AI%20Agent.epub`,
    ]);
    bookImport.mockResolvedValue([
      { kind: "imported", path, id: BOOK, title: "深入推进 AI Agent" },
    ]);
    mount();

    await waitFor(() => expect(location()).toBe(`/reader?book=${BOOK}`));
    expect(bookImport).toHaveBeenCalledWith([path], null, false);
  });

  it("opens an already-imported file instead of duplicating it", async () => {
    const path = "/books/a.epub";
    bookImport.mockResolvedValue([{ kind: "duplicate", path, id: BOOK, title: "书" }]);
    mount();
    await waitFor(() => expect(onOpenUrl).toHaveBeenCalled());

    const [handler] = onOpenUrl.mock.calls[0] as [(urls: string[]) => void];
    handler([`file://${path}`]);

    await waitFor(() => expect(location()).toBe(`/reader?book=${BOOK}`));
  });

  it("reports a failed import rather than navigating nowhere", async () => {
    bookImport.mockResolvedValue([
      { kind: "failed", path: "/books/a.epub", message: "格式不支持" },
    ]);
    mount();
    await waitFor(() => expect(onOpenUrl).toHaveBeenCalled());

    const [handler] = onOpenUrl.mock.calls[0] as [(urls: string[]) => void];
    handler(["file:///books/a.epub"]);

    await waitFor(() => expect(showToast).toHaveBeenCalledWith("error", "格式不支持"));
    expect(location()).toBe("/");
  });

  it("holds an encrypted pack for the password dialog and imports with the password", async () => {
    const path = "/books/locked.ctzx";
    getCurrent.mockResolvedValue(["file:///books/locked.ctzx"]);
    bookImport.mockResolvedValue([{ kind: "imported", path, id: BOOK, title: "书" }]);
    const { result } = mount();

    await waitFor(() => expect(result.current.lockedPaths).toEqual([path]));
    expect(bookImport).not.toHaveBeenCalled();

    act(() => result.current.importLocked("secret"));
    await waitFor(() => expect(location()).toBe(`/reader?book=${BOOK}`));
    expect(bookImport).toHaveBeenCalledWith([path], "secret", false);
  });
});
