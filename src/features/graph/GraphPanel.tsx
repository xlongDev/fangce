import { useState } from "react";
import { ArrowUUpLeft } from "@phosphor-icons/react";

import { AiErrorCard } from "@/components/common/AiErrorCard";
import { LiveHalo } from "@/components/glass/button";
import { AiSpeechButton } from "@/components/common/AiSpeechButton";
import { AiSpeechText } from "@/components/common/AiSpeechText";
import { SpectrumBar } from "@/components/common/SpectrumBar";
import { useAiChat, useAiConfig } from "@/hooks/useAi";
import { useCharacterBio, useGraphBuild, useGraphQuery, useGraphStatus } from "@/hooks/useGraph";
import { cn } from "@/lib/cn";
import { PortraitCard } from "@/features/graph/PortraitCard";
import { neighbors } from "@/features/graph/neighbors";
import type { GraphEntity, GraphProgress, GraphRelation } from "@/types/ipc";

/** The kinds the extractor is asked for, in the order a reader looks for them.
 *
 *  A book's graph is mostly places and objects, and the reader who opens this
 *  panel usually wants the people. A flat list sorted by mentions put 地点 and
 *  物品 between 人物 and pushed the characters off the first screen — so the
 *  kinds are a filter, and 人物 is what it opens on.
 */
const KINDS = ["人物", "地点", "组织", "物品", "概念"] as const;
const OTHER = "其他";

function kindOf(entity: GraphEntity): string {
  const kind = entity.kind.trim();
  return kind === "" ? OTHER : kind;
}

/** Where a kind sorts: the asked-for ones in order, everything else after. */
function rankOf(kind: string): number {
  const index = KINDS.indexOf(kind as (typeof KINDS)[number]);
  return index === -1 ? KINDS.length : index;
}

/** Entities grouped by kind, in reading order, with the unexpected kinds last. */
function groupByKind(entities: GraphEntity[]): { kind: string; items: GraphEntity[] }[] {
  const buckets = new Map<string, GraphEntity[]>();
  for (const entity of entities) {
    const kind = kindOf(entity);
    const bucket = buckets.get(kind);
    if (bucket) bucket.push(entity);
    else buckets.set(kind, [entity]);
  }

  return [...buckets.entries()]
    .map(([kind, items]) => ({ kind, items }))
    .toSorted((a, b) => rankOf(a.kind) - rankOf(b.kind) || a.kind.localeCompare(b.kind, "zh"));
}

/**
 * Live build state. `null` means the first event has not arrived yet — the
 * button has already flipped to 抽取中, but Rust is still reading chapters and
 * four concurrent calls have to finish before anything is emitted. A bare
 * "0/N" there reads as a stalled bar; "正在准备抽取…" says what is happening.
 */
function BuildProgressLine({ progress }: { progress: GraphProgress | null }) {
  const percent =
    progress && progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;
  const parts: string[] = [];
  if (progress) {
    parts.push(`已完成 ${progress.done}/${progress.total} 章`);
    if (progress.reused > 0) parts.push(`复用 ${progress.reused} 章`);
    if (progress.usage) parts.push(`输入 ${progress.usage.input.toLocaleString()} token`);
  }

  return (
    <div className="w-full">
      <div className="text-text-3 mb-1.5 flex items-baseline justify-between gap-2 text-[11.5px]">
        <span className="truncate">{parts.join(" · ") || "正在准备抽取…"}</span>
        {progress && progress.total > 0 && (
          <span className="shrink-0 tabular-nums">{percent}%</span>
        )}
      </div>
      <SpectrumBar
        percent={percent}
        label="图谱抽取进度"
        className="h-1.5"
        // Four chapters run at once, so "第 N 章" is not a cursor — but naming
        // the one that just settled explains why the count can jump by four.
        title={progress?.chapterIdx != null ? `刚完成第 ${progress.chapterIdx + 1} 章` : undefined}
      />
    </div>
  );
}

