import { useEffect, useLayoutEffect, useRef } from "react";
import { animate, useMotionValue, useReducedMotion } from "motion/react";

import { EASE_OUT } from "@/lib/motion";

/** The two readings of an AI answer cross at this speed; shared so both cards
 *  fold at the same rhythm. */
export const FOLD_MS = 0.2;

/**
 * Measures a folding block before and after its content swaps, so a single
 * `animate` can carry the old height to the new one. The value returns to
 * `auto` at rest: a streamed answer keeps growing on its own afterwards, which
 * a pinned pixel height would freeze.
 */
export function useFoldHeight(expanded: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const animatedHeight = useMotionValue<number | "auto">("auto");
  const measured = useRef<number | null>(null);
  const wasExpanded = useRef(expanded);
  // The animation outlives unrelated re-renders (a TTS status tick, say). Only
  // a real switch — or unmount — stops it. Stopping on every effect cleanup
  // would freeze the height mid-travel.
  const running = useRef<ReturnType<typeof animate> | null>(null);
  const reduce = useReducedMotion();

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const next = element.scrollHeight;
    const switched = wasExpanded.current !== expanded;
    wasExpanded.current = expanded;
    const previous = measured.current;
    measured.current = next;
    if (!switched || previous === null || previous === next) return;

    running.current?.stop();
    animatedHeight.set(previous);
    running.current = animate(animatedHeight, next, {
      duration: reduce ? 0 : FOLD_MS,
      ease: EASE_OUT,
      onComplete: () => animatedHeight.set("auto"),
    });
  });

  useEffect(() => () => running.current?.stop(), []);

  return [ref, animatedHeight] as const;
}
