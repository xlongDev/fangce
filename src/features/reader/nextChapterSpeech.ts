/**
 * Cross-chapter read-aloud warm-up.
 *
 * Rolling into the next chapter stops the engine, which drops its in-memory
 * clips, so the first sentence of every chapter used to pay a fresh Edge round
 * trip (about 1.8s on a real book). The Rust disk cache outlives that stop, so
 * synthesising the next chapter's opening sentences just before the roll-over
 * turns that first request into a cache hit. Prefetch failures are ignored:
 * the next chapter still works the slow way.
 */

import { useEffect, useRef } from "react";

import { ipc } from "@/lib/ipc";

import { speechSources } from "./chapterText";
import { SPEECH_UNIT_MAX_CHARS, speechUnits } from "./speech";
import { edgeVoiceId, engineOf } from "./voice";

/** How many opening units of the next chapter to warm. One covers the first
 *  sentence; two covers a chapter that opens with a short heading-like line. */
const OPENING_UNITS = 2;

/** The first spoken units of a chapter's display paragraphs. */
export function openingSpeechTexts(paragraphs: readonly string[]): string[] {
  return speechUnits(speechSources([...paragraphs]), SPEECH_UNIT_MAX_CHARS)
    .slice(0, OPENING_UNITS)
    .map((unit) => unit.text);
}

/** The id `ttsEdgeSpeak` expects for an Edge/custom voice, or `null` for a
 *  system voice that needs no network. */
export function speechVoiceId(voiceUri: string | null): string | null {
  return voiceUri !== null && engineOf(voiceUri) === "edge" ? edgeVoiceId(voiceUri) : null;
}

/** Warms the disk cache with a chapter's opening utterances. Failures are
 *  ignored: the chapter still plays the slow way when its turn comes. */
export function warmSpeechTexts(voiceUri: string | null, texts: readonly string[]): void {
  const voiceId = speechVoiceId(voiceUri);
  if (voiceId === null) return;
  for (const text of texts) {
    void ipc.ttsEdgeSpeak(text, voiceId).catch(() => {});
  }
}

/**
 * Warms the disk cache with the next chapter's opening sentences while the
 * current chapter is finishing.
 *
 * `key` identifies the chapter being warmed (e.g. `bookId:chapterIdx`);
 * `paragraphs` are that chapter's display paragraphs (wallpaper blanked, 简繁
 * applied) so the cached key matches what playback will ask for. Only the
 * Edge/custom engine can be prefetched this way; system voices need no network.
 */
export function useNextChapterSpeech(
  active: boolean,
  key: string | null,
  voiceUri: string | null,
  paragraphs: readonly string[] | null,
): void {
  const warmed = useRef<string | null>(null);
  const voiceId = speechVoiceId(voiceUri);
  const stamp = key !== null && voiceId !== null ? `${key}|${voiceId}` : null;

  useEffect(() => {
    if (!active || stamp === null || paragraphs === null || voiceId === null) return;
    if (warmed.current === stamp) return;
    const texts = openingSpeechTexts(paragraphs);
    if (texts.length === 0) return;
    // Marked before the requests go out so the next unit's render does not
    // start a duplicate warm; a failed warm is simply left for the real
    // chapter start to retry.
    warmed.current = stamp;
    warmSpeechTexts(voiceUri, texts);
  }, [active, stamp, voiceId, paragraphs, voiceUri]);
}
