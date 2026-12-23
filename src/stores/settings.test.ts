import { beforeEach, describe, expect, it } from "vitest";

import { useCommandStore } from "@/stores/commands";
import {
  accentHex,
  DEFAULT_SETTINGS,
  normalizeShelfViews,
  useSettings,
  withDefaults,
} from "@/stores/settings";
import type { Command } from "@/lib/commands";

const alpha: Command = { id: "a", title: "A", group: "g", run: () => {} };
const beta: Command = { id: "b", title: "B", group: "g", run: () => {} };

describe("useCommandStore", () => {
  beforeEach(() => {
    useCommandStore.setState({ commands: [] });
  });

  it("registers commands", () => {
    useCommandStore.getState().register([alpha]);
    expect(useCommandStore.getState().commands.map((c) => c.id)).toEqual(["a"]);
  });

  it("replaces an existing command with the same id instead of duplicating", () => {
    useCommandStore.getState().register([alpha]);
    useCommandStore.getState().register([{ ...alpha, title: "A2" }]);
    const commands = useCommandStore.getState().commands;
    expect(commands).toHaveLength(1);
    expect(commands[0]?.title).toBe("A2");
  });

  it("unregisters by id", () => {
    useCommandStore.getState().register([alpha, beta]);
    useCommandStore.getState().unregister(["a"]);
    expect(useCommandStore.getState().commands.map((c) => c.id)).toEqual(["b"]);
  });
});

describe("useSettings", () => {
  beforeEach(() => {
    useSettings.setState({
      theme: "system",
      transparency: "full",
      accent: DEFAULT_SETTINGS.accent,
      sidebarCollapsed: false,
    });
  });

  it("defaults to following the system theme", () => {
    expect(useSettings.getState().theme).toBe("system");
  });

  it("updates the theme", () => {
    useSettings.getState().setTheme("dark");
    expect(useSettings.getState().theme).toBe("dark");
  });

  it("keeps one accent for both themes, with a step for each preset", () => {
    expect(useSettings.getState().accent).toEqual(DEFAULT_SETTINGS.accent);
    expect(accentHex({ kind: "preset", id: "amber" }, "dark")).toBe("#e9a13b");
    expect(accentHex({ kind: "preset", id: "amber" }, "light")).toBe("#c98a2e");

    useSettings.getState().setAccent({ kind: "custom", hex: "56A" });
    expect(useSettings.getState().accent).toEqual({ kind: "custom", hex: "#5566aa" });
    expect(accentHex(useSettings.getState().accent, "light")).toBe("#5566aa");

    // A bad persisted or typed value is a reset, never a broken CSS token.
    useSettings.getState().setAccent({ kind: "custom", hex: "nope" });
    expect(useSettings.getState().accent).toEqual(DEFAULT_SETTINGS.accent);
  });

  it("toggles the sidebar", () => {
    useSettings.getState().toggleSidebar();
    expect(useSettings.getState().sidebarCollapsed).toBe(true);
    useSettings.getState().toggleSidebar();
    expect(useSettings.getState().sidebarCollapsed).toBe(false);
  });

  it("opens 最近 in the order that answers why it was opened", () => {
    expect(DEFAULT_SETTINGS.shelfViews.recent.sort).toBe("recentlyRead");
    expect(DEFAULT_SETTINGS.shelfViews.all.sort).toBe("recentlyAdded");
    expect(DEFAULT_SETTINGS.shelfViews.favorites.sort).toBe("favoriteAtDesc");
  });

  it("keeps one shelf's arrangement off the others", () => {
    useSettings.setState(DEFAULT_SETTINGS);
    useSettings.getState().setShelfView("recent", { group: "author" });
    expect(useSettings.getState().shelfViews.recent.group).toBe("author");
    expect(useSettings.getState().shelfViews.all.group).toBe("none");
  });

  it("keeps cover density to one of the three tracks, falling back on bad values", () => {
    expect(useSettings.getState().shelfDensity).toBe("normal");
    useSettings.getState().setShelfDensity("comfortable");
    expect(useSettings.getState().shelfDensity).toBe("comfortable");
    // A stored payload is untyped JSON; a bad value must not become a broken
    // CSS variable on the shelf grid.
    useSettings.getState().setShelfDensity("huge" as "normal");
    expect(useSettings.getState().shelfDensity).toBe("normal");
  });
});

/**
 * The rebind panel's whole storage.
 *
 * `null` is the delete: there is no "reset to default" value to store, because
 * an absent id already means "whatever the command declares". Getting that
 * wrong is how a panel ends up with two ways to say the same thing and a
 * restore that cannot be distinguished from a rebind to the same key.
 */
