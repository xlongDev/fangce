import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { motion } from "motion/react";
import {
  ArrowClockwise,
  CaretDown,
  CaretUp,
  FolderOpen,
  SpeakerHigh,
  Trash,
} from "@phosphor-icons/react";

import { GlassButton, GlassIconButton } from "@/components/glass/button";
import { GlassDialog } from "@/components/glass/overlay";
import { formatBytes } from "@/features/library/format";
import { VoicePicker } from "@/features/reader/VoicePicker";
import { rememberBookExportVoice, useBookExportVoices } from "@/features/reader/useBookExportVoice";
import { reloadEdgeVoices } from "@/features/reader/edge";
import { useSpeechVoices } from "@/features/reader/tts";
import {
  defaultVoice,
  edgeUri,
  edgeVoiceId,
  voiceZhName,
  type Voice,
} from "@/features/reader/voice";
import { ipc } from "@/lib/ipc";
import { useMotion } from "@/lib/motion";
import { useAudiobookRun, type AudiobookBatchPhase } from "@/stores/audiobookRun";
import { showToast } from "@/stores/toasts";

/** Titles are frozen when the shelf sheet opens: ticking another book behind
 *  the dialog is not asking to add it to a queue already being described. */
export interface AudiobookBatchTarget {
  id: string;
  title: string;
}

interface AudiobookBatchDialogProps {
  open: boolean;
  /** Empty when the shell pill reopens the detail sheet; the queue itself is
   *  in the store and outlives this component. */
  books: readonly AudiobookBatchTarget[];
  onClose: () => void;
}

const PHASE_LABEL: Record<AudiobookBatchPhase, string> = {
  pending: "等待中",
  running: "导出中",
  paused: "已暂停",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已停止",
};

/**
 * One surface for the two moments of a batch: pick a directory and one voice
 * before starting, then reopen from the shell pill to see each book's result.
 * The queue itself lives in `stores/audiobookRun`; closing this sheet never
 * stops synthesis.
 */
