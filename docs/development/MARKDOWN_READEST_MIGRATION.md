# 方册 · Markdown 迁移到 Readest 路线开发文档

> 状态：M0–M4 已完成（M4 最终验收 2026-12-19 通过）；数学公式增量已启用（2026-12-19）
> 日期：2026-12-18（决策定稿 2026-12-18；M3/M4 与数学增量 2026-12-19）
> 代码基线：`3a57720`（M0 前置；M1 `56ce066`；M2/M3 `50b6ddb`；M4 见下方实施记录）
> 参考实现：Readest `377459a`（2026-12-18）的 Markdown 阅读实现
> 相关文档：`docs/development/IMPLEMENTATION_PLAN.md`、`THIRD-PARTY-NOTICES.md`

---

## 1. 背景与目标

### 1.1 现状

方册的 Markdown 目前走 **prose（纯文本）路径**：

- 后端 `src-tauri/src/document/plain.rs` 用手写解析器把 `.md` 拆成 `RawChapter { title, paragraphs, styles }`，其中 `styles` 是 `ParagraphStyle` 旁路（`h2`–`h6`、`quote`、`code`、`list`、`table`、`table-head`、`image`、行内 span）。
- 前端 `ReaderChapterView` 在纯文本上叠加样式渲染；目录、标注、搜索、朗读、AI 都围绕「段落文本 + UTF-16 偏移」工作。
- 浏览器端 `src/lib/local/markdown.ts` 是后端解析器的镜像，导入时存纯文本章节。

这套模型保住了标注/搜索/朗读的偏移一致，但渲染能力是自维护的：

- 表格只是 `a | b` 文本行 + 表头样式，不是真正的列布局；
- 代码块没有语法高亮、块内空行被跳过；
- 数学公式、完整脚注、复杂 HTML 块未支持；
- 嵌套列表、图片、引用式链接等每加一项都要同时改 Rust/TS 两套解析器、样式模型和渲染器，长期是重复造轮子。

### 1.2 决策

走 **Readest 路线**：Markdown 渲染为净化后的 HTML，再构造成内存中的 foliate-js book，由既有 foliate 阅读链路渲染；后端解析器改用 **`comrak`**，只负责纯文本章节抽取（搜索 / RAG / AI / 笔记导出），前端渲染用 **`marked`**。

理由：

1. 方册已经 vendor `foliate-js`（`src/vendor/foliate-js`），EPUB/MOBI 的排版、目录、CFI 标注、进度、TTS、主题、简繁转换、校对都走这条链路；Markdown 走同一路径后这些能力直接继承。
2. `marked` + `marked-footnote`（可选 KaTeX 数学扩展）是成熟渲染方案；Readest 已经验证了「HTML → 内存 foliate book」的契约与坑点，可直接借鉴其 AGPL 源码。
3. 后端用 `comrak` 做 GFM 文本抽取，比手写解析器可靠；后端只产纯文本，不再维护样式旁路。
4. 显示与文本语料分离：显示以 `marked` 渲染的 foliate book 为准；搜索/AI 语料以 `comrak` 为准。两者通过共享语料测试约束，不要求逐字节相同。

### 1.3 非目标（本轮不做）

- 不引入完整第三方阅读器应用（不嵌 Readest/Koodo/Joplin）。
- 不做 Markdown 目录/zip 打包导入（浏览器端相对图片仍不可用）。
- 不做 Mermaid、Wikilinks、自定义容器语法。
- 不重做 EPUB/MOBI/PDF/TXT 的渲染路径。
- 不修改 Readest 的商标、品牌或 UI 资产。

---

## 2. 目标架构

### 2.1 导入链路（桌面端）

```
用户选 .md
  → Rust import_book
      ├─ detect_format / sha256 / dedupe
      ├─ read_metadata（frontmatter：title/author/description/language；沿用现有 Rust 解析）
      ├─ read_chapters（comrak → RawChapter { title, paragraphs, styles: [] }，按 H1 分章）
      ├─ copy_markdown_assets（comrak 收集的图片引用；相对/绝对路径 → <id>.assets/<asset_key>）
      │    └─ 写 book_assets(book_id, rel)
      ├─ 复制源文件到 books/<id>.md
      └─ 入库 books + chapters + book_assets
```

- `RawChapter.styles` 对 Markdown 不再生成（保留字段给旧数据/其他用途）。
- 章节按 `<h1>` 切分，与前端 `htmlBook` 的 section 切分规则保持一致。
- 图片：相对路径（限制在文档目录内）与绝对路径（桌面端允许，复制后改写为 `external/<sha256(abs)>.<ext>`）都复制进 `<id>.assets/`；`book_assets.rel` 存这个可迁移相对路径。
- 旧书：migration 标记 Markdown `chapters_pending = 1`，`chapters::backfill` 重新用 comrak 抽取、复制图片、重建 `book_assets`（已存在的 assets 文件直接复用，不因原图路径丢失而退回 alt）。

### 2.2 阅读链路（桌面端 / 浏览器端共用前端）

```
打开 Markdown 书
  → FoliateBookView（format === "markdown"）
      ├─ 取原始 .md 字节（桌面：bookFile / bookSourceUrl；浏览器：IndexedDB files）
      ├─ makeMarkdownBook(source, filename, { loadImage })
      │    ├─ parseFrontmatter（剥离 YAML；显示元数据用，不写回库）
      │    ├─ marked (gfm + marked-footnote + 可选 math) → raw HTML
      │    ├─ sanitizeHtml（DOMPurify 白名单，含 MathML 时放开对应标签）
      │    └─ buildHtmlBook
      │         ├─ 按 <h1> 切 section（前导内容成为 preamble section）
      │         ├─ 生成 h1–h6 嵌套目录，锚点 id 唯一化
      │         ├─ 每章脚注重新编号、从 1 开始
      │         ├─ 每节包成 XHTML（XMLSerializer，非 innerHTML）
      │         ├─ section.id = "0"/"1"…、cfi = CFI.fake.fromIndex(index)
      │         ├─ load / loadText / loadContent / unload / createDocument / resolveHref
      │         └─ transformTarget（复用校对/简繁/标点等 data 管线）
      ├─ loadImage(src)：桌面 → IPC book.markdown_image(book_id, src) → Blob → blob URL
      │                   浏览器 → 返回 null（图片保留 alt / 占位）
      └─ view.open(book)  → foliate 负责排版、翻页/滚动、目录、CFI 标注、TTS、搜索、主题
```

后端章节仍保留：

- 全库搜索（`library/retrieval/search.rs`）、RAG、AI 摘要/导读/对话引用、图谱、笔记导出用 `chapters` 纯文本；
- 书内搜索（`FoliateSearchPanel`）走 foliate 自己的搜索；
- 朗读（foliate 路径）由 `FoliateBookView.collectBlocks()` 从当前 section DOM 取块，不依赖后端 chapters；
- 进度按全局 fraction 映射，`chapters` 的 H1 章节与 foliate section 一一对应。

### 2.3 职责边界

