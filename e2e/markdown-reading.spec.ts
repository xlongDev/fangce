import { expect, test } from "@playwright/test";

import { useScrollLayout } from "./layout";

/**
 * A Markdown article is one chapter, clean text, and scrolls.
 *
 * The reported defect: a Markdown file with one `#` title and many `##`
 * sections was split on every ATX heading into ~17 one-screen chapters, so
 * 滚动排版 had nothing to scroll (and headings with no body became blank
 * pages). The raw `**` markers were painted straight onto the page too.
 */
test("a Markdown article opens as one scrollable chapter with its syntax folded", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "导入书籍" }).first()).toBeVisible();

  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "导入书籍" }).first().click(),
  ]);
  await chooser.setFiles("public/demo/markdown-article.md");

  const card = page.getByRole("button", { name: /山间笔记/ }).first();
  await expect(card, "导入的 Markdown 文章要出现在书架上").toBeVisible({ timeout: 15_000 });
  await card.click();
  await expect(page.getByRole("button", { name: "阅读设置" }).first()).toBeVisible({
    timeout: 15_000,
  });
  await page.waitForTimeout(800);

  // `##` sections stay inside the one `#` chapter.
  await expect(page.getByText(/第 1 \/ 1 章/).first()).toBeVisible();

  const content = page.locator("[data-reading-content]");
  // Syntax is folded at import: no raw emphasis markers or heading hashes.
  await expect(content).not.toContainText("**");
  await expect(content).not.toContainText("##");
  await expect(content).toContainText("走得稳，比走得快重要。");
  await expect(content).toContainText("水壶灌满");
  // ...and the formatting is painted, not discarded: bold, heading, list
  // marker (pseudo-element, not text), inline code and a real link.
  await expect(
    content.locator("strong", { hasText: "走得稳，比走得快重要。" }).first(),
  ).toBeVisible();
  await expect(content.locator(".prose-h2", { hasText: "出发" }).first()).toBeVisible();
  await expect(content.locator("a.prose-link[href='https://example.com/notes']")).toBeVisible();
  await expect(content.locator("code.prose-inline-code", { hasText: "轻装" })).toBeVisible();
  // Reference definitions are folded away; the reference link still resolves.
  await expect(content).not.toContainText("[notes]:");
  // Fenced code lines share one box labelled with the fence's language.
  const codeBlock = content.locator(".prose-code-block[data-lang='text']").first();
  await expect(codeBlock).toBeVisible();
  await expect(codeBlock).toContainText("一步，再一步。");
  // Table header row is distinguished from its body rows.
  await expect(content.locator(".prose-table-head", { hasText: "路段" }).first()).toBeVisible();
  // Nested list items are indented under their parent.
  const nested = content.locator(".prose-list", { hasText: "拧紧壶盖" }).first();
  const nestedMargin = await nested.evaluate((el) =>
    Number.parseFloat(getComputedStyle(el).marginLeft),
  );
  expect(nestedMargin, "嵌套列表要有缩进").toBeGreaterThan(0);
  const listMarker = await content
    .locator(".prose-list")
    .first()
    .evaluate((el) => ({
      content: getComputedStyle(el, "::before").content,
      text: el.textContent ?? "",
    }));
  expect(listMarker.content, "列表符号画在伪元素里，不进正文文本").toContain("•");
  expect(listMarker.text, "正文文本不带项目符号，标注偏移才对得上").toBe("水壶灌满");

  await useScrollLayout(page);
  const before = await content.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    scrollTop: el.scrollTop,
  }));
  expect(
    before.scrollHeight,
    `滚动排版下正文必须高过视口才能滚动：${JSON.stringify(before)}`,
  ).toBeGreaterThan(before.clientHeight + 200);

  await content.hover();
  await page.mouse.wheel(0, 400);
  await page.waitForTimeout(300);
  const top = await content.evaluate((el) => el.scrollTop);
  expect(top, "滚轮要能把正文滚下去").toBeGreaterThan(0);
});

/** `##` sections appear under their chapter in the TOC and jump to the
 *  paragraph, not just the chapter top. */
test("Markdown sections show in the table of contents and jump to their paragraph", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "导入书籍" }).first()).toBeVisible();

  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "导入书籍" }).first().click(),
  ]);
  await chooser.setFiles("public/demo/markdown-article.md");

  const card = page.getByRole("button", { name: /山间笔记/ }).first();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.click();
  await expect(page.getByRole("button", { name: "阅读设置" }).first()).toBeVisible({
    timeout: 15_000,
  });
  await page.waitForTimeout(800);
  await useScrollLayout(page);

  const content = page.locator("[data-reading-content]");
  const before = await content.evaluate((el) => el.scrollTop);
  await page.getByRole("button", { name: "目录与书签", exact: true }).click();
  await page.getByRole("button", { name: "展开 山间笔记" }).click();
  await page.getByRole("button", { name: /七、日出/ }).click();
  await expect
    .poll(() => content.evaluate((el) => el.scrollTop), { timeout: 10_000 })
    .toBeGreaterThan(before);
});

/** 滚动排版 carries across chapters: scrolling past the end enters the next
 *  chapter, and scrolling up past the top returns to the end of the previous. */
test("scrolling past a chapter's end turns the chapter", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "导入书籍" }).first()).toBeVisible();

  const paragraph = "山路很长，走一段就停下来歇一歇，看看远处的云。".repeat(3);
  const longChapter = Array.from({ length: 24 }, () => paragraph).join("\n\n");
  const source = `---\ntitle: 双章\n---\n\n# 第一章\n\n${longChapter}\n\n# 第二章\n\n短章第一段。\n\n短章第二段。\n`;
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "导入书籍" }).first().click(),
  ]);
  await chooser.setFiles({
    name: "双章.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(source, "utf8"),
  });

  const card = page.getByRole("button", { name: /双章/ }).first();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.click();
  await expect(page.getByRole("button", { name: "阅读设置" }).first()).toBeVisible({
    timeout: 15_000,
  });
  await page.waitForTimeout(800);
  await useScrollLayout(page);

  const content = page.locator("[data-reading-content]");
  await expect(page.getByText(/第 1 \/ 2 章/).first()).toBeVisible();
  // `content-visibility: auto` paragraphs realise their real heights while
  // scrolling, so a single jump can land above the bottom on WebKit; settle
  // and jump again until the flow is really at its end.
  await content.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await page.waitForTimeout(200);
  await expect
    .poll(() =>
      content.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
        return el.scrollTop >= el.scrollHeight - el.clientHeight - 1;
      }),
    )
    .toBe(true);
  await content.hover();
  await page.mouse.wheel(0, 120);
  await expect(page.getByText(/第 2 \/ 2 章/).first()).toBeVisible({ timeout: 10_000 });

  // Let the gesture settle so the next wheel starts a fresh one.
  await page.waitForTimeout(350);
  await page.mouse.wheel(0, -120);
  await expect(page.getByText(/第 1 \/ 2 章/).first()).toBeVisible({ timeout: 10_000 });
  await expect
    .poll(() => content.evaluate((el) => el.scrollTop), { timeout: 10_000 })
    .toBeGreaterThan(0);
});
