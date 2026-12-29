import type { BookFormat, BookQuery, LibrarySort, ReadingStatus } from "@/types/ipc";

/**
 * The five shelves, which are one page with a filter rather than five routes:
 * the chrome is identical, so a route change would remount the whole grid for
 * a heading.
 *
 * `tags` is a shelf of its own because it carries a second selection (which
 * tag), which no other filter has. `trash` is one because it reads a different
 * set of rows — the bin — rather than narrowing the same set.
 */
export type LibraryFilter = "all" | "recent" | "favorites" | "tags" | "trash";

/**
 * What the 筛选 panel narrows, on top of whichever shelf is open.
 *
 * A separate object from the shelf rather than more fields on the page state:
 * 「清空筛选」 has to reset exactly this and nothing else, and the panel's
 * count badge has to mean one thing.
 */
export interface ShelfFilters {
  formats: BookFormat[];
  languages: string[];
  publishers: string[];
  status: ReadingStatus;
  /** `null` = don't care; `true` / `false` = has / has not. */
  hasCover: boolean | null;
  /** `null` = don't care; `true` / `false` = in place / copied into library. */
  external: boolean | null;
  /** Only books with no label at all. */
  untagged: boolean;
  /** 资料 chips: missing fields only. They combine with AND — picking both
   *  缺作者 and 缺简介 asks for books missing both. */
  noAuthors: boolean;
  noDescription: boolean;
  noPublisher: boolean;
}

export const NO_FILTERS: ShelfFilters = {
  formats: [],
  languages: [],
  publishers: [],
  status: "any",
  hasCover: null,
  external: null,
  untagged: false,
  noAuthors: false,
  noDescription: false,
  noPublisher: false,
};

/** How many dimensions are in use — the number on the button. */
export function activeFilterCount(filters: ShelfFilters): number {
  return (
    (filters.formats.length > 0 ? 1 : 0) +
    (filters.languages.length > 0 ? 1 : 0) +
    (filters.publishers.length > 0 ? 1 : 0) +
    (filters.status !== "any" ? 1 : 0) +
    (filters.hasCover !== null ? 1 : 0) +
    (filters.external !== null ? 1 : 0) +
    (filters.untagged ? 1 : 0) +
    (filters.noAuthors ? 1 : 0) +
    (filters.noDescription ? 1 : 0) +
    (filters.noPublisher ? 1 : 0)
  );
}

/**
 * Human-readable scope of the books currently on screen. The batch bar shows
 * it next to 已选 and repeats it in the delete confirmation: 「全选」 on a
 * filtered shelf means every match, not every book in the library, and a count
 * alone does not say which narrowing produced it.
 */
const STATUS_LABELS: Record<Exclude<ShelfFilters["status"], "any">, string> = {
  unread: "未读",
  reading: "在读",
  finished: "已读完",
};

export function shelfScopeLabel(
  filter: LibraryFilter,
  search: string,
  tag: string | null,
  filters: ShelfFilters,
): string | null {
  const parts: string[] = [];
  if (filter === "tags" && tag) parts.push(`标签「${tag}」`);
  if (filter === "favorites") parts.push("收藏");
  if (filter === "recent") parts.push("最近");
  const needle = search.trim();
  if (needle) parts.push(`搜索「${needle}」`);
  if (filters.untagged) parts.push("无标签");
  if (filters.noAuthors) parts.push("缺作者");
  if (filters.noDescription) parts.push("缺简介");
  if (filters.noPublisher) parts.push("缺出版社");
  if (filters.formats.length > 0) parts.push(`格式 ${filters.formats.join(" / ")}`);
  if (filters.languages.length > 0) parts.push(`语言 ${filters.languages.join(" / ")}`);
  if (filters.publishers.length > 0) parts.push(`出版社 ${filters.publishers.join(" / ")}`);
  if (filters.status !== "any") parts.push(STATUS_LABELS[filters.status]);
  if (filters.hasCover !== null) parts.push(filters.hasCover ? "有封面" : "无封面");
  if (filters.external !== null) parts.push(filters.external ? "原地读" : "复制进书库");
  return parts.length > 0 ? `当前范围：${parts.join(" · ")}` : null;
}

