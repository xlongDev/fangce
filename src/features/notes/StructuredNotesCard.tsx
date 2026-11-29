import { GlassButton } from "@/components/glass/button";
import { AiSpeechButton } from "@/components/common/AiSpeechButton";
import { AiSpeechText } from "@/components/common/AiSpeechText";
import { useAiChat } from "@/hooks/useAi";
import { useSavedStructured } from "@/hooks/useAiNotes";
import { isDesktopRuntime } from "@/lib/ipc";

/**
 * Sectioned notes built from the reader's own annotated highlights.
 *
 * The button and its answer stay together instead of adding a second control
 * to the book header, which already carries the one-paragraph review. A
 * missing model or no noted highlights disables the button; a refused call is
 * silent here, as it is for the review next door.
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

  return (
    <div className="border-hairline mb-2 rounded-lg border px-3 py-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-text-3 text-[11px]">AI 结构化笔记 · 按节引用划线原文</span>
        <div className="flex shrink-0 items-center gap-2">
          <GlassButton
            size="sm"
            variant="subtle"
            disabled={!isDesktopRuntime || disabled}
            onClick={() => (chat.streaming ? chat.cancel() : chat.sendNotesStructured(bookId))}
            className="h-7 rounded-full px-2.5 text-[11.5px]"
          >
            {chat.streaming ? "停止" : text ? "重新结构化" : "AI 整理成数节"}
          </GlassButton>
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
        <div className="mt-2">
          <AiSpeechText id={speechId} text={text} />
        </div>
      )}
    </div>
  );
}
