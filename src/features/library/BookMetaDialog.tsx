import { useState, type ReactNode } from "react";
import {
  ArrowSquareOut,
  BookOpen,
  CaretDown,
  ImageSquare,
  MagnifyingGlass,
  Sparkle,
  UploadSimple,
} from "@phosphor-icons/react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";

import { GlassButton } from "@/components/glass/button";
import { GlassInput, GlassSelect } from "@/components/glass/input";
import { GlassDialog } from "@/components/glass/overlay";
import { CoverThumb } from "@/features/library/CoverThumb";
import { GeneratedCover } from "@/features/library/GeneratedCover";
import { formatFileSize } from "@/features/library/format";
import { useBookInfo } from "@/hooks/useLibrary";
import { useCleanupOne, useImprintOne } from "@/hooks/useCleanup";
import {
  type Source,
  useLocalCoverPreview,
  useMetadataSearch,
  useMetadataSources,
} from "@/hooks/useMetadata";
import { sourceLabel } from "@/lib/metadata";
import { showToast } from "@/stores/toasts";
import { isDesktopRuntime } from "@/lib/ipc";
import type { BookMetadataPatch, BookSummary, Candidate } from "@/types/ipc";

/**
 * The metadata sheet: everything the shelf prints about a book that the file
 * itself got wrong — a scanned PDF with no title, a bad author split, a
 * description the reader wants to write themselves.
 *
 * Only these fields are editable. The reading position, the annotations and the
 * file on disk are not the sheet's business: editing metadata must never be a
 * way to lose a bookmark. Clearing a field is meaningful (it goes back to
 * "unknown"), so the save button follows the *content*, not the keystrokes.
 */

/** Field ceilings, mirroring what the backend stores without truncating. */
/** The two catalogues, in the order the sheet offers them. Douban first
 *  because it is the one that answers without a proxy.
 *
 *  The label leads with the verb: a bare source name reads like a link to a
 *  website, not a lookup that fills the form. `detail` used to hide in a
 *  `title` tooltip — nobody hovered a glass pill to learn which catalogue
 *  answers better, so it is printed under the buttons now. */
const BUILTIN_SOURCES: { key: Source; label: string; detail: string }[] = [
  { key: "douban", label: "查豆瓣", detail: "中文版次全，国内直连" },
  { key: "neodb", label: "查 NeoDB", detail: "外文书与 ISBN，需代理" },
];

const LIMITS = {
  title: 300,
  subtitle: 300,
  publisher: 200,
  language: 40,
  description: 4000,
  isbn: 20,
};

/** 语言从自由文本改成选择器：库里 `zh` / `zh-CN` / `en` / `Chinese` / `und`
 *  什么都有，读者也不知道该填哪个码。值就是库里存的字符串，标签带上代码。
 *  当前值不在表里时原样列成一个选项（不强制映射），选「自定义…」仍可手填。 */
const LANGUAGES: { value: string; label: string }[] = [
  { value: "zh", label: "中文 (zh)" },
  { value: "zh-CN", label: "简体中文 (zh-CN)" },
  { value: "zh-TW", label: "繁体中文 (zh-TW)" },
  { value: "en", label: "英文 (en)" },
  { value: "ja", label: "日文 (ja)" },
  { value: "ko", label: "韩文 (ko)" },
  { value: "fr", label: "法文 (fr)" },
  { value: "de", label: "德文 (de)" },
  { value: "es", label: "西班牙文 (es)" },
  { value: "ru", label: "俄文 (ru)" },
];
const CUSTOM_LANGUAGE = "__custom__";

/** 添加日期 is read, never written — it is when the file arrived, not a fact
 *  about the book, and the reader has no way to know a better one. */
const ADDED = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Fixed-layout books store one chapter per page, so their chapter count *is*
 *  the page count — no estimating. For reflowable books there is no fixed page
 *  to count (the reader itself reports wildly different totals as it measures
 *  chapters), so a single coarse figure from the character count is the most
 *  honest thing to print here, and it is labelled 约. */
const CHARS_PER_PAGE_ESTIMATE = 500;

/** A fact the info sheet prints from `book_info`. */
function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-text-3 text-[11px]">{label}</dt>
      <dd className="text-text-2 mt-0.5 text-xs tabular-nums">{value}</dd>
    </div>
  );
}

/** 打开时先填进表单的值（例如 AI 整理出的干净书名/副标题/作者），不改库里的书。 */
export interface BookMetaSeed {
  title?: string;
  subtitle?: string;
  authors?: string[];
}