| 模块                     | 负责                                                                  | 不负责                |
| ------------------------ | --------------------------------------------------------------------- | --------------------- |
| Rust `comrak` 抽取       | 纯文本章节（H1 分章、标题、段落、列表、表格文本、代码、脚注文本等）   | 样式、渲染、HTML 输出 |
| Rust 图片资产            | 复制相对/绝对图片、`book_assets` 表、`markdown_image` 解析、pack 打包 | 浏览器相对图片        |
| TS `marked` + `htmlBook` | 渲染 HTML、拆 section、TOC、脚注、数学、净化、XHTML                   | 全库搜索/AI 语料      |
| foliate-js               | 排版、分页/滚动、CFI、标注显示、TTS、书内搜索、主题                   | 后端章节抽取          |
| 浏览器端                 | 用 `marked` 同时做显示与本地章节文本抽取                              | comrak / 本地图片解析 |

---

## 3. 依赖与许可证

### 3.1 新增依赖（版本在实施时锁定并写入 lockfile）

| 依赖                                     | 用途                         | 许可（以安装包 LICENSE 为准） | 备注                                                                                                                                           |
| ---------------------------------------- | ---------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `comrak`（Rust）                         | GFM Markdown → AST / 纯文本  | BSD-2-Clause                  | 开启 `strikethrough`、`table`、`tasklist`、`autolink`、`footnotes`（1.4.0 无 `tagfilter`）；数学增量开启 `math_dollars` + `math_dollars_block` |
| `marked`（JS）                           | Markdown → HTML              | MIT                           | GFM 模式                                                                                                                                       |
| `marked-footnote`（JS）                  | `[^label]` 脚注              | MIT                           | 与 comrak footnotes 对齐                                                                                                                       |
| `marked-katex-extension` + `katex`（JS） | `$...$` / `$$...$$` → MathML | MIT                           | 已启用：`marked-katex-extension@5.1.13` + `katex@0.18.11`；`output: "mathml"`，无 KaTeX 样式表/字体；独立 lazy chunk                           |
| `dompurify`（JS）                        | HTML 白名单净化              | Apache-2.0 / MPL-2.0 双许可   | 需允许 MathML 标签/属性（启用数学时）                                                                                                          |

### 3.2 Readest 代码借鉴

- Readest 许可：**AGPL-3.0-or-later**（LICENSE 为 AGPL v3 全文，README 声明 or-later）；方册：**AGPL-3.0-or-later**。两者兼容，可直接改编，无需额外授权。
- 参考文件（固定上游 commit `377459a`，实施时记录实际取用 commit）：
  - `apps/readest-app/src/utils/md.ts`
  - `apps/readest-app/src/utils/htmlBook.ts`
  - `apps/readest-app/src/utils/mdFootnotes.ts`
  - `apps/readest-app/src/utils/mdFrontmatter.ts`
  - `apps/readest-app/src/utils/sanitize.ts`
  - 对应测试（`__tests__/utils/md.test.ts` 等）
- 必须履行的义务：
  1. `THIRD-PARTY-NOTICES.md` 的 `readest` 段从「AGPL source files are not shipped」改为实际借鉴的文件清单、上游 commit、版权归 Readest contributors、许可证 AGPL-3.0-or-later。
  2. 每个借鉴文件头部加来源注释（`Adapted from Readest (AGPL-3.0-or-later), commit <hash>`），保留原许可声明。
  3. 新增的 JS/Rust 依赖逐个登记进 `THIRD-PARTY-NOTICES.md`。
  4. 不使用 Readest 名称、Logo、品牌文案、UI 资产。
  5. 方册保持 AGPL-3.0-or-later 发布；若未来需要非 AGPL 发行，必须移除 Readest 衍生代码。

### 3.3 Bundle 约束

- 现状 index 约 500.18 kB（既有红线 500 kB，CI 只报告不硬卡）。Markdown 渲染模块（marked、DOMPurify、htmlBook、KaTeX 若启用）必须 **lazy load**，随 `FoliateBookView`/Markdown 书首次打开按需加载，不能进 index。
- 实施后记录 index 与新增 chunk 的体积；KaTeX 体积大，若启用则放进独立动态 chunk，或延后到「数学支持」阶段。
- 数学增量后（2026-12-19）：index **435.37 kB**（gzip 125.48 kB）不变；`book-*.js` 37.52 kB（gzip 15.21 kB）、`parser-*.js` 69.76 kB（gzip 22.10 kB，含无 KaTeX 的 math tokenizer）、`katex-*.js` **259.10 kB**（gzip 77.72 kB，独立动态 chunk）。`index` / `book` / `parser` chunk 内无 KaTeX 渲染代码，只有 `loadMathExtension()` 里的动态 `import("katex")`；正文不含 `$` 的 Markdown 书不会加载 `katex-*.js`。

---

## 4. 详细设计

### 4.1 后端：comrak 纯文本抽取

文件：`src-tauri/src/document/plain.rs`（或拆出 `document/markdown.rs`，由 `plain.rs` 调用）

**入口保持**：`read_chapters(path, BookFormat::Markdown)` 返回 `Vec<RawChapter>`；`RawChapter.styles` 为空。

**解析规则**

1. 解码：沿用 `decode_text`（UTF-8，失败回退 GB18030），去 BOM、统一换行。
2. Frontmatter：沿用现有 Rust `frontmatter()`（title/authors/description/language）；`read_metadata` 继续作为书架元数据权威；章节正文跳过 frontmatter 块。
3. 用 `comrak::Parser::new_ext` + 匹配扩展解析为 AST（`ComrakOptions` 开启 GFM 扩展）。
4. 按顶层 `Heading(level=1)` 切章：
   - 章标题 = 标题内联文本（去掉强调/代码标记后的纯文本）；
   - 前言（第一个 H1 之前的内容）并入首章（与现行为一致：`markdown_splits_on_h1_only` 的测试语义保留）；
   - 只有标题没有正文的空章丢弃（保持现行为）；
   - 全文无 H1 → 单章，标题用 frontmatter title 或文件名。
5. 段落抽取（`paragraphs`）：
   - 段落、标题（h2–h6 作为正文段落保留，搜索/TTS/AI 需要）、引用块、列表项（含嵌套缩进仅作为文本，不再生成 `depth` 样式）、代码块（逐行保留）、表格（每行压成 `a | b` 纯文本）、脚注引用/定义按纯文本保留（不丢文字）；
   - 图片：不进入正文段落（或仅保留 alt？**决策：不写 marker 段落，图片由前端 HTML 渲染；后端仅收集引用用于资产复制**）；
   - HTML 块：按文本内容提取（comrak 的 `html` 节点取原始文本/文本内容，避免吞字）。
6. 图片引用收集：遍历 AST 的 `Image` 节点（以及 `HtmlInline/HtmlBlock` 里的 `<img src=...>` 可复用现有 `html_image` 逻辑），产出 `(alt, dest)` 列表；沿用 `local_image_path` / `normalize_relative_path` / `external_asset_rel` / `image_extension` 规则。
7. 资源复制：`copy_markdown_assets` 改为接受图片引用列表（不再扫描 chapter marker），复制到 `<id>.assets/<asset_key(rel)>`，并返回 `Vec<String>`（rel 列表）供写 `book_assets`。
   - 复用现有逻辑：相对路径必须在文档目录内（canonicalize + starts_with root）；绝对路径只收单 `/` 开头、扩展名白名单、`MAX_ASSET_BYTES` 限制；`external/<sha256(abs)>.<ext>` 改写；已存在资产文件时直接视为成功（支持 pack 导入与重抽取）。
   - 失败/远程/data URI → 跳过（前端渲染时由 `loadImage` 返回 null 保留 alt）。
