import { create } from "zustand";
import { persist } from "zustand/middleware";

import type { ShelfGroup } from "@/features/library/group";
import type { LibraryFilter } from "@/features/library/shelfQuery";
import type { KeyOverrides, Shortcut } from "@/lib/commands";
import { normalizeHex } from "@/lib/color";
import { applyThemeNow } from "@/lib/themeMode";
import type { LibrarySort } from "@/types/ipc";

export type ThemeMode = "system" | "light" | "dark";
export type TransparencyMode = "full" | "reduced";
export type ShelfLayout = "grid" | "list";
/** Cover size on the shelf grid; the column count still follows the pane. */
export type ShelfDensity = "compact" | "normal" | "comfortable";
export const SHELF_DENSITIES: readonly ShelfDensity[] = ["compact", "normal", "comfortable"];

export function normalizeShelfDensity(value: unknown): ShelfDensity | null {
  return typeof value === "string" && SHELF_DENSITIES.includes(value as ShelfDensity)
    ? (value as ShelfDensity)
    : null;
}

/** One hue, with a lighter step for night and a darker one for paper. */
export const ACCENT_PRESETS = [
  { id: "amber", label: "琥珀", dark: "#e9a13b", light: "#c98a2e" },
  { id: "jade", label: "青玉", dark: "#5cc28a", light: "#267a55" },
  { id: "lake", label: "湖蓝", dark: "#79aee0", light: "#2f648f" },
  { id: "coral", label: "朱砂", dark: "#ec856f", light: "#a64234" },
  { id: "iris", label: "鸢尾", dark: "#b19be8", light: "#6652a3" },
] as const;

export type AccentPresetId = (typeof ACCENT_PRESETS)[number]["id"];
export type AccentChoice = { kind: "preset"; id: AccentPresetId } | { kind: "custom"; hex: string };

/** The theme's own step for a preset; a custom hex is used in both. */
export function accentHex(choice: AccentChoice, theme: "light" | "dark"): string {
  if (choice.kind === "custom") return normalizeHex(choice.hex) ?? ACCENT_PRESETS[0].dark;
  const preset = ACCENT_PRESETS.find((item) => item.id === choice.id) ?? ACCENT_PRESETS[0];
  return theme === "light" ? preset.light : preset.dark;
}

/** Persisted payloads are untrusted: a bad id or hex falls back to the default. */
function normalizeAccent(value: unknown): AccentChoice | null {
  if (!value || typeof value !== "object") return null;
  const choice = value as Partial<AccentChoice>;
  if (choice.kind === "custom") {
    const hex = typeof choice.hex === "string" ? normalizeHex(choice.hex) : null;
    return hex ? { kind: "custom", hex } : null;
  }
  if (choice.kind === "preset") {
    return ACCENT_PRESETS.some((preset) => preset.id === choice.id)
      ? { kind: "preset", id: choice.id as AccentPresetId }
      : null;
  }
  return null;
}

/**
 * How one shelf is arranged — the search, order, direction, grouping and label
 * its controls are standing on.
 *
 * One record per filter rather than one set of controls for the whole shelf:
 * the four shelves are four ways of looking at the same library, and sorting
 * 最近 by 最近阅读 should not silently re-order 书库 behind the reader.
 *
 * `descending` is the effective direction, not a flip of the order's own. The
 * backend returns each order in its own direction — 最近添加 descending, 书名
 * ascending — and the button has to say which way the list on screen actually
 * reads, so the flip is derived from it instead of stored (see `LibraryPage`).
 */
export interface ShelfView {
  search: string;
  sort: LibrarySort;
  descending: boolean;
  group: ShelfGroup;
  /** The label the 标签 shelf is narrowed to; `null` for the whole shelf. */
  tag: string | null;
}

export type ShelfViews = Record<LibraryFilter, ShelfView>;

/** The note list's own two controls: what it is narrowed to, and how. */
export interface NotesView {
  query: string;
  /** `noted` keeps only the highlights that carry a note of their own. */
  filter: "all" | "noted";
}

/**
 * Which sources the 词典 popup asks at once. The local chain — the platform
 * dictionary and the imported bundles — is one switch because one command
 * answers for both; the web sources and the AI fallback are their own.
 * 维基词典 and 维基百科 ship on (key-free and instant), Urban Dictionary off —
 * it is a network source of a very particular flavour, and readest ships its
 * network sources off too.
 */
export interface LookupSources {
  local: boolean;
  wiktionary: boolean;
  wikipedia: boolean;
  urban: boolean;
  ai: boolean;
}

