import { useMemo, useState } from "react";
import { motion } from "motion/react";

import { cn } from "@/lib/cn";
import { GlassButton } from "@/components/glass/button";
import { AiSpeechButton } from "@/components/common/AiSpeechButton";
import { AiSpeechText } from "@/components/common/AiSpeechText";
import { aiSpeechRuns } from "@/features/reader/aiSpeech";
import { useAiChat } from "@/hooks/useAi";
import { useSavedStructured } from "@/hooks/useAiNotes";
import { isDesktopRuntime } from "@/lib/ipc";
import { useSpeechSession } from "@/stores/speech";
import { FOLD_MS, useFoldHeight } from "./useFoldHeight";
import { FoldToggle } from "./FoldToggle";

/**
 * Sectioned notes built from the reader's own annotated highlights.
 *
 * The button and its answer stay together instead of adding a second control
 * to the book header, which already carries the one-paragraph review. A
 * missing model or no noted highlights disables the button; a refused call is
 * silent here, as it is for the review next door.
 *
 * Like the review, a long answer folds: the collapsed reading is plain text so
 * the markdown markers do not leak, while the expanded one is `AiSpeechText`
 * so the wash can map the voice's character offsets back onto what is drawn.
 * A voice reading this card forces it open for as long as it is speaking.
 */
export function StructuredNotesCard({
  bookId,
  title,
  coverUrl,
  disabled,
}: {
  bookId: string;
  title: string;
  coverUrl?: string;
  disabled: boolean;
}) {
  const chat = useAiChat();
  const saved = useSavedStructured(bookId);
  const text = chat.text || saved.data || "";
  const speechId = `notes-structured:${bookId}`;
  const speaking = useSpeechSession(
    (state) => state.origin === "ai" && state.activeId === speechId,
  );
  const [open, setOpen] = useState(false);
  const expanded = open || speaking;
  const [foldRef, foldHeight] = useFoldHeight(expanded);
  const preview = useMemo(
    () =>
      aiSpeechRuns(text)
        .map((run) => run.text)
        .join(" "),
    [text],
  );
  const foldable = text.length > 160;

  return (
    <div
      className={cn(
        "border-hairline mb-2 rounded-lg border px-3 py-2.5",
        // 霞: the mark is on the card, not on the button — the button has
        // already flipped to 停止, and a stop control that glows reads as a
        // second "keep going" affordance. A wide card gets the field line,
        // not the rim.
        chat.streaming && "ai-field",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-text-3 text-[11px]">AI 结构化笔记 · 按节引用划线原文</span>
        <div className="flex shrink-0 items-center gap-2">
          <GlassButton
            size="sm"
            variant="subtle"
            disabled={!isDesktopRuntime || disabled}
            onClick={() => (chat.streaming ? chat.cancel() : chat.sendNotesStructured(bookId))}
            className="h-7 rounded-full px-2.5 text-[11.5px]"
            // 霞: the rim stays on this control even once it says 停止. It is
            // the same button that started the run, it sits where the eye
            // already is, and the card's own top line says the same thing at
            // a width where a rim would read as a neon frame.
            live={chat.streaming}
          >
            {chat.streaming ? "停止" : text ? "重新结构化" : "AI 整理成数节"}
          </GlassButton>
          {foldable && !speaking && (
            <FoldToggle expanded={expanded} onClick={() => setOpen((value) => !value)} />
          )}
          {text && (
            <AiSpeechButton
              id={speechId}
              text={text}
              title="结构化笔记"
              chapter={title}
              coverUrl={coverUrl}
              disabled={chat.streaming}
              streaming={chat.streaming}
              label="朗读结构化笔记"
            />
          )}
        </div>
      </div>
      {text && (
        <motion.div
          ref={foldRef}
          style={{ height: foldHeight, overflow: "hidden" }}
          className="mt-2 min-w-0"
        >
          <motion.div
            key={expanded ? "full" : "short"}
            initial={{ opacity: 0.5 }}
            animate={{ opacity: 1 }}
            transition={{ duration: FOLD_MS }}
          >
            {expanded ? (
              <AiSpeechText id={speechId} text={text} />
            ) : (
              <p
                className={cn(
                  "text-text-1 text-[13px] leading-relaxed",
                  foldable && "line-clamp-4",
                )}
              >
                {preview}
              </p>
            )}
          </motion.div>
        </motion.div>
      )}
    </div>
  );
}
