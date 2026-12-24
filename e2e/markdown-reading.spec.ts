import { expect, test, type Page } from "@playwright/test";

/**
 * Markdown renders through the in-memory foliate book (`features/markdown`).
 *
 * The prose pipeline is gone for Markdown: `marked` turns the stored source
 * into HTML, `buildHtmlBook` splits it into sections at `<h1>`, and foliate
 * lays out pages, the nested TOC and anchors. These specs prove that path in
 * a real browser build — imported file bytes, semantic markup (real table, code
 * block, emphasis, links), the TOC jumping inside one section, a second `<h1>`
 * being its own section, and local images falling back to alt text where the
 * browser has no asset bridge.
 */

async function importMarkdown(
  page: Page,
  file: string | { name: string; mimeType: string; buffer: Buffer },
) {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "导入书籍" }).first().click(),
  ]);
  await chooser.setFiles(file);
}

async function openReader(page: Page, card: RegExp) {
  await page.setViewportSize({ width: 1280, height: 820 });
  const tile = page.getByRole("button", { name: card }).first();
  await expect(tile, "导入的书要出现在书架上").toBeVisible({ timeout: 15_000 });
  await tile.click();
  await expect(page.getByRole("button", { name: "阅读设置" }).first()).toBeVisible({
    timeout: 15_000,
  });
}

type Snapshot = {
  text: string;
  h1: string[];
  h2: string[];
  strong: string[];
  code: string;
  tableHead: string[];
  tableRows: string[][];
  links: { href: string | null; text: string }[];
  images: { src: string | null; alt: string | null }[];
};

/** What foliate actually rendered inside its section iframes. */
function readSections(): Snapshot {
  const view = document.querySelector("foliate-view");
  const paginator = view?.shadowRoot?.querySelector("foliate-paginator");
  const frames = Array.from(paginator?.shadowRoot?.querySelectorAll("iframe") ?? []);
  const docs = frames
    .map((frame) => (frame as HTMLIFrameElement).contentDocument)
    .filter(
      (doc): doc is Document =>
        doc !== null && doc.body !== null && (doc.body.textContent ?? "").trim() !== "",
    );
  const textOf = (el: Element) => (el.textContent ?? "").trim();
  return {
    text: docs.map((doc) => doc.body.textContent ?? "").join("\n"),
    h1: docs.flatMap((doc) => Array.from(doc.querySelectorAll("h1"), textOf)),
    h2: docs.flatMap((doc) => Array.from(doc.querySelectorAll("h2"), textOf)),
    strong: docs.flatMap((doc) => Array.from(doc.querySelectorAll("strong"), textOf)),
    code: docs.flatMap((doc) => Array.from(doc.querySelectorAll("pre"), textOf)).join("\n"),
    tableHead: docs.flatMap((doc) => Array.from(doc.querySelectorAll("table th"), textOf)),
    tableRows: docs.flatMap((doc) =>
      Array.from(doc.querySelectorAll("table tr"), (row) =>
        Array.from(row.querySelectorAll("th, td"), textOf),
      ),
    ),
    links: docs.flatMap((doc) =>
      Array.from(doc.querySelectorAll("a"), (link) => ({
        href: link.getAttribute("href"),
        text: textOf(link),
      })),
    ),
    images: docs.flatMap((doc) =>
      Array.from(doc.querySelectorAll("img"), (img) => ({
        src: img.getAttribute("src"),
        alt: img.getAttribute("alt"),
      })),
    ),
  };
}

const snapshot = (page: Page) => page.evaluate(readSections);