interface BookMetaDialogProps {
  /** `null` keeps the sheet closed. */
  book: BookSummary | null;
  /** 表单初始值覆盖（AI 整理建议）；未给的字段仍取 `book` 上的值。 */
  initial?: BookMetaSeed;
  busy?: boolean;
  onCancel: () => void;
  /** `coverUrl` is a catalogue picture to fetch with this save, `coverPath` a
   *  local image the reader picked. Mutually exclusive; both `null` leaves the
   *  book's own picture alone. */
  onSave: (patch: BookMetadataPatch, coverUrl: string | null, coverPath: string | null) => void;
}

export function BookMetaDialog({ book, initial, busy, onCancel, onSave }: BookMetaDialogProps) {
  return (
    <GlassDialog
      open={book !== null}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      title="书籍信息"
      description={book ? `《${book.title}》` : undefined}
      widthClass="w-[min(92vw,560px)]"
    >
      {/* Keyed by the book: the form starts from that book's values, and a
          remount resets it without an effect — opening B right after A must not
          inherit A's half-typed title. */}
      {book && (
        <BookMetaForm
          key={book.id}
          book={book}
          initial={initial}
          busy={busy}
          onCancel={onCancel}
          onSave={onSave}
        />
      )}
    </GlassDialog>
  );
}

interface BookMetaFormProps {
  book: BookSummary;
  initial?: BookMetaSeed;
  busy?: boolean;
  onCancel: () => void;
  /** `coverUrl` is a catalogue picture to fetch with this save, `coverPath` a
   *  local image the reader picked. Mutually exclusive; both `null` leaves the
   *  book's own picture alone. */
  onSave: (patch: BookMetadataPatch, coverUrl: string | null, coverPath: string | null) => void;
}

/** One empty field is "unknown", not a deliberate blank, so the form sends
 * `null` for those and the shelf prints nothing there. */
const blank = (value: string) => {
  const text = value.trim();
  return text.length > 0 ? text : null;
};

/** Authors share one line separated by commas — the shape authors are printed
 * in everywhere else, and the only one that survives a copy-paste. Both the
 * ASCII and the full-width comma split, because a Chinese title block uses the
 * latter and typing it is easier than switching the IME. */
const splitAuthors = (value: string): string[] =>
  value
    .split(/[,，]/)
    .map((name) => name.trim())
    .filter((name) => name.length > 0);