/** Adds `value` to the list, or takes it out when it is already there. */
export function toggleValue<T>(list: readonly T[], value: T): T[] {
  return list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];
}

/**
 * The four spellings that name the same language and nothing more speculative.
 * Mirrored by `LANGUAGE_ALIASES` in `repository.rs`: `und` and OPF typos stay
 * as they are, because folding them would claim a language the source never
 * gave. Read-path only — the stored value is never rewritten.
 */
const LANGUAGE_ALIASES = new Map<string, string>([
  ["zho", "zh"],
  ["zh_cn", "zh-cn"],
  ["english", "en"],
  ["简体中文", "zh-hans"],
]);

/** The chip's value, shared by the count, the filter and the saved selection. */
export function foldLanguage(value: string): string {
  const lower = value.toLowerCase();
  return LANGUAGE_ALIASES.get(lower) ?? lower;
}

/**
 * Build the `BookQuery` the shelf reads.
 *
 * The `recent` filter used to force `sort: recentlyRead` here, which made the
 * sort dropdown a fake control on the shelf — readers who opened the menu
 * and picked, say, "文件大小" would see no change. The store's default is
 * still `recentlyRead`, so the shelf is unchanged for readers who never open
 * the dropdown; everyone else gets the sort they asked for.
 *
 * The narrowing fields are only sent when they are set, so an untouched panel
 * produces the same request the shelf sent before it existed.
 *
 * `trash` is not a narrowing: it swaps the set of rows the query reads, and the
 * `filter` enum is forced to `all` there because 「最近」 and 「收藏」 are facts
 * about the shelf, not about the bin.
 */
export function buildBookQuery(
  filter: LibraryFilter,
  sort: LibrarySort,
  search: string,
  tag: string | null,
  filters: ShelfFilters = NO_FILTERS,
): BookQuery {
  const trash = filter === "trash";
  return {
    filter: filter === "recent" || filter === "favorites" ? filter : "all",
    sort,
    search: search.trim() || undefined,
    tag: filter === "tags" ? (tag ?? undefined) : undefined,
    formats: filters.formats.length > 0 ? filters.formats : undefined,
    languages: filters.languages.length > 0 ? filters.languages : undefined,
    publishers: filters.publishers.length > 0 ? filters.publishers : undefined,
    status: filters.status === "any" ? undefined : filters.status,
    hasCover: filters.hasCover ?? undefined,
    external: filters.external ?? undefined,
    // Absent when off, so an untouched panel still sends the old request.
    untagged: filters.untagged || undefined,
    noAuthors: filters.noAuthors || undefined,
    noDescription: filters.noDescription || undefined,
    noPublisher: filters.noPublisher || undefined,
    trash: trash ? true : undefined,
  };
}

/**
 * The label the 标签 shelf should actually filter by.
 *
 * A remembered label can be deleted while the shelf is away. Deleting it from
 * the bar clears the choice itself (`TagIndex` calls `onSelect(null)`), but a
 * label removed from its last book somewhere else does not — and a filter
 * pointing at a label that no longer exists is an empty grid with no chip lit
 * to explain it, which reads as a broken shelf rather than as a filter. So an
 * unknown label falls back to the whole shelf.
 *
 * `undefined` means "the labels are not loaded yet", not "there are none":
 * dropping the choice then would forget it on every mount.
 */
export function resolveTagFilter(
  remembered: string | null,
  known: readonly { name: string }[] | undefined,
): string | null {
  if (remembered === null || known === undefined) return remembered;
  return known.some((entry) => entry.name === remembered) ? remembered : null;
}

/** Time-of-day lead on the shelf heading. */
export function greeting(now: Date): string {
  const h = now.getHours();
  if (h < 5) return "夜深了";
  if (h < 12) return "早上好";
  if (h < 14) return "中午好";
  if (h < 18) return "下午好";
  return "晚上好";
}
