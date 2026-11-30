import { motion, useReducedMotion } from "motion/react";
import { CaretDown } from "@phosphor-icons/react";

import { EASE_OUT } from "@/lib/motion";
import { FOLD_MS } from "./useFoldHeight";

/**
 * The fold control both AI cards share. The caret turns half a revolution as
 * the answer opens, so the icon carries the state the 展开/收起 words did —
 * and the accessible name stays the same for screen readers.
 */
export function FoldToggle({ expanded, onClick }: { expanded: boolean; onClick: () => void }) {
  const reduce = useReducedMotion();
  return (
    <button
      type="button"
      aria-label={expanded ? "收起" : "展开"}
      aria-expanded={expanded}
      onClick={onClick}
      className="text-text-3 hover:text-text-1 focus-visible:focus-ring inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors"
    >
      <motion.span
        className="flex"
        animate={{ rotate: expanded ? 180 : 0 }}
        transition={{ duration: reduce ? 0 : FOLD_MS, ease: EASE_OUT }}
      >
        <CaretDown size={12} weight="bold" />
      </motion.span>
    </button>
  );
}
