import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { extractMarkdown, parseMarkdown } from "@/lib/local/markdown";

const CORPUS = resolve("e2e/fixtures/markdown-corpus");

describe("Markdown shared corpus", () => {
  it("extracts the same chapter text and image references as comrak", () => {
    const names = readdirSync(CORPUS)
      .filter((name) => name.endsWith(".md"))
      .toSorted();
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const stem = name.replace(/\.md$/, "");
      const source = readFileSync(resolve(CORPUS, name), "utf8");
      const expected = JSON.parse(readFileSync(resolve(CORPUS, `${stem}.json`), "utf8"));
      expect(extractMarkdown(source, stem), name).toEqual(expected);
    }
  });
});

describe("parseMarkdown", () => {
  it("reads frontmatter metadata and uses the frontmatter title", () => {
    const parsed = parseMarkdown(
      "---\ntitle: 书名\nauthors:\n  - 甲\n  - \"乙\"\ndescription: '一段简介'\nlanguage: zh-CN\n---\n\n## 小节\n\n正文\n",
      "book",
    );
    expect(parsed.title).toBe("书名");
    expect(parsed.authors).toEqual(["甲", "乙"]);
    expect(parsed.description).toBe("一段简介");
    expect(parsed.language).toBe("zh-CN");
    expect(parsed.chapters).toHaveLength(1);
    expect(parsed.chapters[0]!.title).toBe("书名");
    expect(parsed.chapters[0]!.paragraphs).toEqual(["小节", "正文"]);
  });

  it("prefers a leading H1 over the file name, but not a later one", () => {
    expect(parseMarkdown("# 第一章\n\n正文\n", "article").title).toBe("第一章");
    expect(parseMarkdown("## 前言\n\n# 埋起来的标题\n\n正文\n", "笔记").title).toBe("笔记");
  });

  it("falls back to the file name and joins soft-wrapped lines", () => {
    const parsed = parseMarkdown("## 小节一\n\n第一行\n第二行\n\nEnglish line\nwrapped\n", "笔记");
    expect(parsed.title).toBe("笔记");
    expect(parsed.chapters[0]!.title).toBe("笔记");
    expect(parsed.chapters[0]!.paragraphs).toEqual([
      "小节一",
      "第一行第二行",
      "English line wrapped",
    ]);
  });

  it("keeps a book with no content as one blank chapter", () => {
    const parsed = parseMarkdown("", "空书");
    expect(parsed.title).toBe("空书");
    expect(parsed.chapters).toEqual([{ idx: 0, title: "空书", paragraphs: [] }]);
  });
});
