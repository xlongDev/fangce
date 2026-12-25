import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowClockwise, Sparkle } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { AiErrorCard } from "@/components/common/AiErrorCard";
import { AiSpeechButton } from "@/components/common/AiSpeechButton";
import { AiSpeechText } from "@/components/common/AiSpeechText";
import { EmptyState } from "@/components/common/EmptyState";
import { LiveHalo } from "@/components/glass/button";
import { aiSpeechUnits } from "@/features/reader/aiSpeech";
import { GuideCards } from "@/features/reader/GuideCards";
import { warmSpeechTexts } from "@/features/reader/nextChapterSpeech";
import type { Panel } from "@/features/reader/ReaderChrome";
import { useSpeechVoices } from "@/features/reader/tts";
import { defaultVoice } from "@/features/reader/voice";
import { useAiConfig } from "@/hooks/useAi";
import type { useAiChat } from "@/hooks/useAi";
import { cn } from "@/lib/cn";
import { isDesktopRuntime, ipc } from "@/lib/ipc";
import { useReaderSettings } from "@/stores/reader";

export type GuideChat = Pick<
  ReturnType<typeof useAiChat>,
  "text" | "streaming" | "error" | "sendDigest" | "cancel"
>;

/**
 * The AI reading guide for one book: a summary written from the book's own
 * metadata, table of contents and chapter openings.
 *
 * Opening the drawer only reads a guide that is already cached. With no cache
 * the reader asks for it explicitly — opening a panel is not consent to spend
 * tokens. The text and its staleness come back in one row, so a cached guide
 * is on screen as soon as that query settles: no status round trip first, and
 * no event replay to wait for.
 *
 * `chat` is owned by the reader page, not by this drawer: dismissing the panel
 * by clicking the backdrop leaves the stream listening, so the generation
 * keeps running in the background and reopening shows its live progress.
 */