describe("useSettings key overrides", () => {
  beforeEach(() => {
    useSettings.setState({ keyOverrides: {} });
  });

  it("starts with nothing rebound", () => {
    expect(DEFAULT_SETTINGS.keyOverrides).toEqual({});
    expect(useSettings.getState().keyOverrides).toEqual({});
  });

  it("records an override against its id", () => {
    useSettings.getState().setKeyOverride("app.palette", [{ mod: true, key: "j" }]);
    expect(useSettings.getState().keyOverrides).toEqual({
      "app.palette": [{ mod: true, key: "j" }],
    });
  });

  it("keeps the other ids where they were", () => {
    useSettings.getState().setKeyOverride("app.palette", [{ mod: true, key: "j" }]);
    useSettings.getState().setKeyOverride("reader.chapter.next", [{ key: "n" }]);
    expect(Object.keys(useSettings.getState().keyOverrides).toSorted()).toEqual([
      "app.palette",
      "reader.chapter.next",
    ]);
  });

  it("replaces an id's keys rather than adding to them", () => {
    useSettings.getState().setKeyOverride("reader.chapter.next", [{ key: "n" }]);
    useSettings.getState().setKeyOverride("reader.chapter.next", [{ key: "j" }]);
    expect(useSettings.getState().keyOverrides["reader.chapter.next"]).toEqual([{ key: "j" }]);
  });

  it("drops the id when handed null, which is what puts the default back", () => {
    useSettings.getState().setKeyOverride("reader.chapter.next", [{ key: "n" }]);
    useSettings.getState().setKeyOverride("reader.chapter.next", null);
    expect(useSettings.getState().keyOverrides).toEqual({});
  });

  it("puts them all back at once", () => {
    useSettings.getState().setKeyOverride("app.palette", [{ mod: true, key: "j" }]);
    useSettings.getState().setKeyOverride("reader.chapter.next", [{ key: "n" }]);
    useSettings.getState().resetKeyOverrides();
    expect(useSettings.getState().keyOverrides).toEqual({});
  });
});

describe("withDefaults", () => {
  /** A payload written before 回收站 existed: four shelves, no `trash`. */
  const stored = {
    all: DEFAULT_SETTINGS.shelfViews.all,
    recent: DEFAULT_SETTINGS.shelfViews.recent,
    favorites: DEFAULT_SETTINGS.shelfViews.favorites,
    tags: DEFAULT_SETTINGS.shelfViews.tags,
  };

  it("gives a record the key it was stored without", () => {
    // The reported crash: `shelfViews.trash` was `undefined` on an existing
    // install, and the shelf destructured it. `persist` merges shallowly, so
    // the stored four-key record replaced the five-key default.
    const merged = withDefaults(stored, DEFAULT_SETTINGS.shelfViews);
    expect(merged.trash).toEqual(DEFAULT_SETTINGS.shelfViews.trash);
    expect(merged.all).toEqual(DEFAULT_SETTINGS.shelfViews.all);
  });

  it("keeps what the reader had actually changed", () => {
    const changed = { ...stored, all: { ...stored.all, sort: "titleAsc" as const } };
    expect(withDefaults(changed, DEFAULT_SETTINGS.shelfViews).all.sort).toBe("titleAsc");
  });

  it("falls back to the defaults for a missing or broken record", () => {
    expect(withDefaults(undefined, DEFAULT_SETTINGS.shelfViews)).toEqual(
      DEFAULT_SETTINGS.shelfViews,
    );
    expect(withDefaults(null, DEFAULT_SETTINGS.shelfViews)).toEqual(DEFAULT_SETTINGS.shelfViews);
  });
});

describe("normalizeShelfViews", () => {
  it("maps a stored formatAsc back to that shelf's shipping order", () => {
    // formatAsc was removed from LibrarySort; Rust serde rejects the unknown
    // variant and the whole book_list call fails. A payload written while the
    // order still existed must reload into a working shelf.
    const stored = {
      all: {
        ...DEFAULT_SETTINGS.shelfViews.all,
        sort: "formatAsc" as unknown as typeof DEFAULT_SETTINGS.shelfViews.all.sort,
      },
      recent: {
        ...DEFAULT_SETTINGS.shelfViews.recent,
        sort: "formatAsc" as unknown as typeof DEFAULT_SETTINGS.shelfViews.recent.sort,
      },
    };
    const merged = normalizeShelfViews(stored, DEFAULT_SETTINGS.shelfViews);
    expect(merged.all.sort).toBe(DEFAULT_SETTINGS.shelfViews.all.sort);
    expect(merged.recent.sort).toBe(DEFAULT_SETTINGS.shelfViews.recent.sort);
  });

  it("leaves a live sort and the other shelf keys alone", () => {
    const stored = {
      all: { ...DEFAULT_SETTINGS.shelfViews.all, sort: "titleAsc" as const },
      favorites: {
        ...DEFAULT_SETTINGS.shelfViews.favorites,
        sort: "sizeDesc" as unknown as typeof DEFAULT_SETTINGS.shelfViews.favorites.sort,
      },
    };
    const merged = normalizeShelfViews(stored, DEFAULT_SETTINGS.shelfViews);
    expect(merged.all.sort).toBe("titleAsc");
    expect(merged.favorites.sort).toBe("sizeDesc");
    expect(merged.trash).toEqual(DEFAULT_SETTINGS.shelfViews.trash);
  });
});
