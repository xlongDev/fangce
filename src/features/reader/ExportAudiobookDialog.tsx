import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { SpeakerHigh } from "@phosphor-icons/react";

import { GlassButton } from "@/components/glass/button";
import { GlassDialog } from "@/components/glass/overlay";
import { ipc } from "@/lib/ipc";
import { useAudiobookRun } from "@/stores/audiobookRun";
import { showToast } from "@/stores/toasts";

interface ExportAudiobookDialogProps {
  bookId: string;
  title: string;
  /** Edge voice id, or `custom`. Null means the reader is on a system voice,
   *  which has no Rust synthesis path and cannot become a file. */
  voiceId: string | null;
  voiceLabel: string | null;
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
  onCancel,
}: ExportAudiobookDialogProps) {
  const run = useAudiobookRun((s) => s.run);
  const lastExport = useAudiobookRun((s) => s.lastExport);
  // Another book's run must not paint its progress here or let a second export
  // start silently; the store refuses the start with a toast as well.
  const mine = run?.bookId === bookId ? run : null;
  const percent = mine && mine.total > 0 ? (mine.done / mine.total) * 100 : 0;
  const done = mine?.status === "done";
  const stopped = done && mine.label === "已停止";
  // A completed run stays in the store, but after a restart only the manifest
  // on disk survives. The session memory gives this dialog somewhere to send
  // the reader who asks “where did it go?” again, and carries the chapter
  // count the run itself does not keep.
  const completed = lastExport?.bookId === bookId ? lastExport : null;

  const choose = async () => {
    if (!voiceId) return;
    const directory = await openDialog({
      directory: true,
      multiple: false,
      title: "选择有声书保存位置",
    });
    if (typeof directory !== "string") return;
    useAudiobookRun.getState().start({ bookId, title, voice: voiceId, path: directory });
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
      description={`《${title}》按章节导出为 MP3，并附一份 manifest.json。已缓存的音频和已完成的章节会自动跳过；关闭窗口后仍会在后台继续。`}
      widthClass="w-[min(92vw,440px)]"
    >
      <div className="space-y-3">
        <div className="border-hairline rounded-xl border px-3 py-2.5">
          <p className="text-text-3 text-xs">朗读音色</p>
          <p className="text-text-1 mt-0.5 text-sm">
            {voiceLabel ?? "当前是系统音色，先在朗读播放器里选云健或自定义音色"}
          </p>
        </div>

        {done ? (
          <div aria-live="polite" className="border-hairline rounded-xl border px-3 py-2.5">
            <p className="text-text-1 text-sm">
              {stopped
                ? "已停止导出"
                : completed
                  ? `导出完成 · ${completed.chapters} 章`
                  : "导出完成"}
            </p>
            <p className="text-text-3 mt-1 text-xs break-all">{mine.path}</p>
          </div>
        ) : (
          mine && (
            <div aria-live="polite">
              <div className="text-text-3 mb-1.5 flex justify-between text-xs">
                <span className="truncate">{mine.label}</span>
                <span className="tabular-nums">
                  {mine.total > 0 ? `${mine.done} / ${mine.total}` : "准备中"}
                </span>
              </div>
              <progress className="progress-round" value={Math.round(percent)} max={100} />
              {mine.chapterTitle && (
                <p className="text-text-3 mt-1.5 truncate text-xs">{mine.chapterTitle}</p>
              )}
            </div>
          )
        )}

        {completed && !done && (
          <div className="border-hairline rounded-xl border px-3 py-2.5">
            <p className="text-text-1 text-sm">上次导出 · {completed.chapters} 章</p>
            <p className="text-text-3 mt-1 text-xs break-all">{completed.path}</p>
          </div>
        )}

        {mine?.failed && <p className="text-danger text-xs">{mine.failed}</p>}
        {run && !mine && run.status !== "done" && run.status !== "failed" && (
          <p className="text-text-3 text-xs">另一本书的导出正在进行，等它结束再开始。</p>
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
                onClick={() =>
                  useAudiobookRun.getState().start({
                    bookId,
                    title,
                    voice: mine.voice,
                    path: mine.path,
                  })
                }
              >
                重试导出
              </GlassButton>
            </>
          ) : done ? (
            <>
              {!stopped && (
                <GlassButton variant="subtle" onClick={reveal}>
                  打开文件夹
                </GlassButton>
              )}
              <GlassButton variant="primary" onClick={onCancel}>
                完成
              </GlassButton>
            </>
          ) : (
            <>
              <GlassButton
                variant="subtle"
                onClick={() => {
                  // 与 AI 生成对话框同款交接：显式点「后台运行」才把进度
                  // 交给右下角胶囊；直接关窗不算，前台进度随窗一起消失。
                  useAudiobookRun.getState().setBackground(true);
                  onCancel();
                }}
              >
                后台运行
              </GlassButton>
              <GlassButton
                variant="subtle"
                onClick={() => useAudiobookRun.getState().cancel()}
                disabled={mine.status === "stopping"}
              >
                {mine.status === "stopping" ? "正在停止…" : "停止导出"}
              </GlassButton>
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
              disabled={
                !voiceId || (run !== null && run.status !== "done" && run.status !== "failed")
              }
            >
              选择保存位置
            </GlassButton>
          </>
        )}
      </div>
    </GlassDialog>
  );
}
