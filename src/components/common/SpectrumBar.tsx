import type { CSSProperties } from "react";

import { cn } from "@/lib/cn";

export function SpectrumBar({
  percent,
  label,
  title,
  className,
  tone = "spectrum",
}: {
  /** 0–100. Clamped, so a backend that overshoots cannot paint past the end. */
  percent: number;
  /** Accessible name. The visible label lives in the row above it. */
  label: string;
  title?: string;
  /** Height comes from here (`h-1.5` in a dialog, `h-1` in a capsule). */
  className?: string;
  /**
   * Which of the app's two progress languages this bar speaks. The test is the
   * **shape of the product**, not the engine:
   *
   * `spectrum` — what the model makes is read *here*: an answer, a guide, a
   * chapter summary, a graph, a set of tag suggestions. The reader is waiting
   * for content to appear.
   *
   * `accent` — what the job makes leaves the app: an MP3 folder, a backup, a
   * shelf of rewritten fields. The bar only answers "how much longer", and
   * the buttons beside it are 暂停 / 停止 / 返回.
   *
   * Deliberately not "is there a model in the loop": audiobook export runs on
   * Edge's voices or on a `/audio/speech` endpoint the reader configured, so
   * that test would make the colour depend on a dropdown — the same button
   * changing hue with a setting, which no reader can learn. The product is a
   * file either way.
   */
  tone?: "spectrum" | "accent";
}) {
  const clamped = Math.max(0, Math.min(100, percent));
  return (
    <>
      <div aria-hidden="true" title={title} className={cn("spectrum-track", className)}>
        <div
          className={cn("spectrum-fill", tone === "accent" && "spectrum-fill--accent")}
          style={{ "--spectrum-progress": `${clamped}%` } as CSSProperties}
        />
      </div>
      <progress className="sr-only" aria-label={label} value={clamped} max={100} />
    </>
  );
}