8. 章节 `sections`：`ChapterMeta.sections` 对 Markdown 可停止生成（foliate 目录接管）；保留字段和旧逻辑到清理阶段再删，避免一次性破坏绑定与测试。

**测试**

- 现有 `document::plain` 中 Markdown 解析测试改写为 comrak 语义断言（分章、frontmatter、标题/列表/表格/代码/脚注文本、图片引用收集、GB18030、绝对路径图片、越界拒绝）。
- 共享语料测试：`e2e/fixtures/markdown-corpus/` 下放边界样例 + 期望 JSON（章节标题/数量/空白归一化文本）；Rust 测试断言 comrak 输出，TS 测试断言 marked 派生文本，两边都跑同一份期望。

### 4.2 后端：`book_assets` 表与图片解析

**迁移 39（`book_assets` + Markdown 重抽取）**

```sql
CREATE TABLE book_assets (
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  rel     TEXT NOT NULL,
  PRIMARY KEY (book_id, rel)
);
UPDATE books SET chapters_pending = 1 WHERE format = 'markdown';
DELETE FROM chapter_summaries WHERE book_id IN (SELECT id FROM books WHERE format = 'markdown');
DELETE FROM chunks WHERE book_id IN (SELECT id FROM books WHERE format = 'markdown');
```

- `rel` 是可迁移相对路径：文档内相对路径（`img/pic.png`）或外部图片 `external/<sha256(abs)>.<ext>`。
- 资产文件仍为 `<books_dir>/<id>.assets/<asset_key(rel)>`；`asset_key` 与现有实现保持一致，旧资产文件无需搬动。
- 回填（`chapters::backfill`）：comrak 抽取 → 复制/复用图片 → `replace` 章节 → 重写 `book_assets` → 清 `chapters_pending`。
- 清理：`forget_assets` 删除目录；`book_assets` 随 `books` 行级联删除。
- 打包：`pack::markdown_assets` 改为读 `book_assets` 行（不再扫章节 marker），条目仍为 `assets/<rel>`；解包暂存目录按 `rel` 还原文件。导入 pack 时，comrak 收集的绝对/相对引用在复制阶段优先检查暂存目录里的 `rel` 文件（原始绝对路径在新机器不存在也能导入）。

**新命令：`book.markdown_image`**

- 签名：`book_markdown_image(state, book_id: String, src: String) -> AppResult<tauri::ipc::Response>`（返回字节，与 `book_asset` 一致的二进制 IPC）。
- 逻辑：`local_image_path(&src)` → 得到 `rel`（绝对路径经 `external_asset_rel` 改写）→ `asset_key(rel)` → 校验 `rel` 在 `book_assets` 或资产文件存在 → `read_markdown_asset(&assets_dir, &rel)`。
- 安全：拒绝 `..` 越界、非图片扩展名、超过 `MAX_ASSET_BYTES`；不读 `rel` 之外的文件。
- 注册到 `lib.rs` 与 `export_bindings`，重新生成 `src/lib/bindings.ts`；前端 IPC 封装同步。

### 4.3 前端：Markdown → 内存 foliate book

目录：`src/features/markdown/`（或 `src/lib/markdown/`，实施时按现有 feature 结构放置）

| 文件               | 来源 / 职责                                                                                                                                               |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `md.ts`            | 改编 Readest `md.ts`：创建作用域化的 `Marked` 实例（GFM + footnote + 可选 math 扩展），`makeMarkdownBook(source, filename, opts)`；不污染全局 marked 单例 |
| `htmlBook.ts`      | 改编 Readest `htmlBook.ts`：`buildHtmlBook(safeHtml, metadata, cover, dir, loadImage)`，返回 foliate 兼容 `BookDoc`                                       |
| `mdFootnotes.ts`   | 改编 Readest：`marked-footnote` 前缀、缩进归一化、Pandoc 行内脚注展开、每章脚注提取/重建                                                                  |
| `mdFrontmatter.ts` | 改编 Readest：frontmatter 解析；仅用于前端显示元数据/封面，**不写回数据库**（书架元数据由 Rust 导入时写入）                                               |
| `sanitize.ts`      | 改编 Readest：DOMPurify 白名单；启用数学时加 MathML 标签/属性                                                                                             |
| `book.ts`          | 方册适配层：取源字节（桌面 `ipc.bookFile` / 浏览器本地存储）、调用 `makeMarkdownBook`、`loadImage` 回调、错误兜底                                         |

**`BookDoc` 契约（照 Readest 的坑）**

- `section.id` 必须是字符串（`"0"`、`"1"`…）；
- 必须提供 `loadText: async () => string`；
- `section.cfi = CFI.fake.fromIndex(index)`，不能是空字符串；
- `load()` 与 `createDocument()` 用同一份 XHTML 字符串；
- `resolveHref` 对越界索引/未知锚点返回 `null`，不静默落第 0 节；
- `transformTarget` 与 `data` 事件复用 foliate 现有校对/简繁/标点管线；
- `createObjectURL` 的 section 与图片 blob URL 在 `unload()` / `destroy()` 时 revoke，注意一个 section 可能同时在两个视图（脚注弹窗）。

**图片 `loadImage`**

- 桌面端：
  ```ts
  async function loadImage(src: string): Promise<Blob | null> {
    // 只处理本地引用；http(s)/data 由净化/策略决定（不联网加载远程图片）
    const bytes = await ipc.markdownImage(bookId, src);
    return new Blob([bytes]); // MIME 由扩展名推断或后端返回
  }
  ```
  后端返回 `tauri::ipc::Response` 字节；前端按扩展名构造 Blob（`image/png`、`image/jpeg` 等）。
- 浏览器端：`loadImage` 返回 `null`；生成 HTML 后把未解析的本地 `<img>` 替换成 `alt` 文本/占位，避免破图。
- CSP 已核对：`img-src` 包含 `blob:` 与 `data:`，`frame-src` 包含 `blob:`，与 Readest 的 blob URL 方案兼容。
- 性能：同一本书的图片解析结果做内存缓存（按 `src`）；`unload()` 时 revoke 对应 blob URL。

**数学（已启用 2026-12-19）**

