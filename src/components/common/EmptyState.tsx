import type { ReactNode } from "react";
import { motion } from "motion/react";

import { cn } from "@/lib/cn";
import { staggerDelay, useMotion } from "@/lib/motion";

interface EmptyStateProps {
  icon: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
  /**
   * Stage the glyph, copy and action in one after another. For an empty state
   * that *answers* an action — a search that matched nothing, where the reader
   * needs to see the way out — rather than a page that merely has no content.
   * Only opacity and transform move: the glyph's `glass` material keeps its
   * lit edge and shadow instead of repainting them every frame.
   */
  staged?: boolean;
}

/** A quiet, centered empty state used by features that ship in later phases. */
export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
  staged = false,
}: EmptyStateProps) {
  const m = useMotion();
  const step = (index: number) =>
    staged
      ? {
          initial: { opacity: 0, y: m.rise / 2 },
          animate: { opacity: 1, y: 0 },
          transition: { ...m.enter, delay: staggerDelay(index, m.stagger) },
        }
      : {};
  return (
    <motion.div
      initial={{ opacity: 0, y: m.rise }}
      animate={{ opacity: 1, y: 0 }}
      transition={m.enter}
      className={cn("flex h-full flex-col items-center justify-center px-6 text-center", className)}
    >
      {/* A warm halo behind the glyph, so the state reads as a deliberate
          pause rather than a page that failed to load. */}
      <motion.div {...step(0)} className="relative mb-5">
        <span aria-hidden className="bg-accent-soft absolute -inset-5 rounded-full blur-2xl" />
        <span className="glass text-text-2 relative flex h-14 w-14 items-center justify-center rounded-2xl">
          {icon}
        </span>
      </motion.div>
      <motion.h2 {...step(1)} className="text-text-1 text-base font-semibold">
        {title}
      </motion.h2>
      {description && (
        <motion.p
          {...step(2)}
          className="text-text-2 mt-1.5 max-w-[42ch] text-[13.5px] leading-relaxed"
        >
          {description}
        </motion.p>
      )}
      {action && (
        <motion.div {...step(3)} className="mt-5">
          {action}
        </motion.div>
      )}
    </motion.div>
  );
}