function BookMetaForm({ book, initial, busy, onCancel, onSave }: BookMetaFormProps) {
  const [title, setTitle] = useState(initial?.title ?? book.title);
  const [authors, setAuthors] = useState((initial?.authors ?? book.authors).join(", "));
  const [subtitle, setSubtitle] = useState(initial?.subtitle ?? book.subtitle ?? "");
  const [publisher, setPublisher] = useState(book.publisher ?? "");
  const [language, setLanguage] = useState(book.language ?? "");
  /** 「自定义…」被选中时在下面露出输入框；当前值不在预设表里不算自定义模式，
   *  而是作为「（当前值）」选项原样显示，打开对话框不会突然多出一个输入框。 */
  const [languageCustom, setLanguageCustom] = useState(false);
  const [description, setDescription] = useState(book.description ?? "");
  const [isbn, setIsbn] = useState(book.isbn ?? "");
  /** A string, not a number: a half-typed year is a state the input has to be
   *  able to hold. Parsed on save, and only when it is all digits. */
  const [year, setYear] = useState(book.publishedYear ? String(book.publishedYear) : "");
  /** The catalogue's snapshot: not editable, only carried. `null` when the
   *  book has none, which is also when a lookup would write it. */
  const [rating, setRating] = useState<{
    value: number | null;
    count: number | null;
    source: string | null;
  }>({
    value: book.rating ?? null,
    count: book.ratingCount ?? null,
    source: book.ratingSource ?? null,
  });
  const [douban, setDouban] = useState<string | null>(book.doubanUrl ?? null);
  /** The cover the last candidate offered. Held separately from the one the
   *  reader has accepted, because a book that already has a picture must not
   *  lose it to a click that was about the title. */
  const [offeredCover, setOfferedCover] = useState<string | null>(null);
  /** A cover to fetch on 保存. A cover is a file, not a column, so it cannot be
   *  part of the form's patch — and it must not be written the moment the
   *  reader clicks a candidate, because nothing is written before 保存. */
  const [pendingCover, setPendingCover] = useState<string | null>(null);
  /** A local picture the reader picked from disk, with its data-URL preview.
   *  Kept apart from `pendingCover`: a local path cannot be fetched like a URL,
   *  and picking one must clear the other so one click never writes two covers. */
  const [localCover, setLocalCover] = useState<{ path: string; preview: string } | null>(null);
  /** Candidates from the last 查找, or `null` when the reader has not asked. */
  /** 只读事实默认收起成一行摘要，点开才看六项。 */
  const [factsOpen, setFactsOpen] = useState(false);
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  const search = useMetadataSearch();
  /** 单本 AI 识别：把脏书名拆成干净书名、副标题、作者，只填表单不写库。 */
  const cleanupOne = useCleanupOne();
  /** 单本版权页提取：读书的前几页，抽出出版社、出版年、ISBN、简介，只填表单不写库。 */
  const imprint = useImprintOne();
  const customSources = useMetadataSources();
  // Reader-defined sources join the sheet after the built-ins. Their button
  // says whose catalogue it is, and the host under it tells the reader where
  // the query actually goes.
  const sources: { key: Source; label: string; detail: string }[] = [
    ...BUILTIN_SOURCES,
    ...(customSources.data ?? []).map((entry) => ({
      key: entry.id as Source,
      label: `查${entry.name}`,
      detail: (() => {
        try {
          return new URL(entry.def.baseUrl ?? "").host;
        } catch {
          return "自定义来源";
        }
      })(),
    })),
  ];
  const customNames = Object.fromEntries(
    (customSources.data ?? []).map((entry) => [entry.id, entry.name]),
  );
  const coverPreview = useLocalCoverPreview();

  /** Open the native picker, then read the chosen image back as a data URL so
   *  the reader sees exactly what 保存 will write. The path itself is what the
   *  backend needs; the preview is throwaway. A failed read never turns into a
   *  pending cover — showing nothing is better than showing a stale one. */
  const pickLocalCover = async () => {
    const picked = await openDialog({
      multiple: false,
      directory: false,
      filters: [{ name: "封面图片", extensions: ["jpg", "jpeg", "png", "webp", "gif"] }],
    });
    if (typeof picked !== "string") return;
    try {
      const preview = await coverPreview.mutateAsync(picked);
      setLocalCover({ path: picked, preview });
      setPendingCover(null);
      setCandidates(null);
    } catch {
      showToast("error", "读取封面失败，请换一张 JPG、PNG、WebP 或 GIF 图片");
    }
  };
  /** File/word/highlight counts. Fetched once when the sheet opens; the shelf
   *  deliberately does not carry these, so a `null` is just "still loading or
   *  browser build" and the facts block below simply stays out of the way. */
  const info = useBookInfo(book.id);

  const yearText = year.trim();
  const yearValue = /^\d{1,4}$/.test(yearText) ? Number(yearText) : null;
  const patch: BookMetadataPatch = {
    title: title.trim(),
    subtitle: blank(subtitle),
    description: blank(description),
    language: blank(language),
    publisher: blank(publisher),
    isbn: blank(isbn),
    publishedYear: yearValue,
    // Carried through untouched: a save that dropped them would wipe the
    // catalogue's rating every time the reader fixed a typo in the title.
    rating: rating.value,
    ratingCount: rating.count,
    // The label travels with the number: it is stored, not derived, because
    // 「豆瓣 9.2」 and 「NeoDB 9.2」 are different claims.
    ratingSource: rating.source,
    doubanUrl: douban,
    authors: splitAuthors(authors),
  };

  // Compare against what the book holds, not against "has the user typed": a
  // field typed and then undone is not a change worth a round trip.
  const changed =
    // A cover is a change on its own: replacing the picture and leaving every
    // word alone is the whole point of 查找书目 for a badly-covered book, and a
    // save button that stayed disabled would make it impossible.
    pendingCover !== null ||
    localCover !== null ||
    patch.title !== book.title ||
    (patch.subtitle ?? "") !== (book.subtitle ?? "") ||
    (patch.description ?? "") !== (book.description ?? "") ||
    (patch.language ?? "") !== (book.language ?? "") ||
    (patch.publisher ?? "") !== (book.publisher ?? "") ||
    (patch.isbn ?? "") !== (book.isbn ?? "") ||
    (patch.publishedYear ?? null) !== (book.publishedYear ?? null) ||
    (patch.rating ?? null) !== (book.rating ?? null) ||
    (patch.doubanUrl ?? null) !== (book.doubanUrl ?? null) ||
    patch.authors.join("\u0000") !== book.authors.join("\u0000");

  const valid = patch.title.length > 0;
  /** 表单里的书名/作者与库里不同（例如刚用 AI 识别过）：在线补全按表单里这行字查。 */
  const lookupTitle = title.trim();
  const lookupUsesForm =
    lookupTitle !== book.title ||
    splitAuthors(authors).join("\u0000") !== book.authors.join("\u0000");
  /** 版权页提取到了至少一个字段（否则只是「前几页里没找到」，不该说已填入）。 */
  const imprintFound = imprint.data;
  const hasImprint =
    imprintFound != null &&
    (Boolean(imprintFound.publisher) ||
      imprintFound.publishedYear != null ||
      Boolean(imprintFound.isbn) ||
      Boolean(imprintFound.description));

  /** 只读事实默认只露这一行；划线/笔记等要展开才看。 */
  const infoData = info.data;
  const factsSummary = infoData
    ? [
        formatFileSize(infoData.fileSize),
        book.format === "pdf" || book.format === "cbz"
          ? `${infoData.chapterCount} 页`
          : `约 ${Math.max(1, Math.round(infoData.totalChars / CHARS_PER_PAGE_ESTIMATE))} 页`,
        infoData.totalChars > 0 ? `${infoData.totalChars.toLocaleString("zh-CN")} 字` : "",
        `${infoData.chapterCount} 章`,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  /** 封面栏里「新封面」那一格：本机上传预览、目录待下载/替换的封面，或目录
   *  候选正在征询的那张。与当前封面同尺寸（40×56、4px 圆角），不再缩成
   *  按钮里的小图——两张封面不一样大时「换成这张」读不出是在换哪张。 */
  const newCover = localCover ? (
    <img
      src={localCover.preview}
      alt="上传的封面预览"
      className="h-14 w-10 rounded object-cover"
      draggable={false}
    />
  ) : pendingCover ? (
    <CoverThumb url={pendingCover} className="h-14 w-10" />
  ) : offeredCover && book.coverUrl ? (
    <CoverThumb url={offeredCover} className="h-14 w-10" />
  ) : null;

  return (
    <form
      // A real form so Enter in any field saves, which is what a small sheet
      // owes the keyboard.
      onSubmit={(event) => {
        event.preventDefault();
        if (!changed || !valid || busy) return;
        // One save, one record. The cover is a file and the fields are columns,
        // but they are the same decision — sending them as two commands is what
        // produced two log lines and two undo buttons for one click.
        onSave(patch, pendingCover, localCover?.path ?? null);
      }}
    >
      <div className="meta-sheet-scroll flex max-h-[62vh] flex-col gap-3 overflow-y-auto pr-1">
        {/* Cover first: current and candidate are the same 40×56 tile with an
            arrow between them — the old meta-row pair, given its own row.
            上传封面 sits after the pair, never in front of it. */}
        <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
          <div className="flex shrink-0 items-center gap-1.5">
            {book.coverUrl ? (
              <img
                src={book.coverUrl}
                alt="现在的封面"
                className="h-14 w-10 rounded object-cover"
                draggable={false}
              />
            ) : newCover === null ? (
              <span className="flex h-14 w-10 items-center justify-center overflow-hidden rounded">
                <GeneratedCover id={book.id} title={book.title} />
              </span>
            ) : null}
            {newCover !== null && (
              <>
                {book.coverUrl && (
                  <span aria-hidden className="text-text-3 text-xs">
                    →
                  </span>
                )}
                {newCover}
              </>
            )}
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              {/* A book that already has a picture is offered the catalogue's
                  one rather than given it: picking a better title must not
                  silently take the shelf's picture away. */}
              {book.coverUrl && offeredCover && !pendingCover && (
                <GlassButton
                  type="button"
                  size="sm"
                  variant="subtle"
                  onClick={() => {
                    setPendingCover(offeredCover);
                    setLocalCover(null);
                  }}
                >
                  换成这张
                </GlassButton>
              )}
              {isDesktopRuntime && (
                <GlassButton
                  type="button"
                  size="sm"
                  variant="subtle"
                  title="从本机选一张 JPG、PNG、WebP 或 GIF 作为封面"
                  disabled={coverPreview.isPending}
                  onClick={() => void pickLocalCover()}
                >
                  <UploadSimple size={12} weight="bold" />
                  {coverPreview.isPending ? "读取中…" : "上传封面"}
                </GlassButton>
              )}
            </div>
            {pendingCover && (
              <span className="text-text-3 flex items-center gap-1.5 text-[11px] leading-relaxed">
                <span>{book.coverUrl ? "保存时替换" : "保存时下载"}</span>
                {book.coverUrl && (
                  <button
                    type="button"
                    onClick={() => setPendingCover(null)}
                    className="text-text-3 hover:text-text-1 focus-visible:focus-ring rounded underline"
                  >
                    不换
                  </button>
                )}
              </span>
            )}
            {localCover && (
              <span className="text-text-3 flex items-center gap-1.5 text-[11px] leading-relaxed">
                <span>保存时上传</span>
                <button
                  type="button"
                  onClick={() => setLocalCover(null)}
                  className="text-text-3 hover:text-text-1 focus-visible:focus-ring rounded underline"
                >
                  不换
                </button>
              </span>
            )}
          </div>
        </div>

        {/* A catalogue lookup, not an autofill: it fills the form and stops
            there. The reader still presses 保存, so nothing is written behind
            their back — and a candidate that is wrong costs one edit, not a
            silent overwrite.

            Two buttons, one per catalogue, because they are not interchangeable:
            Douban is reachable from here and has the Chinese editions; NeoDB
            needs a proxy and is the only one with an ISBN and with books Douban
            has never heard of. One button that quietly picked one of them hid
            that choice from the reader. The group label says what the whole row
            does, and each catalogue's trade-off is printed as plain text below
            the buttons — source names alone meant nothing to most readers. */}
        {isDesktopRuntime && (
          <div className="border-hairline flex flex-col gap-2 border-b pb-3">
            <div className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-text-3 flex w-[88px] shrink-0 items-center gap-1.5 text-[11px] whitespace-nowrap">
                  <MagnifyingGlass size={13} className="shrink-0" />
                  在线补全信息
                </span>
                {sources.map((source) => (
                  <GlassButton
                    key={source.key}
                    type="button"
                    size="sm"
                    variant="subtle"
                    disabled={search.isPending}
                    onClick={() =>
                      search.mutate(
                        {
                          id: book.id,
                          source: source.key,
                          // 表单里当前的书名与作者（例如 AI 识别后的干净书名）；
                          // 书名空着就让后端用库里那份。
                          title: lookupTitle || null,
                          authors: splitAuthors(authors),
                        },
                        { onSuccess: setCandidates },
                      )
                    }
                  >
                    {search.isPending && search.variables?.source === source.key
                      ? "查找中…"
                      : source.label}
                  </GlassButton>
                ))}
              </div>
              {/* Trade-offs as visible text, not a tooltip: nobody hovered a glass
                  pill to learn which source to pick. One compact line per group. */}
              <p className="text-text-3 text-[11px] leading-relaxed">
                {sources.map((source) => `${source.label}：${source.detail}`).join(" · ")}
              </p>
              {lookupUsesForm && lookupTitle !== "" && (
                <p className="text-text-3 text-[11px] leading-relaxed">
                  <span className="text-text-2">在线补全将用表单里的书名</span>：「{lookupTitle}」
                </p>
              )}
            </div>

            <div className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-text-3 flex w-[88px] shrink-0 items-center gap-1.5 text-[11px] whitespace-nowrap">
                  <Sparkle size={13} className="shrink-0" />
                  AI 辅助
                </span>
                {/* AI 只拆书名/副标题/作者，不填出版社、简介这类目录事实——
                  那些由上面两个目录来源给。结果只进表单，保存才落盘。 */}
                <GlassButton
                  type="button"
                  size="sm"
                  variant="subtle"
                  live={cleanupOne.isPending}
                  disabled={search.isPending || cleanupOne.isPending || imprint.isPending}
                  title="从书名里拆出干净书名、副标题与作者（只填表单，保存前可改）"
                  onClick={() =>
                    cleanupOne.mutate(book.id, {
                      onSuccess: (suggestion) => {
                        if (suggestion.cleanTitle) setTitle(suggestion.cleanTitle);
                        if (suggestion.subtitle) setSubtitle(suggestion.subtitle);
                        if (suggestion.authors.length > 0) {
                          setAuthors(suggestion.authors.join(", "));
                        }
                        // 书名变了，旧候选是按旧字查的，别再摆着。
                        setCandidates(null);
                      },
                    })
                  }
                >
                  <Sparkle size={12} weight="bold" />
                  {cleanupOne.isPending ? "识别中…" : "AI 识别"}
                </GlassButton>
                {/* 目录都查不到时的最后一条路：读这本书自己的版权页。AI 只做
                  抽取——原文没有的字段留空，并附一段原文摘录供核对；结果只
                  填表单，保存才落盘。 */}
                <GlassButton
                  type="button"
                  size="sm"
                  variant="subtle"
                  live={imprint.isPending}
                  disabled={search.isPending || cleanupOne.isPending || imprint.isPending}
                  title="读取书的前几页（版权页），提取出版社、出版年、ISBN 与简介（只填表单，保存前可改）"
                  onClick={() =>
                    imprint.mutate(book.id, {
                      onSuccess: (found) => {
                        if (found.publisher) setPublisher(found.publisher);
                        if (found.publishedYear != null) setYear(String(found.publishedYear));
                        if (found.isbn) setIsbn(found.isbn);
                        if (found.description) setDescription(found.description);
                        setCandidates(null);
                      },
                    })
                  }
                >
                  <BookOpen size={12} weight="bold" />
                  {imprint.isPending ? "提取中…" : "提取版权页"}
                </GlassButton>
              </div>
              <p className="text-text-3 text-[11px] leading-relaxed">
                <span className="text-text-2">AI 识别</span>
                ：拆书名、副标题与作者 · <span className="text-text-2">提取版权页</span>
                ：读前几页，抽取出版社、出版年、ISBN 与简介
              </p>
            </div>
          </div>
        )}

        {search.isError && (
          <p className="text-danger text-xs leading-relaxed">{search.error.message}</p>
        )}

        {cleanupOne.isError && (
          <p className="text-danger text-xs leading-relaxed">{cleanupOne.error.message}</p>
        )}

        {cleanupOne.isSuccess && (
          <p className="text-text-3 text-[11px] leading-relaxed">
            已识别并填入书名、副标题与作者，请检查后点保存；没识别出的字段保持原样。
          </p>
        )}

        {imprint.isError && (
          <p className="text-danger text-xs leading-relaxed">{imprint.error.message}</p>
        )}

        {imprint.isSuccess && (
          <div className="flex flex-col gap-1">
            <p className="text-text-3 text-[11px] leading-relaxed">
              {hasImprint
                ? "已从版权页提取并填入出版社、出版年、ISBN 与简介，请核对后点保存；没提取到的字段保持原样。"
                : "书的前几页里没有找到出版社、出版年、ISBN 或简介。"}
            </p>
            {hasImprint && imprintFound?.evidence && (
              <p className="text-text-3 border-hairline border-l-2 pl-2 text-[11px] leading-relaxed">
                原文依据：{imprintFound.evidence}
              </p>
            )}
          </div>
        )}

        {candidates !== null && candidates.length === 0 && (
          <p className="text-text-3 text-xs leading-relaxed">
            {sourceLabel(search.variables?.source, customNames)}{" "}
            没有找到相近的书。可以换个书名再试、换个来源再查，或者点「提取版权页」读这本书自己的版权信息，也可以自己填。
          </p>
        )}

        {candidates !== null && candidates.length > 0 && (
          <div className="flex shrink-0 flex-col gap-1.5">
            {/* The count lives above the list, not inline with the buttons:
                showing it there pushed 上传封面 onto a second row whenever a
                lookup answered, and the button row jumped every time. */}
            <p className="text-text-3 text-[11px] leading-relaxed">
              {sourceLabel(search.variables?.source, customNames)} {candidates.length} 条
              {/* The catalogue lists every name attached to any edition,
                  translators included. Saying so is cheaper and more honest
                  than guessing which names are authors. */}
              · 作者表可能含译者，按需删减
            </p>
            <ul
              // `shrink-0` is load-bearing. The sheet's body is a column flexbox
              // with a height cap, and flex items shrink before the container
              // scrolls — thirteen results collapsed the list to a few pixels of
              // rounded border, which reads as a rendering bug rather than as a
              // list. The list scrolls itself; the sheet scrolls around it.
              className="glass-row-highlight max-h-48 shrink-0 overflow-y-auto rounded-md p-1"
            >
              {candidates.map((candidate) => (
                // No index in the key: the list is replaced wholesale on every
                // 查找, and a title+year+isbn is enough to tell two candidates
                // apart (Open Library does return the same book twice, and that
                // is a duplicate worth showing rather than silently dropping).
                <li
                  key={`${candidate.title}|${candidate.publishedYear ?? ""}|${candidate.isbn ?? ""}`}
                  className="hover:bg-surface-2 flex items-center gap-1 rounded"
                >
                  {/* Two targets, because there are two questions: 「用这条记录」
                    and 「只要这张图」. Picking a candidate writes nine fields,
                    and a reader who only wants the picture should not have to
                    undo them one by one afterwards. */}
                  <button
                    type="button"
                    onClick={() => {
                      setTitle(candidate.title);
                      setAuthors(candidate.authors.join(", "));
                      // Only overwrite what the provider actually has: a missing
                      // publisher is not evidence that the book has none.
                      if (candidate.publisher) setPublisher(candidate.publisher);
                      if (candidate.language) setLanguage(candidate.language);
                      // The catalogue knows more than the four fields this
                      // button used to write — a subtitle, a blurb, an ISBN and
                      // a year were sitting in the same response, unused.
                      if (candidate.subtitle) setSubtitle(candidate.subtitle);
                      if (candidate.description) setDescription(candidate.description);
                      if (candidate.isbn) setIsbn(candidate.isbn);
                      if (candidate.publishedYear) setYear(String(candidate.publishedYear));
                      // The catalogue's own rating and the Douban page it was
                      // linked from — shown read-only, saved with the form.
                      if (candidate.rating != null) {
                        setRating({
                          value: candidate.rating,
                          count: candidate.ratingCount ?? null,
                          source: candidate.source ?? null,
                        });
                      }
                      if (candidate.doubanUrl) setDouban(candidate.doubanUrl);
                      // 🔴 A book with no picture takes the catalogue's one as a
                      // *fill* — there is nothing to lose, so it needs no second
                      // click. A book that already has one is a *replacement*,
                      // and the picture on its shelf is what the reader has been
                      // looking at: that takes a deliberate 「换成这张」 below,
                      // never a side effect of picking a better title.
                      const offered = candidate.coverUrl ?? null;
                      setOfferedCover(offered);
                      setPendingCover(book.coverUrl ? null : offered);
                      setLocalCover(null);
                      setCandidates(null);
                    }}
                    className="press focus-visible:focus-ring flex min-w-0 flex-1 items-center gap-2 rounded px-2 py-1.5 text-left"
                  >
                    {/* The picture is what tells two editions apart. Nothing is
                      downloaded for it — see `CoverThumb`. */}
                    <CoverThumb url={candidate.coverUrl} className="h-11 w-8" />
                    <span className="min-w-0 flex-1">
                      <span className="text-text-1 block truncate text-[13px]">
                        {candidate.title}
                      </span>
                      <span className="text-text-2 block truncate text-[11px]">
                        {[candidate.authors[0], candidate.publishedYear, candidate.publisher]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </span>
                    <span className="text-text-3 shrink-0 text-[11px] tabular-nums">
                      {/* `f64` crosses the IPC boundary as `number | null`, so a
                        score that somehow arrived empty reads as 0 rather than
                        crashing the sheet. */}
                      {Math.round((candidate.matchScore ?? 0) * 100)}%
                    </span>
                  </button>
                  {candidate.coverUrl && (
                    <button
                      type="button"
                      aria-label="只换封面"
                      title="只换封面，不改其它字段"
                      onClick={() => {
                        // Asked for by name, so it is already accepted — no
                        // second 「换成这张」 below.
                        setOfferedCover(candidate.coverUrl ?? null);
                        setPendingCover(candidate.coverUrl ?? null);
                        setLocalCover(null);
                        setCandidates(null);
                      }}
                      className="press focus-visible:focus-ring text-text-3 hover:text-accent mr-1 shrink-0 rounded p-1"
                    >
                      <ImageSquare size={14} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        <Field label="书名">
          <GlassInput
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={LIMITS.title}
            aria-label="书名"
            autoComplete="off"
          />
        </Field>

        <Field label="作者" hint="多人用逗号分隔">
          <GlassInput
            value={authors}
            onChange={(event) => setAuthors(event.target.value)}
            placeholder="刘慈欣"
            aria-label="作者"
            autoComplete="off"
          />
        </Field>

        <Field label="副标题">
          <GlassInput
            value={subtitle}
            onChange={(event) => setSubtitle(event.target.value)}
            maxLength={LIMITS.subtitle}
            aria-label="副标题"
            autoComplete="off"
          />
        </Field>

        {/* 出版信息共用一套三列网格：出版社占 2 列 + 语言 1 列，出版年 1 列 +
            ISBN 2 列——两行竖线对齐，不再一行宽一行窄地错开。 */}
        <div className="grid grid-cols-3 gap-3">
          <Field label="出版社" className="col-span-2">
            <GlassInput
              value={publisher}
              onChange={(event) => setPublisher(event.target.value)}
              maxLength={LIMITS.publisher}
              aria-label="出版社"
              autoComplete="off"
            />
          </Field>
          <Field label="语言">
            <div className="flex flex-col gap-1">
              <GlassSelect
                value={languageCustom ? CUSTOM_LANGUAGE : language}
                onChange={(event) => {
                  const next = event.target.value;
                  if (next === CUSTOM_LANGUAGE) {
                    setLanguageCustom(true);
                    return;
                  }
                  setLanguageCustom(false);
                  setLanguage(next);
                }}
                aria-label="语言"
              >
                <option value="">未设置</option>
                {language !== "" && !LANGUAGES.some((item) => item.value === language) && (
                  <option value={language}>{language}（当前值）</option>
                )}
                {LANGUAGES.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
                <option value={CUSTOM_LANGUAGE}>自定义…</option>
              </GlassSelect>
              {languageCustom && (
                <GlassInput
                  value={language}
                  onChange={(event) => setLanguage(event.target.value)}
                  placeholder="如 zh-Hant"
                  maxLength={LIMITS.language}
                  aria-label="自定义语言"
                  autoComplete="off"
                />
              )}
            </div>
          </Field>
          <Field label="出版年">
            <GlassInput
              value={year}
              onChange={(event) => setYear(event.target.value)}
              placeholder="如 2008"
              inputMode="numeric"
              maxLength={4}
              aria-label="出版年"
              autoComplete="off"
            />
          </Field>
          <Field label="ISBN" className="col-span-2">
            <GlassInput
              value={isbn}
              onChange={(event) => setIsbn(event.target.value)}
              placeholder="13 位或 10 位"
              maxLength={LIMITS.isbn}
              aria-label="ISBN"
              autoComplete="off"
            />
          </Field>
        </div>

        <Field label="简介">
          <textarea
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            maxLength={LIMITS.description}
            rows={3}
            aria-label="简介"
            className="glass text-text-1 placeholder:text-text-3 focus-visible:border-accent focus-visible:bg-surface-2 min-h-[72px] w-full resize-y rounded-md border px-3 py-2 text-sm transition-colors focus-visible:outline-none"
          />
        </Field>

        {/* Read-only facts, and last. The rating carries the name of the
            catalogue it came from — the two have different numbers from
            different people, and a bare number would be read as the other
            one's. The link is how a reader gets to the page. */}
        <div className="text-text-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
          <span>添加于 {ADDED.format(new Date(book.addedAt * 1000))}</span>
          {/* `typeof` rather than `!== null`: a row written before the column
              existed has no `rating` at all, and `undefined !== null` is true —
              which crashed the whole sheet on `.toFixed` of undefined. */}
          {typeof rating.value === "number" && (
            <span className="text-text-2">
              {sourceLabel(rating.source, customNames)} {rating.value.toFixed(1)}
              {rating.count !== null && `（${rating.count} 人）`}
            </span>
          )}

          {douban && (
            <button
              type="button"
              onClick={() =>
                void openUrl(douban).catch((err: unknown) => {
                  // Never silently: `opener` refuses any URL outside its
                  // capability scope, and a swallowed rejection is exactly how
                  // "the link does nothing" became a bug report.
                  showToast(
                    "error",
                    `打不开这个链接：${err instanceof Error ? err.message : String(err)}`,
                  );
                })
              }
              className="text-accent focus-visible:focus-ring inline-flex items-center gap-1 rounded hover:underline"
            >
              豆瓣 <ArrowSquareOut size={10} weight="bold" />
            </button>
          )}
        </div>

        {/* Footprint and size: read-only facts about the file on disk, kept out
            of the editable form above. Collapsed to one line so they do not
            compete with the fields; the full grid (including 划线/笔记, which
            are reading counts rather than book facts) opens on click. Only
            rendered once the count query has answered. */}
        {infoData && (
          <div className="border-hairline mt-3 border-t pt-3">
            <button
              type="button"
              aria-expanded={factsOpen}
              onClick={() => setFactsOpen((open) => !open)}
              className="press focus-visible:focus-ring text-text-3 hover:text-text-1 flex w-full items-center justify-between gap-2 rounded text-left text-[11px] leading-relaxed"
            >
              <span className="tabular-nums">{factsSummary}</span>
              <span className="inline-flex shrink-0 items-center gap-0.5">
                文件信息
                <CaretDown
                  size={10}
                  weight="bold"
                  className={factsOpen ? "rotate-180 transition-transform" : "transition-transform"}
                />
              </span>
            </button>
            {factsOpen && (
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 pt-3 sm:grid-cols-3">
                <Fact label="文件大小" value={formatFileSize(infoData.fileSize) || "—"} />
                <Fact
                  label="页数"
                  value={
                    book.format === "pdf" || book.format === "cbz"
                      ? `${infoData.chapterCount} 页`
                      : `约 ${Math.max(1, Math.round(infoData.totalChars / CHARS_PER_PAGE_ESTIMATE))} 页`
                  }
                />
                <Fact
                  label="字数"
                  value={
                    infoData.totalChars > 0
                      ? `${infoData.totalChars.toLocaleString("zh-CN")} 字`
                      : "—"
                  }
                />
                <Fact label="章节" value={`${infoData.chapterCount} 章`} />
                <Fact label="划线" value={`${infoData.annotationCount} 处`} />
                <Fact label="笔记" value={`${infoData.noteCount} 条`} />
              </dl>
            )}
          </div>
        )}

        {/* The one rule the backend enforces, stated before the click rather
            than as a toast after it. */}
        {!valid && <p className="text-danger text-xs">书名不能为空。</p>}
      </div>

      <div className="mt-4 flex justify-end gap-2">
        <GlassButton type="button" variant="subtle" onClick={onCancel} disabled={busy}>
          取消
        </GlassButton>
        <GlassButton type="submit" variant="primary" disabled={busy || !changed || !valid}>
          保存
        </GlassButton>
      </div>
    </form>
  );
}

interface FieldProps {
  label: string;
  hint?: string;
  className?: string;
  children: ReactNode;
}

function Field({ label, hint, className, children }: FieldProps) {
  return (
    <label className={className}>
      <span className="text-text-2 mb-1 flex items-baseline gap-1.5 text-xs font-medium">
        {label}
        {hint && <span className="text-text-3 font-normal">{hint}</span>}
      </span>
      {children}
    </label>
  );
}
