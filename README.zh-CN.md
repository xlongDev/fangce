# 方册

> [English](./README.md) · **简体中文**

> AI Native · Local First · High Performance 的跨平台电子书阅读器。

[![CI](https://github.com/xlongDev/fangce/actions/workflows/ci.yml/badge.svg)](https://github.com/xlongDev/fangce/actions/workflows/ci.yml)
![license](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue)
![platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)
![Tauri](https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-1.94-000000?logo=rust&logoColor=white)
![React](https://img.shields.io/badge/React-19-087EA4?logo=react&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)

桌面应用。**Rust 负责文本引擎、解析、索引与存储，React 负责交互与呈现，两者之间只走一层类型化的 Tauri IPC**——命令签名由 Rust 生成 TypeScript 绑定，漏掉一处接线 `tsc` 就报错，不会静默漂移。

三条贯穿全局的取舍：

- **Local First** —— 书、标注、进度、词典、字体都在本机。联网能力（AI、翻译、WebDAV 同步、自动更新）全部可选，一个都不配也照样读。
- **不打包任何数据集** —— 查词先问系统词典，再问读者自己导入的 StarDict / MDict，都不收录才交给 AI。所以「离线查词」不等于「附带几百 MB 词典」。
- **整本书不进 React** —— 阅读器只持有当前 viewport 与相邻 buffer，正文提取、切章与索引留在 Rust。

---

## 目录

- [能力](#能力) · [支持的格式](#支持的格式) · [技术栈](#技术栈)
- [安装](#安装) · [快速开始](#快速开始) · [常用脚本](#常用脚本) · [质量门禁](#质量门禁) · [发布与部署](#发布与部署)
- [目录结构](#目录结构) · [文档](#文档) · [许可](#许可)

---

## 能力

### 阅读

| 能力                                  | 说明                                                                                                                                                                   |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 多格式导入（SHA-256 去重）            | 11 个扩展名 / 七条解析管线：EPUB / PDF / MOBI / AZW / AZW3 / PRC / FB2 / CBZ / Markdown（`.md` `.markdown`）/ TXT；拖进窗口或走选择器，重复导入只留一本                |
| 阅读器（paged / scroll 双模式）       | 分页与滚动可切换，字号、行距、段距、缩进、页边距均可调；进度按字数定位，续读不加载整本书                                                                               |
| 简繁转换                              | 简 ↔ 繁九档（含台湾 / 香港用词与习惯用语），readest 同款词典；**只改显示不改书源**（检索与朗读语料仍是原文），工具栏一键切换、图标可隐藏                               |
| 自定义字体                            | 导入 .ttf / .otf / .ttc / .woff / .woff2，经 `/font/{id}` 资源协议加载。**不内置字体**（体积与许可各自独立）                                                           |
| 主题（浅色 / 深色 / 跟随系统）        | 外加「减少透明度」；所有动效统一尊重 `prefers-reduced-motion`                                                                                                          |
| 划词标注 + 笔记                       | 高亮以 UTF-16 字符区间锚定在不可变的章节文本上（EPUB 走 CFI），可加笔记、侧栏按章列出、批量删除                                                                        |
| 书签                                  | 独立于标注的阅读位置标记                                                                                                                                               |
| 朗读（双引擎）                        | 系统 `speechSynthesis`（离线）与 **Edge TTS**（默认音色 Yunjian）；逐段高亮跟随、读完自动翻章；**倍速在播放侧施加**（合成恒为 1.0×，改速不重新合成、不卡，下一句生效） |
| 有声书批量导出                        | Edge TTS 整本合成，单本 / 批量排队；常驻胶囊显示进度，导出的是音频文件，不改动书源                                                                                     |
| 划词查词                              | 平台词典 → 导入的本地词典 → AI 兜底，前两级全离线免 Key；StarDict 的 `.syn` 变形词也查（划 `ran` 能落到 `run`）                                                        |
| 划词翻译 / 维基百科                   | DeepL 与 Wikipedia REST；没配 Key 时翻译与词典共用同一个 AI 流式回答                                                                                                   |
| 朗读越过窗口之后                      | 第二个窗口上的**悬浮播放条** + 菜单栏图标。主窗口最小化或隐藏后会话继续，可从桌面控制播放 / 暂停 / 下一句 / 回到正在读的那一句；卡片里也有一个「最小化到悬浮条」       |
| 深链 `fangce://book/<id>?annotation=` | 三种位置模型（CFI / 章+偏移 / 页码）通解；Windows / Linux 由 single-instance 把第二进程的 argv 交给先到实例                                                            |

### 书库

| 能力                            | 说明                                                                                                                                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 书库 UI                         | 网格 / 搜索 / 排序（七档 × 升序降序）/ 分组（阅读状态 / 作者 / 格式，分节头可折叠）/ 收藏 / 标签 / 多选批量操作；**四个书架各自记住**自己的搜索、排序、方向、分组与标签（「最近」默认按最近阅读），连同滚动位置跨路由与重启保留 |
| 结构化筛选                      | 按格式 / 语言 / 出版社 / 阅读状态 / 有无封面筛选，每个维度的计数用「清掉自己这一维」的方式算，可与搜索叠加                                                                                                                      |
| 回收站                          | 软删除：删除只打时间戳，恢复原样，彻底删除才落地文件；回收站里的书不进检索、RAG、同步与统计                                                                                                                                     |
| Calibre 扫描 / 重复检测         | 只读扫描 Calibre 的 `metadata.db`（每本选一个格式导入，默认 EPUB 优先）；按内容找疑似重复，只提示不合并                                                                                                                         |
| 元数据与封面                    | Rust 侧解析并提取，封面走 `fangce://` 协议；导入后仍可**手动纠正**书名 / 作者 / 出版社 / 语言 / 简介                                                                                                                            |
| 命令面板（⌘K）                  | 按书名 / 作者 / 标签搜书并打开，「继续阅读」跳到最近在读的那本                                                                                                                                                                  |
| 书源插件（在线找书）            | 一份用户可编辑的 JSON 规则（迷你 JSONPath 子集）描述一个网站接口的搜索 / 详情 / 章节 / 正文取法；下载后走既有导入管线                                                                                                           |
| Kindle 标注导入（My Clippings） | 按高亮文本在已入库正文里锚定 UTF-16 区间并回填标注                                                                                                                                                                              |
| 阅读统计                        | 时长 / 进度 / 标注数与连续天数                                                                                                                                                                                                  |

### 检索与 AI

| 能力                             | 说明                                                                                                                  |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 全文检索                         | 章节表子串扫描（中文子串也能命中），全库 8300 万字约 150 ms；结果按书摊开而不是被一本书包圆；书库侧与书内抽屉两处入口 |
| 语义搜索                         | 与 RAG 共用一条检索管线，书内检索 / 全库搜索页 / 命令面板三入口；书内标注「仅到第 N 章」，全库标注「不防剧透」        |
| AI 阅读助手                      | 任意 OpenAI 兼容端点（托管 API 或本地 Ollama / LM Studio），SSE 流式；划词问答、章节导读                              |
| RAG 全书库问答                   | 段落边界切块 + 向量暴力点积 Top-6，附编号引用，点引用直接跳到对应书的对应位置                                         |
| 检索重排（可选）                 | Cohere 兼容 `/rerank`：先放宽召回再精排。**失败直接报错**而非静默降级                                                 |
| 知识图谱                         | 由 AI 逐章抽实体与关系（附原文证据句），点实体看关系、点关系跳证据所在章节                                            |
| 续读简报 / 人物小传 / 结构化笔记 | 三个 AI 入口各自带缓存（换模型或跨章失效），可朗读；结构化笔记导出默认关                                              |
| AI 标签                          | 对没有标签的书批量给建议，读者预览后应用；**AI 不直接写库**，应用时才写操作记录，可在「设置 › 操作记录」里撤销        |

### 数据

| 能力                 | 说明                                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Book Pack `.ctz`     | 一本书连同进度、收藏与全部标注导出成单个文件；只装原文件、阅读状态与 Markdown 的本地图片，章节与封面由既有管线重新提取，所以不存在两份数据对不上的可能       |
| 加密书档 `.ctzx`     | Argon2id 派生密钥 + AES-256-GCM，KDF 参数与 salt 作为 GCM 的附加数据参与校验                                                                                 |
| 笔记导出（md / csv） | 带回本应用深链                                                                                                                                               |
| WebDAV 同步          | 进度 / 标注 / 书签同步到云端单个 `state.json`；进度按 `content_hash` 对齐，冲突 LWW + 墓碑传播，云端解析失败**直接中止**而不覆盖本地                         |
| 全库备份 / 恢复      | 数据目录原样打包 zip（含书文件、词典、字体与阅读记录），**启用 ZIP64**，单个条目超过 4 GiB 也能打包；恢复在**重启时**替换，被替换的书库留在 `-previous` 目录 |
| 删除前自动快照       | 不可逆删除前先写一份数据库 + 封面快照，**默认留 1 份**（可选 0 / 1 / 3），进度复用同一个备份胶囊展示                                                         |

### 平台

| 能力              | 说明                                                                                                                                                     |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 自动更新          | Tauri updater + process，读 GitHub Releases 的 `latest.json`；签名用**自生成**的 minisign 密钥，不需要平台证书                                           |
| 单实例 + 深链合流 | 第二个进程把 argv 交给先到实例                                                                                                                           |
| MCP 服务          | `fangce --mcp`：stdio JSON-RPC 2.0，不启动窗口；四档权限按连接授权，未授予的工具不出现在清单里；写操作留审计。见 [MCP_SETUP.md](./docs/mcp/MCP_SETUP.md) |

---

## 支持的格式

| 格式                    | 扩展名                        | 正文来源                                                                                                                                                                            | 元数据                                                                 | 内嵌图片                    |
| ----------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | --------------------------- |
| EPUB                    | `.epub`                       | OPF spine 顺序                                                                                                                                                                      | Dublin Core / OPF                                                      | ✅                          |
| PDF                     | `.pdf`                        | pdf.js 固定版式渲染 + 逐页文本（检索/朗读/AI）                                                                                                                                      | Info 字典 + 书签目录                                                   | ✅                          |
| MOBI / AZW / AZW3 / PRC | `.mobi` `.azw` `.azw3` `.prc` | 单篇 HTML，按标题切章                                                                                                                                                               | EXTH（含 KF8 回退）                                                    | 封面                        |
| FB2                     | `.fb2` `.fb2.zip`             | `<body>` 的 `<section>`                                                                                                                                                             | `<title-info>`                                                         | ✅                          |
| CBZ 漫画                | `.cbz`                        | 每页一张图                                                                                                                                                                          | 文件名                                                                 | ✅                          |
| Markdown                | `.md` `.markdown`             | `marked` 渲染 GFM 为内存 foliate book（标题、强调、链接、嵌套列表、表格、代码、脚注、`$…$` / `$$…$$` 数学公式经 KaTeX 输出 MathML；h1–h6 嵌套目录）；`comrak` 抽取纯文本供搜索 / AI | Frontmatter `title` / `author` / `description` / `language` / 首个标题 | 本地相对 + 绝对路径（桌面） |
| TXT                     | `.txt`                        | `第N章` 标记切分                                                                                                                                                                    | 文件名                                                                 | ❌                          |

EPUB、四种 Kindle 容器（MOBI / AZW / AZW3 / PRC）与 Markdown（经 `marked` 构造内存 foliate book）走 vendored [foliate-js](./THIRD-PARTY-NOTICES.md) 渲染，其余由 Rust 纯文本管线处理；Markdown 的渲染文本与 `comrak` 抽取的章节文本由同一份共享语料对齐。PDF 按固定版式渲染（每一页所见即所得），封面取第 1 页，提取出的逐页文本供检索、朗读与 AI 使用。结构解析失败的 PDF 会在导入时明确报错，不会以 0 页空书入库。

**纯扫描件**（只有图片、没有文字层）多一条路：页面上那条提示可以识别**这一页**，也可以**识别全书**——后者先数出全书有多少页没有文字层（「756 页里有 210 页」）再决定，逐页发给设置里配好的那个 vision 模型，可以随时停止，已识别的不会白做。识别给的是文字、不是每个字的位置，所以这些页能检索、能朗读、能被 AI 引用，**划词仍然不行**。

---

## 技术栈

| 层         | 选型                                                         | 说明                                           |
| ---------- | ------------------------------------------------------------ | ---------------------------------------------- |
| 桌面运行时 | **Tauri 2**                                                  | 不用 Electron，不引入 Node 作为桌面 Runtime    |
| 后端       | **Rust**（edition 2024，MSRV 1.94）                          | 文本引擎、解析、索引、搜索、文件 IO            |
| 前端       | **React 19** + **TypeScript 7**                              | 只用函数组件与 Hooks                           |
| 构建       | **Vite 8**                                                   | 路由级 `lazy` + 手工 vendor 分块               |
| 样式       | **Tailwind CSS v4**                                          | 自建 Design Token 与材质层，不套现成组件库视觉 |
| UI 状态    | **Zustand**                                                  | 交互 / 阅读器 / 设置 / 导航状态                |
| 异步数据   | **TanStack Query**                                           | 全部 Tauri IPC 数据、库查询、搜索、AI          |
| 动画       | **Motion**                                                   | 短、轻、自然                                   |
| 数据库     | **SQLite**（WAL）                                            | 单连接单写者；跨表写入一律走事务               |
| 测试       | **Vitest** + Testing Library · `cargo test` · **Playwright** | 见[质量门禁](#质量门禁)                        |
| 包管理     | **pnpm**                                                     |                                                |

---

## 安装

发布版本从 [GitHub Releases](https://github.com/xlongDev/fangce/releases) 下载：macOS 是 `.dmg`（Apple Silicon / Intel 各一份），Windows 是安装程序，Linux 是 `.deb` / `.AppImage`。

macOS 包**没有 Apple Developer ID 签名和公证**，Windows 包**没有代码签名**，所以第一次打开从浏览器下载的包时系统会拦一下。这是预期行为，不影响功能——应用本身是 ad-hoc 签名，Gatekeeper 放行后 Apple Silicon 就能正常运行。

### macOS 首次打开

从浏览器下载的 DMG 打开应用时，Gatekeeper 会提示「无法验证开发者」，或者「已损坏，应移到废纸篓」——后者只是下载隔离标记，不是文件真的坏了。

- **macOS 15（Sequoia）及更高版本**：先双击一次应用让提示出现，然后打开 **系统设置 → 隐私与安全性**，滚到「安全性」一栏，点 **仍要打开**，按提示输入密码。
- **macOS 14 及更早版本**：在访达里右键（Control 点按）应用 → **打开**，在弹窗里再点一次 **打开**。
- **或者在终端执行**（所有 macOS 版本通用）：

  ```bash
  xattr -dr com.apple.quarantine "/Applications/方册.app"
  ```

每个安装只需要做一次。应用内的自动更新不经过浏览器，后续版本直接正常打开。

### Windows 首次打开

SmartScreen 提示「Windows 已保护你的电脑」时点 **更多信息 → 仍要运行**。Linux 安装包没有这一步。

---

## 快速开始

```bash
# 1. 安装依赖
pnpm install

# 2. 挂载 git hooks（clone 后只需一次）——pre-commit 跑 prettier + oxlint + tsc + rustfmt + clippy
pnpm hooks

# 3. 桌面模式：完整 Tauri 壳 + 真实 Rust IPC
pnpm tauri dev

# 4. 浏览器模式：只跑 Vite，IPC 走 IndexedDB 本地后端
pnpm dev        # 加 ?demo=1 得到一份样本书架（?demo=1&books=84 可放大到 84 本）
                # 加 &tags=1 给样本书打标签；真容器样书：&epub=1 / &pdf=1 / &kindle=1
                # 三个夹具都由 scripts/generate-demo-*.py 生成
```

要求：**Node 22+、pnpm 11+、Rust 1.94+**；macOS 另需 Xcode Command Line Tools，Linux 需要 webkit2gtk / gtk 等打包依赖（见 `.github/workflows/ci.yml`）。

> 浏览器模式自带一套 IndexedDB 后端（`src/lib/local/`）：文件导入、章节提取、检索、朗读、标注与进度都能用，`?demo=1` 只是省得先找书。AI / RAG / 图谱、WebDAV 同步、书源、备份与有声书导出需要真后端，只在桌面模式提供。

---

## 常用脚本

| 命令               | 作用                                               |
| ------------------ | -------------------------------------------------- |
| `pnpm dev`         | Vite 开发服务器（浏览器模式）                      |
| `pnpm tauri dev`   | 启动 Tauri 桌面窗口                                |
| `pnpm build`       | `tsc --noEmit` + `vite build`                      |
| `pnpm typecheck`   | TypeScript 严格模式检查                            |
| `pnpm lint`        | oxlint（0 warning / 0 error 为通过标准）           |
| `pnpm test`        | Vitest 单元测试                                    |
| `pnpm test:e2e`    | Playwright（chromium **与** webkit 两个 project）  |
| `pnpm format`      | Prettier 格式化                                    |
| `pnpm verify`      | typecheck + lint + test + build（前端门禁）        |
| `pnpm verify:rust` | rustfmt 检查 + clippy（`-D warnings`）+ cargo test |
| `pnpm verify:all`  | 前端门禁 + Rust 门禁                               |
| `pnpm tauri build` | 打包当前平台安装包                                 |
| `pnpm build:dmg`   | 打包 macOS DMG（先弹出残留同名卷，保住背景）       |

Rust 侧另有 `pnpm rust:check` / `rust:fmt` / `rust:lint` / `rust:test`。

---

## 质量门禁

四项全绿才算通过，CI 与本地钩子跑的是同一套：

| 项           | 规模                                                                                          |
| ------------ | --------------------------------------------------------------------------------------------- |
| `tsc`        | 严格模式，0 错误                                                                              |
| `oxlint`     | 0 warning / 0 error（错误逐条修，不降级、不加白名单）                                         |
| Vitest       | **1635** 用例 / 166 文件                                                                      |
| `cargo test` | **991** 用例（18 ignored）（解析器、章节识别、文本引擎、搜索、标注、Book Pack、数据库、词典） |
| Playwright   | **466** 用例 / 65 spec（chromium + webkit 各一遍）                                            |
| bundle       | 入口 chunk **457.76 kB**（gzip 130.70 kB），Vite 500 kB 告警线内，余量约 42 kB                |

数字为 2026-12-10 实测；bundle 按 `dist/index.html` 里全部 script 相加，不只看单个 chunk。

e2e 两个引擎是刻意的：**WebKit 正是 Tauri 实际渲染用的引擎**，只装 chromium 会让 webkit 那组起不来，等于没测。

Rust 侧硬约束：数据库是**单连接单写者**，所以解析、哈希、网络必须在拿锁之前做完；跨多表写入一律走事务；生产路径禁用 `unwrap` / `expect`。详见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

---

## 发布与部署

| 工作流                               | 触发           | 产物                                                                                                                                                               |
| ------------------------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `.github/workflows/ci.yml`           | push main / PR | Frontend gates（`verify` + e2e 双引擎）与 Rust gates；runner 上**装中文字体**（否则度量没有一个真实读者会遇到），e2e 失败时把原文写成 annotation 并上传 trace 制品 |
| `.github/workflows/deploy-pages.yml` | push main      | **纯前端预览站**部署到 GitHub Pages（无后端，`?demo=1` 提供样本书架）                                                                                              |
| `.github/workflows/release.yml`      | `v*` tag       | 四平台安装包（macOS arm64 / macOS x86_64 / Linux / Windows）+ `latest.json` 自动更新清单                                                                           |

打包时 `releaseDraft` 必须是 `false`：更新端点指向 `releases/latest/download/latest.json`，而 GitHub 的 `latest` 明确跳过草稿，草稿发布会让已安装的客户端永远查不到更新。

### 两个必须先备份的机密

- `TAURI_SIGNING_PRIVATE_KEY`（+ 密码，留空即空）——更新签名的私钥。**丢了它，已经装出去的版本再也收不到更新**，只能换密钥并让用户手动重装。
- **平台代码签名尚未做**（没有 Apple / Windows 证书）。macOS 产物是 ad-hoc 签名，Windows 未签名，他人首次打开要绕过一次 Gatekeeper / SmartScreen——macOS 15、macOS 14 与终端的具体步骤见[安装](#安装)。它不阻塞功能。

---

## 目录结构

```text
.
├── src/                        # React 渲染层
│   ├── app/                    # providers（Query / Motion / Theme）、路由
│   ├── components/
│   │   ├── glass/              # 材质原语：Surface / Panel / Button / Input / Overlay / Sidebar
│   │   ├── layout/             # AppShell / TitleBar / NavList
│   │   ├── command/            # 命令面板 UI
│   │   ├── motion/             # 封面飞行等共享动效件
│   │   ├── brand/              # 品牌标识
│   │   └── common/             # EmptyState 等通用件
│   ├── features/               # 按业务领域组织：library / reader / search / notes / graph / covers / plugins / settings / source / stats / command
│   ├── hooks/                  # 61 个 hook：IPC 查询、热键、主题、朗读、手势……
│   ├── lib/                    # cn / ipc（桌面 IPC + 浏览器本地后端单一出口）/ bindings.ts（Rust 生成）/ demo.ts / local/（IndexedDB）
│   ├── stores/                 # Zustand：settings / commands / command-palette / reader / chrome / speech / audiobookRun / ocrRun / tagRun / toasts / …
│   ├── styles/                 # globals.css = Design Token + 材质层
│   └── types/ipc.ts            # Rust 返回值的转出与少量别名
├── src-tauri/
│   ├── src/
│   │   ├── commands/           # 186 个 Tauri 命令，按域分 34 个文件（book / reader / annotation / search / ai / rag / graph / source / sync / dictionary / font / tts / ocr / tag / calibre / audiobook …）
│   │   ├── db/                 # SQLite 连接与迁移（WAL、单写者）
│   │   ├── document/           # 七条解析管线的元数据 / 封面 / 章节提取（epub / pdf / mobi / fb2 / cbz / html / plain）
│   │   ├── ai/                 # AI 配置仓储 + 流式聊天 / embedding / rerank 客户端
│   │   ├── library/            # 导入 / 仓储 / 章节 / 标注 / 检索 / 书档 / RAG / 图谱 / 书源 / WebDAV 同步 / 词典（stardict + mdict）
│   │   ├── mcp.rs              # stdio MCP 服务：权限四档、只读与写工具、审计
│   │   ├── dictionary.rs       # macOS 平台词典（DictionaryServices FFI）
│   │   ├── tts.rs              # Edge TTS：WebSocket + Sec-MS-GEC 签名
│   │   ├── resource.rs         # fangce:// 协议（封面 / 书源文件 / 字体）
│   │   ├── error.rs            # AppError：类型化 + 可序列化
│   │   ├── state.rs            # 全局 AppState
│   │   └── lib.rs              # 应用装配与 tracing 初始化
│   ├── capabilities/           # 最小权限集合
│   └── tests/fixtures/         # 第三方写入器产出的 MDict 夹具（正确性不靠自我印证）
└── e2e/                        # Playwright，65 个 spec，chromium + webkit 双引擎
```

---

## 文档

| 文档                                                                | 内容                                                              |
| ------------------------------------------------------------------- | ----------------------------------------------------------------- |
| [ARCHITECTURE.md](./ARCHITECTURE.md)                                | 分层、数据模型、IPC 契约、Design System、安全、性能红线、尚未落地 |
| [CONTRIBUTING.md](./CONTRIBUTING.md)                                | 分支模型、提交规范、代码规范、新增 IPC 命令的步骤                 |
| [IMPLEMENTATION_PLAN.md](./docs/development/IMPLEMENTATION_PLAN.md) | **进度唯一出处**：已交付切片、证据与刻意不做的取舍                |
| [MCP_SETUP.md](./docs/mcp/MCP_SETUP.md)                             | MCP 客户端配置、工具表、权限与自检                                |
| [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)                  | 第三方组件与许可                                                  |

专题（`docs/`）：

| 文档                                                            | 内容                                                                          |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| [朗读子系统](./docs/read-aloud.md)                              | 架构决定与代价：会话住在外壳 · 五档定高 · 合成钉 1.0× · WSOLA 变速 · 实测开销 |
| [代码与体验审查](./docs/archive/improvement-plan-2026-09-28.md) | 全仓审查后的改进清单（含优先级与验收条件）                                    |
| [readest 翻页原理](./docs/readest-page-turn-benchmark.md)       | 翻页动画的原理提炼与本项目的借鉴评估                                          |

---

## 许可

**AGPL-3.0-or-later**，见 [LICENSE](./LICENSE)。第三方组件许可见 [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)。

---

> [English](./README.md) · **简体中文**