- 渲染：`math.ts` 的 `loadMathExtension()` 动态加载 `katex` + `marked-katex-extension`（独立 `katex-*.js` chunk）；`output: "mathml"`、`throwOnError: false`，不引 KaTeX 样式表/字体（MathML 由 WebKit/Chromium 原生排版）。`$$` 块沿用 marked-katex-extension 的 `blockKatex`，行内 `$…$` / `$$…$$` 用 Readest 的 Pandoc 规则（`$5 and $10` 保持文本、CJK 紧邻可用、闭合 `$` 后不能紧跟数字）。`md.ts` 的 `enableMath` 默认开；正文不含 `$` 时不加载 KaTeX chunk；`enableMath: false` 保持字面量并关闭 MathML 白名单。
- 净化：`sanitize.ts` 现有 MathML 标签/属性白名单放行 KaTeX 输出（`math` / `semantics` / `annotation` / `mfrac` / `mtable` … 与 `display` / `encoding` / `mathvariant` / `fence` / `columnalign` 等），`script` / `onclick` 仍被剥除。
- 后端：comrak 开启 `math_dollars` + `math_dollars_block`；`NodeValue::Math` / `MathBlock` 的 TeX 源码去空白后进入纯文本语料（与前端 `inlineMath` / `blockKatex` token 的 `text.trim()` 对齐），共享语料新增 `math.md/json`。标题含公式时 TOC 标签与锚点取 TeX 源码（否则 `textContent` 会把渲染字形与 `annotation` 读两遍，如 `x2x^2`）。
- 已知边界：跨行行内 `$a\nb$` 与段落中间跨行的 `$$…$$`，comrak 视为数学、前端按字面量显示（Readest 的行内规则不允许换行；共享语料不覆盖这两种写法）。

### 4.4 前端：接入 foliate 路径

**`isFoliateFormat`（`src/features/library/format.ts`）**

- `FOLIATE_FORMATS` 加入 `"markdown"`。
- 注意两个消费面：
  1. `ReaderPage` 用它选择渲染路径；
  2. `src/features/notes/aggregate.ts` 用它决定标注位置单位（`节` vs `章`）。Markdown 切到 foliate 后标注是 CFI 定位，显示「节」；需确认文案与测试预期并更新 `format.test.ts`、notes 相关测试。

**`FoliateBookView.tsx`**

- `format === "markdown"` 分支：不调用 `makeBook(file/url)`，改为：
  1. 取源字节（桌面 `ipc.bookFile(bookId)`；浏览器 `ipc.bookFile` 本地存储返回字节）；
  2. `import("@/features/markdown/book")` 懒加载，调用 `makeMarkdownBook`；
  3. `view.open(book)`，后续回调/样式/CFI 逻辑与 EPUB 完全一致。
- `CONTAINER` 不需要新增（markdown 不走 `makeBook`）。
- `demo` 路径：浏览器 demo 若有 markdown 样例，走同一构造器（可选）。

**`ReaderPage.tsx`**

- `useFoliate = isFoliateFormat(format)` 自动为 true；确认所有 prose 专属分支在 markdown 下不触发：
  - `goTo`/`jumpTo` 走 foliate 的 fraction 分支；
  - `toc` 使用 `foliateChapters` / `foliateTocIdx`（`hasToc`），目录项来自 `htmlBook` 的 h1–h6 嵌套 TOC；
  - 搜索：书内搜索走 foliate 面板；全库/语义搜索命中跳转走 `initialQuery` + `initialSnippet`；
  - 批注：新建标注存 CFI（`annotations::create(..., cfi)`）；点击/编辑沿用 foliate overlayer；
  - TTS：走 `FoliateBookView.collectBlocks()` + foliate 覆盖层高亮；
  - 简繁/校对/字体/主题/竖排：沿用 foliate 路径。
- 后端 `chapters` 仍用于：全库搜索命中、AI 摘要/导读、图谱、笔记导出、全局进度；`globalProgress(chapters, ...)` 依赖后端 H1 章节数，comrak 抽取必须保证与 foliate section 数一致（共享语料测试 + e2e 断言）。

### 4.5 标注、书签与进度迁移

- 现状：
  - 标注：`annotations.cfi` 可为 NULL（prose 用 chapter/offset；foliate 用 CFI）。
  - 书签：`chapter_idx + fraction`；foliate 的 `jumpTo` 按 `globalProgress(chapters, idx, fraction)` 映射到全书 fraction。
  - 进度：全局 fraction。
- Markdown 切到 foliate 后：
  - 新标注写 CFI；新书签/进度沿用现有字段（章节索引来自 comrak，需与 foliate section 对齐）。
  - 旧 Markdown 标注（无 CFI）在 foliate 路径不可定位。
- **决策（默认，项目未发布）**：迁移 40 清理 Markdown 旧标注与书签（保留进度），避免笔记页出现无法跳转的旧条目；若需保留，则改为「按文本在 foliate sections 中搜索重锚生成 CFI」的迁移任务（工作量另估）。
  - 注意清理会触发 WebDAV 同步的删除传播（若用户启用了同步），实施前确认。
  - 清理前遵循删除前快照机制？迁移无法触发 UI 快照；可在 migration 注释说明并建议发布前版本处理。项目未发布阶段可接受。

### 4.6 浏览器端

- 导入（`src/lib/local/import.ts`）：
  - Markdown 用 marked 渲染 HTML → 从 DOM 提取章节（按 `<h1>` 切分，`textContent`/块级文本抽取）写入本地 `chapters` 与 `toc`；`styles` 不再写。
  - 元数据：frontmatter（title/authors/description/language）沿用/对齐 Readest 解析；封面暂不做。
  - 图片：单文件拿不到同级/绝对路径图片，`loadImage` 返回 null，渲染时替换为 alt 文本；文档说明限制。
- 阅读：与桌面共用 `FoliateBookView` + 内存 book（`bookFile` 从 IndexedDB 取字节）。
- 搜索/AI：本地章节文本供本地搜索；浏览器端无后端 AI 缓存（现状）。
- 旧本地书：项目未发布，不做旧 MD 迁移；如本地已有旧章节，重新导入即可。

### 4.7 打包 / 备份 / 导出

- `pack::markdown_assets` 改为读 `book_assets`；`.ctz` / `.ctzx` 条目仍为 `assets/<rel>`，格式兼容旧包（旧包导入时无 `book_assets`，由导入复制阶段重建）。
- 全库备份原样打包 `books/` 与 assets 目录，不变。
- 单本「原始文件」导出仍只导 `.md` 源文件（图片不随原文件导出，与既有语义一致；书档才带图片）。
- 彻底删除：`forget_assets` 删除目录，`book_assets` 随外键级联。

### 4.8 旧代码清理（最后阶段）

- `document/plain.rs`：删除手写 Markdown 解析/样式生成/实体/`==高亮==`/引用式解析等；保留 TXT 分章、解码、frontmatter、comrak 抽取、图片复制/解析。
- `src/lib/local/markdown.ts`：删除手写解析器，改为 marked 派生文本抽取（或复用 `features/markdown` 的工具）。
- `ParagraphStyle` / `chapters.styles`：保留列与类型以兼容旧库（或后续 migration 清理），但 Markdown 不再写入；`ReaderChapterView` 的 Markdown 样式分支在确认无其他格式使用后可精简（TXT 仍走 prose，但无 styles）。
- `ChapterMeta.sections`：Markdown TOC 改由 foliate 提供后停止使用，清理阶段评估删除字段与 `tocRows` 的章节小节展开（保留 PDF/foliate TOC 逻辑）。
- `src/lib/local/markdown.test.ts` 等旧测试：替换为 marked/comrak 新测试。

---

## 5. 分阶段实施计划

### M0 — 准备（不改行为）✅ 2026-12-18

