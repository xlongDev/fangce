# Fangce

> **English** · [简体中文](./README.zh-CN.md)

> An AI-native, local-first, high-performance ebook reader for macOS, Windows and Linux.

[![CI](https://github.com/xlongDev/fangce/actions/workflows/ci.yml/badge.svg)](https://github.com/xlongDev/fangce/actions/workflows/ci.yml)
![license](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue)
![platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)
![Tauri](https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-1.94-000000?logo=rust&logoColor=white)
![React](https://img.shields.io/badge/React-19-087EA4?logo=react&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)

A desktop app. **Rust owns the text engine, parsing, indexing and storage; React owns interaction and presentation, with one typed Tauri IPC layer in between** — command signatures generate TypeScript bindings from Rust, so a missing wire-up fails `tsc` instead of drifting silently.

Three trade-offs that run through the whole project:

- **Local first** — books, annotations, reading progress, dictionaries and fonts stay on your machine. Network features (AI, translation, WebDAV sync, auto-update) are all optional; none of them are needed to read.
- **No bundled datasets** — word lookup asks the system dictionary first, then StarDict / MDict files you imported yourself, and only falls back to AI. "Offline lookup" does not mean shipping hundreds of MB of dictionaries.
- **The whole book never enters React** — the reader holds only the current viewport and adjacent buffers; extraction, chapter splitting and indexing stay in Rust.

---

## Contents

- [Features](#features) · [Supported formats](#supported-formats) · [Tech stack](#tech-stack)
- [Install](#install) · [Quick start](#quick-start) · [Scripts](#scripts) · [Quality gates](#quality-gates) · [Release and deployment](#release-and-deployment)
- [Project structure](#project-structure) · [Documentation](#documentation) · [License](#license)

---

## Features

### Reading

| Feature                                     | Details                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Multi-format import (SHA-256 dedupe)        | 11 extensions across seven parsing pipelines: EPUB / PDF / MOBI / AZW / AZW3 / PRC / FB2 / CBZ / Markdown (`.md` `.markdown`) / TXT; drag into the window or use the picker. Re-importing the same file keeps one book.                                                                                              |
| Reader (paged / scroll)                     | Switch between pagination and scrolling; font size, line spacing, paragraph spacing, indentation and margins are all adjustable. Progress is addressed by character count, so resuming never loads the whole book.                                                                                                   |
| Simplified ↔ Traditional conversion         | Nine levels (including Taiwan / Hong Kong wording and idioms), using the same dictionary as readest. **Display only — the source file is untouched** (search and TTS still read the original text). One-click toolbar toggle, and the icon can be hidden.                                                            |
| Custom fonts                                | Import `.ttf` / `.otf` / `.ttc` / `.woff` / `.woff2`, served through the `/font/{id}` resource protocol. **No fonts are bundled** (size and licensing stay separate).                                                                                                                                                |
| Themes (light / dark / follow system)       | Plus a "reduce transparency" option; all animation respects `prefers-reduced-motion`.                                                                                                                                                                                                                                |
| Highlight + notes                           | Highlights are anchored to immutable chapter text by UTF-16 ranges (CFI for EPUB), with notes, a per-chapter sidebar list and batch deletion.                                                                                                                                                                        |
| Bookmarks                                   | Reading-position markers kept separate from highlights.                                                                                                                                                                                                                                                              |
| Read aloud (two engines)                    | System `speechSynthesis` (offline) and **Edge TTS** (default voice Yunjian); per-paragraph highlight following and automatic chapter advance. **Playback speed is applied on the player side** (synthesis stays at 1.0×, so changing speed never re-synthesises or stutters, and takes effect on the next sentence). |
| Audiobook export                            | Whole-book synthesis with Edge TTS, single book or a batch queue; a persistent capsule shows progress. It exports audio files and never modifies the source book.                                                                                                                                                    |
| Selection lookup                            | Platform dictionary → imported local dictionaries → AI fallback; the first two are fully offline and need no API key. StarDict `.syn` inflections are followed too (select `ran` and land on `run`).                                                                                                                 |
| Selection translation / Wikipedia           | DeepL and Wikipedia REST; without a key, translation and lookup share the same streaming AI answer.                                                                                                                                                                                                                  |
| Read aloud beyond the window                | A **floating mini player** in a second window plus a menu-bar icon. The session continues when the main window is minimized or hidden; play / pause / next sentence / jump back to the current sentence all work from the desktop. The book card also has "minimize to mini player".                                 |
| Deep links `fangce://book/<id>?annotation=` | One model covering three position schemes (CFI / chapter+offset / page number); on Windows and Linux the single-instance handler passes the second process's argv to the first.                                                                                                                                      |

### Library

| Feature                                 | Details                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Library UI                              | Grid, search, sorting (seven fields × ascending/descending), grouping (reading status / author / format, collapsible section headers), favorites, tags and multi-select batch actions. **Each of the four shelves remembers** its own search, sort, direction, grouping and tags ("Recent" defaults to most recently read), along with scroll position across routes and restarts. |
| Structured filtering                    | Filter by format / language / publisher / reading status / cover presence; each facet is counted by clearing only that facet's own condition, and combines with search.                                                                                                                                                                                                            |
| Trash                                   | Soft delete: deleting only stamps a timestamp, restoring puts the book back, and only purging removes the file. Books in the trash stay out of search, RAG, sync and statistics.                                                                                                                                                                                                   |
| Calibre scan / duplicate detection      | Read-only scan of Calibre's `metadata.db` (one format per book, EPUB preferred by default); finds suspected duplicates by content and only reports them — it never merges.                                                                                                                                                                                                         |
| Metadata and covers                     | Parsed and extracted on the Rust side, covers served over `fangce://`; book title / author / publisher / language / synopsis can still be **corrected by hand** after import.                                                                                                                                                                                                      |
| Command palette (⌘K)                    | Find and open books by title / author / tag; "Continue reading" jumps to the most recently read book.                                                                                                                                                                                                                                                                              |
| Book source plugins                     | A user-editable JSON rule (a mini JSONPath subset) describes how to fetch search results, details, chapters and text from a site; downloads go through the existing import pipeline.                                                                                                                                                                                               |
| Kindle highlights import (My Clippings) | Anchors highlighted text to UTF-16 ranges in already-imported book text and writes the annotations back.                                                                                                                                                                                                                                                                           |
| Reading statistics                      | Time spent / progress / annotation count and reading streak.                                                                                                                                                                                                                                                                                                                       |

### Search and AI

| Feature                                            | Details                                                                                                                                                                                                                          |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Full-text search                                   | Substring scan over the chapter table (Chinese substrings match too); ~150 ms over 83 million characters; results are spread by book instead of being dominated by one; entry points in the library and in the in-book drawer.   |
| Semantic search                                    | Shares one retrieval pipeline with RAG, available in in-book search, the library search page and the command palette. In-book results are labelled "up to chapter N"; library-wide results are labelled "no spoiler protection". |
| AI reading assistant                               | Any OpenAI-compatible endpoint (hosted API or local Ollama / LM Studio), streamed over SSE; selection Q&A and chapter intros.                                                                                                    |
| RAG over the whole library                         | Paragraph-boundary chunking + brute-force dot-product Top-6, with numbered citations; clicking a citation jumps to the exact place in the exact book.                                                                            |
| Reranking (optional)                               | Cohere-compatible `/rerank`: widen recall, then re-rank precisely. **Failure is reported, never silently degraded.**                                                                                                             |
| Knowledge graph                                    | AI extracts entities and relations chapter by chapter (with source evidence sentences); click an entity to see relations, click a relation to jump to its evidence chapter.                                                      |
| Catch-up brief / character bios / structured notes | Three AI entry points with their own caches (invalidated when the model or chapter changes), all readable aloud; structured-note export is off by default.                                                                       |
| AI tags                                            | Suggests labels in batches for books without tags; the reader previews and applies them. **AI never writes to the database** — applying writes an operation record, which can be undone in Settings › Operation history.         |

### Data

| Feature                        | Details                                                                                                                                                                                                                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Book Pack `.ctz`               | One book with its progress, favorites and all annotations exported as a single file. It contains only the original file, reading state and (for Markdown) its local images; chapters and covers are re-extracted by the existing pipeline, so the two copies can never disagree. |
| Encrypted book archive `.ctzx` | Argon2id-derived key + AES-256-GCM, with KDF parameters and salt authenticated as GCM additional data.                                                                                                                                                                           |
| Note export (md / csv)         | Carries deep links back into the app.                                                                                                                                                                                                                                            |
| WebDAV sync                    | Progress / annotations / bookmarks sync to a single `state.json` in the cloud; progress is aligned by `content_hash`, conflicts resolve with LWW plus tombstone propagation, and a parse failure **aborts instead of overwriting local data**.                                   |
| Full backup / restore          | The data directory is zipped as-is (book files, dictionaries, fonts and reading records) with **ZIP64 enabled**, so a single member over 4 GiB works; restore replaces it **on next launch**, keeping the previous library in a `-previous` directory.                           |
| Pre-delete snapshot            | An irreversible delete first writes a database + covers snapshot; **one copy is kept by default** (0 / 1 / 3 selectable), with progress shown in the same backup capsule.                                                                                                        |

### Platform

| Feature                             | Details                                                                                                                                                                                                               |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auto-update                         | Tauri updater + process, reading `latest.json` from GitHub Releases; signatures use a **self-generated** minisign key, so no platform certificate is needed.                                                          |
| Single instance + deep-link merging | A second process hands its argv to the first one.                                                                                                                                                                     |
| MCP service                         | `fangce --mcp`: stdio JSON-RPC 2.0 with no window; four permission tiers granted per connection, ungranted tools do not appear in the tool list, and writes are audited. See [MCP_SETUP.md](./docs/mcp/MCP_SETUP.md). |

---

## Supported formats

| Format                  | Extensions                    | Body source                                                                                                                                                                                                                       | Metadata                                                                    | Embedded images                           |
| ----------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------- |
| EPUB                    | `.epub`                       | OPF spine order                                                                                                                                                                                                                   | Dublin Core / OPF                                                           | ✅                                        |
| PDF                     | `.pdf`                        | pdf.js fixed-layout rendering + per-page text (search / TTS / AI)                                                                                                                                                                 | Info dictionary + bookmarks                                                 | ✅                                        |
| MOBI / AZW / AZW3 / PRC | `.mobi` `.azw` `.azw3` `.prc` | Single HTML document, split on headings                                                                                                                                                                                           | EXTH (including KF8 fallback)                                               | Cover                                     |
| FB2                     | `.fb2` `.fb2.zip`             | `<section>` under `<body>`                                                                                                                                                                                                        | `<title-info>`                                                              | ✅                                        |
| CBZ comics              | `.cbz`                        | One image per page                                                                                                                                                                                                                | File name                                                                   | ✅                                        |
| Markdown                | `.md` `.markdown`             | GFM rendered by `marked` into an in-memory foliate book (headings, emphasis, links, nested lists, tables, code, footnotes, `$…$` / `$$…$$` math via KaTeX MathML; nested h1–h6 TOC); `comrak` extracts plain text for search / AI | Frontmatter `title` / `author` / `description` / `language` / first heading | Local relative + absolute paths (desktop) |
| TXT                     | `.txt`                        | Split on `chapter N` markers                                                                                                                                                                                                      | File name                                                                   | ❌                                        |

EPUB, the four Kindle containers (MOBI / AZW / AZW3 / PRC) and Markdown (via `marked`'s in-memory foliate book) render through vendored [foliate-js](./THIRD-PARTY-NOTICES.md); the rest go through Rust's plain-text pipeline. Markdown's rendered text and `comrak`'s chapter text are pinned to one shared corpus. PDF uses fixed-layout rendering (every page is what you see), takes its cover from page 1, and feeds the extracted per-page text to search, read-aloud and AI. A PDF whose structure cannot be parsed is rejected at import with a clear error instead of being shelved as a zero-page book.

**Scan-only pages** (images with no text layer) have an extra path: the prompt on the page can recognize **this page** or **the whole book** — the latter first counts how many pages have no text layer ("210 of 756 pages") before asking, sends each page to the vision model configured in settings, can be stopped at any time, and never redoes finished pages. Recognition yields text, not per-character positions, so those pages become searchable, readable aloud and citable by AI — **selection still does not work**.

---

## Tech stack

| Layer           | Choice                                                       | Notes                                                                            |
| --------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| Desktop runtime | **Tauri 2**                                                  | No Electron, no Node runtime on the desktop                                      |
| Backend         | **Rust** (edition 2024, MSRV 1.94)                           | Text engine, parsing, indexing, search, file IO                                  |
| Frontend        | **React 19** + **TypeScript 7**                              | Function components and hooks only                                               |
| Build           | **Vite 8**                                                   | Route-level `lazy` + manual vendor chunks                                        |
| Styling         | **Tailwind CSS v4**                                          | In-house design tokens and material layer, no off-the-shelf component look       |
| UI state        | **Zustand**                                                  | Interaction / reader / settings / navigation state                               |
| Async data      | **TanStack Query**                                           | All Tauri IPC data, library queries, search and AI                               |
| Animation       | **Motion**                                                   | Short, light, natural                                                            |
| Database        | **SQLite** (WAL)                                             | Single connection, single writer; all cross-table writes go through transactions |
| Testing         | **Vitest** + Testing Library · `cargo test` · **Playwright** | See [Quality gates](#quality-gates)                                              |
| Package manager | **pnpm**                                                     |                                                                                  |

---

## Install

Release builds come from [GitHub Releases](https://github.com/xlongDev/fangce/releases): a `.dmg` for macOS (Apple Silicon / Intel), an installer for Windows, and `.deb` / `.AppImage` for Linux.

The macOS builds are **not signed with an Apple Developer ID or notarised**, and the Windows build is **not code-signed**, so the system warns the first time a downloaded build is opened. This is expected and does not affect functionality — the app is ad-hoc signed, which is all Apple Silicon needs once Gatekeeper lets it through.

### macOS first launch

Opening the app from a browser-downloaded DMG triggers Gatekeeper: _"cannot verify the developer"_ or _"is damaged and should be moved to the Trash"_ — the second message means the download carries a quarantine flag, not that the file is corrupt.

- **macOS 15 (Sequoia) and later:** double-click the app once so the warning appears, then open **System Settings → Privacy & Security**, scroll down to **Security**, and click **Open Anyway**. Enter your password when asked.
- **macOS 14 and earlier:** right-click (Control-click) the app in Finder, choose **Open**, then **Open** again in the dialog.
- **Or from Terminal** (every macOS version):

  ```bash
  xattr -dr com.apple.quarantine "/Applications/方册.app"
  ```

This is needed once per install. In-app auto-updates replace the app without going through the browser, so later versions open normally.

### Windows first launch

SmartScreen shows _"Windows protected your PC"_ — click **More info → Run anyway**. Linux packages do not have this step.

---

## Quick start

```bash
# 1. Install dependencies
pnpm install

# 2. Install git hooks (once after cloning) — pre-commit runs prettier + oxlint + tsc + rustfmt + clippy
pnpm hooks

# 3. Desktop mode: full Tauri shell with real Rust IPC
pnpm tauri dev

# 4. Browser mode: Vite only, IPC served by the IndexedDB local backend
pnpm dev        # add ?demo=1 for a sample shelf (?demo=1&books=84 scales it to 84 books)
                # add &tags=1 to tag the samples; real containers: &epub=1 / &pdf=1 / &kindle=1
                # all three fixtures are generated by scripts/generate-demo-*.py
```

Requirements: **Node 22+, pnpm 11+, Rust 1.94+**; macOS also needs Xcode Command Line Tools, and Linux needs packaging dependencies such as webkit2gtk / gtk (see `.github/workflows/ci.yml`).

> Browser mode ships a real IndexedDB backend (`src/lib/local/`): file import, chapter extraction, search, read-aloud, annotations and progress all work; `?demo=1` just saves you from finding a book first. AI / RAG / knowledge graph, WebDAV sync, book sources, backups and audiobook export need the real backend and are desktop-only.

---

## Scripts

| Command            | Purpose                                                |
| ------------------ | ------------------------------------------------------ |
| `pnpm dev`         | Vite dev server (browser mode)                         |
| `pnpm tauri dev`   | Start the Tauri desktop window                         |
| `pnpm build`       | `tsc --noEmit` + `vite build`                          |
| `pnpm typecheck`   | Strict TypeScript check                                |
| `pnpm lint`        | oxlint (0 warnings / 0 errors to pass)                 |
| `pnpm test`        | Vitest unit tests                                      |
| `pnpm test:e2e`    | Playwright (both **chromium** and **webkit** projects) |
| `pnpm format`      | Prettier formatting                                    |
| `pnpm verify`      | typecheck + lint + test + build (frontend gates)       |
| `pnpm verify:rust` | rustfmt check + clippy (`-D warnings`) + cargo test    |
| `pnpm verify:all`  | Frontend gates + Rust gates                            |
| `pnpm tauri build` | Build the current platform's installer                 |
| `pnpm build:dmg`   | Build the macOS DMG (detaches stale volumes first)     |

Rust also has `pnpm rust:check` / `rust:fmt` / `rust:lint` / `rust:test`.

---

## Quality gates

All four must be green; CI and the local hooks run the same set:

| Item         | Scale                                                                                                                        |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `tsc`        | Strict mode, 0 errors                                                                                                        |
| `oxlint`     | 0 warnings / 0 errors (fix each one; no downgrades or allowlists)                                                            |
| Vitest       | **1635** tests / 166 files                                                                                                   |
| `cargo test` | **991** tests (18 ignored) (parsers, chapter detection, text engine, search, annotations, Book Pack, database, dictionaries) |
| Playwright   | **466** tests / 65 specs (chromium and webkit, once each)                                                                    |
| bundle       | Entry chunk **457.76 kB** (130.70 kB gzip), under Vite's 500 kB warning line with ~42 kB of headroom                         |

Numbers measured on 2026-12-10; the bundle figure sums every script in `dist/index.html`, not just one chunk.

Two engines for e2e are deliberate: **WebKit is what Tauri actually renders with**, so testing chromium alone would leave the real engine untested.

Rust-side hard constraints: the database has **one connection and one writer**, so parsing, hashing and network work must finish before taking the lock; all cross-table writes use transactions; `unwrap` / `expect` are forbidden in production paths. See [ARCHITECTURE.md](./ARCHITECTURE.md).

---

## Release and deployment

| Workflow                             | Trigger           | Output                                                                                                                                                                                                                                                |
| ------------------------------------ | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.github/workflows/ci.yml`           | push to main / PR | Frontend gates (`verify` + e2e on both engines) and Rust gates; **Chinese fonts are installed** on the runner (otherwise metrics never match a real reader), and failed e2e cases write the original text as an annotation and upload trace artifacts |
| `.github/workflows/deploy-pages.yml` | push to main      | **Frontend-only preview site** to GitHub Pages (no backend, `?demo=1` supplies the sample shelf)                                                                                                                                                      |
| `.github/workflows/release.yml`      | `v*` tag          | Installers for four platforms (macOS arm64 / macOS x86_64 / Linux / Windows) plus the `latest.json` auto-update manifest                                                                                                                              |

`releaseDraft` must stay `false`: the update endpoint points at `releases/latest/download/latest.json`, and GitHub's `latest` explicitly skips drafts — a draft release would leave installed clients unable to find any update.

### Two secrets to back up before anything else

- `TAURI_SIGNING_PRIVATE_KEY` (+ its password, empty if none) — the update signing key. **Lose it and already-installed versions can never receive updates**; you would have to rotate keys and ask users to reinstall manually.
- **Platform code signing is not set up** (no Apple / Windows certificate). macOS artifacts are ad-hoc signed and Windows ones are unsigned, so first-time openers bypass Gatekeeper / SmartScreen once — see [Install](#install) for the exact macOS 15, macOS 14 and Terminal steps. Neither blocks functionality.

---

## Project structure

```text
.
├── src/                        # React rendering layer
│   ├── app/                    # providers (Query / Motion / Theme), router
│   ├── components/
│   │   ├── glass/              # Material primitives: Surface / Panel / Button / Input / Overlay / Sidebar
│   │   ├── layout/             # AppShell / TitleBar / NavList
│   │   ├── command/            # Command palette UI
│   │   ├── motion/             # Shared animations such as cover flight
│   │   ├── brand/              # Brand identity
│   │   └── common/             # Shared pieces such as EmptyState
│   ├── features/               # By business domain: library / reader / search / notes / graph / covers / plugins / settings / source / stats / command
│   ├── hooks/                  # 61 hooks: IPC queries, hotkeys, theme, read-aloud, gestures…
│   ├── lib/                    # cn / ipc (desktop IPC + browser local backend, single entry point) / bindings.ts (generated) / demo.ts / local/ (IndexedDB)
│   ├── stores/                 # Zustand: settings / commands / command-palette / reader / chrome / speech / audiobookRun / ocrRun / tagRun / toasts / …
│   ├── styles/                 # globals.css = design tokens + material layer
│   └── types/ipc.ts            # Re-exports and aliases for Rust return types
├── src-tauri/
│   ├── src/
│   │   ├── commands/           # 186 Tauri commands across 34 files (book / reader / annotation / search / ai / rag / graph / source / sync / dictionary / font / tts / ocr / tag / calibre / audiobook …)
│   │   ├── db/                 # SQLite connection and migrations (WAL, single writer)
│   │   ├── document/           # Metadata / covers / chapter extraction for seven parsing pipelines (epub / pdf / mobi / fb2 / cbz / html / plain)
│   │   ├── ai/                 # AI config repository + streaming chat / embedding / rerank clients
│   │   ├── library/            # Import / repository / chapters / annotations / retrieval / book packs / RAG / graph / book sources / WebDAV sync / dictionaries (stardict + mdict)
│   │   ├── mcp.rs              # stdio MCP service: four permission tiers, read and write tools, audit log
│   │   ├── dictionary.rs       # macOS platform dictionary (DictionaryServices FFI)
│   │   ├── tts.rs              # Edge TTS: WebSocket + Sec-MS-GEC signing
│   │   ├── resource.rs         # fangce:// protocol (covers / book source files / fonts)
│   │   ├── error.rs            # AppError: typed and serializable
│   │   ├── state.rs            # Global AppState
│   │   └── lib.rs              # App assembly and tracing setup
│   ├── capabilities/           # Minimal permission set
│   └── tests/fixtures/         # MDict fixtures produced by third-party writers (correctness is not self-certified)
└── e2e/                        # Playwright, 65 specs, chromium + webkit
```

---

## Documentation

| Document                                                            | Contents                                                                                              |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [ARCHITECTURE.md](./ARCHITECTURE.md)                                | Layering, data model, IPC contract, design system, security, performance limits, not-yet-shipped work |
| [CONTRIBUTING.md](./CONTRIBUTING.md)                                | Branch model, commit rules, code conventions, steps to add an IPC command                             |
| [IMPLEMENTATION_PLAN.md](./docs/development/IMPLEMENTATION_PLAN.md) | **Single source of truth for progress**: delivered slices, evidence and deliberate trade-offs         |
| [MCP_SETUP.md](./docs/mcp/MCP_SETUP.md)                             | MCP client configuration, tool list, permissions and self-check                                       |
| [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)                  | Third-party components and licenses                                                                   |

Topic docs (`docs/`):

| Document                                                            | Contents                                                                                                                                              |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Read-aloud subsystem](./docs/read-aloud.md)                        | Architecture decisions and their costs: session in the shell · five fixed heights · synthesis pinned to 1.0× · WSOLA speed change · measured overhead |
| [Code and UX review](./docs/archive/improvement-plan-2026-09-28.md) | Whole-repo review findings with priorities and acceptance criteria                                                                                    |
| [How readest turns pages](./docs/readest-page-turn-benchmark.md)    | Page-turn animation principles and their evaluation for this project                                                                                  |

---

## License

**AGPL-3.0-or-later**, see [LICENSE](./LICENSE). Third-party licenses are in [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md).

---

> **English** · [简体中文](./README.zh-CN.md)
