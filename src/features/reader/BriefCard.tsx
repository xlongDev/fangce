import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { X } from "@phosphor-icons/react";

import { AiSpeechButton } from "@/components/common/AiSpeechButton";
import { AiSpeechText } from "@/components/common/AiSpeechText";
import { useAiChat } from "@/hooks/useAi";
import { useChapterSummaries } from "@/hooks/useSummary";
import { cn } from "@/lib/cn";
import { useMotion } from "@/lib/motion";
import { useReaderSettings } from "@/stores/reader";

/**
 * Three-sentence 续读简报, shown on opening a book only when opted in.
 *
 * Four deliberate quiet rules:
 * - a chapter change inside the same book re-fires it, but a progress tick
 *   inside the same chapter does not — otherwise turning a page would re-bill
 *   a model call for a position the cache already covers;
 * - an error (no key, no summaries yet) shows nothing. This card is an
 *   unasked-for convenience, so failure must not interrupt reading;
 * - the reader can switch the whole thing off (the default). Then not one
 *   request is made — an opt-out that still billed the model would not be one;
 * - the summary drawer always offers the same brief on demand, so turning
 *   auto off hides the card without hiding the feature.
 *
 * The summary count is part of the trigger key: filling in summaries while the
 * book is already open makes the material ready *after* the first request
 * failed. Without it the card would stay quiet for the rest of the chapter,
 * leaving the reader to guess that a manual chapter turn is required.
 */
export function BriefCard({ bookId, upto }: { bookId: string; upto: number }) {
  const { text, streaming, error, sendBrief, cancel } = useAiChat();
  const autoEnabled = useReaderSettings((state) => state.briefAutoEnabled);
  const summaries = useChapterSummaries(bookId);
  const ready = (summaries.data ?? []).filter((row) => row.summary !== "").length;
  const m = useMotion();
  const [dismissed, setDismissed] = useState(false);
  /** The last material we asked about. A fresh mount starts with none. */
  const asked = useRef<{ bookId: string; upto: number; ready: number } | null>(null);

  useEffect(() => {
    if (!autoEnabled) {
      // Turning it back on is a fresh opt-in, not a continuation of an older
      // request — clear the key so the next frame asks once. Stop the turn
      // already in flight too: an opt-out that keeps billing is not one.
      asked.current = null;
      cancel();
      return;
    }
    // No summaries yet means the request would only fail; wait for the build
    // to publish them and the query below to refresh.
    if (ready === 0) return;
    const previous = asked.current;
    // `upto` is the chapter index, so a progress tick inside a chapter never
    // reaches here — only opening the book, crossing a chapter, or the summary
    // count growing does.
    if (previous?.bookId === bookId && previous.upto === upto && previous.ready === ready) return;
    asked.current = { bookId, upto, ready };
    setDismissed(false);
    sendBrief(bookId, upto);
  }, [autoEnabled, bookId, upto, ready, sendBrief, cancel]);

  const visible = autoEnabled && !dismissed && !error && text.trim().length > 0;
  const speechId = `brief:${bookId}:${upto}`;

  return (
    <AnimatePresence>
      {visible && (
        // Position and motion live on different elements: motion writes an
        // inline transform, which would overwrite Tailwind's -translate-x-1/2.
        <div className="pointer-events-none absolute top-3 left-1/2 z-30 w-[min(560px,calc(100%-2rem))] -translate-x-1/2">
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={m.enter}
            // `glass` would let the book's own lines read through this card —
            // it is a paragraph, so it needs ReaderDrawer's denser fill.
            className={cn(
              "glass-liquid pointer-events-auto rounded-2xl px-4 py-3 [--liquid-density:96%]",
              // 霞: a wide card gets the field line, not the rim — a six-hue
              // ring around a 300px card reads as a neon frame. The speaker
              // and close buttons beside it are exits, and an exit must never
              // look like a running job.
              streaming && "ai-field",
            )}
          >
            {/* Both controls live on the title row: a short label cannot be
                squeezed, so the paragraph below keeps the card's full width
                instead of leaving a blank gutter beside the speaker icon. */}
            <div className="flex items-center justify-between gap-2">
              <p className="text-text-3 text-[11px] font-medium tracking-wide">续读简报</p>
              <div className="-mt-0.5 flex items-center gap-0.5">
                <AiSpeechButton
                  id={speechId}
                  text={text}
                  title="续读简报"
                  disabled={streaming}
                  label="朗读续读简报"
                />
                <button
                  type="button"
                  aria-label="关闭续读简报"
                  onClick={() => setDismissed(true)}
                  className="press text-text-3 hover:text-text-1 focus-visible:focus-ring shrink-0 rounded-full p-1"
                >
                  <X size={14} />
                </button>
              </div>
            </div>
            <div className="mt-1.5">
              <AiSpeechText id={speechId} text={text} />
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