- [x] 锁定并安装依赖：`comrak@1.4.0`（`default-features = false`）、`marked@18.4.2`、`marked-footnote@1.4.0`、`dompurify@3.5.1`；按 §9.1 第一版不装 KaTeX，`src/features/markdown/math.ts` 预留 `enableMath` 动态入口。
- [x] 更新 `THIRD-PARTY-NOTICES.md`：新增依赖许可、Readest 借鉴段（文件清单 + commit `377459ac1c786304b93ceae2b0da07963b388a14` + AGPL 声明）。
- [x] 移植 Readest 5 个工具文件 + 测试到 `src/features/markdown/`（带来源头注释），改为方册类型：`BookDoc`/`BookMetadata`/`TocItem` 在 `src/features/markdown/types.ts`，`CFI` 从 vendor `foliate-js/epubcfi.js` 导入（`src/types/foliate-js.d.ts` 增加该模块声明）。
- [x] 跑通移植后的单测与 `tsc`/`oxlint`/`prettier`；`vite build` 记录：index 435.35 kB（gzip 125.48 kB），无新增 chunk、产物中无 Markdown 模块。
- **出口**：工具层单测 83 全绿（3 文件）；bundle 记录；无用户可见行为变化。

> M0 实施记录（2026-12-18）：Readest 上游 `377459ac1c786304b93ceae2b0da07963b388a14`。适配点：`makeMarkdownBook(source, filename, { loadImage, enableMath })`；frontmatter `cover` 按 §9.5 不解析；语言检测改为轻量脚本识别（不引入 franc/iso-639）；数学按 §9.1 保留 `$…$` 原文，对应测试改为断言不渲染 MathML。

### M1 — 前端渲染接入（桌面端先跑通）

- [x] `book.ts`（M1 草稿写作 `markdownBook.ts`，按 §4.3/§4.4 命名）：读取源 `.md` → marked → sanitize → `buildHtmlBook`；本地图片经 `book.markdown_image` 解析，失败回退 alt。
- [x] 后端新增 `book.markdown_image` 命令（先用现有 assets 目录与 `local_image_path`/`asset_key` 解析，不依赖新表）。
- [x] `FOLIATE_FORMATS` 加入 `markdown`；`FoliateBookView` 支持 markdown 内存 book；`loadImage` 桥接。
- [x] 验证：导入/打开、标题/表格/脚注/代码/图片（相对 + 绝对）、目录、主题/字体/滚动/翻页、链接、简繁/校对、书内搜索、TTS、标注 CFI、书签/进度。自动化与 **2026-12-18 晚桌面真机逐项验收**均通过（见下方实施记录；校对规则入口当前不存在，仅保留 transformTarget 管线单测）。
- [x] 更新 `format.test.ts`、notes 标注单位测试与 e2e（`e2e/markdown-reading.spec.ts` 重写为 foliate 路径）。
- **出口**：桌面端 Markdown 由 foliate 渲染，核心阅读链路通过；后端仍是旧解析器（用于搜索/AI 对照）。

> M1 实施记录（2026-12-18）：新增 `src/features/markdown/book.ts`（适配层）+ `book.test.ts`；`htmlBook.ts` 对解析失败的本地 `<img>` 回退为 alt 文本、远程/`data:` 保留；`book_markdown_image` 走 `plain::read_markdown_image`（`markdown_asset_rel` 统一相对/绝对路径规则，未引入 `book_assets`）；`decodeText` 提取到 `src/lib/textDecoding.ts` 供浏览器导入与 Markdown 渲染共用。自动化：`pnpm verify` 全绿（typecheck / oxlint / vitest / vite build）；`pnpm verify:rust` 全绿（fmt / clippy / 1046 tests）；e2e `markdown-reading.spec.ts` Chromium + WebKit 8/8（导入、表格/代码/强调/链接、目录嵌套跳转、多 H1 section、本地图片 alt 回退）。Bundle：index 435.37 kB（gzip 125.48 kB）不变，新增按需 chunk `book-*.js` 105.68 kB（gzip 35.99 kB，marked + DOMPurify + htmlBook），未进首屏。

> M1 桌面真机验收（2026-12-18 晚）：用独立产品名/标识 `FangceAcceptance`（`dev.xlong.fangce.acceptance`）+ 独立数据目录，不写用户真实书库；XCUITest 驱动真实 Tauri 窗口逐项验证 1–15：原生对话框导入 5 个样张（元数据/书架卡正确）；标题 h1–h6、表格、代码、脚注（跳转 + 返回）、强调/删除线；目录 8 项嵌套与锚点跳转；相对/绝对图片（导入后删源文件）经 `book.markdown_image` 仍显示且尺寸 360×200；内部锚点跨页跳转；主题深浅（像素均值 41→234）、楷体/字号/宽松页边距、单页/双页/滚动布局切换、侧边栏折叠/展开；简繁转「驗收樣章」并可还原；竖排 + 替换引号（`﹁弯引号﹂`）；书内搜索跨 H1 命中 2 条并跳转、清除；书签添加/跳回、退出重启恢复 CFI 进度；CFI 标注创建/重开仍在、笔记页单位「第 1 节」、从笔记在书中打开、备注保存、删除；TTS 起停与约 36s 后自动滚到第二章；EPUB（页码样书）回归翻页正常。
> 验收发现并修复 1 处缺陷：foliate 的 `external-link` 事件无监听，默认 `window.open` 在桌面 WKWebView 被忽略 → 外链点击无反应。抽出 `src/features/reader/external.ts::openExternal`（桌面 `openUrl` + 失败 toast、浏览器新标签），`FoliateBookView` 监听 `external-link` 并 `preventDefault`；重测外链拉起系统 Chrome 打开 `example.com`。实现记录：`pnpm verify` 全绿（oxlint 0/0、vitest、build；index 435.37 kB，新增 `book-*.js` 105.68 kB，`FoliateBookView` 54.94 kB）；`pnpm verify:rust` 全绿（fmt / clippy / 1046 tests）。
> 未脚本化项：窗口边框拖拽 resize（XCUITest 无辅助功能权限时无法合成边沿拖拽；需手动拖一下确认）；用户可见「校对规则」入口在当前代码库不存在（M0 单测只覆盖 transformTarget 管线）。

### M2 — 后端 comrak + `book_assets`

- [x] 实现 comrak 抽取（纯文本、H1 分章、图片引用收集），移除 Markdown 样式生成。
- [x] migration 39：`book_assets` 表 + Markdown 标记 pending；`backfill` 重抽取并重建 `book_assets`；pack 导出/导入改读表。
- [x] 新增共享语料测试（Rust comrak vs TS marked 派生文本）。
- [x] 浏览器端导入改为 marked 派生章节文本（与桌面文本语义对齐）。
- **出口**：Rust/TS 语料测试一致；全库搜索/AI 摘要/图谱在 Markdown 书上正常；书档带图片往返通过；`book_assets` 迁移通过。

