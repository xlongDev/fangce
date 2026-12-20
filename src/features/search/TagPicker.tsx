import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { AnimatePresence, motion } from "motion/react";
import { CaretDown, Check, Tag } from "@phosphor-icons/react";

import { GlassInput } from "@/components/glass/input";
import { searchTags } from "@/features/library/labelSearch";
import { cn } from "@/lib/cn";
import { useMotion } from "@/lib/motion";
import type { TagSummary } from "@/types/ipc";
import { markTagPicker } from "./tagPickerState";

type TagOption = { id: string | null; name: string; count: number | null };

/**
 * Several labels, searched the same way the tag shelf searches them.
 *
 * The trigger stays the size of the range segments it sits beside; the list
 * only exists while open. V1 is OR-only: 「科幻 or 历史」 is the question a
 * reader asks when they tag a book with both. AND needs a second choice in the
 * UI and a second meaning in the URL, which is not worth it yet.
 */
export function TagPicker({
  tags,
  values,
  onChange,
}: {
  tags: TagSummary[];
  values: string[];
  onChange: (ids: string[]) => void;
}) {
  const m = useMotion();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const listId = useId();

  const selected = tags.filter((tag) => values.includes(tag.id));
  const triggerLabel =
    selected.length === 0
      ? "标签"
      : selected.length === 1
        ? (selected[0]?.name ?? "标签")
        : `标签 · ${selected.length}`;
  const rows = useMemo<TagOption[]>(
    () => [{ id: null, name: "全部标签", count: null }, ...searchTags(tags, query)],
    [tags, query],
  );

  const close = useCallback(() => {
    setOpen(false);
    setQuery("");
    setActive(0);
  }, []);

  // A press away is an answer. Watching the document rather than blurring the
  // list, because focus falls to the body on a press in the dialog's padding.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open, close]);

  useEffect(() => {
    if (!open) return;
    markTagPicker(true);
    return () => markTagPicker(false);
  }, [open]);

  // Focus the search field once per opening. A refetch while the list is up
  // must not pull the caret back to the start of a half-typed label.
  const focusedOnce = useRef(false);
  useEffect(() => {
    if (!open) {
      focusedOnce.current = false;
      return;
    }
    if (focusedOnce.current) return;
    focusedOnce.current = true;
    inputRef.current?.focus();
  }, [open]);

  // Selecting a label is a tick, not a dismissal: the second label is why
  // multi-select exists. The footer says when the reader is done.
  const toggle = (id: string | null) => {
    if (id === null) {
      onChange([]);
      return;
    }
    onChange(values.includes(id) ? values.filter((value) => value !== id) : [...values, id]);
  };

  const move = (direction: 1 | -1) => {
    if (rows.length === 0) return;
    const next = (active + direction + rows.length) % rows.length;
    setActive(next);
    optionRefs.current[next]?.scrollIntoView({ block: "nearest" });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      triggerRef.current?.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      move(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Enter" && event.target === inputRef.current) {
      event.preventDefault();
      const row = rows[active];
      if (row) toggle(row.id);
    }
  };

  if (tags.length === 0) return null;

  return (
    <div ref={rootRef} className="relative min-w-0 shrink-0">
      <button
        ref={triggerRef}
        type="button"
        aria-label="检索标签"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => (open ? close() : setOpen(true))}
        className={cn(
          "glass press focus-visible:focus-ring text-text-2 hover:text-text-1 flex max-w-[150px] items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px]",
          selected.length > 0 && "text-text-1",
        )}
      >
        <Tag size={12} className="shrink-0" />
        <span className="truncate">{triggerLabel}</span>
        <motion.span
          aria-hidden
          animate={{ rotate: open ? 180 : 0 }}
          transition={m.tap}
          className="text-text-3 inline-flex shrink-0"
        >
          <CaretDown size={12} />
        </motion.span>
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: m.reduce ? 0 : -4, scale: m.reduce ? 1 : 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: m.reduce ? 0 : -4, scale: m.reduce ? 1 : 0.98 }}
            transition={m.panel}
            onKeyDown={onKeyDown}
            className="glass-2 shadow-panel border-hairline absolute top-full right-0 z-30 mt-1.5 w-52 rounded-2xl border p-1"
          >
            <div className="p-1">
              <GlassInput
                ref={inputRef}
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setActive(0);
                }}
                placeholder="搜索标签"
                aria-label="搜索标签"
                aria-controls={listId}
                className="h-7 text-[12px]"
              />
            </div>
            {values.length > 0 && (
              <p className="text-text-3 px-2.5 pt-1 pb-1 text-[11px]">任一标签匹配</p>
            )}
            <ul id={listId} aria-label="标签范围" className="max-h-56 overflow-y-auto">
              {rows.map((tag, index) => {
                const isSelected = tag.id === null ? values.length === 0 : values.includes(tag.id);
                return (
                  <li key={tag.id ?? "all"} role="presentation">
                    <button
                      id={`${listId}-${index}`}
                      ref={(el) => {
                        optionRefs.current[index] = el;
                      }}
                      type="button"
                      aria-pressed={isSelected}
                      onMouseEnter={() => setActive(index)}
                      onClick={() => toggle(tag.id)}
                      className={cn(
                        "press focus-visible:focus-ring flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px]",
                        index === active
                          ? "bg-surface-1 text-text-1"
                          : "text-text-2 hover:text-text-1",
                      )}
                    >
                      <span className="truncate">{tag.name}</span>
                      <span className="text-text-3 flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums">
                        {tag.count !== null && tag.count}
                        {isSelected && <Check size={13} className="text-accent" />}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            <div className="border-hairline mt-1 flex justify-end border-t px-2.5 py-1.5">
              <button
                type="button"
                onClick={() => {
                  close();
                  triggerRef.current?.focus();
                }}
                className="press focus-visible:focus-ring text-text-2 hover:text-text-1 rounded-full px-2 py-0.5 text-[11px]"
              >
                完成
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
