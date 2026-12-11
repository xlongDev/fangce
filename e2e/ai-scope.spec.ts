import { expect, test, type Page } from "@playwright/test";

/**
 * The assistant's scope row names a range, not a tool.
 *
 * It replaced a switch called 让助手查书, which said what the assistant could do
 * instead of what it would see: a selection, the chapter in hand, or a search
 * over the whole book were three different prompts behind two controls and an
 * implicit rule. Three chips make the range visible, and the tools follow it —
 * the layout half of this (no sideways spill in 320px) is covered by
 * `reader-drawer.spec.ts`, which walks every panel.
 *
 * `?demo=1` supplies sample books so the reader is reachable without the Tauri
 * backend. There is no AI config in the web build, which is exactly the state
 * 全书 RAG has to be honest about.
 */

const openAssistant = async (page: Page) => {
  await page
    .getByRole("button", { name: /我们为什么会生病/ })
    .first()
    .click();
  await page.getByRole("button", { name: "AI 助手" }).first().click();
};

test("the scope row says what travels, and remembers the choice", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/?demo=1");
  await openAssistant(page);

  const chapter = page.getByRole("button", { name: "当前章节" });
  const selection = page.getByRole("button", { name: "选中文本" });
  const book = page.getByRole("button", { name: "全书 RAG" });

  await expect(chapter).toHaveAttribute("aria-pressed", "true");
  // Nothing is selected in the demo, so this scope could only send an empty
  // context. It stays visible — the reader needs to know it exists — but it is
  // not armed.
  await expect(selection).toBeDisabled();

  await book.click();
  await expect(book).toHaveAttribute("aria-pressed", "true");
  await expect(chapter).toHaveAttribute("aria-pressed", "false");
  // No embedding model in the web build: 全书 says what is missing rather than
  // failing when the first question is asked.
  await expect(page.getByText("未配置向量模型，检索原文不可用")).toBeVisible();

  // Remembered per device, like the reading preferences: a reader who works
  // book-wide should not be dropped back to 本章 every time the panel reopens.
  await page.reload();
  await openAssistant(page);
  await expect(page.getByRole("button", { name: "全书 RAG" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});