> M2 实施记录（2026-12-18）：新增 `src-tauri/src/document/markdown.rs`（comrak 1.4.0 · GFM：`strikethrough` / `table` / `autolink` / `tasklist` / `footnotes`；1.4.0 无 `tagfilter` 选项，未启用）。开启 `parse.leave_footnote_definitions` 让脚注定义留在原文位置、未引用定义也保留，与 `marked-footnote` 的 token 流一致。抽取只产 `RawChapter { title, paragraphs, styles: [] }`：H1 分章（前言并入首章、空标题章丢弃、无 H1 用 frontmatter title 或文件名）、段落/标题/引用/列表项（含 task/嵌套）/代码块逐行（含空行）/表格行 `a | b` / HTML 块可见文本；图片不进入正文，仅从 Markdown `Image` 节点与内联/块级 `<img>` 收集 `(alt, dest)`。`plain.rs` 删除手写 Markdown 解析器与样式生成，新增 `extract_markdown` / 新签名 `copy_markdown_assets(images, source, assets_dir) -> Vec<String>`（pack 解包暂存目录里的 `rel` 资产优先于原始绝对路径），`markdown_head` 的首个 H1 也走 comrak；`decode_text` 与 TXT 分章保持不变。代码：`chapters::{set_assets, assets}`；`book_assets` 在全新导入、重复导入刷新、`chapters::backfill` 重建时维护；`pack::markdown_assets` 改读 `book_assets`。migration 39 建表并标记现有 Markdown 书 pending、清 `chapter_summaries`/`chunks`；`forget_assets` 目录清理与 `books` 删除级联不变。按 §9.3 删除 `ChapterMeta.sections` / `ChapterSection` / `sections_of`、`tocRows` 的 Markdown 小节展开、`pendingSectionPara` 与相关测试，`bindings.ts` 重新生成。浏览器端 `src/lib/local/markdown.ts` 改为基于 `createMarkdownParser`（`features/markdown/parser.ts`，与 `md.ts` 共用）的 marked lexer 抽取，语义与 comrak 对齐，不再生成 styles；`import.ts` 改为动态 import 保持 lazy chunk。共享语料位于 `e2e/fixtures/markdown-corpus/`（headings / inline / blocks / footnotes / reference / frontmatter / images 共 7 组 `.md` + `.json`），Rust `document::markdown` 与 TS `src/lib/local/markdown.test.ts` 同时断言。验证：`pnpm verify` 全绿（tsc / oxlint 0-0 / vitest 159+ / vite build）；`pnpm verify:rust` 全绿（fmt / clippy -D warnings / **1049 tests**）；e2e `markdown-reading.spec.ts` Chromium + WebKit **8/8 通过**（先 build）。Bundle：index **435.37 kB**（gzip 125.48 kB）不变；Markdown 相关懒加载拆为 `parser-*.js` 68.30 kB + `book-*.js` 37.31 kB（合计 ≈ 旧 `book-*.js` 105.68 kB），未进首屏。

### M3 — 数据迁移与清理

- [x] migration 40：清理 Markdown 旧标注/书签（按 4.5 决策；确认同步影响）。
- [x] 清理旧解析器与样式渲染（4.8）；移除 `ChapterMeta.sections` 对 Markdown 的使用（按评估）。
- [x] 更新 README（中英）、格式表、`IMPLEMENTATION_PLAN.md` 进度、`THIRD-PARTY-NOTICES.md`。
- **出口**：无死代码/重复解析器；全量校验通过。

> M3 实施记录（2026-12-19）：migration 40（`markdown_legacy_marks_cleanup`）删除 Markdown 书的旧 annotations / bookmarks，并在删除前为每行写入 `annotation_tombstones` / `bookmark_tombstones`（`CAST(strftime('%s','now') AS INTEGER)`）：同步合并按 `updated_at` 的 LWW 会把新墓碑上传并把远端残留的旧 live 行删掉，避免下次 WebDAV 同步把它们拉回；阅读进度不动。迁移测试覆盖只清 Markdown、保留 EPUB、墓碑时间戳晚于旧记录、进度保留。清理（§4.8）：删除 `ParagraphStyle` / `InlineSpan` 与 `RawChapter.styles` / `ChapterContent.styles`（`chapters` 表 `styles` 列作为历史列保留、不再读写），`chapters::insert/content` 去掉 JSON 列读写；前端删除 `useProseReading` 的 Markdown span/run 拆分、`ReaderChapterView` 的块级/行内 Markdown 渲染分支（纯正文段落直接输出文本节点，选择/标注几何按真实文本节点读取）、`ReaderPage` 简繁转换后的 style 修补、globals.css 的 `.prose-heading` / `.prose-quote` / `.prose-code*` / `.prose-list` / `.prose-table*` / `.prose-inline-code` / `.prose-mark` / `.prose-link` 死样式，并删去两条对应单测。README 中英格式表更新为 marked+foliate / comrak 双轨与本地相对+绝对图片；`IMPLEMENTATION_PLAN.md` §0 增补迁移记录、§4 指向 M4；`THIRD-PARTY-NOTICES.md` 更新 comrak 说明与 `parser.ts` 来源。验证：`pnpm verify` 全绿（tsc / oxlint 0-0 / vitest **1840 passed** / build；index 435.37 kB 不变）；`pnpm verify:rust` 全绿（fmt / clippy -D warnings / **1049 passed**）；e2e `markdown-reading` + `body-bold` + `reader-drawer` + `notes-page` + `notes` + `zh-convert` + `selection-toolbar` 双引擎 **62/62**；`prettier --check .` 通过。

### M4 — 最终验收 ✅ 2026-12-19

- [x] 全量 Rust：`cargo test --lib`（1049 passed / 18 ignored）、`cargo clippy --all-targets -- -D warnings`（干净）、`cargo fmt --check`（通过）。
- [x] 前端：`prettier --check .`、`tsc --noEmit`、`oxlint .`（595 文件 / 230 规则，0 warning / 0 error）、`vitest run --maxWorkers=2`（**1840 passed / 180 files**）、`vite build --no-emptyOutDir`。
- [x] E2E：先 build，Markdown 相关 + 回归 19 个 spec 双引擎 **146 passed**（chromium 73 + webkit 73，7.1m）：`markdown-reading` / `body-bold` / `reader-drawer` / `notes-page` / `notes` / `notes-draft` / `notes-export` / `zh-convert` / `selection-toolbar` / `book-import` / `book-meta` / `smoke` / `ai-scope` / `backup` / `reader-position` / `reader-return` / `tts-pill` / `tts-wash` / `import-shortcut`。（未跑全量 522 条单 worker 套件——预计 1.5h+；按 M4「Markdown 相关 + 回归」口径执行。）
- [x] 真机桌面验收：XCUITest 驱动独立 `FangceAcceptance`（`dev.xlong.fangce.acceptance` + 独立数据目录，不碰真实书库）**39/39 检查通过**，见下方记录。
- [x] Bundle：index **435.37 kB**（gzip 125.47 kB）不变；Markdown 渲染全部懒加载——`book-*.js` 37.31 kB（gzip 15.14 kB，DOMPurify + htmlBook）、`parser-*.js` 68.30 kB（gzip 21.48 kB，marked lexer），`FoliateBookView` 55.17 kB；`dist/assets/index-*.js` 中检索 `marked` / `DOMPurify` / `buildHtmlBook` 为 0 命中，未进首屏。

