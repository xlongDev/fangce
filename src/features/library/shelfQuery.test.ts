import { describe, expect, it } from "vitest";

import {
  NO_FILTERS,
  activeFilterCount,
  buildBookQuery,
  foldLanguage,
  resolveTagFilter,
  shelfScopeLabel,
  toggleValue,
  type ShelfFilters,
} from "@/features/library/shelfQuery";

describe("buildBookQuery", () => {
  it("forwards the sort unchanged on the `recent` filter", () => {
    // The whole point of the fix: the shelf's sort dropdown stops being a
    // fake control. Readers who open it and pick 文件大小 get the order they
    // asked for; readers who never touch it keep the store default.
    const picks = ["recentlyAdded", "titleAsc", "authorAsc", "sizeDesc"] as const;
    for (const sort of picks) {
      expect(buildBookQuery("recent", sort, "", null).sort).toBe(sort);
    }
  });

  it("maps `all` to the all shelf and forwards sort", () => {
    expect(buildBookQuery("all", "titleAsc", "", null)).toEqual({
      filter: "all",
      sort: "titleAsc",
      search: undefined,
      tag: undefined,
    });
  });

  it("passes `recent` and `favorites` through as filter values", () => {
    expect(buildBookQuery("favorites", "recentlyRead", "", null).filter).toBe("favorites");
    expect(buildBookQuery("recent", "recentlyRead", "", null).filter).toBe("recent");
  });

  it("carries the active tag only on the tag shelf", () => {
    expect(buildBookQuery("tags", "recentlyRead", "", "历史").tag).toBe("历史");
    expect(buildBookQuery("all", "recentlyRead", "", "历史").tag).toBeUndefined();
  });

  it("trims the search and drops an empty one", () => {
    expect(buildBookQuery("all", "recentlyRead", "  马尔克斯  ", null).search).toBe("马尔克斯");
    expect(buildBookQuery("all", "recentlyRead", "   ", null).search).toBeUndefined();
  });
});

describe("resolveTagFilter", () => {
  const known = [{ name: "小说" }, { name: "悬疑" }];

  it("keeps a label that still exists", () => {
    expect(resolveTagFilter("小说", known)).toBe("小说");
  });

  it("falls back to the whole shelf when the remembered label is gone", () => {
    // The case `TagIndex` cannot see: deleting from the rail clears the choice,
    // but a label removed from its last book elsewhere does not — and the
    // filter would then point at nothing.
    expect(resolveTagFilter("历史", known)).toBeNull();
    expect(resolveTagFilter("小说", [])).toBeNull();
  });

  it("keeps the choice while the labels are still loading", () => {
    // `undefined` is "not known yet", not "there are none". Treating them the
    // same would forget the choice on every mount.
    expect(resolveTagFilter("小说", undefined)).toBe("小说");
  });

  it("stays on the whole shelf when nothing was remembered", () => {
    expect(resolveTagFilter(null, known)).toBeNull();
    expect(resolveTagFilter(null, undefined)).toBeNull();
  });
});

describe("shelf filters", () => {
  it("sends nothing the panel did not narrow", () => {
    // An untouched panel must produce the request the shelf sent before it
    // existed, or every reader pays for a filter they never opened.
    const query = buildBookQuery("all", "recentlyAdded", "", null, NO_FILTERS);
    expect(query.formats).toBeUndefined();
    expect(query.languages).toBeUndefined();
    expect(query.publishers).toBeUndefined();
    expect(query.status).toBeUndefined();
    expect(query.hasCover).toBeUndefined();
    expect(query.external).toBeUndefined();
    expect(query.untagged).toBeUndefined();
    expect(query.noAuthors).toBeUndefined();
    expect(query.noDescription).toBeUndefined();
    expect(query.noPublisher).toBeUndefined();
  });

  it("forwards a narrowed panel", () => {
    const filters: ShelfFilters = {
      formats: ["epub"],
      languages: ["zh"],
      publishers: [],
      status: "reading",
      hasCover: false,
      external: true,
      untagged: true,
      noAuthors: true,
      noDescription: false,
      noPublisher: true,
    };
    expect(buildBookQuery("all", "recentlyAdded", "", null, filters)).toMatchObject({
      formats: ["epub"],
      languages: ["zh"],
      publishers: undefined,
      status: "reading",
      hasCover: false,
      external: true,
      untagged: true,
      noAuthors: true,
      noDescription: undefined,
      noPublisher: true,
    });
  });

  it("counts dimensions, not values", () => {
    // Two formats and one status is two things the reader switched on, and
    // the badge has to agree with what 清空筛选 will undo.
    expect(activeFilterCount(NO_FILTERS)).toBe(0);
    expect(activeFilterCount({ ...NO_FILTERS, formats: ["epub", "pdf"], status: "finished" })).toBe(
      2,
    );
    expect(activeFilterCount({ ...NO_FILTERS, hasCover: false })).toBe(1);
    expect(activeFilterCount({ ...NO_FILTERS, external: false })).toBe(1);
    expect(activeFilterCount({ ...NO_FILTERS, untagged: true })).toBe(1);
  });

  it("names the scope a batch delete would act on", () => {
    expect(shelfScopeLabel("all", "", null, NO_FILTERS)).toBeNull();
    expect(shelfScopeLabel("all", "", null, { ...NO_FILTERS, untagged: true })).toBe(
      "当前范围：无标签",
    );
    expect(shelfScopeLabel("tags", " 加缪 ", "存在主义", NO_FILTERS)).toBe(
      "当前范围：标签「存在主义」 · 搜索「加缪」",
    );
    expect(
      shelfScopeLabel("all", "", null, {
        ...NO_FILTERS,
        formats: ["epub", "pdf"],
        status: "reading",
        hasCover: false,
        external: true,
      }),
    ).toBe("当前范围：格式 epub / pdf · 在读 · 无封面 · 原地读");
  });

  it("toggles a value without mutating the list it was given", () => {
    const list = ["epub"];
    expect(toggleValue(list, "pdf")).toEqual(["epub", "pdf"]);
    expect(toggleValue(list, "epub")).toEqual([]);
    expect(list).toEqual(["epub"]);
  });

  it("reads the bin instead of narrowing the shelf", () => {
    // `trash` swaps the set of rows; `filter` stays `all` because 「最近」 and
    // 「收藏」 are facts about the shelf, not about the bin.
    const bin = buildBookQuery("trash", "recentlyAdded", "", null, NO_FILTERS);
    expect(bin.trash).toBe(true);
    expect(bin.filter).toBe("all");

    // Every other shelf must not send it — an absent flag is what keeps an
    // older caller's request byte-identical.
    expect(buildBookQuery("all", "recentlyAdded", "", null).trash).toBeUndefined();
    expect(buildBookQuery("favorites", "recentlyAdded", "", null).trash).toBeUndefined();
  });
});

describe("foldLanguage", () => {
  it("folds the four unambiguous aliases onto their canonical chip", () => {
    expect(foldLanguage("zho")).toBe("zh");
    expect(foldLanguage("ZH")).toBe("zh");
    expect(foldLanguage("zh_cn")).toBe("zh-cn");
    expect(foldLanguage("ZH-CN")).toBe("zh-cn");
    expect(foldLanguage("English")).toBe("en");
    expect(foldLanguage("简体中文")).toBe("zh-hans");
  });

  it("leaves undetermined values and OPF typos alone", () => {
    for (const value of ["und", "afp", "zh-wr", "zh-cmn-hans", "cn", "cht"]) {
      expect(foldLanguage(value), value).toBe(value);
    }
  });
});