test("Markdown article renders through foliate with real tables, code, emphasis and links", async ({
  page,
}) => {
  await page.goto("/");
  await importMarkdown(page, "public/demo/markdown-article.md");
  await openReader(page, /山间笔记/);

  await expect
    .poll(async () => (await snapshot(page)).text, { timeout: 15_000 })
    .toContain("走得稳，比走得快重要。");

  // Markdown opens in the continuous-scroll layout by default, unlike EPUB's
  // single-page default.
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document
            .querySelector("foliate-view")
            ?.shadowRoot?.querySelector("foliate-paginator")
            ?.getAttribute("flow") ?? null,
      ),
    )
    .toBe("scrolled");

  const snap = await snapshot(page);
  expect(snap.text, "原始 Markdown 标记不能漏到正文").not.toContain("**");
  expect(snap.text).not.toContain("##");
  expect(snap.h1).toEqual(["山间笔记"]);
  expect(snap.h2).toHaveLength(10);
  expect(snap.strong).toContain("走得稳，比走得快重要。");
  expect(snap.tableHead).toEqual(["路段", "用时", "体感"]);
  expect(snap.tableRows).toHaveLength(4); // header + three body rows
  expect(snap.tableRows[1]).toEqual(["山口到岔路", "四十分钟", "轻松"]);
  expect(snap.code).toContain("一步，再一步。");
  expect(snap.code).toContain("呼吸跟上脚步。");
  expect(snap.links).toContainEqual({ href: "https://example.com/notes", text: "山野笔记" });

  // h1 + ten h2 entries in the book's own TOC. The reported current entry is
  // the last heading visible on the page, which depends on engine layout (the
  // first page fits 一、出发 here), so only the total is asserted.
  await expect(page.locator("[data-reader-chapter]")).toContainText("/ 11 章");
});

/** Whether a heading sits inside the reading viewport right now. */
function headingVisible(label: string): boolean {
  const host = document.querySelector("[data-reading-content]")?.getBoundingClientRect();
  if (!host) return false;
  const view = document.querySelector("foliate-view");
  const paginator = view?.shadowRoot?.querySelector("foliate-paginator");
  for (const frame of Array.from(paginator?.shadowRoot?.querySelectorAll("iframe") ?? [])) {
    const iframe = frame as HTMLIFrameElement;
    const doc = iframe.contentDocument;
    if (!doc) continue;
    const heading = Array.from(doc.querySelectorAll("h1, h2, h3, h4, h5, h6")).find(
      (el) => (el.textContent ?? "").trim() === label,
    );
    if (!heading) continue;
    const box = heading.getBoundingClientRect();
    const frameBox = iframe.getBoundingClientRect();
    const left = box.left + frameBox.left;
    const top = box.top + frameBox.top;
    return (
      top + box.height > host.top + 4 &&
      top < host.bottom - 4 &&
      left + box.width > host.left + 4 &&
      left < host.right - 4
    );
  }
  return false;
}

test("Markdown TOC nests headings and jumps to a section anchor inside the chapter", async ({
  page,
}) => {
  await page.goto("/");
  await importMarkdown(page, "public/demo/markdown-article.md");
  await openReader(page, /山间笔记/);
  await expect
    .poll(async () => (await snapshot(page)).text, { timeout: 15_000 })
    .toContain("山间笔记");
  await expect.poll(() => page.evaluate(headingVisible, "七、日出")).toBe(false);

  await page.getByRole("button", { name: "目录与书签", exact: true }).click();
  const expand = page.getByRole("button", { name: "展开 山间笔记" });
  if ((await expand.count()) > 0) await expand.click();
  const entry = page.getByRole("button", { name: /七、日出/ });
  await expect(entry).toBeVisible({ timeout: 10_000 });
  await entry.click();

  await expect
    .poll(() => page.evaluate(headingVisible, "七、日出"), { timeout: 10_000 })
    .toBe(true);
  await expect(page.locator("[data-reader-chapter]")).toContainText("/ 11 章");
});

