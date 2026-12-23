import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { CaretDown, SpeakerHigh } from "@phosphor-icons/react";

import { GlassButton } from "@/components/glass/button";
import { GlassDialog } from "@/components/glass/overlay";
import { SpectrumBar } from "@/components/common/SpectrumBar";
import { formatBytes } from "@/features/library/format";
import { ipc } from "@/lib/ipc";
import { useAudiobookRun } from "@/stores/audiobookRun";
import { showToast } from "@/stores/toasts";

import { VoicePicker } from "./VoicePicker";
import { rememberBookExportVoice, useBookExportVoice } from "./useBookExportVoice";
import { defaultVoice, edgeUri, edgeVoiceId, voiceZhName, type Voice } from "./voice";

interface ExportAudiobookDialogProps {
  bookId: string;
  title: string;
  /** The reader's current voice, as the id Rust synthesises: an Edge short
   *  name, or `custom`. A system voice is `null` and degrades to the default
   *  export voice rather than blocking the dialog. */
  voiceId: string | null;
  /** Shown while the catalogue is still loading. */
  voiceLabel: string | null;
  /** The player's whole catalogue; export keeps only the voices Rust can
   *  synthesise (Edge and the reader's own service). */
  voices: readonly Voice[];
  bookLanguage: string | null;
  edgeError?: string | null;
  onReloadVoices?: () => void;
  onCancel: () => void;
}

/**
 * Picks a destination and starts a whole-book export.
 *
 * The run itself lives in `stores/audiobookRun`: once started, this dialog is
 * optional. Closing it (or leaving the reader) never stops synthesis, and the
 * shell's pill keeps progress and 停止 reachable. Both views read the same
 * store, so starting in the foreground and continuing in the background is
 * one continuous run, not a handoff with a callback that can be lost.
 */