> M4 实施记录（2026-12-19）：
>
> - **门禁**：Rust `fmt --check` / `clippy --all-targets -- -D warnings` / `test --lib` 全绿（1049 passed / 18 ignored；`cargo test` 重写 `bindings.ts` 后 `prettier --write` 无 diff）；前端 `prettier --check .` / `tsc --noEmit` / `oxlint .` / `vitest run --maxWorkers=2`（1840 passed / 180 files）/ `vite build --no-emptyOutDir` 全绿。
> - **真机桌面验收**：新建独立验收数据目录与真实样张 `acceptance.md`（frontmatter、h1–h3、粗体/斜体/删除线/行内代码、引用、嵌套列表、表格、Python 代码块、相对图片 `img/rel.png` + 绝对路径图片 `/tmp/fangce-m4-abs/abs.png`、脚注、`$E = mc^2$`、内部锚点、外链、第二个 H1）。逐项通过：导入后书架卡与元数据正确；首屏 `/ 7 章`（h1–h6 嵌套目录），正文/表格/代码/脚注文本正确，数学保持 `$E = mc^2$` 原文，两张图片经 `book.markdown_image` 加载（AX 中「相对图片」241×160、「绝对图片」321×180）；目录跳到「第二章 归来」→ 第 7 / 7 章并跳回第一章；简繁转换显示「出發」并可还原「第一章 出发」；添加书签（取消本书签）；双击选词 → 记笔记「M4 验收笔记」→ 标注面板 1 条；退出重启恢复到「第二章 归来」且标注仍在。UI 导出书档 `迁移验收.ctz`（2523 B）与加密书档 `迁移验收.ctzx`（2805 B，密码 `m4-pass`）；删除两张源图片并把书库目录移走后，在空书库导入 `.ctz`：正文/表格/代码/2 张图片（AX）与标注均随书档恢复，进度 100% 直接落在「第二章 归来」；TTS 从当前位置起播（出现「暂停朗读」，真实 Edge TTS）；配置本地 mock OpenAI 兼容端点后「章节摘要 → 补齐」写入 2 章摘要并显示（共 2 章 · 2 章有摘要）；全库检索「下山比上山更费膝盖」命中并跳到「第 7 / 7 章 · 第二章 归来」；`.ctzx` 导入弹密码框，输入密码后正常打开。核对库内状态：`book_assets` 两条（`img/rel.png`、`external/<sha256(abs)>.png`），`books/<id>.assets/` 下两个 PNG 均在，`chapters_pending = 0`，`annotations = 1`，`chapter_summaries = 2`。日志与截图在 `/tmp/fangce-m4/`（`runner-log.txt`、`01`–`16-*.png`）。
> - **口径说明**：AI 摘要用本地 mock SSE 端点验证链路（验收环境无真实模型 Key）；数学按 §9.1 未启用 KaTeX；「校对规则」入口在代码库中不存在（仅 `transformTarget` 管线单测，同 M1）；窗口边沿拖拽 resize 无辅助功能权限无法脚本化（同 M1）。

### 数学公式增量 ✅ 2026-12-19

- **依赖**：`katex@0.18.11` + `marked-katex-extension@5.1.13`（MIT，登记进 `THIRD-PARTY-NOTICES.md`）；`math.ts` 头部补 Readest `md.ts` 来源（行内规则与 MathML 选项）。
- **前端**：`math.ts` 重写为三部分——`lexerMathExtension()`（无 KaTeX 的 tokenizer，浏览器导入用）、`loadMathExtension()`（动态 `import("katex")` + `import("marked-katex-extension")`，保留其 `blockKatex` 块规则、替换行内规则）、`INLINE_MATH` Pandoc 规则；`md.ts` 默认 `enableMath = true` 且正文无 `$` 不加载 KaTeX；`lib/local/markdown.ts` 用 `lexerMathExtension()` 并把 `inlineMath` / `blockKatex` 以去空白 TeX 源码写入章节文本；`htmlBook.ts` 标题含 `<math>` 时 TOC 标签与锚点取 `annotation` 的 TeX 源码。
- **后端**：`document/markdown.rs` 开启 `math_dollars` + `math_dollars_block`；`Math` / `MathBlock` 输出去空白 TeX 源码（`walk_inline`、`walk_blocks`、脚注定义 `collect_plain_blocks`）。
- **语料/测试**：共享语料新增 `e2e/fixtures/markdown-corpus/math.md/json`（行内/块级/价格/转义/空行/标题公式）；`md.test.ts` 覆盖 MathML 渲染、价格保持文本、`enableMath: false`、复杂公式（分式/根式/矩阵/重音/颜色/框）经白名单后 `annotation` 完整、坏 TeX 不拖垮整本书、标题公式 TOC；`plain.rs` 新增 `markdown_keeps_math_source_in_plain_text`；`e2e/markdown-reading.spec.ts` 新增「Markdown math renders as MathML while prices stay text」（双引擎，断言 `math` 数量、`annotation`、`display="block"`、宽度 > 0、价格文本保留）。
- **验证**：`prettier --check .`、`tsc --noEmit`、`oxlint .`（0/0）、`vitest run --maxWorkers=2` **1844 passed / 180 files**、`vite build --no-emptyOutDir`；e2e `markdown-reading.spec.ts` 双引擎 **10 passed**（含新数学用例）；Rust `fmt --check`、`clippy --all-targets -- -D warnings`、`cargo test --lib` **1050 passed / 18 ignored**（新增 `markdown_keeps_math_source_in_plain_text`）。
- **真机桌面验收（2026-12-19）**：用独立 `FangceAcceptance`（`dev.xlong.fangce.acceptance` + 独立数据目录，不碰真实书库）重建 app 后，XCUITest 导入 `math.md`（行内 `$E = mc^2$`、块级 `$$\frac{a}{b}+\sqrt{12}$$`、价格 `$5 and $10`、带公式的小标题），WKWebView 实测 **7/7 检查通过**：价格文本保持原样；行内公式的 AX 字形 `E = m c 2` 与块级公式的 `a b + 12` 均可见且 `E` 的字形宽 12 px（截图 `/tmp/fangce-m4/01-math-reader.png` 可见真正的分数/根号排版）；目录项显示「标题 x^2」（TeX 源码，不是 `x2x^2`）；全库检索 `\frac{a}{b}` 命中「数学验收」且片段含 `frac`，证明 comrak 的 TeX 源码真正进入章节语料。
- **Bundle**：index 435.37 kB 不变；`book-*.js` 37.52 kB（+0.21）、`parser-*.js` 69.76 kB（+1.46，math tokenizer）、新增 `katex-*.js` 259.10 kB（gzip 77.72 kB，独立动态 chunk）。

---

## 6. 测试矩阵

