import { describe, expect, it } from "vitest";

import {
  initialsOf,
  letterOf,
  matchesInitials,
  matchesPinyinSearch,
} from "@/features/library/pinyin";

describe("拼音首字母", () => {
  it("取每个字的声母", () => {
    expect(initialsOf("中国历史")).toBe("zgls");
    expect(initialsOf("心理学")).toBe("xlx");
    expect(initialsOf("长篇")).toBe("cp");
  });

  it("非中文原样留下，空格与标点去掉", () => {
    expect(initialsOf("iOS 开发")).toBe("ioskf");
    expect(initialsOf("三体 · 全集")).toBe("stqj");
  });

  it("只有纯字母的查询才当首字母", () => {
    expect(matchesInitials("中国历史", "zg")).toBe(true);
    expect(matchesInitials("中国历史", "gls")).toBe(true);
    expect(matchesInitials("心理学", "zg")).toBe(false);
    // 中文查询交给原文匹配，不再走首字母
    expect(matchesInitials("中国历史", "历史")).toBe(false);
    // 数字与符号也不当首字母
    expect(matchesInitials("中国历史", "2")).toBe(false);
  });

  /** 字典判不出某字时，退到平台排序：分不出声调，但至少给一个字母。 */
  it("字典放不下的字用排序兜底", () => {
    // WebKit 把这些字判成「不是拼音字」（它把「中」排在 U+9FFF 之后），
    // 于是「美国文学」只剩 mgw。排序兜底让它们仍各自有字母。
    expect(letterOf("中")).toBe("z");
    expect(letterOf("学")).toBe("x");
    expect(letterOf("哲")).toBe("z");
    expect(letterOf("艺")).toBe("y");
    // 每块的起点也要落在自己那一块上，否则整块会往前挪一个字母。
    expect(letterOf("阿")).toBe("a");
    expect(letterOf("俄")).toBe("e");
    expect(letterOf("匝")).toBe("z");
    expect(letterOf("八")).toBe("b");
  });

  it("同一个名字只解析一次", () => {
    const first = initialsOf("俄罗斯文学");
    expect(initialsOf("俄罗斯文学")).toBe(first);
  });
});

describe("书架搜索的拼音匹配", () => {
  it("原文子串、首字母、全拼都算命中", () => {
    expect(matchesPinyinSearch("金色梦乡", "金色")).toBe(true);
    expect(matchesPinyinSearch("金色梦乡", "jsmx")).toBe(true);
    expect(matchesPinyinSearch("金色梦乡", "js")).toBe(true);
    expect(matchesPinyinSearch("金色梦乡", "jinse")).toBe(true);
    expect(matchesPinyinSearch("金色梦乡", "JIN")).toBe(true);
    expect(matchesPinyinSearch("Dune", "du")).toBe(true);
    // IME syllable separators are ignored for the pinyin match.
    expect(matchesPinyinSearch("金色梦乡", "jin'se")).toBe(true);
    expect(matchesPinyinSearch("金色梦乡", "jin se")).toBe(true);
  });

  it("首字母不是连续子串就不命中，中文与数字查询不走拼音", () => {
    expect(matchesPinyinSearch("金色梦乡", "jsx")).toBe(false);
    expect(matchesPinyinSearch("金色梦乡", "2")).toBe(false);
    expect(matchesPinyinSearch("金色梦乡", "zzzz")).toBe(false);
  });
});
