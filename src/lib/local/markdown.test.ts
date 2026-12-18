import { describe, expect, it } from "vitest";

import { parseInline, parseMarkdown, stripInline } from "@/lib/local/markdown";

describe("stripInline", () => {
  it("folds emphasis, code, links and images into plain text", () => {
    expect(stripInline("**粗体**、*斜体*、~~删除~~、`code`")).toBe("粗体、斜体、删除、code");
    expect(stripInline("见 [链接](https://example.com/a_(b)) 与 ![图](a.png)")).toBe(
      "见 链接 与 图",
    );
    expect(stripInline("A <span class='x'>span</span> and <https://x.test>")).toBe(
      "A span and https://x.test",
    );
  });

  it("keeps stray markers literal and honours escapes", () => {
    expect(stripInline("2 * 3 * 4")).toBe("2 * 3 * 4");
    expect(stripInline("snake_case_name")).toBe("snake_case_name");
    expect(stripInline("\\*not emphasis\\*")).toBe("*not emphasis*");
  });
});

describe("parseInline", () => {
  it("records inline spans in UTF-16 offsets", () => {
    const parsed = parseInline("这是 **重点** 与 *斜体*、`code`、[链接](https://x.test)");
    const text = parsed.text;
    const slice = (kind: string) =>
      parsed.spans
        .filter((span) => span.kind === kind)
        .map((span) => text.slice(span.start, span.end));
    expect(slice("strong")).toEqual(["重点"]);
    expect(slice("em")).toEqual(["斜体"]);
    expect(slice("code")).toEqual(["code"]);
    expect(slice("link")).toEqual(["链接"]);
    expect(parsed.spans.find((span) => span.kind === "link")?.href).toBe("https://x.test");
  });

  it("records spans in UTF-16 offsets, matching JS slicing", () => {
    const parsed = parseInline("**😀重点**尾巴");
    expect(parsed.text).toBe("😀重点尾巴");
    expect(parsed.spans[0]).toMatchObject({ start: 0, end: 4, kind: "strong" });
    expect(parsed.text.slice(0, 4)).toBe("😀重点");
  });

  it("decodes HTML entities, marks ==highlight== and keeps footnote definitions", () => {
    const parsed = parseMarkdown(
      "# 章\n\nA&nbsp;B &amp; C &#20013; &#x6587; ==重点== 与未闭合 ==\n\n[^1]: 脚注内容\n",
      "book",
    );
    const chapter = parsed.chapters[0]!;
    expect(chapter.paragraphs).toEqual(["A\u00A0B & C 中 文 重点 与未闭合 ==", "[^1]: 脚注内容"]);
    const mark = (chapter.styles?.[0]!.spans ?? []).find((span) => span.kind === "mark");
    expect(mark).toBeDefined();
    expect(chapter.paragraphs[0]!.slice(mark!.start, mark!.end)).toBe("重点");
  });

  it("drops unsafe link targets but keeps their label", () => {
    const parsed = parseInline("[点我](javascript:alert(1))");
    expect(parsed.text).toBe("点我");
    expect(parsed.spans.some((span) => span.kind === "link")).toBe(false);
  });
});