interface SettingsState {
  theme: ThemeMode;
  transparency: TransparencyMode;
  /** The accent of the app's chrome, not the reading surface's own theme. */
  accent: AccentChoice;
  sidebarCollapsed: boolean;
  sidebarHidden: boolean;
  /** Per-reader shelf density; `grid` is the cover-on-top tiles the app
   *  shipped with, `list` is a single-column row per book. */
  shelfLayout: ShelfLayout;
  /** Cover width on the grid; `normal` is the shipping 138px track. */
  shelfDensity: ShelfDensity;
  /** Each shelf's arrangement, kept across a trip into the reader — which
   *  unmounts the shelf — and across a restart. */
  shelfViews: ShelfViews;
  /** The same for the notes page, which is unmounted just the same way when a
   *  highlight is followed back into its book. */
  notesView: NotesView;
  /** 词典 popup: which sources answer, at what size, and whether the term is
   *  spoken when the panel opens. */
  lookupSources: LookupSources;
  dictFontSize: number;
  dictAutoSpeak: boolean;
  /** Rebound keys, keyed by command id — the registry's commands and the
   *  reader's own table both. Empty until a reader changes one. */
  keyOverrides: KeyOverrides;
  /**
   * Catalogue fonts the reader has installed, by catalogue id.
   *
   * The bytes are adopted into the document from the CDN on demand — this
   * list is the *offer*: a font the picker may present and the reader may
   * select. Persisted here rather than in the reader store because it is an
   * app preference like the rest, and `resetAllSettings` writes the default
   * back like everything else.
   */
  downloadedFonts: string[];
  setTheme: (mode: ThemeMode) => void;
  setTransparency: (mode: TransparencyMode) => void;
  setAccent: (choice: AccentChoice) => void;
  toggleSidebar: () => void;
  setSidebarHidden: (hidden: boolean) => void;
  setShelfLayout: (layout: ShelfLayout) => void;
  setShelfDensity: (density: ShelfDensity) => void;
  setShelfView: (filter: LibraryFilter, patch: Partial<ShelfView>) => void;
  setNotesView: (patch: Partial<NotesView>) => void;
  setLookupSources: (patch: Partial<LookupSources>) => void;
  setDictFontSize: (size: number) => void;
  setDictAutoSpeak: (on: boolean) => void;
  /** `null` drops the override, which is what puts the default back — there is
   *  no separate "reset" value to store. */
  setKeyOverride: (id: string, keys: readonly Shortcut[] | null) => void;
  resetKeyOverrides: () => void;
  addDownloadedFont: (id: string) => void;
  removeDownloadedFont: (id: string) => void;
}

const shelfView = (sort: LibrarySort): ShelfView => ({
  search: "",
  sort,
  // Both shipping orders come back from the backend descending, so an
  // untouched shelf reads newest-first.
  descending: true,
  group: "none",
  tag: null,
});

/**
 * Every app preference at its shipping value, for the same reason the reader
 * store has one — `resetAllSettings` writes this back rather than keeping a
 * parallel list of defaults.
 */
export const DEFAULT_SETTINGS = {
  theme: "system",
  transparency: "full",
  accent: { kind: "preset", id: "amber" } as AccentChoice,
  sidebarCollapsed: false,
  sidebarHidden: false,
  shelfLayout: "grid",
  shelfDensity: "normal",
  // 最近 is the shelf a reader opens to *carry on*, so its order is the one
  // that answers that: the book opened last is first. Everywhere else the
  // shelf is a library, and a library reads newest-added first.
  shelfViews: {
    all: shelfView("recentlyAdded"),
    recent: shelfView("recentlyRead"),
    favorites: shelfView("favoriteAtDesc"),
    tags: shelfView("recentlyAdded"),
    // The bin is read newest-deleted-first in spirit, and `recentlyAdded` is
    // the closest order the shelf has; the bin's own order is the backend's
    // (`deleted_at DESC`) until a reader picks something else.
    trash: shelfView("recentlyAdded"),
  },
  notesView: { query: "", filter: "all" },
  lookupSources: { local: true, wiktionary: true, wikipedia: true, urban: false, ai: true },
  dictFontSize: 14,
  dictAutoSpeak: false,
  keyOverrides: {},
  downloadedFonts: [],
} satisfies Partial<SettingsState>;

/**
 * Fills the keys a stored record does not have yet from the shipping default.
 *
 * `persist` merges the stored payload over the initial state **shallowly**, and
 * that is only safe for additions at the top level: a payload written before
 * `notesView` existed simply lacks the key, and the default stands. It is not
 * safe for a key added *inside* a record — the stored `shelfViews` (four
 * shelves) replaced the default (five), `shelfViews.trash` read as `undefined`,
 * and 回收站 crashed on `const { search } = view`. Top-level shape changes get
 * away with it; record-shape changes need this.
 *
 * `undefined` and `null` both fall back to the defaults, so a corrupted payload
 * is a reset rather than a crash.
 */
