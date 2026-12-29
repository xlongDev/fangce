import { useState, type ReactNode } from "react";
import { CaretDown, Funnel } from "@phosphor-icons/react";

import { GlassButton } from "@/components/glass/button";
import { GlassInput } from "@/components/glass/input";
import { GlassMenu } from "@/components/glass/menu";
import { CHIP, CHIP_IDLE, CHIP_ON } from "@/features/library/chip";
import {
  NO_FILTERS,
  activeFilterCount,
  foldLanguage,
  toggleValue,
  type ShelfFilters,
} from "@/features/library/shelfQuery";
import { cn } from "@/lib/cn";
import type { BookFormat, Facet, LibraryFacets, ReadingStatus } from "@/types/ipc";

/**
 * The shelf's 筛选 panel: one chip per value, per dimension.
 *
 * The counts are not decoration. A panel of bare values makes the reader pick
 * blind, and the one thing a big library cannot afford is a filter that turns
 * out to lead nowhere. They come from `book.facets`, which counts each
 * dimension with its own filter cleared — so the value you are already using
 * never disappears, and the ones that would empty the grid read as zero.
 */

const STATUS_LABELS: Record<Exclude<ReadingStatus, "any">, string> = {
  // 未开始 rather than 未读: `progress <= 0` also covers a book that was opened
  // and closed again, and 未读 would be a lie about the second kind.
  unread: "未开始",
  reading: "在读",
  finished: "已读完",
};

const COVER_LABELS: Record<"has" | "none", string> = {
  has: "有封面",
  none: "无封面",
};

const SOURCE_LABELS: Record<"external" | "copied", string> = {
  external: "原地读",
  copied: "复制进书库",
};

/** How many publisher chips the closed section shows. Eight is about two
 *  wrapped rows in this panel — enough to read at a glance, short enough that
 *  the sections below it stay in the same scroll view. */
const COLLAPSED_PUBLISHERS = 8;

function Section({
  title,
  children,
  before,
  after,
}: {
  title: string;
  children: ReactNode;
  /** Outside the wrapping chip row, so a full-width field or a note is not
   *  itself laid out as a chip. */
  before?: ReactNode;
  after?: ReactNode;
}) {
  return (
    <div className="px-1 py-1.5">
      <p className="text-text-3 mb-1 text-[11px]">{title}</p>
      {before}
      <div className="flex flex-wrap gap-1">{children}</div>
      {after}
    </div>
  );
}

function OptionChip({
  on,
  count,
  onClick,
  children,
}: {
  on: boolean;
  /** `undefined` while the counts are still loading — then the chip stays live. */
  count?: number;
  onClick: () => void;
  children: ReactNode;
}) {
  // A zero count is still shown, but not offered: the value exists in the
  // library, it just has nothing left under the other filters. Hiding it would
  // look like the shelf lost books.
  const empty = count === 0 && !on;
  return (
    <button
      type="button"
      // The panel is a `role="menu"`, so its options are checkboxes rather than
      // plain buttons: a filter chip is a choice that stays open, which is
      // exactly what `menuitemcheckbox` describes.
      role="menuitemcheckbox"
      aria-checked={on}
      disabled={empty}
      onClick={onClick}
      className={cn(
        CHIP,
        "h-7 px-2.5",
        on ? CHIP_ON : CHIP_IDLE,
        empty && "cursor-not-allowed opacity-35 hover:bg-transparent",
      )}
    >
      <span className="max-w-48 truncate">{children}</span>
      {count !== undefined && <span className="text-text-3 tabular-nums">{count}</span>}
    </button>
  );
}

/** The count beside one value, or `undefined` while `facets` has not arrived. */
function countOf(list: Facet[] | undefined, value: string): number | undefined {
  return list?.find((facet) => facet.value === value)?.count;
}

