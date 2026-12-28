/**
 * Read-aloud units, shared by both reading paths.
 *
 * The prose path (Rust paragraph extraction) and the Kindle path (foliate
 * blocks) speak the same shape: a unit is one utterance plus the character
 * offsets it covers inside its source, so the caller can wash exactly what the
 * voice is on. A whole-paragraph wash hides the line being read, so the
 * default splits paragraphs into sentences.
 */

/** What the voice washes while it reads. */
export type SpeechGranularity = "sentence" | "word" | "paragraph";

export const SPEECH_GRANULARITIES: { key: SpeechGranularity; label: string }[] = [
  { key: "sentence", label: "句子" },
  { key: "word", label: "词语" },
  { key: "paragraph", label: "段落" },
];

/**
 * How much of the read-aloud player a session puts on screen. `full` is the card
 * with the transport, the scrubber and the three settings behind it; `minimal`
 * keeps the play button and where the voice is, and nothing else — for a reader
 * who set the voice once and only ever presses stop.
 */
export type SpeechPlayerStyle = "full" | "minimal";

export const SPEECH_PLAYER_STYLES: { key: SpeechPlayerStyle; label: string }[] = [
  { key: "full", label: "完整" },
  { key: "minimal", label: "简约" },
];

/** One utterance and where it sits in its source block. */
export interface SpeechUnit {
  /** What the voice says: the raw run, trimmed. Kept byte-for-byte identical to
   *  `source.text.slice(start, end)` so an engine-reported `charIndex` inside
   *  it maps straight back onto the page — a collapsed copy would drift. */
  text: string;
  /** Paragraph (prose path) or block (Kindle path) the unit belongs to. */
  source: number;
  /** UTF-16 offsets of the unit inside the source's *raw* text. */
  start: number;
  end: number;
}

/** A block offered to the voice, with its raw text for offset bookkeeping. */
export interface SpeechSource {
  index: number;
  text: string;
}

/**
 * The transport a mounted reader lends the shell's player.
 *
 * The bar and the card live in the application shell, but the queue, the wash
 * and the chapter roll-over belong to the reader that is on screen — only it
 * knows the page's geometry and what "the chapter ended" means. While a reader
 * is mounted it hands these six calls over; while none is, the player drives
 * the engine itself and the voice stops at the end of its queue.
 */
export interface SpeechTransport {
  /** Play/pause, or start reading from the page's own position when idle. */
  toggle: () => void;
  /** One utterance. */
  step: (dir: 1 | -1) => void;
  /** One paragraph: the neighbouring run of units from a different block. */
  skip: (dir: 1 | -1) => void;
  /** Jumps the voice to an utterance — a transport step, or the scrubber. */
  seek: (index: number) => void;
  /** A rate or a voice the player changed. A voice restarts the utterance the
   *  voice is inside, which is the only way a committed clip can carry a new
   *  one; a rate does not, because the engine stretches on its way to the
   *  speaker and the next utterance simply carries it (see `useReadAloud`). */
  applySettings: (change: { rate?: number; voice?: string }) => void;
  /**
   * Brings the sentence being read back on screen, centred.
   *
   * The page follows the voice by itself while the voice moves; this is for the
   * other direction — the reader came back to a page the voice walked away
   * from while nobody was looking, and the page has to be told where it went.
   * Only the reader knows how to scroll its own renderer, so the shell's player
   * asks here rather than moving anything itself.
   */
  reveal: () => void;
}

/**
 * Lifecycle of a read-aloud session.
 *
 * These two are what every engine reports, not what a unit is, so they live
 * here beside the model rather than in the hook: both the platform engine and
 * the Edge engine produce them, and neither has to import the other to name
 * its own output.
 */
export type SpeechStatus = "idle" | "playing" | "paused";

/**
 * Which panel the player is showing: the main view, or one of the three
 * drill-downs behind its tiles.
 *
 * Here rather than inside the card because it is not the card's private
 * business. The floating bar draws the same card in its own window, and a
 * window has to be resized to whatever is about to be drawn — so the card says
 * which view it is on, and that name travels to the backend, which is the only
 * side that can see the frame. One vocabulary end to end: the card's view *is*
 * the bar's face, and neither side translates the other.
 */
export type SpeechView = "main" | "speed" | "voice" | "timer";

