# Third-party notices

方册 is licensed under **GNU AGPL-3.0-or-later** (see `LICENSE`).
The components below are redistributed or adapted under their own licenses.

## foliate-js (readest fork) — MIT

- Project: <https://github.com/readest/foliate-js> (vendored, upstream:
  <https://github.com/johnfactotum/foliate-js>)
- Version: readest fork `main`, vendored verbatim under `src/vendor/foliate-js/`
- License: MIT — full text in `src/vendor/foliate-js/LICENSE` and
  `THIRD-PARTY-foliate-js-LICENSE`
- Copyright (c) 2022 John Factotum

Used as the reflowable rendering engine and the MOBI / AZW / AZW3 (KF6/KF7/KF8)
container parser: `makeBook()` from `view.js` and the `MOBI` class from
`mobi.js`. Loaded as a lazy chunk, imported at runtime only when a
Kindle-format book is opened.

Local patches (documented inline, kept minimal):

- `pdf.js`: the `@pdfjs/pdf.min.mjs` loader is stubbed out — 方册 renders
  PDFs through its own pdf.js pipeline, so foliate's PDF path is never entered.
- `fixed-layout.js`: dropped the `construct-style-sheets-polyfill` import —
  constructable stylesheets ship in every Tauri webview this app targets.
- `view.js`: `#onRelocate` also emits `reason`, `sectionIndex` and
  `sectionFraction` on the `relocate` event, so 对照阅读 can tell a reader's
  page turn from a programmatic navigation and sync by section.

## readest — AGPL-3.0-or-later

- Project: <https://github.com/readest/readest>
- Upstream commit: `377459ac1c786304b93ceae2b0da07963b388a14` (2026-12-18)
- License: GNU AGPL-3.0-or-later — full text in `LICENSE` (same license as 方册)
- Copyright (c) Readest contributors

readest is credited as the reference implementation for the Kindle reading
path. Its Tauri architecture (Rust side does only cover + hashing, foliate-js
owns document parsing) and its `<foliate-view>` integration informed the design
of `src/features/reader/FoliateBookView.tsx`; its MIT-licensed foliate-js fork
is vendored (see above).

The Markdown reading path also adapts these readest source files (AGPL-3.0-or-later),
each carrying a provenance header and modified for 方册's types and scope:

- `src/features/markdown/md.ts` ← `apps/readest-app/src/utils/md.ts`
- `src/features/markdown/parser.ts` ← scoped `Marked` parser setup extracted from `md.ts`
- `src/features/markdown/htmlBook.ts` ← `apps/readest-app/src/utils/htmlBook.ts`
- `src/features/markdown/mdFootnotes.ts` ← `apps/readest-app/src/utils/mdFootnotes.ts`
- `src/features/markdown/mdFrontmatter.ts` ← `apps/readest-app/src/utils/mdFrontmatter.ts`
- `src/features/markdown/sanitize.ts` ← `apps/readest-app/src/utils/sanitize.ts`
- `src/features/markdown/math.ts` ← the Pandoc-style inline math rule and the
  MathML-only KaTeX options in `apps/readest-app/src/utils/md.ts`
- `src/features/markdown/md.test.ts`, `mdFootnotes.test.ts`, `mdFrontmatter.test.ts`
  ← the corresponding tests in `apps/readest-app/src/__tests__/utils/`

方册 adaptations: the book builder takes decoded Markdown text + filename and
uses Fangce's `BookDoc` types; KaTeX and `marked-katex-extension` are imported
lazily in `math.ts` (MathML output, `enableMath` defaults on, `$…$` stays
literal only when it is switched off); frontmatter covers are ignored (covers
remain owned by the Rust import side); language detection is a small
script-based helper rather than franc. readest names, logos, brand copy and UI
assets are not used.

## comrak — BSD-2-Clause

- Project: <https://github.com/kivikakk/comrak>
- Version: `comrak@1.4.0` (Cargo dependency, `default-features = false`; not vendored)
- License: BSD-2-Clause — `COPYING` in the crate package
- Copyright (c) 2017–2025, Comrak contributors

Markdown AST / plain-text chapter extraction on the Rust side
(`src-tauri/src/document/markdown.rs`, wired in from M2; M0 locks the
dependency) and the comrak half of the shared corpus. `math_dollars` and
`math_dollars_block` are enabled so `$…$` / `$$…$$` math reaches the corpus as
its TeX source.

## marked — MIT

- Project: <https://github.com/markedjs/marked>
- Version: `marked@18.4.2` (npm dependency; not vendored)
- License: MIT — `node_modules/marked/LICENSE`
- Copyright (c) 2018+, MarkedJS; Copyright (c) 2011-2018, Christopher Jeffrey

Markdown → HTML rendering for the reader's in-memory foliate book and the
browser importer. Loaded lazily with the Markdown feature, not in the entry
chunk.

## marked-footnote — MIT

