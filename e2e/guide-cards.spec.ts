import { expect, test } from "@playwright/test";

/**
 * The guide is a doorway now, not a dead end.
 *
 * Under the prose sit the two things the library already knows about the book —
 * the chapter outline and the cast — each with one action that opens the panel
 * owning that data. Nothing here calls a model; the web build has neither
 * summaries nor a graph, which is exactly the state the cards have to handle
 * without looking broken.
 */

test("the guide's cards say what is missing and open the panel that owns it", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/?demo=1");
  await page
    .getByRole("button", { name: /我们为什么会生病/ })
    .first()
    .click();
  await page.getByRole("button", { name: "AI 导读" }).first().click();

  const drawer = page.locator("aside").filter({ hasText: "AI 导读" }).last();
  await expect(drawer.getByText("章节大纲")).toBeVisible();
  await expect(drawer.getByText("人物角色")).toBeVisible();

  // No chapters to summarise and no graph in the web build: both cards state
  // that rather than rendering an empty list.
  await expect(drawer.getByText("这本书还没有可摘要的章节。")).toBeVisible();
  await expect(drawer.getByText(/知识图谱构建完成后展示角色卡与人物关系/)).toBeVisible();

  // The timeline is the one card with a body in the demo, because it is the one
  // card a browser cannot generate. Its details start folded: a full
  // description is several lines and six of them would bury the card below.
  await expect(drawer.getByText("事件时间线")).toBeVisible();
  await expect(drawer.getByText("3 个事件")).toBeVisible();
  await expect(drawer.getByText("第一章 疾病的谜题")).toBeVisible();
  const detail = drawer.getByText("压掉这些反应往往是在帮倒忙，这是全书的第二个论点。");
  await expect(detail).toBeHidden();

  await drawer.getByText("咳嗽与发烧是防御，不是故障").click();
  await expect(detail).toBeVisible();

  // The doorway is the whole point: it replaces the panel, it does not stack
  // a second one.
  await drawer.getByRole("button", { name: /去抽取/ }).click();
  await expect(page.locator("aside").filter({ hasText: "知识图谱" }).last()).toBeVisible();
  await expect(page.locator("aside").filter({ hasText: "AI 导读" })).toHaveCount(0);
});