/** Where the engine says the voice is inside the current utterance. */
export interface SpeechBoundary {
  /** Index of the utterance the event belongs to. */
  unit: number;
  /** UTF-16 offset of the word inside the utterance's own text. */
  charIndex: number;
  /** Length of the word; 0 when the engine reports the start only. */
  charLength: number;
}

/**
 * Trims a run of the raw text down to what the voice actually says, keeping
 * the offsets honest: the leading whitespace HTML pretty-printing leaves in
 * front of a paragraph is dropped from the utterance *and* from its start, so
 * a `charIndex` inside the utterance still lands on the right character.
 */
const trimSpan = (raw: string, start: number): { text: string; start: number; end: number } => {
  const lead = raw.length - raw.trimStart().length;
  const text = raw.trim();
  return { text, start: start + lead, end: start + lead + text.length };
};

type SegmenterCtor = new (
  locale?: string,
  options?: { granularity: string },
) => { segment(input: string): Iterable<{ segment: string; index: number }> };

/** `Intl.Segmenter` where the engine has it (WKWebView and Chromium both do). */
const Segmenter = (Intl as unknown as { Segmenter?: SegmenterCtor }).Segmenter;

/**
 * Fallback sentence cutter for engines without `Intl.Segmenter`: a run up to
 * and including its terminator, plus any closing quote or bracket. Chinese and
 * Latin terminators are both covered, and a bare newline also ends a sentence
 * so a heading never swallows the paragraph under it.
 */
