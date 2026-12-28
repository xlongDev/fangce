import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

import { speechSources, unitAtOffset } from "@/features/reader/chapterText";
import type { FoliateHandle } from "@/features/reader/FoliateBookView";
import { rsvpTokens } from "@/features/reader/rsvp";
import {
  joinedText,
  paragraphAt,
  paragraphStart,
  type TextRange,
} from "@/features/reader/selection";
import {
  cursorAt,
  endsSentence,
  joinSentenceHalves,
  locateSelectionOffset,
  paragraphIndex,
  pdfWashNeedle,
  SPEECH_UNIT_MAX_CHARS,
  speechUnits,
  stepIndex,
  washSpan,
  type SpeechBoundary,
  type SpeechGranularity,
  type SpeechStatus,
  type SpeechTransport,
  type SpeechUnit,
  type WashSpan,
} from "@/features/reader/speech";
import { useSpeechVoices, type Tts } from "@/features/reader/tts";
import { defaultVoice, engineOf } from "@/features/reader/voice";
import { sessionNow, useSpeechSession } from "@/stores/speech";

/**
 * Read-aloud: the queue, the wash, and the transport over it.
 *
 * This is the whole of the reader's read-aloud layer except the two things
 * that belong to the reader itself — where the voice starts when the reader
 * taps the button (it is the page's geometry), and what "the chapter ended"
 * means (it is the page's navigation). Both come in as arguments.
 *
 * It does not own the engine binding either, and that is not an oversight:
 * `goTo` stops the voice on every chapter change, so the reader needs `stop`
 * before this layer can be built, while this layer needs the reader's
 * chapter-roll callback, which is built on top of `goTo`. Handing the binding
 * in is what breaks that cycle — the alternative was a callback hidden in a
 * ref, which is one more piece of invisible state in the exact place two
 * stale-closure bugs have already come from.
 *
 * What is left here is the part that has to move together: the queue and the
 * unit the voice is on decide the wash, the wash decides where the page
 * scrolls, and every transport action restarts the queue from the position the
 * voice holds. Split any of those off and the rest has to reach back for it.
 */

/** Speed reading's token list while it is closed: one shared empty array, so a
 *  closed overlay never looks like a new chapter to the run-reset effect. */
const NO_WORDS: string[] = [];

/** What the read-aloud layer cannot work out for itself. */
export interface ReadAloudOptions {
  /** The engine binding. See the note above on why it is passed in. */
  tts: Tts;
  /** Which renderer is on screen: the two paths queue up differently. */
  useFoliate: boolean;
  isPdf: boolean;
  /** Chapter (PDF page) on screen. Anchors the PDF continuous queue. */
  chapterIdx?: number;
  /** Paragraphs of the chapter on screen, wallpaper markers already blanked. */
  paragraphs: string[] | null;
  scrollRef: RefObject<HTMLDivElement | null>;
  foliateRef: RefObject<FoliateHandle | null>;
  /** The saved voice URI; `null` means "whatever the reader's default is". */
  storedVoice: string | null;
  /** Stored speech rate. The engine is kept in step with it, not the reverse. */
  rate: number;
  /** How much text the wash covers. */
  granularity: SpeechGranularity;
  /** Paragraph the shell put in the URL when it sent us back to a running
   *  voice. A landing hint only: it is not the wash's coordinate system. The
   *  chapter body can arrive several sentences after the click, so this
   *  paragraph may already be behind the voice — the unit the engine is on
   *  carries its own source and offsets, and those are what the page paints. */
  landingPara?: number | null;
  /** Persists a change the player made. */
  updateSettings: (patch: { speechRate?: number; speechVoiceURI?: string }) => void;
  /** The voice rolled off the end of a chapter, on the prose path. */
  onChapterEnd: () => void;
}

export interface ReadAloudControls {
  /** Session state, straight through for the player. */
  status: SpeechStatus;
  /** The unit the voice is on; `null` before the first one starts. */
  unit: number | null;
  error: string | null;
  loading: boolean;
  /** The voice actually used, resolved rather than stored. */
  voiceUri: string | null;
  /** The queue the voice is walking: prose sentences, or the section's blocks. */
  units: readonly SpeechUnit[];
  /** The wash the prose path paints, in the coordinates of its paragraph. */
  span: WashSpan | null;
  /** The same wash as a needle into a PDF page's own text layer, tagged with
   *  the 0-based page that owns it — the voice can be a page ahead of the one
   *  on screen while a continuous queue crosses a boundary. */
  pdfWash: { text: string; from: number; to: number; page: number } | null;
  /** Page owning the current voice unit in a continuous PDF session, else null. */
  pdfVoicePage: number | null;
  /** Last page appended to the continuous PDF queue, else null. */
  pdfTailPage: number | null;
  /** Extends the live PDF queue with one more page's speech units, without
   *  interrupting the voice. Edge only; a system voice rolls over instead. */
  appendPdfPage: (page: number, pageParagraphs: string[]) => void;
  /** Speed reading, which takes over the reading area while it is on. */
  rsvpOpen: boolean;
  /** The footer's one button: the same button closes the overlay. */
  toggleRsvp: () => void;
  /** The overlay's own way out. */
  closeRsvp: () => void;
  rsvpWords: string[];
  /** Play/pause: the transport's one button. */
  toggle: () => void;
  stop: () => void;
  /** One utterance. */
  step: (dir: 1 | -1) => void;
  /** One paragraph: the neighbouring run of units from a different block. */
  skip: (dir: 1 | -1) => void;
  seek: (index: number) => void;
  /** A rate or a voice the player changed. */
  applySettings: (change: { rate?: number; voice?: string }) => void;
  /** Brings the sentence being read back on screen, centred — what the shell's
   *  player asks for when the reader comes back to a page the voice has moved
   *  on from (see `SpeechTransport.reveal`). */
  reveal: () => void;
  /** 「朗读此处」: picks the voice up at the character the reader selected.
   *  For a PDF, `page` / `pageParagraphs` are the selection's own page — a
   *  two-page spread's right sheet or a scroll slot need not be `chapterIdx`. */
  speakFromSelection: (range: TextRange, page?: number, pageParagraphs?: string[]) => void;
  /**
   * Restarts the prose queue at its first unit. The reader's own
   * chapter-advance effect calls it once the new chapter has rendered, which is
   * why it is not private: the voice rolling into the next chapter is
   * navigation's frame to choose, not this layer's.
   */
  playFromStart: () => void;
}