export function GuidePanel({
  bookId,
  chapterIdx,
  chat,
  onOpenPanel,
}: {
  bookId: string;
  /** The spine's position, for the one card that can be spoiler-filtered. */
  chapterIdx: number;
  /** The stream lives above the drawer so closing it never drops the answer. */
  chat: GuideChat;
  /** The cards under the guide are doorways to the panels that own the data. */
  onOpenPanel: (panel: Exclude<Panel, "none">) => void;
}) {
  const queryClient = useQueryClient();
  const { text: streamed, streaming, error, sendDigest, cancel } = chat;
  const { data: config } = useAiConfig();
  const spoilerSafe = config?.spoilerSafe ?? false;
  // The cast card follows the character panel's rule; the guide and the
  // timeline stay whole-book views, like the table of contents.
  const maxChapter = spoilerSafe ? chapterIdx : null;
  // One row answers "is there a guide" and "is it still current". The panel
  // used to ask the shelf for every book's status, then stream this book's text
  // back through an event — two trips before the first word appeared.
  const stored = useQuery({
    queryKey: ["ai", "guide", bookId],
    queryFn: () => ipc.aiGuideGet(bookId),
    enabled: isDesktopRuntime,
  });
  const entry = stored.data;
  const hasGuide = entry !== null && entry !== undefined;
  // Still readable — a stale guide is shown, never regenerated on open. The
  // hint is what tells the reader a rebuild would say something different.
  const guideStale = entry?.stale ?? false;
  // Outside the desktop shell the query never runs: there is no cache to
  // find, so the empty state is the truth from the first frame.
  const known = !isDesktopRuntime || stored.data !== undefined;
  // A stream in flight owns the words while it runs; once it settles, the
  // stored guide takes over (and has already been refreshed by `request`).
  const text = streamed || entry?.text || "";

  const request = useCallback(
    (refresh = false) => {
      void sendDigest(bookId, refresh).then(() => {
        void queryClient.invalidateQueries({ queryKey: ["ai", "guide", bookId] });
      });
    },
    [bookId, queryClient, sendDigest],
  );

  const hasText = text.trim().length > 0;
  // The footer only belongs to a state with something to act on. In the empty
  // and loading states the single action lives in the state itself, where the
  // reader is already looking.
  const showFooter = hasText || error !== null;

  // A guide opens with a short heading ("一句话概括") followed by a long
  // sentence. On a cold cache that sentence can take longer to synthesise than
  // the heading takes to read, so the voice pauses at the boundary. Warm the
  // first two units into the Rust disk cache while the guide is on screen —
  // the same trick as `useNextChapterSpeech`, with no model tokens spent.
  const speechEnabled = useReaderSettings((state) => state.aiSpeechEnabled);
  const storedVoice = useReaderSettings((state) => state.speechVoiceURI);
  const { voices } = useSpeechVoices();
  const voiceUri = storedVoice ?? defaultVoice(voices, null)?.uri ?? null;
  const warmed = useRef<string | null>(null);
  useEffect(() => {
    if (!speechEnabled || !hasText || streaming) return;
    const stamp = `${bookId}|${voiceUri}|${text.length}`;
    if (warmed.current === stamp) return;
    warmed.current = stamp;
    warmSpeechTexts(
      voiceUri,
      aiSpeechUnits(text)
        .slice(0, 2)
        .map((unit) => unit.text),
    );
  }, [bookId, hasText, speechEnabled, streaming, text, voiceUri]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {spoilerSafe && (
          // Say where the boundary is rather than filtering everything: the
          // guide and the timeline are whole-book artifacts, and a reader who
          // turned 防剧透 on should not discover that by reading chapter 12's
          // events in chapter 2.
          <p className="border-hairline text-text-3 mb-3 border-b pb-2 text-[11px] leading-relaxed">
            防剧透只作用于对话与人物；导读和时间线按全书生成。
          </p>
        )}
        {error ? (
          <AiErrorCard message={error} />
        ) : text ? (
          // The rail follows the words once they start arriving: the skeleton
          // only covers the wait before the first token, and that wait is the
          // short half of a guide.
          <div className={streaming ? "relative" : undefined}>
            {streaming ? <span aria-hidden="true" className="ai-rail -left-3" /> : null}
            <AiSpeechText id={`guide:${bookId}`} text={text} />
          </div>
        ) : !known || hasGuide || streaming ? (
          <Waiting onCancel={cancel} />
        ) : (
          <EmptyGuide onGenerate={() => request(false)} />
        )}

        {/* Under the guide, not beside it: the drawer is 320px wide, and these
            are the only other things the library already knows about the book.
            They stay when the guide is missing — a reader who has not paid for
            a guide can still jump to the outline, or start a timeline. */}
        {guideStale && hasText && (
          <p className="text-text-3 mt-2 text-[11px] leading-relaxed">
            这本书的正文或模型换过了，重新生成才跟得上。
          </p>
        )}

        <GuideCards bookId={bookId} maxChapter={maxChapter} onOpenPanel={onOpenPanel} />
      </div>

      {showFooter && (
        /* The source was already stated in the empty state. Keeping it here
           as well squeezed the last two characters onto a second line in the
           320px drawer and crowded the two controls. The tip moves to the
           button's title, where it is there when asked for and nothing else. */
        <div className="border-hairline flex items-center justify-end gap-1.5 border-t px-3 py-2">
          {/* The answer is only worth speaking once it has stopped growing:
              the engine fixes its queue at play time and cannot append deltas. */}
          <AiSpeechButton
            id={`guide:${bookId}`}
            text={text}
            title="AI 导读"
            chapter="全书"
            disabled={streaming || !hasText || error !== null}
            streaming={streaming}
            label="朗读这份导读"
          />
          {/* 霞: the control that owns the running job wears the rim, and it
              stays a control — a disabled 重新生成 next to a stream is a dead
              end, while 停止 is the one thing a reader wants mid-answer. The
              accent steps back so the ramp owns the edge. */}
          <button
            type="button"
            onClick={() => (streaming ? cancel() : request(true))}
            title={
              streaming
                ? "停下这次生成，已收到的部分不会保存"
                : "基于书名、目录与章节开头重新生成，结果保存在本机"
            }
            className={cn(
              "focus-visible:focus-ring press relative flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[12px] transition-colors",
              streaming ? "ai-live text-text-1" : "glass-liquid text-text-1 hover:text-accent",
            )}
          >
            {streaming ? <LiveHalo /> : <ArrowClockwise size={12} />}
            {streaming ? "停止" : error ? "重试生成" : "重新生成"}
          </button>
        </div>
      )}
    </div>
  );
}