export function withDefaults<T extends object>(
  stored: Partial<T> | null | undefined,
  defaults: T,
): T {
  // Normalised first rather than spread behind a `?? {}` guard: spreading
  // `undefined` is already a no-op, and the lint is right that the guard is
  // noise. Naming the value keeps the "no payload at all" case readable.
  const extra: Partial<T> = stored ?? {};
  return { ...defaults, ...extra };
}

/**
 * Sorts retired from the backend must not survive a reload: `BookQuery.sort`
 * is deserialised by Rust serde, and an unknown variant fails the whole
 * `book_list` call — the shelf opens empty instead of falling back. Remap a
 * retired value to that shelf's shipping order. This is a value-level check
 * because a stored payload is untyped JSON the TS union cannot see through.
 */
const RETIRED_SORTS = new Set<string>(["formatAsc"]);

export function normalizeShelfViews(
  stored: Partial<ShelfViews> | null | undefined,
  defaults: ShelfViews,
): ShelfViews {
  const merged = withDefaults(stored, defaults);
  for (const filter of Object.keys(defaults) as (keyof ShelfViews)[]) {
    const view = merged[filter];
    if (view && RETIRED_SORTS.has(view.sort)) {
      merged[filter] = { ...view, sort: defaults[filter].sort };
    }
  }
  return merged;
}

export const useSettings = create<SettingsState>()(
  persist(
    (set) => ({
      ...DEFAULT_SETTINGS,
      // Apply the document attribute in the click handler, before React commits
      // and motion starts the thumb's spring — see lib/themeMode.ts.
      setTheme: (theme) => {
        applyThemeNow(theme);
        set({ theme });
      },
      setTransparency: (transparency) => set({ transparency }),
      setAccent: (choice) => set({ accent: normalizeAccent(choice) ?? DEFAULT_SETTINGS.accent }),
      toggleSidebar: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
      setSidebarHidden: (sidebarHidden) => set({ sidebarHidden }),
      setShelfLayout: (shelfLayout) => set({ shelfLayout }),
      setShelfDensity: (shelfDensity) =>
        set({ shelfDensity: normalizeShelfDensity(shelfDensity) ?? DEFAULT_SETTINGS.shelfDensity }),
      setShelfView: (filter, patch) =>
        set((state) => ({
          shelfViews: {
            ...state.shelfViews,
            [filter]: { ...state.shelfViews[filter], ...patch },
          },
        })),
      setNotesView: (patch) => set((state) => ({ notesView: { ...state.notesView, ...patch } })),
      setLookupSources: (patch) =>
        set((state) => ({ lookupSources: { ...state.lookupSources, ...patch } })),
      setDictFontSize: (dictFontSize) =>
        set({ dictFontSize: Math.min(Math.max(Math.round(dictFontSize), 12), 20) }),
      setDictAutoSpeak: (dictAutoSpeak) => set({ dictAutoSpeak }),
      setKeyOverride: (id, keys) =>
        set((state) => {
          const next = { ...state.keyOverrides };
          if (keys === null) delete next[id];
          else next[id] = keys;
          return { keyOverrides: next };
        }),
      resetKeyOverrides: () => set({ keyOverrides: {} }),
      addDownloadedFont: (id) =>
        set((state) =>
          state.downloadedFonts.includes(id)
            ? state
            : { downloadedFonts: [...state.downloadedFonts, id] },
        ),
      removeDownloadedFont: (id) =>
        set((state) => ({ downloadedFonts: state.downloadedFonts.filter((font) => font !== id) })),
    }),
    {
      // Not bumped: the merge below keeps whatever the stored payload has and
      // fills the rest from the defaults, so a payload written before
      // `shelfViews` existed — or before 回收站 was a shelf — still opens.
      // Bumping without a `migrate` would instead throw every stored preference
      // away.
      name: "fangce.settings",
      version: 1,
      merge: (persisted, current) => {
        const stored = (persisted ?? {}) as Partial<SettingsState>;
        return {
          ...current,
          ...stored,
          accent: normalizeAccent(stored.accent) ?? current.accent,
          shelfDensity: normalizeShelfDensity(stored.shelfDensity) ?? current.shelfDensity,
          // One level deeper for the three records: these are the places a new
          // key gets added, and the shallow spread above would leave it missing.
          shelfViews: normalizeShelfViews(stored.shelfViews, current.shelfViews),
          notesView: withDefaults(stored.notesView, current.notesView),
          lookupSources: withDefaults(stored.lookupSources, current.lookupSources),
        };
      },
    },
  ),
);
