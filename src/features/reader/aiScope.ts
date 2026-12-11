/**
 * What the assistant is allowed to see, chosen by the reader.
 *
 * The panel used to decide this by itself: a selection meant "that passage",
 * no selection meant "the chapter", and a switch labelled 让助手查书 turned the
 * chapter into a whole-book search. The switch named a tool rather than a
 * range, so a reader could not tell what was being sent, and the chapter was
 * packed in with no ceiling at all — a 30k-character chapter cost 15k tokens
 * on the first question of every conversation.
 *
 * A scope names the range; the tools follow it. That is the whole contract, and
 * it is why the three cases are one control instead of a switch plus a quote.
 */

export type AiScope = "selection" | "chapter" | "book";

/** The three scopes in the order they widen. */
export const SCOPES: readonly AiScope[] = ["selection", "chapter", "book"];

export const SCOPE_LABELS: Record<AiScope, string> = {
  selection: "选中文本",
  chapter: "当前章节",
  book: "全书 RAG",
};

/** Why a scope is unavailable, for the control's `title`. */
export const SCOPE_HINTS: Record<AiScope, string> = {
  selection: "只就选中的这一段回答",
  chapter: "把当前这一章带给助手，不检索全书",
  book: "让助手检索原文、查角色、画导图和词云",
};

/**
 * Longest chapter context that travels with one question.
 *
 * 8000 characters is roughly 5k tokens: it covers an ordinary chapter whole
 * (Chinese fiction runs 2k–4k, non-fiction up to 8k), and it turns the outlier
 * from "however long the chapter is" into a fixed cost. The cut lands on a
 * paragraph edge, because half a sentence at the end reads to the model like
 * the chapter ends there.
 */
export const CHAPTER_CONTEXT_CHARS = 8000;

const KEY = "fangce.ai-scope";

/** The scope the reader last chose, or 当前章节 when there is none. */
export function rememberedScope(): AiScope {
  try {
    const stored = localStorage.getItem(KEY);
    return stored === "selection" || stored === "book" || stored === "chapter" ? stored : "chapter";
  } catch {
    // Private mode. The choice still holds for this session.
    return "chapter";
  }
}

export function rememberScope(scope: AiScope): void {
  try {
    localStorage.setItem(KEY, scope);
  } catch {
    // Private mode, as above.
  }
}

/**
 * The scope a freshly opened panel starts on.
 *
 * A selection wins: the reader who arrived from 「问 AI」 on a highlight is
 * asking about that highlight, not about the chapter it sits in. Without one,
 * 选中文本 is a disabled label, so remembering it would open the panel on a
 * scope nobody can use.
 */
export function initialScope(selection: string | null): AiScope {
  const remembered = rememberedScope();
  if (selection) return "selection";
  return remembered === "selection" ? "chapter" : remembered;
}

/** The chapter's text, cut at a paragraph edge. */
export function chapterContext(
  paragraphs: readonly string[],
  limit: number = CHAPTER_CONTEXT_CHARS,
): { text: string; truncated: boolean } {
  const joined = paragraphs.join("\n");
  if (joined.length <= limit) return { text: joined, truncated: false };

  const kept: string[] = [];
  let used = 0;
  for (const paragraph of paragraphs) {
    // +1 for the newline this paragraph will need in front of it.
    if (used + paragraph.length + 1 > limit) break;
    kept.push(paragraph);
    used += paragraph.length + 1;
  }

  // One paragraph longer than the whole budget, or a chapter that opens with
  // blank lines: there is no edge worth cutting on, so cut the text itself
  // rather than send an empty context the model would read as an empty chapter.
  const text = kept.join("\n");
  if (text.trim() === "") return { text: joined.slice(0, limit), truncated: true };
  return { text, truncated: true };
}

/**
 * The prompt for one question, by scope.
 *
 * The stored turn is always the bare question — the transcript is what the
 * reader asked, not what was packed around it. Only the first turn of a
 * conversation carries the chapter: after that the history already has it, and
 * sending a whole chapter every turn is the most expensive way to say the same
 * thing twice. A quoted passage is small enough to travel every time.
 */
export function scopePrompt(input: {
  scope: AiScope;
  question: string;
  selection: string | null;
  chapterTitle: string;
  chapterIdx: number;
  paragraphs: readonly string[];
  /** True for the first question of a conversation. */
  first: boolean;
}): string {
  const { scope, question, selection, chapterTitle, chapterIdx, paragraphs, first } = input;

  if (scope === "selection" && selection) {
    return `引用片段：\n${selection}\n\n问题：${question}`;
  }
  // Retrieval is the context in this scope: packing the chapter as well would
  // hand the model two overlapping sources and no way to tell which is current.
  if (scope === "book") return question;
  if (!first) return question;

  const { text, truncated } = chapterContext(paragraphs);
  // The number is here for the tools, not for the reader: without it the model
  // can only guess which chapter `read_chapter` should read, and a guessed
  // chapter is worse than none.
  const note = truncated ? "（本章较长，以下为开头部分，不是全章）" : "";
  return `当前章节：第 ${chapterIdx + 1} 章「${chapterTitle}」${note}\n\n${text}\n\n问题：${question}`;
}