export function ExportAudiobookDialog({
  bookId,
  title,
  voiceId,
  voiceLabel,
  voices,
  bookLanguage,
  edgeError = null,
  onReloadVoices,
  onCancel,
}: ExportAudiobookDialogProps) {
  const queryClient = useQueryClient();
  const run = useAudiobookRun((s) => s.run);
  const recovered = useAudiobookRun((s) => s.recovered);
  const lastExport = useAudiobookRun((s) => s.lastExport);
  const savedVoice = useBookExportVoice(bookId);
  // A pending book already in the live queue must not be appended a second time.
  const inQueue = useAudiobookRun(
    (s) =>
      s.batch?.items.some(
        (item) => item.bookId === bookId && (item.phase === "running" || item.phase === "pending"),
      ) ?? false,
  );
  // A stopped/paused book may still own a queue slot. 「继续导出」 must resume
  // that whole queue instead of turning it into a lone single-book run.
  const stoppedInBatch = useAudiobookRun(
    (s) =>
      s.batch?.items.some(
        (item) => item.bookId === bookId && (item.phase === "paused" || item.phase === "cancelled"),
      ) ?? false,
  );
  const mine = run?.bookId === bookId ? run : null;
  const otherRun = mine === null && run !== null ? run : null;
  const adding = otherRun?.status === "running" && !inQueue;
  const blocked = otherRun?.status === "stopping" || (otherRun !== null && inQueue);
  const percent = mine && mine.total > 0 ? (mine.done / mine.total) * 100 : 0;
  const done = mine?.status === "done";
  const paused = done && mine.paused;
  const stopped = done && mine.cancelled;
  // A completed run stays in the store, but after a restart only the manifest
  // on disk survives. The session memory gives this dialog somewhere to send
  // the reader who asks “where did it go?” again, and carries the chapter
  // count the run itself does not keep.
  const completed = lastExport?.bookId === bookId ? lastExport : null;

  // System voices have no Rust synthesis path, so they never appear here; the
  // inherited Edge pick is only a starting point the reader can change.
  const exportVoices = voices.filter((voice) => voice.engine === "edge");
  // `null` means the reader has not picked one yet: follow the run's voice,
  // then this book's remembered voice (which survives a restart), then the
  // live queue's voice, then the reader's own. The first pick overrides all.
  const [pickedUri, setPickedUri] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const inherited = mine?.voice ?? savedVoice ?? otherRun?.voice ?? voiceId;
  const active = defaultVoice(
    exportVoices,
    pickedUri ?? (inherited === null ? null : edgeUri(inherited)),
  );
  const usingSaved =
    savedVoice !== null &&
    pickedUri === null &&
    mine === null &&
    otherRun === null &&
    active !== null &&
    edgeVoiceId(active.uri) === savedVoice;
  const busy = mine?.status === "running" || mine?.status === "stopping";
  const label = active ? (voiceZhName(active.name) ?? active.name) : (voiceLabel ?? "选择在线音色");

  const choose = async () => {
    if (adding && otherRun) {
      const voice = active ? edgeVoiceId(active.uri) : otherRun.voice;
      rememberBookExportVoice(queryClient, bookId, voice);
      useAudiobookRun.getState().enqueueMore([
        {
          bookId,
          title,
          // The reader may pick a different voice for this book; only the
          // destination directory stays with the queue.
          voice,
          path: otherRun.path,
        },
      ]);
      onCancel();
      return;
    }
    if (!active) return;
    const directory = await openDialog({
      directory: true,
      multiple: false,
      title: "选择有声书保存位置",
    });
    if (typeof directory !== "string") return;
    const voice = edgeVoiceId(active.uri);
    rememberBookExportVoice(queryClient, bookId, voice);
    useAudiobookRun.getState().start({ bookId, title, voice, path: directory });
  };

  const resume = () => {
    if (!mine || !done) return;
    if (stoppedInBatch) {
      useAudiobookRun.getState().resumeBatch();
      return;
    }
    // `null` = the reader never touched the picker, so carry the exact voice
    // this book was stopped with into the续导. An explicit pick wins.
    const voice = pickedUri !== null && active ? edgeVoiceId(active.uri) : mine.voice;
    rememberBookExportVoice(queryClient, bookId, voice);
    useAudiobookRun.getState().start({ bookId, title, voice, path: mine.path });
  };

  const reveal = () => {
    const source = mine ?? completed;
    if (!source) return;
    void ipc.ttsExportReveal(source.path, title).catch((err: unknown) => {
      showToast("error", `打不开导出目录：${String(err)}`);
    });
  };

  return (
    <GlassDialog
      open
      // Safe to close at any point now: the run is not owned by this component.
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      title={
        <span className="flex items-center gap-2">
          <SpeakerHigh size={16} weight="duotone" />
          导出有声书
        </span>
      }
      description={
        otherRun
          ? `《${title}》会用你选的音色、当前队列的目录追加到末尾，等正在导出的书结束后自动开始。`
          : `《${title}》按章节导出为 MP3，并附一份 manifest.json。已缓存的音频和已完成的章节会自动跳过；关闭窗口后仍会在后台继续。`
      }
      widthClass="w-[min(92vw,440px)]"
      animateSize
      contentClassName="max-h-[min(86vh,640px)] overflow-y-auto"
    >
      <div className="space-y-3">
        <div className="border-hairline rounded-xl border px-3 py-2.5">
          <button
            type="button"
            disabled={busy}
            aria-expanded={pickerOpen}
            onClick={() => setPickerOpen((open) => !open)}
            className="focus-visible:focus-ring flex w-full items-center justify-between gap-2 text-left disabled:opacity-60"
          >
            <span className="min-w-0">
              <span className="text-text-3 block text-xs">朗读音色</span>
              <span className="text-text-1 mt-0.5 block truncate text-sm">{label}</span>
              {usingSaved && (
                <span className="text-accent mt-0.5 block text-[11px]">沿用上次导出音色</span>
              )}
            </span>
            <CaretDown
              size={14}
              aria-hidden
              className={`text-text-3 shrink-0 transition-transform ${pickerOpen ? "rotate-180" : ""}`}
            />
          </button>
          {pickerOpen && (
            <VoicePicker
              voices={exportVoices}
              activeUri={active?.uri ?? null}
              bookLanguage={bookLanguage}
              edgeError={edgeError}
              onReloadVoices={onReloadVoices}
              onVoice={(uri) => {
                setPickedUri(uri);
                setPickerOpen(false);
              }}
              className="mt-2 max-h-56"
            />
          )}
        </div>

        {done ? (
          <div aria-live="polite" className="border-hairline rounded-xl border px-3 py-2.5">
            <p className="text-text-1 text-sm">
              {paused
                ? "已暂停导出"
                : stopped
                  ? "已停止导出"
                  : completed
                    ? `导出完成 · ${completed.chapters} 章${completed.bytes ? ` · ${formatBytes(completed.bytes)}` : ""}`
                    : "导出完成"}
            </p>
            <p className="text-text-3 mt-1 text-xs break-all">{mine.path}</p>
            {recovered && !stoppedInBatch && (
              <p aria-live="polite" className="text-text-3 mt-1 text-xs">
                上次退出前未完成，已恢复为暂停；点「继续导出」会回到原目录，已写章节自动跳过。
              </p>
            )}
            {completed && completed.voiceSwitches > 0 && (
              <p aria-live="polite" className="text-text-3 mt-1 text-xs">
                {completed.voiceSwitches} 句按正文语言自动切换了音色
              </p>
            )}
            {completed && completed.skippedSentences.length > 0 && (
              <div aria-live="polite" className="text-text-3 mt-2 text-xs">
                <p className="text-text-2">
                  {completed.skippedSentences.length} 句当前音色无法朗读，已在音频中留白：
                </p>
                <ul className="mt-1 max-h-24 space-y-0.5 overflow-y-auto">
                  {completed.skippedSentences.slice(0, 20).map((item) => (
                    <li key={`${item.chapter}-${item.sentence}`} className="truncate">
                      第 {item.chapter} 章第 {item.sentence} 句：{item.text}
                    </li>
                  ))}
                  {completed.skippedSentences.length > 20 && (
                    <li>……还有 {completed.skippedSentences.length - 20} 句</li>
                  )}
                </ul>
              </div>
            )}
          </div>
        ) : (
          mine && (
            <div aria-live="polite">
              <div className="text-text-3 mb-1.5 flex justify-between gap-3 text-xs">
                {/* The chapter used to be a line of its own under the bar, and
                    a book whose chapters are titled "07" left a bare number
                    floating there with nothing saying what it was. It is the
                    same sentence as the state, so it is the same line. */}
                <span className="truncate">
                  {mine.label}
                  {mine.chapterTitle ? ` · ${mine.chapterTitle}` : ""}
                </span>
                <span className="shrink-0 tabular-nums">
                  {mine.total > 0 ? `${mine.done} / ${mine.total}` : "准备中"}
                </span>
              </div>
              <SpectrumBar
                percent={percent}
                label="有声书导出进度"
                tone="accent"
                className="h-1.5"
              />
            </div>
          )
        )}

        {completed && !done && (
          <div className="border-hairline rounded-xl border px-3 py-2.5">
            <p className="text-text-1 text-sm">
              上次导出 · {completed.chapters} 章
              {completed.bytes ? ` · ${formatBytes(completed.bytes)}` : ""}
            </p>
            <p className="text-text-3 mt-1 text-xs break-all">{completed.path}</p>
            {completed.voiceSwitches > 0 && (
              <p className="text-text-3 mt-1 text-xs">
                有 {completed.voiceSwitches} 句自动切换了音色
              </p>
            )}
            {completed.skippedSentences.length > 0 && (
              <p className="text-text-3 mt-1 text-xs">
                有 {completed.skippedSentences.length} 句当前音色无法朗读
              </p>
            )}
          </div>
        )}

        {mine?.failed && <p className="text-danger text-xs">{mine.failed}</p>}
        {otherRun && (
          <p className="text-text-3 text-xs">
            {inQueue
              ? "这本书已在当前队列中，等轮到它即可。"
              : otherRun.status === "stopping"
                ? "队列正在停止，等它结束再追加。"
                : `正在导出《${otherRun.title}》；新书会排到队列末尾。`}
          </p>
        )}
      </div>

      <div className="mt-5 flex justify-end gap-2">
        {mine ? (
          mine.status === "failed" ? (
            <>
              <GlassButton variant="subtle" onClick={onCancel}>
                关闭
              </GlassButton>
              <GlassButton
                variant="primary"
                onClick={() => {
                  const voice = active ? edgeVoiceId(active.uri) : mine.voice;
                  rememberBookExportVoice(queryClient, bookId, voice);
                  useAudiobookRun.getState().start({ bookId, title, voice, path: mine.path });
                }}
              >
                重试导出
              </GlassButton>
            </>
          ) : done ? (
            <>
              {(paused || stopped) && (
                <GlassButton variant="subtle" onClick={onCancel}>
                  关闭
                </GlassButton>
              )}
              {paused || stopped ? (
                <GlassButton variant="primary" onClick={resume}>
                  继续导出
                </GlassButton>
              ) : (
                <>
                  <GlassButton variant="subtle" onClick={reveal}>
                    打开文件夹
                  </GlassButton>
                  <GlassButton variant="primary" onClick={onCancel}>
                    完成
                  </GlassButton>
                </>
              )}
            </>
          ) : (
            <>
              <GlassButton
                variant="subtle"
                // Closing the dialog *is* the hand-off now: `closeForeground`
                // gives a live run to the pill, so this button and a click
                // outside do the same thing. Before, only this button did,
                // and a reader who dismissed the dialog with a click outside
                // kept synthesising with nothing on screen saying so.
                onClick={onCancel}
              >
                后台运行
              </GlassButton>
              {mine.status === "stopping" ? (
                <GlassButton variant="subtle" disabled>
                  {mine.label === "正在暂停" ? "正在暂停…" : "正在停止…"}
                </GlassButton>
              ) : (
                <>
                  <GlassButton variant="subtle" onClick={() => useAudiobookRun.getState().pause()}>
                    暂停导出
                  </GlassButton>
                  <GlassButton variant="subtle" onClick={() => useAudiobookRun.getState().cancel()}>
                    停止导出
                  </GlassButton>
                </>
              )}
            </>
          )
        ) : (
          <>
            <GlassButton variant="subtle" onClick={onCancel}>
              取消
            </GlassButton>
            {completed && (
              <GlassButton variant="subtle" onClick={reveal}>
                打开文件夹
              </GlassButton>
            )}
            <GlassButton
              variant="primary"
              onClick={() => void choose()}
              disabled={blocked || (!adding && !active)}
            >
              {adding ? "加入当前队列" : inQueue ? "已在队列中" : "选择保存位置"}
            </GlassButton>
          </>
        )}
      </div>
    </GlassDialog>
  );
}