test("Markdown H1 headings split the book into separate foliate sections", async ({ page }) => {
  const paragraph = "山路很长，走一段就停下来歇一歇，看看远处的云。".repeat(3);
  const longChapter = Array.from({ length: 12 }, () => paragraph).join("\n\n");
  const source = `---\ntitle: 双章\n---\n\n# 第一章\n\n${longChapter}\n\n# 第二章\n\n短章第一段。\n\n短章第二段。\n`;
  await page.goto("/");
  await importMarkdown(page, {
    name: "双章.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(source, "utf8"),
  });
  await openReader(page, /双章/);

  await expect(page.locator("[data-reader-chapter]")).toContainText("第 1 / 2 章");
  await expect
    .poll(async () => (await snapshot(page)).text, { timeout: 15_000 })
    .toContain("第一章");

  await expect.poll(() => page.evaluate(headingVisible, "第二章")).toBe(false);
  await page.getByRole("button", { name: "下一章" }).click();
  // In the continuous-scroll default both sections stay mounted: stepping a
  // chapter scrolls the next one into view instead of swapping pages. Its
  // short tail cannot align to the top at the book's end, so assert what the
  // reader sees rather than the paged chapter readout.
  await expect.poll(() => page.evaluate(headingVisible, "第二章"), { timeout: 10_000 }).toBe(true);
  await expect
    .poll(async () => (await snapshot(page)).text, { timeout: 10_000 })
    .toContain("短章第一段。");
});

test("Markdown local images fall back to alt text where the browser cannot resolve them", async ({
  page,
}) => {
  const source =
    "---\ntitle: 图片笔记\n---\n\n# 图\n\n![山景](img/missing.png)\n\n![远程](https://example.com/a.png)\n";
  await page.goto("/");
  await importMarkdown(page, {
    name: "图片笔记.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(source, "utf8"),
  });
  await openReader(page, /图片笔记/);

  await expect.poll(async () => (await snapshot(page)).text, { timeout: 15_000 }).toContain("山景");
  const snap = await snapshot(page);
  expect(
    snap.images.some((img) => img.src === "img/missing.png"),
    "解析不到的本地图片不能留成破图",
  ).toBe(false);
  expect(snap.images).toContainEqual({ src: "https://example.com/a.png", alt: "远程" });
});

/** MathML formulas inside the rendered section iframes. */
function readMath() {
  const view = document.querySelector("foliate-view");
  const paginator = view?.shadowRoot?.querySelector("foliate-paginator");
  const docs = Array.from(paginator?.shadowRoot?.querySelectorAll("iframe") ?? [])
    .map((frame) => (frame as HTMLIFrameElement).contentDocument)
    .filter((doc): doc is Document => doc !== null && doc.body !== null);
  const maths = docs.flatMap((doc) => Array.from(doc.querySelectorAll("math")));
  return {
    text: docs.map((doc) => doc.body.textContent ?? "").join("\n"),
    math: maths.map((el) => ({
      annotation: el.querySelector("annotation")?.textContent ?? "",
      display: el.getAttribute("display"),
      width: el.getBoundingClientRect().width,
    })),
  };
}

test("Markdown math renders as MathML while prices stay text", async ({ page }) => {
  const source =
    "---\ntitle: 公式笔记\n---\n\n# 公式\n\n行内 $E = mc^2$ 与价格 $5 and $10。\n\n$$\n\\frac{a}{b} + \\sqrt{12}\n$$\n";
  await page.goto("/");
  await importMarkdown(page, {
    name: "公式笔记.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(source, "utf8"),
  });
  await openReader(page, /公式笔记/);

  await expect
    .poll(async () => (await page.evaluate(readMath)).math.length, { timeout: 15_000 })
    .toBe(2);
  const snap = await page.evaluate(readMath);
  expect(snap.math.map((m) => m.annotation)).toEqual(["E = mc^2", "\\frac{a}{b} + \\sqrt{12}"]);
  expect(snap.math[0]!.display).toBeNull();
  expect(snap.math[1]!.display).toBe("block");
  expect(
    snap.math.every((m) => m.width > 0),
    "MathML 公式要真正排出版面",
  ).toBe(true);
  expect(snap.text).toContain("价格 $5 and $10。");
  expect(snap.text).not.toContain("$E = mc^2$");
});
