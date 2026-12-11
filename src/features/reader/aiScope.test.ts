import { describe, expect, it } from "vitest";

import { CHAPTER_CONTEXT_CHARS, chapterContext, scopePrompt } from "./aiScope";

const base = {
  question: "这一章讲了什么",
  selection: null,
  chapterTitle: "森林魔影",
  chapterIdx: 2,
  paragraphs: ["第一段。", "第二段。", "第三段。"],
  first: true,
};

describe("chapterContext", () => {
  it("sends a short chapter whole", () => {
    const { text, truncated } = chapterContext(["甲。", "乙。"]);
    expect(text).toBe("甲。\n乙。");
    expect(truncated).toBe(false);
  });

  it("cuts on a paragraph edge instead of mid-sentence", () => {
    const paragraphs = ["一".repeat(50), "二".repeat(50), "三".repeat(50)];
    const { text, truncated } = chapterContext(paragraphs, 120);
    // 50 + 1 + 50 = 101 fits, the third paragraph would reach 152.
    expect(text).toBe(`${"一".repeat(50)}\n${"二".repeat(50)}`);
    expect(truncated).toBe(true);
  });

  it("hard-cuts one paragraph that is longer than the budget", () => {
    const { text, truncated } = chapterContext(["长".repeat(500)], 100);
    expect(text).toHaveLength(100);
    expect(truncated).toBe(true);
  });

  it("never returns nothing when the chapter is over budget", () => {
    // A blank first paragraph must not be mistaken for "nothing fits".
    const { text, truncated } = chapterContext(["", "长".repeat(500)], 10);
    expect(text.length).toBeGreaterThan(0);
    expect(truncated).toBe(true);
  });

  it("keeps the default ceiling at 8k characters", () => {
    expect(CHAPTER_CONTEXT_CHARS).toBe(8000);
  });
});

describe("scopePrompt", () => {
  it("packs the quote every turn, because a quote is small", () => {
    const prompt = scopePrompt({
      ...base,
      scope: "selection",
      selection: "一句话。",
      first: false,
    });
    expect(prompt).toBe("引用片段：\n一句话。\n\n问题：这一章讲了什么");
  });

  it("falls back to the chapter when the quote is gone", () => {
    const prompt = scopePrompt({ ...base, scope: "selection", selection: null });
    expect(prompt).toContain("当前章节：第 3 章「森林魔影」");
  });

  it("sends the bare question in book scope", () => {
    // The chapter would be a second, overlapping source next to retrieval.
    const prompt = scopePrompt({ ...base, scope: "book" });
    expect(prompt).toBe("这一章讲了什么");
  });

  it("packs the chapter on the first turn only", () => {
    const first = scopePrompt({ ...base, scope: "chapter" });
    expect(first).toContain("当前章节：第 3 章「森林魔影」");
    expect(first).toContain("第一段。\n第二段。");
    expect(scopePrompt({ ...base, scope: "chapter", first: false })).toBe("这一章讲了什么");
  });

  it("says so when the chapter was cut", () => {
    const paragraphs = ["长".repeat(CHAPTER_CONTEXT_CHARS + 10)];
    const prompt = scopePrompt({ ...base, scope: "chapter", paragraphs });
    expect(prompt).toContain("以下为开头部分，不是全章");
  });

  it("stays quiet about length when nothing was cut", () => {
    const prompt = scopePrompt({ ...base, scope: "chapter" });
    expect(prompt).not.toContain("不是全章");
  });
});
