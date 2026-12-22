import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { CaretDown, X } from "@phosphor-icons/react";

import { OverlayPortal } from "@/components/glass/overlay";
import { failedMessage, summarizeOutcomes } from "@/features/library/format";
import { DURATION, EASE_OUT, useMotion } from "@/lib/motion";
import type { ImportOutcome } from "@/types/ipc";

/** What the last import did, in the corner the progress card sat in. */
export function ImportSummary({
  outcomes,
  onClose,
}: {
  outcomes: ImportOutcome[];
  onClose: () => void;
}) {
  const duplicates = outcomes.filter(
    (o): o is Extract<ImportOutcome, { kind: "duplicate" }> => o.kind === "duplicate",
  );
  const failures = outcomes.filter(
    (o): o is Extract<ImportOutcome, { kind: "failed" }> => o.kind === "failed",
  );
  const [expanded, setExpanded] = useState(false);
  const m = useMotion();
  const detailTransition = m.reduce ? { duration: 0 } : { duration: DURATION.base, ease: EASE_OUT };

  return (
    <OverlayPortal>
      {/* 92% fill keeps white ink readable over bright covers in night mode
          while leaving the rim, specular wash and blur of liquid glass. */}
      <div className="glass-liquid fixed right-6 bottom-6 z-40 w-80 rounded-2xl p-4 [--liquid-density:92%]">
        <div className="flex items-start justify-between gap-2">
          <p className="text-text-1 text-sm font-medium">{summarizeOutcomes(outcomes)}</p>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="text-text-2 hover:text-text-1"
          >
            <X size={13} />
          </button>
        </div>
        {(duplicates.length > 0 || failures.length > 0) && (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
            className="text-text-2 hover:text-text-1 mt-1.5 flex items-center gap-1 text-xs"
          >
            {expanded ? "收起明细" : "查看明细"}
            <CaretDown
              size={11}
              className={`transition-transform ${m.reduce ? "duration-0" : "duration-200"} ${
                expanded ? "rotate-180" : ""
              }`}
            />
          </button>
        )}
        <AnimatePresence initial={false}>
          {expanded ? (
            <motion.div
              key="details"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={detailTransition}
              className="overflow-hidden"
            >
              <div className="max-h-80 space-y-3 overflow-y-auto pt-2 pr-1">
                {duplicates.length > 0 && (
                  /* Padding on the <li>, clamp on the inner span: WebKit leaks
                     a clipped line past the divider when both share an element. */
                  <ul className="divide-hairline divide-y">
                    {duplicates.map((outcome) => {
                      const title = outcome.title || outcome.path.split("/").pop() || outcome.path;
                      return (
                        <li
                          key={outcome.path}
                          className="py-1.5"
                          title={`${title}\n${outcome.path}`}
                        >
                          <span className="text-text-1 line-clamp-2 text-xs leading-relaxed break-all">
                            {title}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {failures.length > 0 && (
                  <ul className="text-danger divide-hairline divide-y text-xs">
                    {failures.map((outcome) => (
                      <li key={outcome.path} className="py-1.5 break-all">
                        {failedMessage(outcome)}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </motion.div>
          ) : (
            failures.length > 0 && (
              <motion.div
                key="preview"
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={detailTransition}
                className="overflow-hidden"
              >
                <ul className="space-y-2 pt-2">
                  {failures.slice(0, 3).map((outcome) => (
                    <li key={outcome.path} className="text-danger text-xs break-all">
                      {failedMessage(outcome)}
                    </li>
                  ))}
                </ul>
              </motion.div>
            )
          )}
        </AnimatePresence>
      </div>
    </OverlayPortal>
  );
}
