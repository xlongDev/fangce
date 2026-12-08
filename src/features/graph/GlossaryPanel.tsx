import { useState } from "react";
import { Check, Plus, Sparkle, Trash } from "@phosphor-icons/react";

import { AiErrorCard } from "@/components/common/AiErrorCard";
import { LiveHalo } from "@/components/glass/button";
import {
  useApplyGlossary,
  useDeleteGlossaryTerm,
  useGlossary,
  useSetGlossaryTerm,
  useSuggestGlossary,
} from "@/hooks/useGlossary";
import { cn } from "@/lib/cn";
import type { GlossaryTerm } from "@/types/ipc";

/**
 * One book's preferred renderings. The graph supplies candidate names; the
 * model only proposes translations, and the reader presses 应用 to make them
 * rules. Every translation in this book reads the same table afterwards.
 */
export function GlossaryPanel({ bookId }: { bookId: string }) {
  const terms = useGlossary(bookId);
  const suggest = useSuggestGlossary(bookId);
  const apply = useApplyGlossary(bookId);
  const setTerm = useSetGlossaryTerm(bookId);
  const deleteTerm = useDeleteGlossaryTerm(bookId);

  const [source, setSource] = useState("");
  const [target, setTarget] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());

  const rows = terms.data ?? [];
  const suggestions = suggest.data ?? [];
  const busy = apply.isPending || setTerm.isPending || deleteTerm.isPending;

  const ask = () => {
    suggest.mutate(undefined, {
      onSuccess: (found) => setPicked(new Set(found.map((row) => row.source))),
    });
  };

  const applyPicked = () => {
    const kept = suggestions.filter((row: GlossaryTerm) => picked.has(row.source));
    if (kept.length === 0) return;
    apply.mutate(kept, { onSuccess: () => suggest.reset() });
  };

  const add = () => {
    const from = source.trim();
    const to = target.trim();
    if (!from || !to) return;
    setTerm.mutate(
      { source: from, target: to },
      {
        onSuccess: () => {
          setSource("");
          setTarget("");
        },
      },
    );
  };

  const toggle = (name: string) => {
    const next = new Set(picked);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setPicked(next);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-hairline flex shrink-0 items-center gap-2 border-b px-3 py-2">
        <p className="text-text-3 min-w-0 flex-1 truncate text-[11px]">
          划词翻译会优先采用这里的译名
        </p>
        <button
          type="button"
          disabled={suggest.isPending}
          onClick={ask}
          className={cn(
            "focus-visible:focus-ring border-hairline hover:bg-surface-2 flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] transition-colors",
            // 霞: the label stays "生成中…" so this is still the generating
            // control, not an exit — the rim belongs here. The dim goes with
            // it; a running job's status is not shown at 50%.
            suggest.isPending ? "ai-live text-text-1" : "disabled:opacity-50",
          )}
        >
          {suggest.isPending ? <LiveHalo /> : null}
          <Sparkle size={12} />
          {suggest.isPending ? "生成中…" : "AI 建议"}
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {terms.isPending ? (
          <p className="text-text-3 text-[13px]">正在加载…</p>
        ) : rows.length === 0 ? (
          <div className="flex flex-col items-center px-4 py-8 text-center">
            <p className="text-text-3 text-[13px]">这本书还没有译名</p>
            <p className="text-text-3 mt-1.5 text-[12px] leading-relaxed">
              从知识图谱的专名生成建议，或在下面手动加一条。
            </p>
          </div>
        ) : (
          <ul className="space-y-1.5">
            {rows.map((row) => (
              <li
                key={row.source}
                className="border-hairline bg-surface-2 flex items-center gap-2 rounded-lg border px-2.5 py-2"
              >
                <span
                  className="text-text-1 min-w-0 flex-1 truncate text-[12.5px]"
                  title={row.source}
                >
                  {row.source}
                </span>
                <span className="text-text-3 text-[11px]">→</span>
                <span
                  className="text-text-1 min-w-0 flex-1 truncate text-[12.5px]"
                  title={row.target}
                >
                  {row.target}
                </span>
                <button
                  type="button"
                  aria-label={`删除 ${row.source}`}
                  disabled={busy}
                  onClick={() => deleteTerm.mutate(row.source)}
                  className="focus-visible:focus-ring rounded-md p-1 opacity-60 transition-opacity hover:opacity-100 disabled:opacity-30"
                >
                  <Trash size={13} />
                </button>
              </li>
            ))}
          </ul>
        )}

        {suggest.error && (
          <div className="mt-3">
            <AiErrorCard message={String(suggest.error)} />
          </div>
        )}

        {suggestions.length > 0 && (
          <div className="border-hairline mt-4 rounded-xl border p-2.5">
            <div className="mb-2 flex items-center justify-between">
              <p className="text-text-3 text-[11px]">AI 建议 · 勾选后应用</p>
              <button
                type="button"
                disabled={picked.size === 0 || apply.isPending}
                onClick={applyPicked}
                className="focus-visible:focus-ring bg-accent rounded-md px-2 py-1 text-[11px] font-medium text-white disabled:opacity-40"
              >
                {apply.isPending ? "应用中…" : `应用 ${picked.size} 条`}
              </button>
            </div>
            <ul className="space-y-1">
              {suggestions.map((row) => (
                <li key={row.source}>
                  <button
                    type="button"
                    onClick={() => toggle(row.source)}
                    className={cn(
                      "focus-visible:focus-ring flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-[12px] transition-colors",
                      picked.has(row.source) ? "bg-surface-2 text-text-1" : "text-text-3",
                    )}
                  >
                    <span
                      className={cn(
                        "flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border",
                        picked.has(row.source) ? "bg-accent border-accent" : "border-hairline",
                      )}
                    >
                      {picked.has(row.source) && <Check size={10} weight="bold" />}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{row.source}</span>
                    <span className="text-text-3">→</span>
                    <span className="min-w-0 flex-1 truncate">{row.target}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <div className="border-hairline shrink-0 border-t px-3 py-2.5">
        <div className="flex items-center gap-1.5">
          <input
            aria-label="原文"
            value={source}
            onChange={(event) => setSource(event.target.value)}
            placeholder="原文"
            className="border-hairline bg-surface-2 focus-visible:focus-ring min-w-0 flex-1 rounded-lg border px-2 py-1.5 text-[12px] outline-none"
          />
          <input
            aria-label="译名"
            value={target}
            onChange={(event) => setTarget(event.target.value)}
            placeholder="译名"
            className="border-hairline bg-surface-2 focus-visible:focus-ring min-w-0 flex-1 rounded-lg border px-2 py-1.5 text-[12px] outline-none"
          />
          <button
            type="button"
            aria-label="添加译名"
            disabled={!source.trim() || !target.trim() || busy}
            onClick={add}
            className="focus-visible:focus-ring bg-accent rounded-lg p-1.5 text-white disabled:opacity-40"
          >
            <Plus size={14} />
          </button>
        </div>
      </div>
    </div>
  );
}