/** No guide yet: state the scope and cost before the reader commits to it. */
function EmptyGuide({ onGenerate }: { onGenerate: () => void }) {
  return (
    <EmptyState
      // Not `h-full`: the cards below are real content, and a full-height empty
      // state pushed them past the fold — the reader saw a dead end and never
      // learned that the outline and the cast were one tap away.
      className="mx-auto h-auto max-w-[280px] py-2"
      icon={<Sparkle size={22} className="text-accent" />}
      title="尚未生成导读"
      description="导读基于书名、目录与精选章节开头撰写，预计消耗约 1 万 tokens。生成结果保存在本机，可随时查看与朗读。"
      action={
        <button
          type="button"
          onClick={onGenerate}
          className="glass-liquid text-text-1 hover:text-accent focus-visible:focus-ring press flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12px] font-medium"
        >
          <Sparkle size={13} />
          生成导读
        </button>
      }
    />
  );
}

/** How long a wait is still "instant" — below this, no placeholder at all. */
const QUIET_MS = 250;

/**
 * What the panel shows while the guide is arriving, from the cache or from the
 * model.
 *
 * Two things were wrong with the single grey line this replaced. It arrived on
 * the first frame, so a cached guide — the common case — flashed a placeholder
 * and then the text; and once the wait got long it was indistinguishable from a
 * hang. The delay fixes the first, the seconds fix the second: a counter that
 * moves is the cheapest possible proof that something is still happening, and
 * it is honest about how long the reader has actually waited.
 *
 * The skeleton follows the answer's own shape — a heading, then prose — so the
 * swap to streamed text is a change of ink, not of layout. The travelling band
 * is the project's existing `.skeleton`; reduced motion holds a steady tint.
 *
 * Stopping is offered only here, where the wait is visible. It is a quiet text
 * control, not a second primary action: the reader pressed generate a moment
 * ago and may simply want out. The backend drops the partial answer instead of
 * caching it, and the hook resets to the empty state.
 */
function Waiting({ onCancel }: { onCancel: () => void }) {
  const [visible, setVisible] = useState(false);
  const [seconds, setSeconds] = useState(0);

  useEffect(() => {
    const reveal = setTimeout(() => setVisible(true), QUIET_MS);
    return () => clearTimeout(reveal);
  }, []);

  useEffect(() => {
    if (!visible) return;
    const tick = setInterval(() => setSeconds((value) => value + 1), 1000);
    return () => clearInterval(tick);
  }, [visible]);

  if (!visible) return null;

  return (
    <div aria-live="polite" className="space-y-5">
      {/* 霞 replaces the spinner that used to sit in the status row. A spinner
          turns at a fixed rate and therefore claims a rhythm it cannot know;
          the rail is anchored to the block the words will land in, and it
          slows when the model does. It belongs to the skeleton, not to the
          status row below it. */}
      <div className="relative">
        <span aria-hidden="true" className="ai-rail -left-3" />
        <div className="space-y-2.5">
          <div className="skeleton h-3 w-[38%] rounded-full" />
          <div className="space-y-2.5 pt-1.5">
            {[96, 88, 94].map((width) => (
              <div
                key={width}
                className="skeleton h-2.5 rounded-full"
                style={{ width: `${width}%` }}
              />
            ))}
          </div>
          {/* The answer arrives as markdown, with another heading after the
              first paragraph. Keeping that second break in the placeholder is
              what stops the layout jumping when the words land. */}
          <div className="skeleton mt-4 h-2.5 w-[55%] rounded-full" />
          <div className="skeleton h-2.5 w-[64%] rounded-full" />
        </div>
      </div>
      <div className="flex items-center gap-2 text-[12px] leading-snug">
        <span className="text-text-2 shrink-0">正在生成导读</span>
        {seconds > 0 && (
          <span aria-hidden="true" className="text-text-3 tabular-nums">
            · 已等待 {seconds} 秒
          </span>
        )}
        <button
          type="button"
          onClick={onCancel}
          className="text-text-2 hover:text-text-1 focus-visible:focus-ring press ml-auto shrink-0 rounded-md px-1.5 py-0.5 font-medium transition-colors"
        >
          取消生成
        </button>
      </div>
    </div>
  );
}