const SENTENCE_CUTTER = /[^。！？!?…\n]*[。！？!?…]+[”’"'』」）)]*|[^。！？!?…\n]+/g;

/** A half-open `[start, end)` run of a block's text. */
export interface Span {
  start: number;
  end: number;
}

const sentenceSpans = (text: string): Span[] => {
  if (Segmenter) {
    const segmenter = new Segmenter("zh", { granularity: "sentence" });
    return [...segmenter.segment(text)].map(({ index, segment }) => ({
      start: index,
      end: index + segment.length,
    }));
  }
  return [...text.matchAll(SENTENCE_CUTTER)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
};

/**
 * The word around `index`, for engines whose `boundary` events carry no
 * `charLength` — Safari reports the start of a word but not its extent.
 * Returns `null` when the engine has no segmenter, leaving the caller to fall
 * back to the whole sentence.
 */
export function wordAround(text: string, index: number): Span | null {
  if (!Segmenter) return null;
  const segmenter = new Segmenter("zh", { granularity: "word" });
  for (const part of segmenter.segment(text)) {
    if (index >= part.index && index < part.index + part.segment.length) {
      return { start: part.index, end: part.index + part.segment.length };
    }
  }
  return null;
}

/**
 * The span to wash for a `boundary` event: the length the engine reports when
 * it reports one, otherwise the word the offset falls in, otherwise a single
 * character so the mark is never invisible.
 */
export function wordSpanAt(text: string, charIndex: number, charLength: number): Span {
  const at = Math.min(Math.max(charIndex, 0), Math.max(text.length - 1, 0));
  if (charLength > 0) return { start: at, end: Math.min(at + charLength, text.length) };
  return wordAround(text, at) ?? { start: at, end: Math.min(at + 1, text.length) };
}

/**
 * The run to wash for the unit the voice is on: the whole utterance, the word
 * the engine last reported, or — at paragraph level — the entire block the
 * utterance came from.
 *
 * `null` means the engine has not said where the voice is yet. Painting the
 * sentence and snapping down onto the word a moment later reads as a flash,
 * not a highlight, so nothing is washed until the position arrives. Every
 * engine reports one as soon as the voice starts; a voice that reports no
 * boundaries at all hands over its whole utterance instead (see `useTts`).
 *
 * Offsets are block-local, ready to place on the page: the utterance's `start`
 * is where its text begins inside its source block, and the paragraph level
 * needs `block`, that block's own end. `trim` is the head 「朗读此处」 cut off the
 * utterance, which shifts both what the engine's offsets are measured against
 * and where the wash begins.
 */
export function washSpan(
  index: number,
  unit: SpeechUnit,
  boundary: SpeechBoundary | null,
  granularity: SpeechGranularity,
  trim = 0,
  block?: number,
): Span | null {
  if (granularity === "paragraph") return { start: 0, end: block ?? unit.end };
  if (granularity === "sentence") return { start: unit.start + trim, end: unit.end };
  if (boundary === null || boundary.unit !== index) return null;
  const spoken = trim > 0 ? unit.text.slice(trim) : unit.text;
  const span = wordSpanAt(spoken, boundary.charIndex, boundary.charLength);
  return { start: unit.start + trim + span.start, end: unit.start + trim + span.end };
}

/** A run to wash, tagged with the block whose text it is measured against. */
export interface WashSpan extends Span {
  source: number;
}

/**
 * The needle a PDF's text layer is anchored on: the run the voice is on,
 * re-expressed as offsets into the block's own trimmed text.
 *
 * The two extraction pipelines disagree on whitespace — the text layer keeps
 * the leading spaces HTML pretty-printing leaves behind, the spoken block is
 * already trimmed — so the wash cannot be handed over as-is: the page anchors
 * on the block's *trimmed* text and paints the offsets within it, which means
 * shifting by the leading whitespace and clipping to the trailing one.
 *
 * `block` is the paragraph's raw text, needed only at paragraph level, where
 * the needle is the whole block rather than the utterance: a sentence-level
 * wash is measured against the utterance's own text, so its offsets already
 * start at the utterance's zero.
 */
export function pdfWashNeedle(
  wash: WashSpan | null,
  unit: SpeechUnit,
  block: string | undefined,
  wholeBlock: boolean,
): { text: string; from: number; to: number } | null {
  // A wash belonging to another block is not this page's to paint.
  if (wash === null || wash.source !== unit.source) return null;
  const raw = wholeBlock ? (block ?? unit.text) : unit.text;
  const origin = wholeBlock ? 0 : unit.start;
  const lead = raw.length - raw.trimStart().length;
  const trail = raw.length - raw.trimEnd().length;
  const from = Math.max(wash.start - origin, lead) - lead;
  const to = Math.min(wash.end - origin, raw.length - trail) - lead;
  const text = raw.trim();
  if (text.length === 0 || from < 0 || to <= from || to > text.length) return null;
  return { text, from, to };
}

/**
 * Whether a spoken run ends a sentence — i.e. whether the next page's opening
 * words continue it instead of starting a new utterance. Chinese prose is cut
 * on 。！？… and Latin on .!?, with optional closing quotes or brackets.
 */
export function endsSentence(text: string): boolean {
  return /[。！？.!?…]["'”’』」）)]*$/.test(text.trimEnd());
}

/** Joins two halves of one sentence split across a PDF page boundary, adding
 *  a space only where two Latin words would otherwise run together. */
export function joinSentenceHalves(left: string, right: string): { text: string; joiner: string } {
  const joiner = /[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right) ? " " : "";
  return { text: left + joiner + right, joiner };
}

/**
 * Locates a PDF text-layer selection inside the extracted chapter text.
 *
 * The two pipelines disagree about whitespace and line wrapping, so an exact
 * `indexOf` often misses a multi-line selection. Falling back to a
 * whitespace-compacted match (and, failing that, to a run of leading
 * characters) maps the offset back into the original string, where
 * `paragraphAt` / `cursorAt` expect it. Returns -1 when nothing matches, so
 * callers never silently start from the top of the page.
 */
const compactWhitespace = (text: string) => text.replace(/\s+/g, "");

export function locateSelectionOffset(haystack: string, needle: string): number {
  const direct = haystack.indexOf(needle);
  if (direct >= 0) return direct;
  const flat = compactWhitespace(haystack);
  const flatNeedle = compactWhitespace(needle);
  if (flatNeedle === "") return -1;
  const mapFlatIndex = (at: number): number => {
    let seen = 0;
    for (let i = 0; i < haystack.length; i += 1) {
      if (!/\s/.test(haystack[i] ?? "")) {
        if (seen === at) return i;
        seen += 1;
      }
    }
    return -1;
  };
  const exact = flat.indexOf(flatNeedle);
  if (exact >= 0) return mapFlatIndex(exact);
  const head = flat.indexOf(flatNeedle.slice(0, 12));
  return head >= 0 ? mapFlatIndex(head) : -1;
}

/** One word of an utterance, and where it starts. */
export interface WordCue extends Span {
  /** Seconds from the start of the clip. */
  at: number;
}

/**
 * Where each word of `text` sits, given the words an engine timed.
 *
 * Matched forward from a moving cursor rather than by `indexOf` from the top:
 * engines report words in the order they are spoken, and a word that repeats
 * inside one sentence has to map to the occurrence being spoken rather than to
 * the first one.
 *
 * A word the text does not contain is dropped instead of guessed at — an engine
 * that normalises numbers or expands an abbreviation reports words that were
 * never on the page, and inventing an offset would wash the wrong characters.
 */
export function wordCues(text: string, words: readonly { at: number; text: string }[]): WordCue[] {
  const cues: WordCue[] = [];
  let cursor = 0;
  for (const word of words) {
    if (word.text === "") continue;
    const at = text.indexOf(word.text, cursor);
    if (at < 0) continue;
    cursor = at + word.text.length;
    cues.push({ at: word.at, start: at, end: cursor });
  }
  return cues;
}

/**
 * Splits a chapter (or a Kindle section) into utterance units, one per
 * sentence. Empty blocks are dropped: the voice has nothing to say and nothing
 * to wash.
 *
 * The reader's highlight level is deliberately not part of the cut. It decides
 * how much of the text the wash covers, not how the voice is fed, and a level
 * change must not recut the queue the voice is walking: the index it holds
 * would then land on a different run of the same text, which is exactly the
 * jump this avoids.
 */
/**
 * One request's ceiling for a spoken unit. `tts::MAX_TEXT_CHARS` is 1000 and
 * the export path leaves the same 100-character headroom for SSML escaping; a
 * single unpunctuated run longer than this used to fail validation and end the
 * whole read-aloud session, so readers pass this limit and get request-sized
 * units instead. Callers with their own cutter (AI answers prefer a
 * punctuation boundary) leave it unset and keep whole sentences.
 */
export const SPEECH_UNIT_MAX_CHARS = 900;

/** Anything a voice can say: a letter or a digit. A run of punctuation alone
 *  ("”", "……") is not speakable — Edge answers it with no audio at all, which
 *  used to end the whole read-aloud session with an error. */
const SPEAKABLE = /[\p{L}\p{N}]/u;

export function speechUnits(
  sources: readonly SpeechSource[],
  maxChars: number = Number.POSITIVE_INFINITY,
): SpeechUnit[] {
  const units: SpeechUnit[] = [];
  for (const source of sources) {
    if (source.text.trim() === "") continue;
    for (const span of sentenceSpans(source.text)) {
      const { text, start, end } = trimSpan(source.text.slice(span.start, span.end), span.start);
      if (text === "" || !SPEAKABLE.test(text)) continue;
      if (text.length <= maxChars) {
        units.push({ text, source: source.index, start, end });
        continue;
      }
      let cursor = 0;
      while (cursor < text.length) {
        let stop = Math.min(cursor + maxChars, text.length);
        // Never split a surrogate pair across two utterances.
        const code = text.charCodeAt(stop - 1);
        if (stop < text.length && code >= 0xd800 && code <= 0xdbff) stop -= 1;
        const piece = text.slice(cursor, stop);
        const lead = piece.length - piece.trimStart().length;
        const clean = piece.trim();
        if (clean !== "" && SPEAKABLE.test(clean)) {
          const from = start + cursor + lead;
          units.push({ text: clean, source: source.index, start: from, end: from + clean.length });
        }
        cursor = stop;
      }
    }
  }
  return units;
}

/**
 * Characters per second at rate 1, used to turn a text position into a clock.
 * Web Speech has no timeline to ask — `onboundary` gives characters, not
 * seconds — so both time labels are estimates from length. Tuned on Chinese
 * narration, which is what the default voice (Yunjian) speaks.
 */
const SPEECH_CPS = 5;

/** Estimated seconds of speech for `chars` characters at `rate`. */
export function speechSeconds(chars: number, rate: number): number {
  return Math.round(chars / (SPEECH_CPS * Math.max(rate, 0.1)));
}

/** `m:ss`, or `h:mm:ss` past an hour. Negative input clamps to zero. */
export function formatClock(seconds: number): string {
  const total = Math.max(Math.round(seconds), 0);
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  if (minutes < 60) return `${minutes}:${String(rest).padStart(2, "0")}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

/**
 * The utterance "read from here" lands on, plus how far into it the reader's
 * position sits.
 *
 * A reader who selects three words inside a sentence expects those three words
 * to be spoken first, not the whole sentence from its opening character — so
 * the caller trims `trim` characters off the head of the utterance it starts
 * on. `index` is `-1` when nothing follows the position (end of chapter).
 */
export function cursorAt(
  units: readonly SpeechUnit[],
  source: number,
  offset: number,
): { index: number; trim: number } {
  const index = units.findIndex(
    (unit) => unit.source > source || (unit.source === source && unit.end > offset),
  );
  if (index < 0) return { index: -1, trim: 0 };
  const unit = units[index]!;
  // A later block means the offset fell on text this queue never speaks (an
  // image placeholder, say); there is nothing inside a unit to trim.
  if (unit.source !== source) return { index, trim: 0 };
  return { index, trim: Math.max(0, offset - unit.start) };
}

/** The queue from `source`/`offset` on, with the first utterance trimmed to
 *  the reader's exact position (see `cursorAt`). Indices into `source` blocks
 *  are preserved, so the Kindle path can still map a unit back to its block. */
export function unitsFromOffset(
  units: readonly SpeechUnit[],
  source: number,
  offset: number,
): SpeechUnit[] {
  const { index, trim } = cursorAt(units, source, offset);
  if (index < 0) return [];
  const kept: SpeechUnit[] = units.slice(index);
  if (trim <= 0) return kept;
  // Units are already trimmed by `speechUnits`, so a head trim can never leave
  // nothing but whitespace behind.
  const first = kept[0]!;
  kept[0] = { ...first, text: first.text.slice(trim), start: first.start + trim };
  return kept;
}

/** Where the voice sits in its queue: characters already spoken and in total.
 *  Only the text is read, so the shell's player can hand over a plain list of
 *  strings rather than the units the reader built. */
export function queuePosition(
  units: readonly { text: string }[],
  index: number | null,
): { spoken: number; total: number } {
  let spoken = 0;
  let total = 0;
  units.forEach((unit, at) => {
    if (index !== null && at < index) spoken += unit.text.length;
    total += unit.text.length;
  });
  return { spoken, total };
}

/**
 * The utterance covering `chars` — the scrubber and both clocks run on
 * characters, since that is the only position Web Speech gives us. A thumb
 * placed by utterance index would sit where the track fill disagrees with it.
 */
export function unitAtChar(units: readonly { text: string }[], chars: number): number {
  let acc = 0;
  for (let i = 0; i < units.length; i++) {
    acc += units[i]!.text.length;
    if (chars < acc) return i;
  }
  return Math.max(units.length - 1, 0);
}

/** One utterance away from `at`, clamped to the queue — a transport step. */
export function stepIndex(units: readonly SpeechUnit[], at: number, dir: 1 | -1): number {
  return Math.max(0, Math.min(at + dir, units.length - 1));
}

/**
 * The neighbouring run of units from a different source block — "next
 * paragraph" / "previous paragraph" — or `-1` when there is none, which the
 * caller reads as "leave the voice where it is" rather than as a restart.
 *
 * Backwards goes to the *start* of the block before this one, the usual
 * "previous track" behaviour: rewinding to the middle of a paragraph would put
 * the voice a sentence in for no reason the reader can see.
 */
export function paragraphIndex(units: readonly SpeechUnit[], at: number, dir: 1 | -1): number {
  const source = units[at]?.source;
  if (source === undefined) return -1;
  if (dir === 1) {
    return units.findIndex((unit, index) => index > at && unit.source !== source);
  }
  let head = at;
  while (head > 0 && units[head - 1]!.source === source) head -= 1;
  if (head === 0) return -1;
  const previous = units[head - 1]!.source;
  let target = head - 1;
  while (target > 0 && units[target - 1]!.source === previous) target -= 1;
  return target;
}

/**
 * Where 回到阅读 lands with no reader mounted.
 *
 * A chapter alone opens the book at the chapter's saved position, not at the
 * sentence the voice is on: the paragraph the voice is reading has to ride in
 * the URL, because the new page's first layout consumes the pending landing
 * before the session-adoption effect can publish one.
 */
export function backToReadingUrl(
  bookId: string,
  chapterIdx: number,
  para: number | undefined,
): string {
  const at = para === undefined ? "" : `&para=${para}`;
  return `/reader?book=${encodeURIComponent(bookId)}&chapter=${chapterIdx}${at}`;
}