export function useReadAloud({
  tts,
  useFoliate,
  isPdf,
  chapterIdx = 0,
  paragraphs,
  scrollRef,
  foliateRef,
  storedVoice,
  rate: storedRate,
  granularity,
  landingPara = null,
  updateSettings,
  onChapterEnd,
}: ReadAloudOptions): ReadAloudControls {
  // Destructured: each action is a stable `useCallback`, so the effects below
  // never re-fire when speech state changes.
  const {
    status,
    unit,
    boundary,
    error,
    loading,
    play,
    append,
    extendTail,
    stop,
    pause,
    resume,
    setRate,
    setVoice,
    boundaryAt,
  } = tts;

  // The voice actually used, resolved rather than stored: with nothing saved
  // the answer is the reader's default — Yunjian, which only the Edge service
  // has — and when that service is unreachable it degrades to a voice the
  // platform owns instead of going silent.
  const { voices } = useSpeechVoices();
  const voiceUri = useMemo(
    () => storedVoice ?? defaultVoice(voices, null)?.uri ?? null,
    [storedVoice, voices],
  );

  /** Speed reading's overlay — the one surface this layer still owns, now that
   *  the player itself lives in the shell (`TtsPlayer`). The card is opened from
   *  the reader's footer, the bar's cover and the reader's own shortcuts, which
   *  write `useSpeechSession` directly; nothing here has to know. */
  const [rsvpOpen, setRsvpOpen] = useState(false);

  /**
   * The queue as it stands in the session store.
   *
   * Read for one caller: `reveal` on a page that mounted *after* the voice
   * started. A Kindle queue is cut from the section's blocks and cannot be
   * rebuilt from anything on this side — the prose path recomputes its own
   * below — so the published copy is the only thing left of it, and it is the
   * same array the engine was handed.
   */
  const sessionUnits = useSpeechSession((state) => state.units);
  /** An answer is on the voice. The engine is shared, so its `unit` index now
   *  points into the answer's queue, not into this chapter's — everything
   *  below that maps an index back onto the page has to stand down. */
  const aiReading = useSpeechSession((state) => state.origin === "ai");

  /** One page's fragment inside a spoken utterance. A sentence cut across a
   *  PDF page boundary produces one utterance with two parts, so Edge synthesises
   *  it once (no sentence-final pause at the seam) while the wash and the page
   *  turn still switch at the word that crosses onto the next page. */
  interface PdfSpeechPart {
    page: number;
    paragraphs: string[];
    unit: SpeechUnit;
    /** Start of this part's text inside the utterance's spoken text. */
    offset: number;
  }
  interface PdfSpeechUtterance {
    text: string;
    parts: PdfSpeechPart[];
  }
  /** Utterances the live PDF voice is walking, in reading order — one per Edge
   *  request. Empty unless the voice is in continuous PDF mode. */
  const [pdfUtterances, setPdfUtterances] = useState<PdfSpeechUtterance[]>([]);
  /** Mirror of the state above for the append/stitch path: the engine call and
   *  the state update must agree on the same queue without side effects in a
   *  state updater (StrictMode-safe). */
  const pdfUtterancesRef = useRef<PdfSpeechUtterance[]>([]);
  const updatePdfUtterances = useCallback((next: PdfSpeechUtterance[]) => {
    pdfUtterancesRef.current = next;
    setPdfUtterances(next);
  }, []);

  const makePdfUtterances = useCallback(
    (page: number, pageParagraphs: string[]): PdfSpeechUtterance[] =>
      speechUnits(speechSources(pageParagraphs), SPEECH_UNIT_MAX_CHARS).map((at) => ({
        text: at.text,
        parts: [{ page, paragraphs: pageParagraphs, unit: at, offset: 0 }],
      })),
    [],
  );

  /** Stops the voice and clears the continuous queue together: a later page
   *  must never inherit unit indices from a queue the reader abandoned. */
  const stopBook = useCallback(() => {
    updatePdfUtterances([]);
    stop();
  }, [stop, updatePdfUtterances]);

  /**
   * Every way this reader starts the book's own voice.
   *
   * The footer button, a seek, a chapter roll-over and 「朗读此处」 all have to
   * take the session back from an answer before they speak: otherwise the
   * voice would be reading the book while the store still said `ai`, and the
   * page would neither follow nor wash it. Read off the store at call time
   * rather than from a render, so a click in the same frame as an answer's
   * session ending cannot see a stale origin.
   */
  const playBook = useCallback(
    (units: string[], from: number, onFinish?: () => void, trim?: number) => {
      const session = sessionNow();
      if (session.origin === "ai") session.endAi();
      // Passed through, not defaulted: `play`'s fourth argument is optional,
      // and a reader that only named three must still be seen to have named
      // three. A default here would add a `0` to every call and quietly
      // change the shape every transport test pins.
      if (trim === undefined) play(units, from, onFinish);
      else play(units, from, onFinish, trim);
    },
    [play],
  );

  /**
   * Starts a PDF continuous session on one page. The page's units are both
   * handed to `play` and held as the first entry of `pdfPages`, so `unit` can
   * always be mapped back to a page and its paragraphs as the voice walks on.
   */
  const startPdfPage = useCallback(
    (
      page: number,
      pageParagraphs: string[],
      from: number,
      onFinish?: () => void,
      trim?: number,
    ) => {
      const initial = makePdfUtterances(page, pageParagraphs);
      updatePdfUtterances(initial);
      const texts = initial.map((at) => at.text);
      if (trim === undefined) playBook(texts, from, onFinish);
      else playBook(texts, from, onFinish, trim);
    },
    [makePdfUtterances, updatePdfUtterances, playBook],
  );

  /**
   * Adds the next page to the live queue. Called while the voice is still on
   * an earlier page, so the Edge scheduler warms the boundary before the
   * playhead gets there and never sees `index >= texts.length`.
   *
   * When the page ends mid-sentence (「这看起来像」 / 「汽车生产链…」), the new
   * page's first sentence is stitched onto the last queued utterance instead of
   * starting a second request — one request, one continuous cadence.
   */
  const appendPdfPage = useCallback(
    (page: number, pageParagraphs: string[]) => {
      if (aiReading || status === "idle" || engineOf(voiceUri) !== "edge") return;
      const prev = pdfUtterancesRef.current;
      const last = prev[prev.length - 1];
      const lastPage = last?.parts[last.parts.length - 1]?.page;
      // Only contiguous pages extend a live queue: a stale fetch for a page
      // already passed must not splice into the middle of the voice's text.
      if (!last || lastPage === undefined || page !== lastPage + 1) return;
      const incoming = makePdfUtterances(page, pageParagraphs);
      if (incoming.length === 0) return;

      const first = incoming[0]!;
      const firstUnit = first.parts[0]?.unit;
      // Cap the join at the same per-request ceiling used by `speechUnits`.
      if (
        firstUnit &&
        !endsSentence(last.text) &&
        last.text.length + first.text.length <= SPEECH_UNIT_MAX_CHARS
      ) {
        const { text: joined, joiner } = joinSentenceHalves(last.text, first.text);
        const stitched: PdfSpeechUtterance = {
          text: joined,
          parts: [
            ...last.parts,
            {
              page,
              paragraphs: pageParagraphs,
              unit: firstUnit,
              offset: last.text.length + joiner.length,
            },
          ],
        };
        const rest = incoming.slice(1);
        if (
          extendTail(
            joiner + first.text,
            rest.map((at) => at.text),
          )
        ) {
          updatePdfUtterances([...prev.slice(0, -1), stitched, ...rest]);
          return;
        }
      }
      // The tail is already playing, so there is no way to join it any more;
      // append the new page as separate utterances instead of dropping it.
      updatePdfUtterances([...prev, ...incoming]);
      append(incoming.map((at) => at.text));
    },
    [aiReading, status, voiceUri, makePdfUtterances, extendTail, updatePdfUtterances, append],
  );

  // Read-aloud units for the prose path: the chapter split into sentences. The
  // foliate path builds its own from foliate's blocks, whose text lives in
  // another document. The reader's highlight level is not part of the cut (see
  // `speechUnits`), so changing it never recuts the queue under the voice.
  const speechQueue = useMemo(
    () => (useFoliate ? [] : speechUnits(speechSources(paragraphs ?? []), SPEECH_UNIT_MAX_CHARS)),
    [useFoliate, paragraphs],
  );
  // foliate units, exactly as foliate handed them out, so the follow effect can
  // resolve a unit index back to a block and a range inside the section. State
  // rather than a ref: the player renders their text as it comes in.
  const [foliateUnits, setFoliateUnits] = useState<SpeechUnit[]>([]);
  /** The page fragment the voice is inside, resolved from its position in the
   *  utterance. For a stitched cross-page sentence this switches mid-utterance,
   *  exactly at the word that crosses onto the next page. */
  const pdfPartAt = useCallback(
    (index: number | null, charIndex: number | null): PdfSpeechPart | undefined => {
      if (index === null) return undefined;
      const utterance = pdfUtterances[index];
      const first = utterance?.parts[0];
      if (!utterance || !first) return undefined;
      const at = charIndex ?? 0;
      for (let i = 0; i < utterance.parts.length; i += 1) {
        const part = utterance.parts[i]!;
        const next = utterance.parts[i + 1];
        if (at >= part.offset && (next === undefined || at < next.offset)) return part;
      }
      return first;
    },
    [pdfUtterances],
  );
  /** Paragraphs of the page a unit was cut from — not the page on screen, once
   *  a continuous PDF voice has walked ahead of the reader. */
  const paragraphsOfPage = useCallback(
    (page: number | null) =>
      page === null
        ? paragraphs
        : (pdfUtterances.flatMap((entry) => entry.parts).find((part) => part.page === page)
            ?.paragraphs ?? paragraphs),
    [pdfUtterances, paragraphs],
  );
  /** One synthetic `SpeechUnit` per engine utterance, for the player's clock,
   *  scrubber and current-sentence display. */
  const pdfUnits = useMemo<SpeechUnit[]>(
    () =>
      pdfUtterances.map((utterance) => {
        const first = utterance.parts[0]?.unit;
        return {
          text: utterance.text,
          source: first?.source ?? 0,
          start: first?.start ?? 0,
          end: first?.end ?? utterance.text.length,
        };
      }),
    [pdfUtterances],
  );
  const pdfQueueActive = pdfUtterances.length > 0;
  /** The engine's word position, independent of the wash's granularity.
   *
   *  `TtsHost` only publishes `boundary` as React state when the reader chose
   *  word-level highlighting, but a stitched cross-page sentence is ONE engine
   *  unit spanning two pages: at sentence granularity `unit` never changes at
   *  the seam, so the page turn and the wash have to follow the word listener
   *  instead. Only a change of page fragment (or every word at word level)
   *  moves state, so sentence-level reading is not re-rendered per word. */
  const [pdfSpot, setPdfSpot] = useState<SpeechBoundary | null>(null);
  useEffect(() => {
    if (!isPdf) return;
    let lastKey = "";
    return tts.onBoundary((spot) => {
      if (spot === null) {
        lastKey = "";
        setPdfSpot(null);
        return;
      }
      const parts = pdfUtterancesRef.current[spot.unit]?.parts;
      const partIndex =
        parts?.findIndex(
          (part, i) =>
            spot.charIndex >= part.offset &&
            (i === parts.length - 1 || spot.charIndex < parts[i + 1]!.offset),
        ) ?? -1;
      const key = `${spot.unit}:${partIndex}:${granularity === "word" ? spot.charIndex : ""}`;
      if (key === lastKey) return;
      lastKey = key;
      setPdfSpot(spot);
    });
  }, [tts, isPdf, granularity]);
  /** The queue the voice is walking: prose sentences, foliate blocks, or — for
   *  a continuous PDF session — every utterance appended so far. */
  const activeUnits = useFoliate ? foliateUnits : pdfQueueActive ? pdfUnits : speechQueue;
  const currentBoundary = pdfQueueActive
    ? pdfSpot?.unit === unit
      ? pdfSpot
      : null
    : boundary?.unit === unit
      ? boundary
      : null;
  const pdfVoicePage =
    isPdf && !aiReading && status !== "idle" && unit !== null
      ? (pdfPartAt(unit, currentBoundary?.charIndex ?? null)?.page ?? null)
      : null;
  const pdfTailPage =
    pdfUtterances.length > 0
      ? (pdfUtterances[pdfUtterances.length - 1]?.parts.at(-1)?.page ?? null)
      : null;

  /**
   * The utterance `tts.unit` actually names.
   *
   * The engine indexes the array `play()` was handed, and that array is
   * published to the session. A reader mounting after the voice started cuts
   * its own queue from the chapter body; when the two disagree, the published
   * copy is the one whose index is meaningful. Reading the local queue here
   * washes and follows a different paragraph than the one being spoken — the
   * page lands correctly by the `para` hint but then never follows the voice.
   * A continuous PDF queue has no local equivalent once the voice leaves the
   * page the reader opened, so `pdfUnits` is authoritative there.
   */
  const spokenAt = useCallback(
    (index: number | null) =>
      index === null
        ? undefined
        : pdfQueueActive
          ? pdfUnits[index]
          : (sessionUnits[index] ?? speechQueue[index]),
    [pdfQueueActive, pdfUnits, sessionUnits, speechQueue],
  );
  // 「朗读此处」 can start the voice inside a sentence: the first utterance is
  // spoken from the selected character on, so the wash has to begin where the
  // voice does instead of at the sentence's opening character.
  const [speechTrim, setSpeechTrim] = useState<{ unit: number; trim: number } | null>(null);
  // What the wash covers, in the coordinates of the paragraph the voice is
  // actually in: the sentence or the word the voice is on, or the whole
  // paragraph at that level (see `washSpan` for why nothing is washed until
  // the position arrives).
  //
  // `landingPara` marks a page the shell sent back to a voice that was already
  // running. That case cannot trust the fresh queue the way a first play can:
  // the engine's `unit` indexes the array it was handed when it started, the
  // chapter body arrives later, and the boundary on the voice belongs to the
  // frame before the navigation. Any one of those disagreeing used to leave
  // the page with no mark at all while the card still showed the sentence. On
  // a return the paragraph the voice is in is therefore settled first — from
  // the published unit, falling back to the paragraph carried in the URL —
  // and a whole paragraph is marked until the engine reports a word that
  // really belongs to this unit. A fresh play still waits for its word, so a
  // sentence never flashes before it is heard.
  const span = useMemo<WashSpan | null>(() => {
    if (aiReading || unit === null) return null;
    const at = spokenAt(unit);
    const head = speechTrim?.unit === unit ? speechTrim.trim : 0;

    if (landingPara !== null) {
      // The engine's own unit is authoritative for which paragraph is being
      // read. If its index no longer resolves on this page (the queue was cut
      // again on the way in), the paragraph the shell landed on is the one
      // fact that survives the trip, so use it instead of leaving the page
      // blank.
      const source = at?.source ?? landingPara;
      const block = paragraphs?.[source];
      if (block === undefined || block.trim() === "") return null;
      const wash =
        at !== undefined && currentBoundary !== null
          ? washSpan(unit, at, currentBoundary, granularity, head, block.length)
          : null;
      if (wash !== null) return { source, ...wash };
      return { source, start: 0, end: block.length };
    }

    if (!at) return null;
    if (pdfQueueActive) {
      // A stitched cross-page sentence has one engine `unit` but two page
      // fragments; the wash lives in the coordinates of the fragment the
      // voice is currently inside.
      const part = pdfPartAt(unit, currentBoundary?.charIndex ?? null);
      if (!part) return null;
      const local = currentBoundary
        ? {
            unit,
            charIndex: Math.max(0, currentBoundary.charIndex - part.offset),
            charLength: currentBoundary.charLength,
          }
        : null;
      const wash = washSpan(
        unit,
        part.unit,
        local,
        granularity,
        head,
        part.paragraphs[part.unit.source]?.length,
      );
      return wash === null ? null : { source: part.unit.source, ...wash };
    }
    const ownParagraphs = paragraphsOfPage(chapterIdx);
    const wash = washSpan(
      unit,
      at,
      boundary,
      granularity,
      head,
      ownParagraphs?.[at.source]?.length,
    );
    return wash === null ? null : { source: at.source, ...wash };
  }, [
    aiReading,
    unit,
    spokenAt,
    boundary,
    currentBoundary,
    granularity,
    speechTrim,
    paragraphs,
    paragraphsOfPage,
    pdfQueueActive,
    pdfPartAt,
    chapterIdx,
    landingPara,
  ]);
  // The PDF wash: the same span the prose path paints, expressed as a needle
  // inside the spoken text — the page anchors on the sentence (the two
  // extraction pipelines disagree on whitespace) and paints the span within it.
  // `page` follows the voice's own unit, so a wash can land on the next page
  // while the reader is still looking at the one before it.
  const pdfWash = useMemo(() => {
    if (aiReading || !isPdf || unit === null) return null;
    const part = pdfQueueActive ? pdfPartAt(unit, currentBoundary?.charIndex ?? null) : undefined;
    const at = part?.unit ?? spokenAt(unit);
    if (!at) return null;
    const page = part?.page ?? chapterIdx;
    const needle = pdfWashNeedle(
      span,
      at,
      part ? part.paragraphs[part.unit.source] : paragraphsOfPage(page)?.[at.source],
      granularity === "paragraph",
    );
    return needle === null ? null : { ...needle, page };
  }, [
    aiReading,
    isPdf,
    unit,
    spokenAt,
    span,
    paragraphsOfPage,
    pdfQueueActive,
    pdfPartAt,
    currentBoundary,
    chapterIdx,
    granularity,
  ]);

  /**
   * The section block an engine unit points at.
   *
   * A foliate view is mounted lazily; the blocks it speaks are collected by
   * `readFrom` only when *this* page starts the voice. A page that came back to
   * a voice that was already running has no blocks of its own yet, so a bare
   * `foliateUnits[unit]` is undefined and every wash below simply gives up —
   * the card shows the sentence while the page paints nothing. The engine's
   * index names the queue it was handed, and that queue was published to the
   * session, so it is the copy to fall back on until this page collects its
   * own blocks. `reveal` has always done exactly this; the follow and the word
   * narrowing must agree with it.
   */
  const foliateAt = useCallback(
    (index: number): SpeechUnit | undefined => foliateUnits[index] ?? sessionUnits[index],
    [foliateUnits, sessionUnits],
  );

  /**
   * Brings one unit of the section on screen — and washes it, except at word
   * level, where nothing is washed until the engine reports where it is (a
   * sentence that flashes before its word lands reads as a glitch).
   *
   * Shared by the follow effect and `reveal`: both are "go to this unit of the
   * Kindle path", and the one thing that must not drift between them is how
   * much of it gets washed.
   */
  const focusOn = useCallback(
    (handle: FoliateHandle, at: SpeechUnit) => {
      if (granularity === "word") {
        handle.clearTts();
        handle.focusUnit(at, null);
        return;
      }
      handle.focusUnit(
        at,
        granularity === "paragraph" ? "block" : { start: at.start, end: at.end },
      );
    },
    [granularity],
  );

  /**
   * Runs `then` against the section view once there is one.
   *
   * A Kindle view is mounted lazily and renders its section a frame after that,
   * so on a page that has just come back the handle is briefly absent. Every
   * other path here waits for a dependency to change; `reveal` cannot — nothing
   * changes while the voice holds still — so it looks a few times and gives up.
   * Collecting the section's blocks is a separate wait, and `readFrom` already
   * polls for that itself.
   */
  const whenFoliateReady = useCallback(
    function wait(then: (handle: FoliateHandle) => void, attempt = 0) {
      const handle = foliateRef.current;
      if (handle !== null) {
        then(handle);
        return;
      }
      if (attempt >= 12) return;
      window.setTimeout(() => wait(then, attempt + 1), 100);
    },
    [foliateRef],
  );
  // A page that came back from the player can mount before its foliate view.
  // The follow effect waits for that view instead of missing the unit — and
  // ignores a late arrival once the voice has moved on.
  const foliateFollowGen = useRef(0);
  useEffect(
    () => () => {
      foliateFollowGen.current += 1;
    },
    [],
  );

  // Both settings live in refs inside the engine, which is what lets the player
  // hand them over inside its own click and restart immediately (see
  // `applySettings`). These keep the engine in step with anything that changes
  // them another way — a resolved default voice, a stored rate read at launch —
  // without restarting a session nobody is listening to.
  useEffect(() => {
    setRate(storedRate);
  }, [storedRate, setRate]);

  useEffect(() => {
    setVoice(voiceUri);
  }, [voiceUri, setVoice]);

  /** The foliate wash for a unit: the word the engine last reported, in the
   *  block's own coordinates. `null` while the engine has not said where the
   *  voice is — the page still follows the voice, but nothing is washed, so a
   *  sentence never flashes before its word lands. */
  const foliateWashSpan = useCallback(
    (index: number, block: SpeechUnit) => washSpan(index, block, boundary, granularity),
    [granularity, boundary],
  );

  // Follow the voice: `nearest` only scrolls when the paragraph is fully out
  // of view, so skimming ahead is never yanked back. While an answer is on the
  // voice this effect must not run at all: the engine's index belongs to the
  // answer's queue, and treating it as a chapter position would scroll the
  // page to an unrelated sentence and wash the wrong words.
  useEffect(() => {
    if (aiReading) return;
    if (!useFoliate) {
      if (unit === null) return;
      const source = spokenAt(unit)?.source;
      if (source === undefined) return;
      scrollRef.current
        ?.querySelector(`[data-para-idx="${source}"]`)
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
      return;
    }
    // foliate: the read-aloud units are the section's own text blocks, and the
    // paginator both scrolls to one and washes it, so the line being read is
    // always visible. `null` means the voice stopped — drop the wash. A
    // word-level wash is not this effect's to paint: it lands with the
    // engine's first position report, below.
    const handle = foliateRef.current;
    if (unit === null) {
      handle?.clearTts();
      return;
    }
    const at = foliateAt(unit);
    if (!at) return;
    const gen = ++foliateFollowGen.current;
    whenFoliateReady((ready) => {
      if (gen !== foliateFollowGen.current) return;
      focusOn(ready, at);
    });
    // `granularity` is not listed: `focusOn` carries it, and it is what decides
    // how much of the unit gets washed.
  }, [
    aiReading,
    useFoliate,
    unit,
    spokenAt,
    foliateAt,
    scrollRef,
    foliateRef,
    focusOn,
    whenFoliateReady,
  ]);

  // Word-level narrowing: several of these land inside one sentence, so they
  // only re-wash the run — scrolling again for every word would jitter.
  useEffect(() => {
    if (aiReading || !useFoliate || granularity !== "word") return;
    if (unit === null || boundary?.unit !== unit) return;
    const at = foliateAt(unit);
    if (!at) return;
    const wash = foliateWashSpan(unit, at);
    if (wash) foliateRef.current?.paintSpan(at, wash);
  }, [aiReading, useFoliate, granularity, unit, boundary, foliateAt, foliateWashSpan, foliateRef]);

  /**
   * Follow a word that crosses onto the next page *inside* one sentence.
   *
   * `unit` only moves at an utterance boundary, so anchoring on it alone leaves
   * the old page up while the voice finishes a sentence on the next one. The
   * engine reports each word here without a React state update — a word at a
   * time is far too often to re-render the reader, and all this needs to know
   * is whether the current word is still on the page being shown.
   */
  useEffect(() => {
    if (aiReading || !useFoliate) return;
    return tts.onBoundary((spot) => {
      if (spot === null) return;
      const at = foliateAt(spot.unit);
      const handle = foliateRef.current;
      if (!at || !handle) return;
      const head = speechTrim?.unit === spot.unit ? speechTrim.trim : 0;
      const word = washSpan(spot.unit, at, spot, "word", head);
      if (word) handle.followUnit(at, word);
    });
  }, [tts, aiReading, useFoliate, foliateAt, speechTrim, foliateRef]);

  /**
   * Read-aloud for foliate books: one section at a time. foliate owns the
   * scrollport and the block list, so a finished section hands the voice to
   * the next one — there is no continuous chapter to walk like in prose.
   *
   * `fromSelection` starts at the sentence the reader picked instead of at the
   * first block on screen. `onFinish` is passed in rather than closed over so
   * the transport can reuse the section roll-over without capturing a stale
   * section.
   */
  // Consecutive empty sections crossed while rolling over. A chapter's plate
  // pages carry no speech units; they are not the end of the book. Bounded so
  // a malformed TOC cannot spin forever.
  const emptyRollRef = useRef(0);
  // Bumped on every `stop` and every new foliate queue. `readFrom` polls up to
  // 2 s for a section to mount; without this, a reader who stops mid-roll has
  // the voice resurrected when that poll finally resolves (DeepRead's
  // sectionTokenRef). A late callback from an abandoned queue must be inert.
  const foliateGenRef = useRef(0);
  const stopFoliate = useCallback(() => {
    foliateGenRef.current += 1;
    stop();
  }, [stop]);

  const readFoliateOnwards = useCallback(
    (onFinish: (from: number) => void, fromSelection = false, section?: number) => {
      const handle = foliateRef.current;
      if (!handle) return;
      const gen = ++foliateGenRef.current;
      const reading = fromSelection ? handle.readFromSelection(section) : handle.readFrom(section);
      void reading.then((units) => {
        if (gen !== foliateGenRef.current) return;
        const from = handle.ttsSection();
        if (from < 0) {
          stopFoliate();
          return;
        }
        // An empty queue here means the section has no words to speak (a
        // picture plate between chapters, or the book's very end). Roll on to
        // the next chapter rather than going idle in the middle of the book;
        // `goToNextChapter` resolves `null` only past the final entry, which
        // is where the voice genuinely stops. `bookEnd()` is not consulted:
        // following the voice scrolls foliate ahead of the queue being built.
        if (units.length === 0) {
          if (emptyRollRef.current >= 8) {
            emptyRollRef.current = 0;
            stopFoliate();
            return;
          }
          emptyRollRef.current += 1;
          onFinish(from);
          return;
        }
        emptyRollRef.current = 0;
        setFoliateUnits(units);
        playBook(
          units.map((at) => at.text),
          0,
          () => onFinish(from),
        );
      });
    },
    [playBook, stopFoliate, foliateRef],
  );

  /** The foliate roll-over: finish this chapter, hand the voice to the next.
   *  Named as a function expression so it can hand itself to `readFoliateOnwards`
   *  as the continuation while still being memoised: the restart below hangs
   *  off its identity, and a fresh one per render would rebuild that every
   *  time the voice moves.
   *
   *  `from` is the section the outgoing queue was cut from, captured at read
   *  time. Advancing from foliate's live `primaryIndex` is wrong: the voice's
   *  own follow scroll can move it into the next section mid-reading, which
   *  skips a section — or reports the book ended while a section is still
   *  queued. The jump itself is to the next *TOC chapter*, not the next spine
   *  section: a chapter's body is commonly followed by plate-only sections
   *  that are no chapter at all. */
  const continueFoliate = useCallback(
    async function roll(from?: number) {
      const handle = foliateRef.current;
      const at = from ?? handle?.ttsSection() ?? -1;
      if (!handle || at < 0) {
        stopFoliate();
        return;
      }
      const gen = foliateGenRef.current;
      const next = await handle.goToNextChapter(at);
      // Stopped while the target section was mounting: do not read on.
      if (gen !== foliateGenRef.current) return;
      if (next === null) {
        stopFoliate();
        return;
      }
      // Hand the *landing* section to the reader explicitly. Letting it fall
      // back to the live `primaryIndex` races with the follow scroll and is
      // the reason a roll used to read the plate page or repeat a chapter.
      readFoliateOnwards(roll, false, next);
    },
    [readFoliateOnwards, stopFoliate, foliateRef],
  );

  /**
   * The words speed reading flashes, cut once per run rather than per frame.
   *
   * Only cut while the overlay is open — the token list for a long chapter is
   * not something to hold for every reader who never opens it — and off the
   * same units read-aloud uses, so the two agree about what a chapter says.
   */
  const rsvpWords = useMemo(
    () => (rsvpOpen ? rsvpTokens(activeUnits.map((at) => at.text).join(" ")) : NO_WORDS),
    [rsvpOpen, activeUnits],
  );

  /**
   * Opens speed reading.
   *
   * A foliate book has no chapter-wide text on this side of the IPC — its
   * words live in section documents — so the units are asked of the reader
   * that has them, which hands back the section on screen. Starting where the
   * reader is looking is the right answer anyway: nobody opens speed reading
   * to go back to the top of the chapter.
   */
  const openRsvp = useCallback(() => {
    if (useFoliate) {
      void foliateRef.current?.readFrom().then((units) => {
        if (units.length > 0) setFoliateUnits(units);
      });
    }
    setRsvpOpen(true);
  }, [useFoliate, foliateRef]);

  /** The overlay's own way out, and the footer button when it is already on. */
  const closeRsvp = () => setRsvpOpen(false);

  const toggleRsvp = () => {
    if (rsvpOpen) {
      closeRsvp();
      return;
    }
    openRsvp();
  };

  /** Set when the voice changed while the voice was on hold: the utterance
   *  being held was spoken in the old one, so the transport restarts it instead
   *  of playing it out. A rate sets nothing here — see `applySettings`. */
  const restartOnResume = useRef(false);

  /**
   * Restarts the voice where it is, in the voice the engine has not applied.
   *
   * Both engines commit the clip they are speaking, so a new voice can only
   * reach the reader on a fresh utterance; restarting at the position the voice
   * has got to — not at the top of the sentence — is what makes the change land
   * now rather than at the next sentence. Picking a held voice up again runs
   * through here too, which is why a paused status is not a refusal.
   *
   * A *rate* deliberately does not come through here: it costs nothing to wait
   * one utterance for, and restarting would cost every clip already decoded.
   *
   * The highlight level needs none of this: it decides how much text the wash
   * covers, and the queue the voice walks is always cut per sentence.
   */
  const restartSpeech = useCallback(() => {
    if (status === "idle" || unit === null || !activeUnits[unit]) return;
    const head = speechTrim?.unit === unit ? speechTrim.trim : 0;
    const spot = boundaryAt();
    const trim = head + (spot !== null && spot.unit === unit ? spot.charIndex : 0);
    setSpeechTrim(trim > 0 ? { unit, trim } : null);
    playBook(
      activeUnits.map((at) => at.text),
      unit,
      useFoliate ? continueFoliate : onChapterEnd,
      trim,
    );
  }, [
    status,
    unit,
    speechTrim,
    activeUnits,
    boundaryAt,
    playBook,
    useFoliate,
    onChapterEnd,
    continueFoliate,
  ]);

  /**
   * The player's two settings, and the two different prices they have.
   *
   * A voice still only reaches the reader on a fresh utterance — both engines
   * commit the clip they are speaking — so it is handed to the engine and then
   * restarted at the position the voice has got to.
   *
   * A rate reaches the engine and stops there. It is applied to the samples as
   * they are scheduled, so the utterance in flight keeps the old one and the
   * next is stretched to the new: no request, no restart, and nothing decoded
   * is thrown away.
   */
  const applySettings = (change: { rate?: number; voice?: string }) => {
    if (change.rate !== undefined) {
      updateSettings({ speechRate: change.rate });
      setRate(change.rate);
    }
    if (change.voice !== undefined) {
      updateSettings({ speechVoiceURI: change.voice });
      // Crossing engines cannot hand a queue over: `useTts` ends the session
      // rather than carrying on in a voice the reader just replaced.
      const crossed = engineOf(voiceUri) !== engineOf(change.voice);
      setVoice(change.voice);
      if (crossed) return;
    }
    // A rate needs no restart, and restarting for one is exactly what used to
    // make it slow. Nothing is synthesised with a rate any more — the engine
    // stretches on its way to the speaker (see `timeStretch`) — so the next
    // utterance simply carries it. Making it land now would mean throwing away
    // every clip already decoded, which is the stall this was.
    if (change.voice === undefined) return;
    // A voice that is on hold is restarted by the transport instead: the reader
    // gets the new setting when they pick the reading up again.
    if (status === "paused") {
      restartOnResume.current = true;
      return;
    }
    restartSpeech();
  };

  /** Jumps the voice to a unit — a transport step, or the scrubber. */
  const seek = (index: number) => {
    if (activeUnits.length === 0) return;
    const at = Math.max(0, Math.min(index, activeUnits.length - 1));
    // A transport jump always lands on an utterance boundary, so any head
    // trim left over from 「朗读此处」 no longer applies.
    setSpeechTrim(null);
    playBook(
      activeUnits.map((utterance) => utterance.text),
      at,
      useFoliate ? continueFoliate : onChapterEnd,
    );
  };

  /**
   * Brings the sentence being read back on screen, centred.
   *
   * The direction the follow effect does not cover. That one fires while the
   * voice moves; this one is asked for when the reader comes back to a page the
   * voice has walked on from — the shell's player asks through the transport,
   * because only the reader knows which renderer is on screen.
   *
   * `unit` is an index into the queue the *engine* was given. On the prose path
   * that queue is recomputed from the chapter's paragraphs, so the index still
   * means the same sentence; on the Kindle path it is not recomputable here, and
   * the published copy stands in — its `source` is the section's block index,
   * which is what `focusUnit` maps through, so the block is right even when the
   * list it was read from is not.
   */
  const reveal = useCallback(() => {
    if (unit === null) return;
    if (useFoliate) {
      const at = foliateAt(unit);
      if (!at) return;
      void whenFoliateReady((handle) => {
        // `readFrom` is the caller that collects the section's blocks, which
        // `focusUnit` resolves the unit's block through; its own return value
        // is the queue from the first visible block, which is not what this
        // wants and is dropped. It polls, so a section still rendering is fine.
        void handle.readFrom().then(() => focusOn(handle, at));
      });
      return;
    }
    // Prose and CBZ share this branch; a PDF paints the chapters as pages and
    // no paragraph elements at all, so there is nothing here to scroll to. It
    // costs nothing: a PDF's chapter *is* the picture the voice is on, and
    // landing on the chapter is landing on the place.
    const source = spokenAt(unit)?.source;
    if (source === undefined) return;
    scrollRef.current
      ?.querySelector(`[data-para-idx="${source}"]`)
      ?.scrollIntoView({ block: "center" });
  }, [unit, useFoliate, foliateAt, focusOn, whenFoliateReady, spokenAt, scrollRef]);

  /** One utterance. */
  const step = (dir: 1 | -1) => {
    if (unit === null) return;
    seek(stepIndex(activeUnits, unit, dir));
  };

  /** One paragraph: the neighbouring run of units from a different block. The
   *  index maths lives in `speech.ts`, because the shell's player walks the same
   *  queue when no reader is there to walk it for them. */
  const skip = (dir: 1 | -1) => {
    if (unit === null || activeUnits.length === 0) return;
    const target = paragraphIndex(activeUnits, unit, dir);
    if (target >= 0) seek(target);
  };

  /**
   * Where the voice starts when the reader taps read-aloud: the paragraph on
   * screen, not the top of the chapter. A scrolled pane and a page column both
   * put the visible paragraph inside the scrollport's box, so one hit test
   * covers either layout. A PDF has no paragraph elements — its chapter *is*
   * the page on screen, so starting at zero is already the right page.
   */
  const unitAtView = (): number => {
    const el = scrollRef.current;
    const blocks = paragraphs ?? [];
    const pane = el?.getBoundingClientRect();
    if (!el || !pane) return 0;
    for (const node of el.querySelectorAll<HTMLElement>("[data-para-idx]")) {
      const box = node.getBoundingClientRect();
      if (
        box.bottom > pane.top + 4 &&
        box.top < pane.bottom &&
        box.right > pane.left &&
        box.left < pane.right
      ) {
        const idx = Number(node.dataset.paraIdx);
        return unitAtOffset(speechQueue, blocks, paragraphStart(blocks, idx));
      }
    }
    return 0;
  };

  const toggle = () => {
    if (status === "playing") {
      pause();
      return;
    }
    if (status === "paused") {
      // A rate or voice changed while on hold: those only reach the voice on a
      // fresh utterance, so pick the reading up again instead of playing the
      // held one out at the settings it was spoken with.
      if (restartOnResume.current) {
        restartOnResume.current = false;
        restartSpeech();
        return;
      }
      resume();
      return;
    }
    if (useFoliate) {
      readFoliateOnwards(continueFoliate);
      return;
    }
    if (isPdf) {
      // PDF pages have their own extracted text; starting here anchors an
      // open-ended queue that the reader extends with the following pages.
      if (paragraphs) {
        setSpeechTrim(null);
        startPdfPage(chapterIdx, paragraphs, 0, onChapterEnd);
      }
      return;
    }
    if (speechQueue.length > 0) {
      setSpeechTrim(null);
      playBook(
        speechQueue.map((at) => at.text),
        unitAtView(),
        onChapterEnd,
      );
    }
  };

  /**
   * 「朗读此处」: the voice picks up at the character the reader selected and
   * reads on from there, rather than restarting the chapter or restarting the
   * sentence the selection sits in.
   *
   * `page` / `pageParagraphs` are the selection's own PDF page (from
   * `PendingSelection.chapterIdx`), which in a two-page spread can be the right
   * sheet while `chapterIdx` is the left one, and in scroll layout can be any
   * visible slot. Without them the selection is located against the displayed
   * page's text, fails to match, and falls back to its first sentence.
   */
  const speakFromSelection = (range: TextRange, page?: number, pageParagraphs?: string[]) => {
    if (useFoliate) {
      readFoliateOnwards(continueFoliate, true);
      return;
    }
    const targetPage = isPdf ? (page ?? chapterIdx) : chapterIdx;
    const blocks = pageParagraphs ?? (targetPage === chapterIdx ? paragraphs : null) ?? [];
    const queue = isPdf ? speechUnits(speechSources(blocks), SPEECH_UNIT_MAX_CHARS) : speechQueue;
    if (queue.length === 0) return;
    // A PDF selection is measured against pdf.js's text layer, not the prose
    // we speak; locate the quoted text in the extracted page instead.
    const offset = isPdf ? locateSelectionOffset(joinedText(blocks), range.text) : range.start;
    if (offset < 0) return;
    const paragraph = paragraphAt(blocks, offset);
    const { index, trim } = cursorAt(queue, paragraph, offset - paragraphStart(blocks, paragraph));
    if (index < 0) return;
    setSpeechTrim(trim > 0 ? { unit: index, trim } : null);
    if (isPdf) {
      startPdfPage(targetPage, blocks, index, onChapterEnd, trim);
      return;
    }
    playBook(
      queue.map((at) => at.text),
      index,
      onChapterEnd,
      trim,
    );
  };

  /**
   * The voice rolling into the next chapter: the new chapter's queue, from its
   * first unit. The reader calls this from the effect that applies the pending
   * position, so the voice restarts inside the same frame the body appears —
   * which is why it is not done here, off a signal of its own.
   *
   * The prose queue, not the active one: auto-advance is armed by `onChapterEnd`
   * and `onChapterEnd` is only ever a continuation on the prose path.
   */
  const playFromStart = useCallback(() => {
    if (isPdf) {
      // Auto-advance on a PDF happens only when the continuous queue is not
      // driving the voice (system voice, or append could not keep ahead), so
      // the new page starts a fresh queue anchored here.
      if (paragraphs) startPdfPage(chapterIdx, paragraphs, 0, onChapterEnd);
      return;
    }
    playBook(
      speechQueue.map((at) => at.text),
      0,
      onChapterEnd,
    );
  }, [isPdf, paragraphs, chapterIdx, startPdfPage, speechQueue, playBook, onChapterEnd]);

  /**
   * Lends this reader's transport to the shell's player.
   *
   * The bar and the card sit above the routes, so they cannot call these
   * directly — and they must not hold the closures either: `step` and `seek` are
   * rebuilt every render, and a stored copy would drive a queue that no longer
   * exists. What is published is one stable wrapper per call over a ref that is
   * refreshed each render, so the player always reaches the current reader and
   * the store is written exactly twice: mounted, and gone.
   */
  const latest = useRef<SpeechTransport>({
    toggle: () => {},
    step: () => {},
    skip: () => {},
    seek: () => {},
    applySettings: () => {},
    reveal: () => {},
  });
  useEffect(() => {
    latest.current = { toggle, step, skip, seek, applySettings, reveal };
  });
  const setControls = useSpeechSession((state) => state.setControls);
  const publishSession = useSpeechSession((state) => state.publish);
  useEffect(() => {
    // An answer's session must not borrow this reader's transport: its next /
    // scrubber would land on a chapter that is not what the voice is reading.
    // The player's own detached transport uses the published answer units.
    if (aiReading) return;
    setControls({
      toggle: () => latest.current.toggle(),
      step: (dir) => latest.current.step(dir),
      skip: (dir) => latest.current.skip(dir),
      seek: (at) => latest.current.seek(at),
      applySettings: (change) => latest.current.applySettings(change),
      reveal: () => latest.current.reveal(),
    });
    // Gone means "the voice plays on alone", not "stop": the player behind the
    // bar still drives the engine, it just cannot roll into the next chapter.
    return () => setControls(null);
  }, [setControls, aiReading]);
  // The queue the player's clocks and scrubber run on. Published rather than
  // worked out again up there: the engine knows where the voice is, but only the
  // reader knows what the utterances are.
  //
  // An empty queue is never news. A page that mounted *after* the voice started
  // has nothing of its own to publish yet — the Kindle path has no way to
  // rebuild the section's queue until it collects the blocks — and overwriting
  // the published copy would take the clock, the scrubber and the「回到阅读」
  // landing down with it. So the copy stands until there is something to say.
  useEffect(() => {
    if (aiReading || activeUnits.length === 0) return;
    publishSession({ units: activeUnits });
  }, [aiReading, activeUnits, publishSession]);

  return {
    status,
    unit,
    error,
    loading,
    voiceUri,
    units: activeUnits,
    span,
    pdfWash,
    pdfVoicePage,
    pdfTailPage,
    appendPdfPage,
    rsvpOpen,
    toggleRsvp,
    closeRsvp,
    rsvpWords,
    toggle,
    stop: useFoliate ? stopFoliate : stopBook,
    step,
    skip,
    seek,
    applySettings,
    reveal,
    speakFromSelection,
    playFromStart,
  };
}