export function AudiobookBatchDialog({ open, books, onClose }: AudiobookBatchDialogProps) {
  const m = useMotion();
  const queryClient = useQueryClient();
  const batch = useAudiobookRun((s) => s.batch);
  const recovered = useAudiobookRun((s) => s.recovered);
  const run = useAudiobookRun((s) => s.run);
  const { voices, edgeError } = useSpeechVoices();
  const bookIds = useMemo(() => books.map((book) => book.id), [books]);
  const savedVoices = useBookExportVoices(bookIds);
  const [pickedUri, setPickedUri] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  // Each book's own last voice is the starting point; a single voice for the
  // whole batch is an explicit override, not the default that wipes them out.
  const [followSaved, setFollowSaved] = useState(true);

  const exportVoices = voices.filter((voice) => voice.engine === "edge");
  // Appending keeps the live queue's voice as the unified picker's starting
  // point; `null` = follow the queue until the reader picks one.
  const appendUri = run?.voice ?? null;
  const active: Voice | null = defaultVoice(
    exportVoices,
    pickedUri ?? (appendUri === null ? null : edgeUri(appendUri)),
  );
  const liveRun = run !== null && (run.status === "running" || run.status === "stopping");
  const runStopping = run?.status === "stopping" || batch?.status === "stopping";
  const queuedIds = new Set(
    batch?.items
      .filter((item) => item.phase === "running" || item.phase === "pending")
      .map((item) => item.bookId) ?? [],
  );
  const fresh = books.filter((book) => !queuedIds.has(book.id));
  const label = active ? (voiceZhName(active.name) ?? active.name) : "选择在线音色";
  const detail = books.length === 0 && batch !== null;
  const liveBatch = batch?.status === "running";
  const counts = batch
    ? {
        succeeded: batch.items.filter((item) => item.phase === "succeeded").length,
        failed: batch.items.filter((item) => item.phase === "failed").length,
        cancelled: batch.items.filter((item) => item.phase === "cancelled").length,
        paused: batch.items.filter((item) => item.phase === "paused").length,
      }
    : null;
  const totalBytes = batch?.items.reduce((sum, item) => sum + (item.bytes ?? 0), 0) ?? 0;

  /** Resolve one book's voice: its own memory wins unless a unified pick was
   *  made. A voice that left the service catalogue falls back to the ordinary
   *  default instead of blocking the queue. */
  const voiceFor = (bookId: string, fallback: string | null): string | null => {
    if (!followSaved) return active ? edgeVoiceId(active.uri) : fallback;
    const preferred = savedVoices.get(bookId) ?? fallback;
    const resolved = defaultVoice(exportVoices, preferred === null ? null : edgeUri(preferred));
    return resolved ? edgeVoiceId(resolved.uri) : null;
  };
  const ready =
    fresh.length > 0 &&
    (followSaved || active !== null) &&
    fresh.every((book) => voiceFor(book.id, run?.voice ?? null) !== null);

  if (!open || (!detail && books.length === 0)) return null;

  const start = async () => {
    if (fresh.length === 0 || runStopping) return;
    if (liveRun && run) {
      const requests = fresh.map((book) => {
        // Only the directory comes from the queue; the voice is the book's
        // own memory unless this batch explicitly overrode it.
        const voice = voiceFor(book.id, run.voice) ?? run.voice;
        rememberBookExportVoice(queryClient, book.id, voice);
        return { bookId: book.id, title: book.title, voice, path: run.path };
      });
      useAudiobookRun.getState().enqueueMore(requests);
      onClose();
      return;
    }
    if (!ready) return;
    const path = await openDialog({
      directory: true,
      multiple: false,
      title: "选择有声书保存位置",
    });
    if (typeof path !== "string") return;
    const requests = fresh.flatMap((book) => {
      const voice = voiceFor(book.id, null);
      if (voice === null) return [];
      rememberBookExportVoice(queryClient, book.id, voice);
      return [{ bookId: book.id, title: book.title, voice, path }];
    });
    if (requests.length === 0) return;
    useAudiobookRun.getState().enqueueBatch(requests);
    onClose();
  };

  return (
    <GlassDialog
      open
      material="glass-legible"
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={
        <span className="flex items-center gap-2">
          <SpeakerHigh size={16} weight="duotone" />
          {detail ? "有声书批量导出" : `导出 ${fresh.length} 本有声书`}
        </span>
      }
      description={
        detail
          ? "每本书一个子目录，按章节存 MP3 和 manifest.json。暂停会保留未开始的书，停止则把它们移出队列；两者都能从停掉那本继续，已写章节自动跳过。"
          : liveRun
            ? `新书默认沿用各书上次音色（没导出过的用当前队列音色），也可统一指定；目录仍用当前队列。已在队列里的书不会重复添加。`
            : `按书架顺序逐本导出，等上一本结束后才开始下一本。每本书默认沿用上次音色，没导出过的用默认音色；也可统一指定。`
      }
      widthClass="w-[min(92vw,460px)]"
      animateSize
      contentClassName="max-h-[min(86vh,640px)] overflow-y-auto"
    >
      {detail && batch ? (
        <div className="space-y-3">
          <p aria-live="polite" className="text-text-2 text-sm">
            共 {batch.items.length} 本 · 成功 {counts?.succeeded ?? 0} · 失败 {counts?.failed ?? 0}{" "}
            · 暂停 {counts?.paused ?? 0} · 已停止 {counts?.cancelled ?? 0}
            {totalBytes > 0 ? ` · 合计 ${formatBytes(totalBytes)}` : ""}
          </p>
          {recovered && (
            <p aria-live="polite" className="text-text-3 text-xs">
              上次退出前未完成，已恢复为暂停；点「继续队列」会从第一本未完成的书接着导出，已写章节自动跳过。文件仍写入原目录。
            </p>
          )}
          {liveRun && run && (
            <p className="text-text-3 flex items-baseline gap-1.5 text-xs">
              <span className="shrink-0">正在导出</span>
              <span className="text-text-1 min-w-0 truncate" title={run.title}>
                《{run.title}》
              </span>
              <span className="shrink-0 tabular-nums">
                {run.total > 0 ? `${run.done} / ${run.total} 章` : "准备中"}
              </span>
            </p>
          )}
          <ul className="border-hairline overflow-hidden rounded-xl border">
            {batch.items.map((item, index) => {
              // The book at `next - 1` is in flight; the pending tail starts at
              // `next`. Only that tail can be reordered, and nothing in the
              // running slot may be removed.
              const editable = batch.status === "running";
              const pending = item.phase === "pending";
              const moveUp = editable && pending && index > batch.next;
              const moveDown = editable && pending && index < batch.items.length - 1;
              const removable = editable && item.phase !== "running";
              // A failure is not the end of the queue: offer a retry in place,
              // even while another book is exporting. It only requeues.
              const retryable = item.phase === "failed" && batch.status !== "stopping";
              // The live run owns the chapter counter; the queue item only
              // carries its terminal count. Show both in the same shrink-0 slot
              // so a long title can never push the progress off the row.
              const liveProgress =
                item.phase === "running" && run
                  ? run.total > 0
                    ? ` · ${run.done}/${run.total} 章`
                    : " · 准备中"
                  : "";
              return (
                <motion.li
                  key={`${item.bookId}-${item.title}`}
                  layout
                  transition={{ layout: m.layout }}
                  className="border-hairline border-b px-3 py-2 last:border-b-0"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 flex-1 items-center gap-1 text-sm">
                      <span className="text-text-1 min-w-0 truncate">{item.title}</span>
                      <button
                        type="button"
                        aria-label={`打开《${item.title}》的导出文件夹`}
                        title={item.phase === "pending" ? "这本书还没开始导出" : "打开导出文件夹"}
                        disabled={item.phase === "pending"}
                        onClick={() =>
                          void ipc.ttsExportReveal(item.path, item.title).catch((err: unknown) => {
                            showToast("error", `打不开导出目录：${String(err)}`);
                          })
                        }
                        className="focus-visible:focus-ring text-text-3 hover:text-text-1 hover:bg-surface-2 flex size-5 shrink-0 items-center justify-center rounded-full transition-colors disabled:opacity-30 disabled:hover:bg-transparent"
                      >
                        <FolderOpen size={12} aria-hidden />
                      </button>
                    </span>
                    <span
                      className={
                        item.phase === "failed"
                          ? "text-danger shrink-0 text-xs"
                          : "text-text-3 shrink-0 text-xs"
                      }
                    >
                      {PHASE_LABEL[item.phase]}
                      {liveProgress}
                      {item.phase === "succeeded" && item.chapters !== undefined
                        ? ` · ${item.chapters} 章`
                        : ""}
                      {item.bytes ? ` · ${formatBytes(item.bytes)}` : ""}
                    </span>
                    {(moveUp || moveDown || removable || retryable) && (
                      <span className="flex shrink-0 items-center gap-0.5">
                        {retryable && (
                          <button
                            type="button"
                            aria-label={`重试《${item.title}》`}
                            title="重试这本书（沿用原音色和目录）"
                            onClick={() => useAudiobookRun.getState().retryFailed(index)}
                            className="focus-visible:focus-ring text-danger hover:bg-surface-2 flex h-6 w-6 items-center justify-center rounded-full transition-colors"
                          >
                            <ArrowClockwise size={12} aria-hidden />
                          </button>
                        )}
                        {pending && (
                          <>
                            <button
                              type="button"
                              aria-label={`上移《${item.title}》`}
                              title="上移"
                              disabled={!moveUp}
                              onClick={() => useAudiobookRun.getState().moveInBatch(index, -1)}
                              className="focus-visible:focus-ring text-text-3 hover:text-text-1 hover:bg-surface-2 flex h-6 w-6 items-center justify-center rounded-full transition-colors disabled:opacity-30 disabled:hover:bg-transparent"
                            >
                              <CaretUp size={12} aria-hidden />
                            </button>
                            <button
                              type="button"
                              aria-label={`下移《${item.title}》`}
                              title="下移"
                              disabled={!moveDown}
                              onClick={() => useAudiobookRun.getState().moveInBatch(index, 1)}
                              className="focus-visible:focus-ring text-text-3 hover:text-text-1 hover:bg-surface-2 flex h-6 w-6 items-center justify-center rounded-full transition-colors disabled:opacity-30 disabled:hover:bg-transparent"
                            >
                              <CaretDown size={12} aria-hidden />
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          aria-label={`从队列移除《${item.title}》`}
                          title="移出队列"
                          disabled={!removable}
                          onClick={() => useAudiobookRun.getState().removeFromBatch(index)}
                          className="focus-visible:focus-ring text-text-3 hover:text-danger hover:bg-surface-2 flex h-6 w-6 items-center justify-center rounded-full transition-colors disabled:opacity-30 disabled:hover:bg-transparent"
                        >
                          <Trash size={12} aria-hidden />
                        </button>
                      </span>
                    )}
                  </div>
                  {item.reason && (
                    <p className="text-danger mt-1 text-xs break-all">{item.reason}</p>
                  )}
                </motion.li>
              );
            })}
          </ul>
          <div className="flex justify-end gap-2">
            {batch.status === "running" && (
              <>
                <GlassButton
                  variant="subtle"
                  onClick={() => useAudiobookRun.getState().pauseBatch()}
                >
                  暂停整批
                </GlassButton>
                <GlassButton
                  variant="subtle"
                  onClick={() => useAudiobookRun.getState().cancelBatch()}
                >
                  停止整批
                </GlassButton>
              </>
            )}
            {(batch.status === "paused" ||
              (batch.status === "done" &&
                counts !== null &&
                (counts.cancelled > 0 || counts.paused > 0))) && (
              <GlassButton
                variant="primary"
                onClick={() => useAudiobookRun.getState().resumeBatch()}
              >
                继续队列
              </GlassButton>
            )}
            {batch.status !== "stopping" && counts !== null && counts.failed > 0 && (
              <GlassButton
                variant="subtle"
                onClick={() => useAudiobookRun.getState().retryFailed()}
              >
                重试失败项
              </GlassButton>
            )}
            <GlassButton
              variant={batch.status === "paused" ? "subtle" : "primary"}
              title={liveBatch ? "任务继续运行，进度显示在右下角" : undefined}
              onClick={() => {
                // Same handoff as the single-book dialog: an explicit 后台运行
                // hands the live queue to the shell pill. Plain 关闭 is only
                // offered once nothing is synthesising.
                if (liveBatch) useAudiobookRun.getState().setBackground(true);
                onClose();
              }}
            >
              {liveBatch ? "后台运行" : "关闭"}
            </GlassButton>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="border-hairline space-y-2 rounded-xl border px-3 py-2.5">
            <button
              type="button"
              aria-pressed={followSaved}
              onClick={() => {
                setFollowSaved((value) => !value);
                setPickerOpen(false);
              }}
              className="focus-visible:focus-ring text-text-2 flex w-full items-center justify-between gap-2 text-left text-xs"
            >
              <span>{followSaved ? "沿用各书上次音色" : "统一指定音色"}</span>
              <span className="text-text-3 shrink-0">
                {followSaved ? "改为统一指定音色 →" : "改为逐本沿用 →"}
              </span>
            </button>
            <button
              type="button"
              aria-expanded={pickerOpen}
              disabled={followSaved}
              onClick={() => setPickerOpen((value) => !value)}
              className="focus-visible:focus-ring flex w-full items-center justify-between gap-2 text-left disabled:opacity-60"
            >
              <span className="min-w-0">
                <span className="text-text-3 block text-xs">朗读音色（统一指定时生效）</span>
                <span className="text-text-1 mt-0.5 block truncate text-sm">
                  {followSaved ? "每本书各自的音色" : label}
                </span>
              </span>
              <CaretDown
                size={14}
                aria-hidden
                className={`text-text-3 shrink-0 transition-transform ${pickerOpen ? "rotate-180" : ""}`}
              />
            </button>
            {!followSaved && pickerOpen && (
              <VoicePicker
                voices={exportVoices}
                activeUri={active?.uri ?? null}
                bookLanguage={null}
                edgeError={edgeError}
                onReloadVoices={reloadEdgeVoices}
                onVoice={(uri) => {
                  setPickedUri(uri);
                  setPickerOpen(false);
                }}
                className="mt-2 max-h-56"
              />
            )}
            {followSaved && (
              <p className="text-text-3 text-xs">
                没导出过的书用当前队列或默认音色，本次选择会记到每本书。
              </p>
            )}
          </div>

          <ul className="text-text-3 max-h-28 space-y-1 overflow-y-auto text-xs">
            {books.map((book) => (
              <li key={book.id} className="flex justify-between gap-2 truncate">
                <span className="truncate">《{book.title}》</span>
                {queuedIds.has(book.id) ? (
                  <span className="shrink-0">已在队列</span>
                ) : followSaved && savedVoices.has(book.id) ? (
                  <span className="text-accent shrink-0">沿用上次音色</span>
                ) : null}
              </li>
            ))}
          </ul>
          {liveRun && (
            <p className="text-text-3 text-xs">
              {runStopping
                ? "队列正在停止，等它结束再添加。"
                : "正在导出中：新书会追加到当前队列末尾。"}
            </p>
          )}

          <div className="flex justify-end gap-2">
            <GlassButton variant="subtle" onClick={onClose}>
              取消
            </GlassButton>
            <GlassButton
              variant="primary"
              disabled={fresh.length === 0 || runStopping || !ready}
              onClick={() => void start()}
            >
              {liveRun ? "加入当前队列" : fresh.length === 0 ? "已在队列中" : "选择保存位置"}
            </GlassButton>
          </div>
        </div>
      )}
    </GlassDialog>
  );
}

/**
 * The shelf only needs one icon; everything else about a batch is lazy. The
 * titles are copied on click so later selection changes cannot join a queue
 * whose directory and voice have not been chosen yet.
 *
 * The icon lives inside the selection bar, so it is only mounted while the
 * shelf is in manage mode. The detail sheet is mounted separately at the
 * shelf root (see `AudiobookBatchSheet`) — otherwise the shell pill's
 * 「查看详情」 would navigate here with manage mode off and find nothing to open.
 */
export function AudiobookBatchLauncher({
  books,
  disabled = false,
}: {
  books: readonly AudiobookBatchTarget[];
  disabled?: boolean;
}) {
  const [targets, setTargets] = useState<AudiobookBatchTarget[] | null>(null);
  // Only a stopping queue refuses new books; a running one is exactly when
  // appending matters. Boolean selector keeps shelf re-renders out of progress.
  const queueStopping = useAudiobookRun(
    (s) => s.batch?.status === "stopping" || (s.run?.status === "stopping" && s.batch === null),
  );

  return (
    <>
      <GlassIconButton
        size="sm"
        variant="subtle"
        label="有声书"
        title="批量导出有声书"
        disabled={disabled || queueStopping}
        onClick={() => setTargets(books.map((book) => ({ id: book.id, title: book.title })))}
      >
        <SpeakerHigh size={13} />
      </GlassIconButton>
      <AudiobookBatchDialog
        open={targets !== null}
        books={targets ?? []}
        onClose={() => setTargets(null)}
      />
    </>
  );
}

/**
 * The batch detail sheet is reopened from the shell pill, which navigates to
 * the shelf first. It must therefore be mounted at the shelf root — not inside
 * the selection bar, which is absent until manage mode is entered.
 */
export function AudiobookBatchSheet() {
  const open = useAudiobookRun((s) => s.batchSheetOpen);
  return (
    <AudiobookBatchDialog
      open={open}
      books={[]}
      onClose={() => useAudiobookRun.getState().closeBatchSheet()}
    />
  );
}