| 层        | 用例                                                                                                                              | 位置                                                                                          |
| --------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Rust 单元 | comrak 分章（H1 only/前言/空章/无 H1）、frontmatter、列表/表格/代码/脚注文本、图片引用收集（相对/绝对/越界/远程/大小）、GB18030   | `document/plain.rs` 或 `document/markdown.rs`                                                 |
| Rust 集成 | 导入 + assets 复制、`book_assets` 写入、backfill 重建、pack 往返（含绝对路径图片）、`markdown_image` 命令、migration 39/40        | `library/io/import.rs`、`library/io/pack.rs`、`library/shelf/chapters.rs`、`db/migrations.rs` |
| 共享语料  | 同一组边界 `.md` 的章节标题/数量/归一化文本在 comrak 与 marked 一致                                                               | `e2e/fixtures/markdown-corpus/` + Rust/TS 测试                                                |
| 前端单测  | 移植的 md/htmlBook/mdFootnotes/mdFrontmatter/sanitize 测试；`loadImage` 解析与失败回退；浏览器文本抽取                            | `src/features/markdown/*.test.ts`、`src/lib/local/*.test.ts`                                  |
| E2E       | 导入 → 单章/多章 → 表格/脚注/代码/粗体/链接/图片（相对/绝对）→ 目录嵌套跳转 → 跨章滚动 → 标注创建/点击 → 搜索 → 主题/简繁；双引擎 | `e2e/markdown-reading.spec.ts` 等                                                             |
| 真机      | 真实 MD、书档往返、TTS、AI、全库搜索、pack/备份                                                                                   | 手动清单（见 M4）                                                                             |

---

## 7. 风险与缓解

| 风险                                                      | 影响                                                     | 缓解                                                                                                             |
| --------------------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| comrak 与 marked 解析差异                                 | 后端搜索/AI 文本与显示不一致；章节数不一致导致进度映射偏 | 匹配扩展；统一 frontmatter 规则；H1 分章；共享语料测试；章节数 e2e 断言                                          |
| 内存 book 契约不符（section.id/cfi/loadText/resolveHref） | 打开书空白、进度丢失、锚点错位                           | 直接复用 Readest 已验证的 `htmlBook.ts` 契约与测试；真机逐项验证                                                 |
| 图片 blob URL / CSP / iframe                              | 图片不显示                                               | 已核对 CSP 允许 `blob:`/`data:`；`loadImage` 失败回退 alt；e2e 覆盖绝对/相对图片；revoke 时机按 Readest 注释处理 |
| 旧标注/书签不可用                                         | 笔记页残留无法跳转条目                                   | migration 40 清理（默认）或重锚；同步删除传播提前确认                                                            |
| 全库搜索/AI 摘要与显示文本不同                            | 摘要引用片段与页面略有出入                               | 仅后端纯文本差异可接受；共享语料测试限制；AI 摘要/引用仍按 chapter/offset 定位                                   |
| TTS 章节切换/高亮回归                                     | 朗读错位或停止                                           | 复用 foliate TTS 路径；真机测试单章/多章/跨章                                                                    |
| Bundle 膨胀                                               | index 超红线                                             | marked/DOMPurify/KaTeX 全部懒加载；`vite build` 对比记录；KaTeX 延后                                             |
| 浏览器端无本地图片/无 comrak                              | 两端体验不一致                                           | 明确浏览器限制；marked 文本抽取与桌面共享测试；图片保留 alt                                                      |
| 许可证/署名遗漏                                           | 合规问题                                                 | M0 完成 notices 与文件头；保留 AGPL-3.0-or-later；不复用品牌资产                                                 |
| pack 兼容                                                 | 旧 `.ctz` 无 `book_assets`、绝对图片在新机丢失           | 旧包导入走重新抽取 + 暂存资源复用；e2e/单测覆盖往返                                                              |

---

## 8. 回滚方案

- M1 阶段后端仍保留旧解析器与 `styles`；如 foliate 渲染出问题，把 `FOLIATE_FORMATS` 中的 `"markdown"` 移除即可回退到 prose 路径（需确保旧解析器未在 M2 前删除）。
- M2 的 `book_assets` 是新增表，迁移可保留（不影响旧路径）；旧 `styles` 列保留；assets 目录与 `asset_key` 不变。
- M3 清理旧代码前先确认 M1/M2 真机稳定；清理与迁移提交分开，便于 revert。

---

## 9. 已定稿决策（2026-12-18）

1. **数学公式**：第一版不启用 KaTeX（原决策）；**2026-12-19 增量已启用**——`enableMath` 默认开，`math.ts` 动态加载 KaTeX（MathML 输出、独立 chunk），DOMPurify 放开 MathML 白名单，comrak 开启 `math_dollars` + `math_dollars_block` 且纯文本改存去空白的 TeX 源码（与前端抽取一致，见 §4.3 与数学增量记录）。
2. **旧 Markdown 标注/书签**：**清理**。migration 40 删除 Markdown 书的 annotations 与 bookmarks，保留进度（全局 fraction 通用）。依据：决策时书库中 4 本 Markdown 书、0 条标注、0 个书签，清理无当前损失；不做文本重锚。若其他设备通过 WebDAV 同步过 Markdown 标注，实施前确认删除传播影响。
3. **`ChapterMeta.sections`**：**M2 一并删除**。连同 `ChapterSection`、`sections_of`、`tocRows` 的章节小节展开与相关测试一起移除；foliate 的 `depth` 嵌套保留（供 EPUB/MOBI 等 foliate TOC）。
4. **浏览器端图片**：**第一版维持 alt 文本**，不做 zip/目录打包。`loadImage` 返回 `null`，未解析的本地 `<img>` 替换为 alt/占位；zip/目录打包作为后续独立需求，届时复用同一 `loadImage` 接口。
5. **frontmatter `cover`**：**第一版不做**。封面继续由 Rust 导入侧管理；若后续支持，也放在 Rust 导入侧统一处理（data URI / 本地路径复制 / 封面表）。
6. **comrak 版本与扩展**：锁定实施时的最新稳定版并提交 `Cargo.lock`；开启与 marked 对齐的 GFM 扩展：`strikethrough`、`table`、`tasklist`、`autolink`、`footnotes`、`tagfilter`；`math_dollars` 若版本支持可开启，不支持则接受后端保留 `$` 原文并写入对照测试说明。
7. **Readest 借鉴范围**：只改编 `md.ts` / `htmlBook.ts` / `mdFootnotes.ts` / `mdFrontmatter.ts` / `sanitize.ts` 及对应测试；不搬其他 UI、名称或品牌资产。
8. **进度**：保留全局 fraction，prose 与 foliate 间通用，不清理。

---

## 10. 完成定义（DoD）

- 桌面端与浏览器端 Markdown 均由 foliate 渲染；表格为真实表格、脚注可跳转、代码块保留空白/等宽（语法高亮可选）、相对与绝对本地图片正常显示。
- 目录包含 h1–h6 嵌套标题并可跳转；滚动/翻页、主题、字体、简繁、校对、TTS、书签、进度、CFI 标注正常。
- 后端 comrak 文本抽取供全库搜索/AI/图谱使用；共享语料测试通过；`.ctz`/`.ctzx` 带图片往返通过；备份/删除清理正常。
- 旧 Markdown 标注/书签按决策处理完毕；旧解析器与重复样式渲染已清理。
- 依赖与 Readest 借鉴已在 `THIRD-PARTY-NOTICES.md` 登记，文件头来源注释齐全。
- 全量校验（Rust + 前端 + e2e）通过，bundle 记录完成，文档（README 中英、`IMPLEMENTATION_PLAN.md`）同步更新。