/** The knowledge-graph drawer: build it, browse entities, follow relations. */
export function GraphPanel({
  bookId,
  currentIdx,
  onOpenChapter,
  onAskAbout,
}: {
  bookId: string;
  /** The reader's position, inclusive. Only used when 防剧透 is on. */
  currentIdx: number;
  onOpenChapter: (chapterIdx: number) => void;
  /** Hands the character to the assistant. `undefined` hides the button. */
  onAskAbout?: (name: string) => void;
}) {
  const [selected, setSelected] = useState<GraphEntity | null>(null);
  /** `null` means "whatever the graph suggests", not "all" — the fallback
   *  below decides, and an explicit 全部 is its own value. */
  const [picked, setPicked] = useState<string | null>(null);
  const config = useAiConfig();
  const spoilerSafe = config.data?.spoilerSafe ?? false;
  const maxChapter = spoilerSafe ? currentIdx : null;
  const status = useGraphStatus(bookId);
  const view = useGraphQuery(bookId, selected?.name ?? null, maxChapter);
  // The list is what this panel opened on, so this key is already cached and
  // asking again costs no request. It is the only map from a relation's bare
  // name back to the full entity the card needs when the reader walks to it.
  const allEntities = useGraphQuery(bookId, null, maxChapter);
  const build = useGraphBuild(bookId);

  if (status.isPending || view.isPending) {
    return <p className="text-text-3 px-4 py-3 text-[13px]">正在加载…</p>;
  }

  const building = build.build.isPending;
  const empty = (status.data?.entities ?? 0) === 0;

  if (empty && selected === null) {
    const model = status.data?.model ?? "";
    // No model, no graph — and that is a failure the reader has to be told
    // about, not a grey line they have to read. The same card the guide shows
    // for the same reason, with the backend's own sentence for it
    // (`commands::ai::NOT_CONFIGURED`) so the toast and the panel agree.
    if (!model) {
      return (
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          <AiErrorCard message="还没有配置 AI 模型，先到设置里填写接口地址与模型名称" />
          <p className="text-text-3 mt-3 text-[12.5px] leading-relaxed">
            AI 逐章读正文，抽出人物、地点与它们之间的关系。
          </p>
        </div>
      );
    }
    return (
      <div className="flex min-h-0 flex-1 flex-col justify-center px-5 py-6 text-center">
        <p className="text-text-1 text-[13px] leading-relaxed">这本书还没有知识图谱。</p>
        <p className="text-text-3 mt-1.5 text-[12.5px] leading-relaxed">
          点下面开始抽取：AI 会逐章读取正文，整理人物、地点与它们之间的关系。
        </p>
        <div className="mx-auto mt-4 flex w-[140px] flex-col items-center gap-2.5">
          <button
            type="button"
            onClick={() => (building ? build.cancel() : build.build.mutate())}
            className={cn(
              "glass-liquid focus-visible:focus-ring w-full rounded-full px-4 py-1.5 text-xs font-medium transition-colors hover:opacity-90",
              // 霞: the accent steps back while the model reads and the ramp
              // owns the edge; the dim goes with it, because this button is a
              // status readout for as long as it says 停止.
              building ? "ai-live text-text-1" : "text-accent",
            )}
          >
            {building ? <LiveHalo /> : null}
            {building ? "停止" : "抽取全书"}
          </button>
          {building && <BuildProgressLine progress={build.progress} />}
        </div>
      </div>
    );
  }

  if (selected !== null) {
    const relations = view.data?.relations ?? [];
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="border-hairline flex items-center gap-2 border-b px-4 py-2.5">
          <button
            type="button"
            aria-label="返回实体列表"
            onClick={() => setSelected(null)}
            className="focus-visible:focus-ring text-text-3 hover:text-text-1 transition-colors"
          >
            <ArrowUUpLeft size={15} />
          </button>
          <div className="min-w-0">
            <p className="text-text-1 truncate text-[13px] font-medium">{selected.name}</p>
            <p className="text-text-3 truncate text-[11px]">
              {kindOf(selected)} · 提及 {selected.mentions} 次 · {relations.length} 条关系
            </p>
          </div>
          {onAskAbout && (
            <button
              type="button"
              onClick={() => onAskAbout(selected.name)}
              className="focus-visible:focus-ring border-hairline text-text-2 hover:text-accent ml-auto shrink-0 rounded-full border px-2.5 py-1 text-[11.5px] transition-colors"
            >
              问助手
            </button>
          )}
        </div>
        <NeighborStrip
          center={selected.name}
          relations={relations}
          entities={allEntities.data?.entities ?? []}
          onSelect={setSelected}
        />
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {spoilerSafe && (
            <p className="text-text-3 mb-3 text-[11px] leading-relaxed">
              防剧透已开启，只显示第 1–{currentIdx + 1} 章的关系。
            </p>
          )}
          <PortraitCard bookId={bookId} entity={selected} />
          <BioSection
            key={`${selected.name}:${maxChapter ?? "all"}`}
            bookId={bookId}
            name={selected.name}
            upto={maxChapter}
            hasModel={(status.data?.model ?? "") !== ""}
            canGenerate={relations.length > 0}
          />
          {relations.length === 0 ? (
            <p className="text-text-3 text-[13px] leading-relaxed">没有抽到与它相关的关系。</p>
          ) : (
            <ul className="space-y-3">
              {relations.map((relation) => (
                <li
                  key={`${relation.subject}-${relation.relation}-${relation.object}-${relation.chapterIdx}`}
                  className="border-hairline relative border-b pb-3 last:border-0 last:pb-0"
                >
                  {/* The row jumps to its chapter, so the speaker is a sibling
                      rather than a button inside a button. */}
                  <button
                    type="button"
                    onClick={() => onOpenChapter(relation.chapterIdx)}
                    className="focus-visible:focus-ring w-full rounded-md pr-8 text-left transition-colors"
                  >
                    <p className="text-text-1 text-[13px]">
                      {relation.subject} <span className="text-accent">{relation.relation}</span>{" "}
                      {relation.object}
                    </p>
                    {relation.evidence && (
                      <div className="[&_p]:text-text-3 mt-1 [&_p]:line-clamp-2 [&_p]:text-[12px] [&_p]:leading-relaxed">
                        <AiSpeechText
                          id={`evidence:${bookId}:${relation.subject}:${relation.object}:${relation.chapterIdx}`}
                          text={relation.evidence}
                        />
                      </div>
                    )}
                    <p className="text-text-3 mt-1 text-[11px]">第 {relation.chapterIdx + 1} 章</p>
                  </button>
                  {relation.evidence && (
                    <AiSpeechButton
                      className="absolute top-0 right-0"
                      id={`evidence:${bookId}:${relation.subject}:${relation.object}:${relation.chapterIdx}`}
                      text={relation.evidence}
                      title="图谱证据"
                      chapter={`第 ${relation.chapterIdx + 1} 章`}
                      label="朗读这段证据"
                    />
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    );
  }

  const groups = groupByKind(view.data?.entities ?? []);
  const fallback = groups.some((group) => group.kind === "人物") ? "人物" : "all";
  const active = picked ?? fallback;
  const shown = active === "all" ? groups : groups.filter((group) => group.kind === active);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {building && (
        <div className="border-hairline border-b px-4 py-2">
          <BuildProgressLine progress={build.progress} />
        </div>
      )}
      <div className="border-hairline shrink-0 border-b px-4 py-2.5">
        <div className="mb-2 flex items-center justify-between">
          <p className="text-text-3 text-[11px]">
            {status.data?.entities} 个实体 · {status.data?.relations} 条关系
          </p>
          <button
            type="button"
            onClick={() => (building ? build.cancel() : build.build.mutate())}
            className={cn(
              "focus-visible:focus-ring shrink-0 rounded-md px-1.5 py-0.5 text-[12px] transition-colors",
              building ? "ai-live text-text-1" : "text-text-3 hover:text-text-1",
            )}
          >
            {building ? <LiveHalo /> : null}
            {building ? "停止" : "重新抽取"}
          </button>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <FilterChip
            label="全部"
            count={view.data?.entities.length ?? 0}
            active={active === "all"}
            onClick={() => setPicked("all")}
          />
          {groups.map((group) => (
            <FilterChip
              key={group.kind}
              label={group.kind}
              count={group.items.length}
              active={active === group.kind}
              onClick={() => setPicked(group.kind)}
            />
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {shown.map((group) => (
          <section key={group.kind} className="mb-3 last:mb-0">
            {active === "all" && <p className="text-text-3 mb-1.5 text-[11px]">{group.kind}</p>}
            <ul className="flex flex-wrap gap-2">
              {group.items.map((entity) => (
                <li key={entity.name}>
                  <button
                    type="button"
                    onClick={() => setSelected(entity)}
                    className="focus-visible:focus-ring glass text-text-1 hover:border-accent rounded-full border px-2.5 py-1 text-[12.5px] transition-colors"
                  >
                    {entity.name}
                    <span className="text-text-3 ml-1.5 text-[11px]">{entity.mentions}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}

/**
 * One entity's short bio. The relations above are the evidence; this is the
 * answer to "so who are they?". It lives in the detail view rather than on the
 * card wall so the reader has already picked a name before a model call is
 * offered, and so switching names starts a clean stream.
 *
 * A missing model, missing relations or a refused call stays quiet here — the
 * panel around it already says why the graph is thin.
 */
function BioSection({
  bookId,
  name,
  upto,
  hasModel,
  canGenerate,
}: {
  bookId: string;
  name: string;
  upto: number | null;
  hasModel: boolean;
  canGenerate: boolean;
}) {
  const saved = useCharacterBio(bookId, name, upto);
  const chat = useAiChat();
  const text = chat.text || saved.data || "";
  const shouldStop = chat.streaming;
  const speechId = `bio:${bookId}:${name}:${upto ?? "all"}`;

  return (
    <section className="border-hairline mb-3 border-b pb-3 last:border-0">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <p className="text-text-3 text-[11px]">人物小传</p>
        {shouldStop ? (
          <button
            type="button"
            onClick={chat.cancel}
            className="focus-visible:focus-ring text-text-3 hover:text-text-1 shrink-0 text-[11.5px] transition-colors"
          >
            停止
          </button>
        ) : (
          <button
            type="button"
            disabled={!hasModel || !canGenerate}
            onClick={() => chat.sendCharacterBio(bookId, name, upto)}
            className="focus-visible:focus-ring text-text-3 hover:text-text-1 shrink-0 text-[11.5px] transition-colors disabled:opacity-45"
          >
            {text ? "重新生成" : "生成小传"}
          </button>
        )}
      </div>
      {!canGenerate && (
        <p className="text-text-3 text-[11.5px] leading-relaxed">
          还没有可用的关系证据，先抽取图谱。
        </p>
      )}
      {text && (
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1 [&_p]:text-[12.5px] [&_p]:leading-relaxed">
            <AiSpeechText id={speechId} text={text} />
          </div>
          <AiSpeechButton
            id={speechId}
            text={text}
            title="人物小传"
            chapter={upto === null ? "全书" : `第 1–${upto + 1} 章`}
            disabled={shouldStop}
            streaming={shouldStop}
            label="朗读人物小传"
          />
        </div>
      )}
    </section>
  );
}

/** How many neighbours the strip names before it says how many it left out. */
const MAX_NEIGHBORS = 12;

/**
 * The other ends of a selected entity's relations, as a way to walk the graph
 * without going back to the list. A relation row can only jump to its chapter;
 * the other name it prints was plain text until this strip existed.
 *
 * A fixed order rather than a force-directed graph: the drawer is ~320px wide,
 * the backend hands over one entity's neighbourhood at a time, and a layout
 * that reshuffles on every open reads as jitter rather than structure.
 *
 * A neighbour missing from `entities` stays visible but cannot be clicked: a
 * chip that jumps nowhere is worse than a dimmed one. The full list is now
 * returned so this is rare — a manually-added entity whose name differs from
 * the relation's is the main case.
 */
function NeighborStrip({
  center,
  relations,
  entities,
  onSelect,
}: {
  center: string;
  relations: readonly GraphRelation[];
  entities: readonly GraphEntity[];
  onSelect: (entity: GraphEntity) => void;
}) {
  const all = neighbors(center, relations);
  if (all.length === 0) return null;
  const shown = all.slice(0, MAX_NEIGHBORS);
  const byName = new Map(entities.map((entity) => [entity.name, entity]));

  return (
    <section aria-label="关系邻居" className="border-hairline border-b px-4 py-2.5">
      <p className="text-text-3 mb-1.5 text-[11px]">相关 {all.length} 个实体</p>
      <div className="flex flex-wrap gap-1.5">
        {shown.map((neighbor) => {
          const entity = byName.get(neighbor.name);
          return (
            <button
              key={neighbor.name}
              type="button"
              disabled={entity === undefined}
              title={
                entity ? `${neighbor.sample} · ${neighbor.count} 条关系` : "这个实体不在当前列表里"
              }
              onClick={() => entity && onSelect(entity)}
              className="focus-visible:focus-ring border-hairline text-text-2 hover:border-accent hover:text-text-1 rounded-full border px-2.5 py-1 text-[11.5px] transition-colors disabled:opacity-45"
            >
              {neighbor.name}
              {neighbor.count > 1 && <span className="text-text-3 ml-1">{neighbor.count}</span>}
            </button>
          );
        })}
        {all.length > shown.length && (
          <span className="text-text-3 self-center text-[11px]">
            另有 {all.length - shown.length} 个
          </span>
        )}
      </div>
    </section>
  );
}

/** One kind in the filter row. The count is the whole point of it — a reader
 *  picks 人物 because it says how many there are. */
function FilterChip({
  label,
  count,
  active,
  onClick,
}: {
  label: string;
  count: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={
        active
          ? "bg-accent text-on-accent focus-visible:focus-ring rounded-full px-2.5 py-1 text-[11.5px] font-medium transition-colors"
          : "focus-visible:focus-ring border-hairline text-text-2 hover:text-text-1 rounded-full border px-2.5 py-1 text-[11.5px] transition-colors"
      }
    >
      {label}
      <span className={active ? "ml-1.5 opacity-70" : "text-text-3 ml-1.5"}>{count}</span>
    </button>
  );
}