- Project: <https://github.com/bent10/marked-extensions> (`marked-footnote`)
- Version: `marked-footnote@1.4.0` (npm dependency; not vendored)
- License: MIT (declared in the package's `package.json`; no separate LICENSE file shipped)
- Author: Beni Arisandi

`[^label]` footnote support for `marked`, aligned with comrak's `footnotes`
extension. Lazy-loaded with the Markdown feature.

## marked-katex-extension — MIT

- Project: <https://github.com/bent10/marked-extensions> (`marked-katex-extension`)
- Version: `marked-katex-extension@5.1.13` (npm dependency; not vendored)
- License: MIT — `node_modules/marked-katex-extension/LICENSE`
- Copyright (c) 2021 @markedjs

Block-level `$$` math for `marked` (its `blockKatex` extension). The inline
dollar rule is 方册's own adaptation from readest's `md.ts`. Lazy-loaded in a
separate chunk with KaTeX, only when a Markdown book's body contains `$`.

## KaTeX — MIT

- Project: <https://github.com/KaTeX/KaTeX>
- Version: `katex@0.18.11` (npm dependency; not vendored)
- License: MIT — `node_modules/katex/LICENSE`
- Copyright (c) 2013-2020 Khan Academy and other contributors

Renders `$…$` / `$$…$$` to MathML (`output: "mathml"`, `throwOnError: false`);
no KaTeX stylesheet or webfonts ship with Fangce. Lazy-loaded in its own chunk
(`katex-*.js`) on the first Markdown book whose body contains `$`.

## DOMPurify — Apache-2.0 OR MPL-2.0

- Project: <https://github.com/cure53/DOMPurify>
- Version: `dompurify@3.5.1` (npm dependency; not vendored)
- License: Apache-2.0 OR MPL-2.0 — `node_modules/dompurify/LICENSE` and
  `LICENSE-MPL`
- Copyright (c) Cure53 and other contributors

Whitelist sanitizer for rendered Markdown HTML before it reaches the in-memory
foliate book. Loaded lazily with the Markdown feature.

## 霞鹜文楷 / LXGW WenKai — SIL OFL 1.1

- Project: <https://github.com/lxgw/LxgwWenKai> (webfont packaging:
  <https://github.com/chawyehsu/lxgw-wenkai-webfont>, MIT)
- License: SIL Open Font License 1.1 — the project's own `OFL.txt`
- Copyright (c) 2021 Klee One contributors / 落霞孤鹜

No font bytes ship with the app, and `lxgw-wenkai-webfont` is no longer a
dependency — the face is offered through the font catalogue below, and the
reader installs it with one click. It is still credited here because it is
where that catalogue entry comes from, and because one of its subsets is copied
to `e2e/fixtures/sample-font.woff2` as the font-import fixture.

## 字体目录 / the font catalogue — SIL OFL 1.1

- 霞鹜文楷 / LXGW WenKai — <https://github.com/lxgw/LxgwWenKai> (webfont
  packaging: `lxgw-wenkai-webfont`)
- 思源宋体 / Noto Serif SC — <https://github.com/notofonts/noto-cjk> (webfont
  packaging: `@fontsource/noto-serif-sc`). One design under two names: Google
  publishes Adobe's Source Han Serif as Noto Serif CJK, and the catalogue entry
  carries both names so that a reader looking for either finds it.
- 寒蝉正楷体 / ChillKai — <https://github.com/Warren2060/Chillkai> (webfont
  packaging: `@xiao-xue-seng/chill-kai` — a community repackage, see below)
- License: SIL Open Font License 1.1 for all three

No font file is redistributed with the app. What the reader installs is the
`@font-face` stylesheet, fetched from jsDelivr or unpkg on request
(`src/lib/fontCatalog.ts` pins each sheet by sha256 and refuses anything else);
the glyph subsets then stream from the same CDN per `unicode-range`, so the
browser downloads only the handful of subsets a book's own text falls into. OFL
is the licence that permits serving the bytes this way, and it is why every entry
here is an OFL face. A face whose agreement forbids the mirror has no entry at
all — the reader imports the file by hand. HarmonyOS Sans was the one entry of
that other kind, and it was withdrawn on 2026-10-16 together with the archive
path that installed it.

寒蝉正楷体 is the one entry whose publisher is not the font's author. The author
deleted the font from `Warren2060/Chillkai` — the repository now holds only
`LICENSE` and `README.md`, and the v2.000 release carries no assets — so the
stylesheet comes from a community repackage of that same v2.000 build. The
upstream licence is what makes this permissible rather than merely convenient:
OFL 1.1 grants redistribution and modification, and the package declares the
same. The catalogue's sha256 pin covers the **sheet**; it does not cover the
glyph subsets, which the browser fetches from the CDN unpinned. That is true of
every sheet entry here, and it is spelled out on this one because this is where
the distinction has teeth.

`e2e/fixtures/font-catalog/*.css` are verbatim copies of the packages' sheets,
committed so the click-through test is hermetic; their sha256 values are the ones
the catalogue pins. They are excluded from Prettier for that reason.

## pdf.js — Apache-2.0

- Project: <https://github.com/mozilla/pdf.js>
- Vendored build assets under `public/pdfjs/`.

## opencc-js — MIT（词典数据 Apache-2.0）

- Project: <https://github.com/nk2028/opencc-js>
- Version: `opencc-js@1.4.2`（npm 依赖，未 vendored）
- License: 代码 MIT — `node_modules/opencc-js/LICENSE`；词典数据由
  [`opencc-data`](https://github.com/nk2028/opencc-data) 生成，属 Apache-2.0
  衍生作品 — `node_modules/opencc-js/LICENSES/Apache-2.0.txt`（上游说明见
  `node_modules/opencc-js/THIRD_PARTY_LICENSES.md`）
- Copyright (c) 2020-2021 The nk2028 Project

简繁转换的词典与转换链（readest 用的是同一套 OpenCC 规则）。按转换方向切成
两个懒加载 chunk（简→繁族 / 繁→简族），只在读者真的切换转换模式时才下载。

## React, Vite, Tailwind CSS, TanStack Query, Zustand, Motion, Tauri

Each under its own license (MIT / Apache-2.0); see `node_modules/<pkg>/LICENSE`.