describe("parseMarkdown", () => {
  it("splits chapters on level-one headings only", () => {
    const parsed = parseMarkdown(
      "# 第一章\n\n正文甲\n\n## 第一节\n\n正文乙\n\n没有井号的行\n\n# 第二章\n\n正文丙\n",
      "book",
    );
    expect(parsed.title).toBe("第一章");
    expect(parsed.chapters.map((chapter) => chapter.title)).toEqual(["第一章", "第二章"]);
    const first = parsed.chapters[0]!;
    expect(first.paragraphs).toEqual(["正文甲", "第一节", "正文乙", "没有井号的行"]);
    expect(first.styles?.map((style) => style.kind)).toEqual(["p", "h2", "p", "p"]);
    expect(parsed.chapters[1]!.paragraphs).toEqual(["正文丙"]);
  });

  it("keeps an article with one title as one scrollable chapter", () => {
    const parsed = parseMarkdown(
      "开场白\n\n# **一篇长文**\n\n## 第一节\n\n正文甲\n\n## 第二节\n\n正文乙\n",
      "article",
    );
    expect(parsed.chapters).toHaveLength(1);
    expect(parsed.chapters[0]!.title).toBe("一篇长文");
    expect(parsed.chapters[0]!.paragraphs).toEqual([
      "开场白",
      "第一节",
      "正文甲",
      "第二节",
      "正文乙",
    ]);
  });

  it("drops heading-only chapters", () => {
    const parsed = parseMarkdown("# 书名\n\n# 第一章\n\n正文\n", "book");
    expect(parsed.chapters.map((chapter) => chapter.title)).toEqual(["第一章"]);
    expect(parsed.chapters[0]!.paragraphs).toEqual(["正文"]);
  });

  it("turns lists, quotes and tables into styled lines", () => {
    const parsed = parseMarkdown(
      "# 标题\n\n- 第一项\n- [x] 已完成\n\n1. 有序\n\n> 引用\n\n| 列 | 值 |\n| --- | --- |\n| a | b |\n",
      "book",
    );
    const chapter = parsed.chapters[0]!;
    expect(chapter.paragraphs).toEqual(["第一项", "已完成", "有序", "引用", "列 | 值", "a | b"]);
    expect(chapter.styles?.map((style) => style.kind)).toEqual([
      "list",
      "list",
      "list",
      "quote",
      "table-head",
      "table",
    ]);
    expect(chapter.styles?.[0]!.marker).toBe("•");
    expect(chapter.styles?.[1]!.marker).toBe("☑");
    expect(chapter.styles?.[2]!.marker).toBe("1.");
  });

  it("keeps code fences verbatim and does not split on # inside them", () => {
    const parsed = parseMarkdown("# 章\n\n```bash\n# 注释\n  echo **hi**\n```\n\n尾\n", "book");
    expect(parsed.chapters).toHaveLength(1);
    expect(parsed.chapters[0]!.paragraphs).toEqual(["# 注释", "  echo **hi**", "尾"]);
    expect(parsed.chapters[0]!.styles?.map((style) => style.kind)).toEqual(["code", "code", "p"]);
    expect(parsed.chapters[0]!.styles?.[0]!.lang).toBe("bash");
    expect(parsed.chapters[0]!.styles?.[1]!.lang).toBeUndefined();
    expect(parsed.chapters[0]!.styles?.[1]!.spans).toBeUndefined();
  });

  it("recognises setext headings", () => {
    const parsed = parseMarkdown("第一章\n===\n\n正文\n\n第二节\n---\n\n更多\n", "book");
    expect(parsed.chapters).toHaveLength(1);
    expect(parsed.chapters[0]!.title).toBe("第一章");
    expect(parsed.chapters[0]!.paragraphs).toEqual(["正文", "第二节", "更多"]);
    expect(parsed.chapters[0]!.styles?.map((style) => style.kind)).toEqual(["p", "h2", "p"]);
  });

  it("resolves reference-style links and images, dropping definitions", () => {
    const parsed = parseMarkdown(
      '# 章\n\n见 [链接][site]、[折叠][] 与 [快捷]。\n\n![山景][pic]\n\n[未定义][nope]\n\n[site]: https://example.com/a\n[折叠]: <https://example.com/b> "标题"\n[快捷]: https://example.com/c\n[pic]: img/pic.png\n\n```\n[site]: https://wrong.example\n```\n',
      "book",
    );
    const chapter = parsed.chapters[0]!;
    expect(chapter.paragraphs).toEqual([
      "见 链接、折叠 与 快捷。",
      "山景",
      "[未定义][nope]",
      "[site]: https://wrong.example",
    ]);
    expect(chapter.styles?.map((style) => style.kind)).toEqual(["p", "p", "p", "code"]);
    const links = (chapter.styles?.[0]!.spans ?? []).filter((span) => span.kind === "link");
    expect(links.map((span) => chapter.paragraphs[0]!.slice(span.start, span.end))).toEqual([
      "链接",
      "折叠",
      "快捷",
    ]);
    expect(links.map((span) => span.href)).toEqual([
      "https://example.com/a",
      "https://example.com/b",
      "https://example.com/c",
    ]);
  });

  it("keeps the alt text of standalone <img> tags", () => {
    const parsed = parseMarkdown(
      "# 章\n\n<img src=\"img/c.png\" alt=\"标签图\">\n\n<img src='https://example.com/x.png' alt='远程图'>\n",
      "book",
    );
    expect(parsed.chapters[0]!.paragraphs).toEqual(["标签图", "远程图"]);
  });

  it("nests lists and joins indented continuation lines", () => {
    const parsed = parseMarkdown(
      "# 章\n\n- 第一项\n  续行一\n  - 子项甲\n  - 子项乙\n    - 孙项\n- 第二项\n\n普通段落\n",
      "book",
    );
    const chapter = parsed.chapters[0]!;
    expect(chapter.paragraphs).toEqual([
      "第一项续行一",
      "子项甲",
      "子项乙",
      "孙项",
      "第二项",
      "普通段落",
    ]);
    expect(chapter.styles?.map((style) => style.depth ?? 0)).toEqual([0, 1, 1, 2, 0, 0]);
  });

  it("reads author, description and language from frontmatter", () => {
    const parsed = parseMarkdown(
      "---\ntitle: 书名\nauthors:\n  - 甲\n  - \"乙\"\ndescription: '一段简介'\nlanguage: zh-CN\n---\n\n正文\n",
      "book",
    );
    expect(parsed.title).toBe("书名");
    expect(parsed.authors).toEqual(["甲", "乙"]);
    expect(parsed.description).toBe("一段简介");
    expect(parsed.language).toBe("zh-CN");
    const inline = parseMarkdown(
      "---\nauthor: [甲, 乙]\nsummary: 摘要\nlang: en\n---\n\n正文\n",
      "book",
    );
    expect(inline.authors).toEqual(["甲", "乙"]);
    expect(inline.description).toBe("摘要");
    expect(inline.language).toBe("en");
  });

  it("reads the frontmatter title and skips frontmatter in the body", () => {
    const parsed = parseMarkdown(
      '---\ntitle: "我的书"\ntags: [a, b]\n---\n\n## 小节\n\n正文\n',
      "notes",
    );
    expect(parsed.title).toBe("我的书");
    expect(parsed.chapters).toHaveLength(1);
    expect(parsed.chapters[0]!.title).toBe("我的书");
    expect(parsed.chapters[0]!.paragraphs).toEqual(["小节", "正文"]);
  });

  it("joins soft-wrapped lines and falls back to the file name without an H1", () => {
    const parsed = parseMarkdown("## 小节一\n\n第一行\n第二行\n\nEnglish line\nwrapped\n", "笔记");
    expect(parsed.title).toBe("笔记");
    expect(parsed.chapters).toHaveLength(1);
    expect(parsed.chapters[0]!.title).toBe("笔记");
    expect(parsed.chapters[0]!.paragraphs).toEqual([
      "小节一",
      "第一行第二行",
      "English line wrapped",
    ]);
  });
});