export function ShelfFilterMenu({
  filters,
  onChange,
  facets,
  onCleanAuthors,
}: {
  filters: ShelfFilters;
  onChange: (next: ShelfFilters) => void;
  /** `undefined` until the first count comes back. */
  facets: LibraryFacets | undefined;
  /** Opens the confirm sheet that drops placeholder authors (Unknown / 未知 / 等). */
  onCleanAuthors?: () => void;
}) {
  const active = activeFilterCount(filters);
  // Local to the open panel: GlassMenu unmounts its children on close, so a
  // reopened panel starts folded with an empty field. No persistence to litter
  // the shelf's filter state with a view preference.
  const [publishersOpen, setPublishersOpen] = useState(false);
  const [publisherSearch, setPublisherSearch] = useState("");
  const toggleFormat = (format: BookFormat) =>
    onChange({ ...filters, formats: toggleValue(filters.formats, format) });
  const togglePublisher = (value: string) =>
    onChange({ ...filters, publishers: toggleValue(filters.publishers, value) });
  // A filter saved before folding shipped can still say `ZH-CN` or `zho`
  // while the facet now says `zh-cn` or `zh`. Fold both sides so the chip
  // stays checked and one click removes it instead of adding a second spelling.
  const toggleLanguage = (value: string) => {
    const folded = filters.languages.map(foldLanguage);
    onChange({ ...filters, languages: toggleValue(folded, foldLanguage(value)) });
  };

  const publishers = facets?.publishers ?? [];
  const publisherQuery = publisherSearch.trim().toLocaleLowerCase();
  const matches = publisherQuery
    ? publishers.filter((facet) => facet.value.toLocaleLowerCase().includes(publisherQuery))
    : publishers;
  // The fold keeps the first eight by count — the same order the backend sent.
  // A selected house below the fold still shows: a chip you picked and then
  // could not see again would be one you could not turn off.
  const visiblePublishers =
    publishersOpen || publisherQuery !== ""
      ? matches
      : [
          ...publishers.slice(0, COLLAPSED_PUBLISHERS),
          ...publishers
            .slice(COLLAPSED_PUBLISHERS)
            .filter((facet) => filters.publishers.includes(facet.value)),
        ];
  const hiddenCount = publishers.length - COLLAPSED_PUBLISHERS;

  return (
    <GlassMenu
      label="筛选书库"
      widthClass="w-72"
      // This panel floats over the cover grid, not over another pane. The fill
      // stays translucent so the covers behind it colour the glass — the whole
      // point of the liquid material — while 84% still keeps the labels legible
      // over bright artwork. Padding lives inside the scroll area so the rim
      // does not read as a second rectangle.
      panelClassName="glass-liquid shadow-panel p-0 [--liquid-density:84%] [--liquid-saturation:210%]"
      trigger={
        <GlassButton size="md">
          <Funnel size={15} weight={active > 0 ? "fill" : "regular"} />
          筛选
          {active > 0 && (
            // Same liquid material as the tag rail's selected count. One badge
            // on a glass button, so the backdrop blur has something to sample.
            <span className="glass-accent-liquid flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-medium tabular-nums">
              {active}
            </span>
          )}
        </GlassButton>
      }
    >
      <div className="max-h-[min(70vh,540px)] overflow-y-auto px-1.5 pt-1.5">
        <Section title="阅读状态">
          {(["unread", "reading", "finished"] as const).map((value) => (
            <OptionChip
              key={value}
              on={filters.status === value}
              count={countOf(facets?.status, value)}
              onClick={() =>
                onChange({ ...filters, status: filters.status === value ? "any" : value })
              }
            >
              {STATUS_LABELS[value]}
            </OptionChip>
          ))}
        </Section>

        <Section title="文件格式">
          {(facets?.formats ?? []).map((facet) => {
            const format = facet.value as BookFormat;
            return (
              <OptionChip
                key={facet.value}
                on={filters.formats.includes(format)}
                count={facet.count}
                onClick={() => toggleFormat(format)}
              >
                {facet.value.toUpperCase()}
              </OptionChip>
            );
          })}
        </Section>

        <Section title="封面">
          {(["has", "none"] as const).map((value) => (
            <OptionChip
              key={value}
              on={filters.hasCover === (value === "has")}
              count={countOf(facets?.covers, value)}
              onClick={() =>
                onChange({
                  ...filters,
                  hasCover: filters.hasCover === (value === "has") ? null : value === "has",
                })
              }
            >
              {COVER_LABELS[value]}
            </OptionChip>
          ))}
        </Section>

        <Section title="导入方式">
          {(["external", "copied"] as const).map((value) => (
            <OptionChip
              key={value}
              on={filters.external === (value === "external")}
              count={countOf(facets?.sources, value)}
              onClick={() =>
                onChange({
                  ...filters,
                  external:
                    filters.external === (value === "external") ? null : value === "external",
                })
              }
            >
              {SOURCE_LABELS[value]}
            </OptionChip>
          ))}
        </Section>

        <Section title="标记状态">
          <OptionChip
            on={filters.untagged}
            count={facets?.untaggedCount}
            onClick={() => onChange({ ...filters, untagged: !filters.untagged })}
          >
            无标签
          </OptionChip>
        </Section>

        <Section
          title="资料"
          after={
            onCleanAuthors && (
              <button
                type="button"
                role="menuitem"
                onClick={onCleanAuthors}
                className="press focus-visible:focus-ring text-text-2 hover:text-text-1 mt-1 rounded-md px-1 py-0.5 text-[11px]"
              >
                清理占位作者…
              </button>
            )
          }
        >
          <OptionChip
            on={filters.noDescription}
            count={facets?.noDescriptionCount}
            onClick={() => onChange({ ...filters, noDescription: !filters.noDescription })}
          >
            缺简介
          </OptionChip>
          <OptionChip
            on={filters.noAuthors}
            count={facets?.noAuthorsCount}
            onClick={() => onChange({ ...filters, noAuthors: !filters.noAuthors })}
          >
            缺作者
          </OptionChip>
          <OptionChip
            on={filters.noPublisher}
            count={facets?.noPublisherCount}
            onClick={() => onChange({ ...filters, noPublisher: !filters.noPublisher })}
          >
            缺出版社
          </OptionChip>
        </Section>

        {(facets?.languages.length ?? 0) > 0 && (
          <Section title="语言">
            {facets?.languages.map((facet) => (
              <OptionChip
                key={facet.value}
                on={filters.languages.some((language) => foldLanguage(language) === facet.value)}
                count={facet.count}
                onClick={() => toggleLanguage(facet.value)}
              >
                {facet.value}
              </OptionChip>
            ))}
          </Section>
        )}

        {(facets?.publishers.length ?? 0) > 0 && (
          <Section
            title="出版社"
            before={
              publishersOpen ? (
                <GlassInput
                  aria-label="搜索出版社"
                  placeholder="搜索出版社"
                  value={publisherSearch}
                  onChange={(event) => setPublisherSearch(event.target.value)}
                  className="mb-1 h-7 text-xs"
                />
              ) : undefined
            }
            after={
              <>
                {publisherQuery !== "" && matches.length === 0 && (
                  <p className="text-text-3 px-1 py-1 text-[11px]">没有匹配的出版社</p>
                )}
                {hiddenCount > 0 && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setPublishersOpen((open) => !open);
                      setPublisherSearch("");
                    }}
                    className="press focus-visible:focus-ring text-text-2 hover:text-text-1 mt-1 flex items-center gap-1 rounded-md px-1 py-0.5 text-[11px]"
                  >
                    {/* Single glyph that turns: one 11px icon rotating 180° carries
                        the open/closed state. Swapping two different glyphs made the
                        direction read as a label change rather than a hinge, and a
                        CSS transition on transform costs no glass repaint — the
                        panel below still has to relayout, so animating its height
                        would rasterise every chip on every frame. */}
                    <CaretDown
                      size={11}
                      className={cn(
                        "shrink-0 transition-transform duration-200 ease-out motion-reduce:transition-none",
                        publishersOpen && "rotate-180",
                      )}
                    />
                    {publishersOpen ? "收起" : `展开其余 ${hiddenCount} 家`}
                  </button>
                )}
              </>
            }
          >
            {visiblePublishers.map((facet) => (
              <OptionChip
                key={facet.value}
                on={filters.publishers.includes(facet.value)}
                count={facet.count}
                onClick={() => togglePublisher(facet.value)}
              >
                {facet.value}
              </OptionChip>
            ))}
          </Section>
        )}
      </div>

      <div className="mt-1 flex items-center justify-between border-t px-2.5 py-1.5">
        <span className="text-text-3 text-[11px]">
          {facets === undefined ? "正在统计…" : active > 0 ? `已筛 ${active} 项` : "全部书籍"}
        </span>
        <button
          type="button"
          role="menuitem"
          disabled={active === 0}
          onClick={() => onChange(NO_FILTERS)}
          className="press focus-visible:focus-ring text-text-2 hover:text-text-1 rounded-md px-1.5 py-0.5 text-[11px] disabled:opacity-35"
        >
          清空筛选
        </button>
      </div>
    </GlassMenu>
  );
}
