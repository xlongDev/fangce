import { useEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion, type HTMLMotionProps } from "motion/react";
import {
  FilePlus,
  Folder,
  FolderOpen,
  FolderSimple,
  Globe,
  GlobeHemisphereWest,
  Highlighter,
  HighlighterCircle,
  Trash,
} from "@phosphor-icons/react";

import { GlassButton } from "@/components/glass/button";
import { GlassMenu, GlassMenuItem } from "@/components/glass/menu";
import { IconSwap } from "@/components/motion/IconSwap";
import { IMPORT_BOOKS_SHORTCUT } from "@/features/command/registerCoreCommands";
import { effectiveKeys, formatShortcut } from "@/lib/commands";
import { cn } from "@/lib/cn";
import { isDesktopRuntime } from "@/lib/ipc";
import { useSettings } from "@/stores/settings";
import { DURATION, EASE_LAND, EASE_OUT, SPRING, useMotion } from "@/lib/motion";
import { greeting, type LibraryFilter } from "@/features/library/shelfQuery";
import { useElementHeight } from "@/hooks/useElementHeight";

// Hover feedback for the shelf toolbar icons. Each nudge follows what its
// action reads as — the marker tips to write, the globe turns, the file lifts
// to be added, the folder opens — on top of a shared slight scale. `motion-safe`
// opts the whole thing out for reduced-motion users; the button itself never moves.
// The shared `--ease-spring` curve overshoots a touch and settles, so each
// nudge lands as an object instead of easing mechanically into place.
const TOOLBAR_ICON =
  "transition-transform duration-200 ease-[var(--ease-spring)] motion-safe:group-hover:scale-110";

// The mode mark opens as a column rather than popping into the button. The
// icon takes the same beat by widening a hair, so the button's extra width and
// the glyph change read as one acknowledgement of the switch.
const MODE_FOLD = `grid-template-columns ${DURATION.base * 1000}ms var(--ease-land), margin-left ${
  DURATION.base * 1000
}ms var(--ease-land), opacity ${DURATION.fast * 1000}ms var(--ease-out)`;

/**
 * Smooths a panel whose copy changes length (the import mode hint goes from two
 * lines to three). `layout` is deliberately avoided: it scales the box with a
 * transform and stretches the text during the transition. Measuring the inner
 * node keeps its own height intact, so only the clip height is interpolated and
 * the surrounding glass menu follows it frame by frame.
 */
function MeasuredHeight({ children, reduce }: { children: ReactNode; reduce: boolean }) {
  const innerRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | "auto">("auto");
  useElementHeight(innerRef, setHeight, true);
  return (
    <motion.div
      initial={false}
      animate={{ height }}
      transition={reduce ? { duration: 0 } : { duration: DURATION.base, ease: EASE_LAND }}
      className="mt-2 overflow-hidden"
    >
      <div ref={innerRef}>{children}</div>
    </motion.div>
  );
}

type FoldLabelButtonProps = Omit<HTMLMotionProps<"button">, "children"> & {
  label: string;
  trailing?: ReactNode;
  children: ReactNode | ((open: boolean) => ReactNode);
};

/**
 * The three slower paths start as icons. Hover (or keyboard focus) folds their
 * label out with the same curve as the import button's 「· 原地」 mark, and the
 * icon's slot widens on the same beat so the two read as one gesture. The glyph
 * itself is never scaled — only the room around it changes.
 *
 * The label stays in the DOM while folded — it is the button's accessible name,
 * and the e2e suite finds these buttons by it.
 */
function FoldLabelButton({ label, trailing, children, ...rest }: FoldLabelButtonProps) {
  const m = useMotion();
  const [open, setOpen] = useState(false);
  return (
    <GlassButton
      size="md"
      variant="subtle"
      className="group justify-start"
      onHoverStart={() => setOpen(true)}
      onHoverEnd={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
      trailing={trailing}
      {...rest}
    >
      <motion.span
        data-icon-slot
        aria-hidden="true"
        className="inline-flex h-4 shrink-0 items-center justify-center"
        initial={false}
        // Widen the slot, not the glyph: scaling the SVG made every icon look
        // stretched while its label was unfolding.
        animate={{ width: m.reduce ? 16 : open ? 20 : 16 }}
        transition={m.reduce ? { duration: 0 } : m.enter}
      >
        {typeof children === "function" ? children(open) : children}
      </motion.span>
      <span
        data-fold-label
        className="grid min-w-0 shrink-0"
        style={{
          gridTemplateColumns: open ? "1fr" : "0fr",
          // Cancel the button's 8px gap while folded; otherwise a closed label
          // leaves a permanent gutter next to the icon.
          marginLeft: open ? "0px" : "-8px",
          opacity: open ? 1 : 0,
          pointerEvents: open ? "auto" : "none",
          transition: m.reduce ? undefined : MODE_FOLD,
        }}
      >
        <span className="overflow-hidden text-sm leading-none whitespace-nowrap">{label}</span>
      </span>
    </GlassButton>
  );
}

/**
 * The shelf heading: greeting, the filter's own title, and the three ways a
 * book arrives.
 *
 * 书库 / 最近 / 收藏 / 标签 are one page with four filters — the shell keeps
 * them mounted, so changing filter has nowhere else to show itself. The heading
 * steps out and the new one rises into its place, while the grid reflows
 * underneath: the incoming cards glide, the outgoing ones shrink away.
 *
 * Only the heading moves. The buttons beside it are part of the same gesture
 * but are pinned right by `justify-between` and must not be re-mounted out
 * from under a click — which is also why `popLayout` (the leaving heading goes
 * out of flow) is safe here.
 */
/**
 * The clock the greeting reads.
 *
 * It lives here rather than on the page above, which owns the shelf: a `now`
 * held in `LibraryPage`'s state re-rendered the whole windowed grid once a
 * minute, for a string only this heading draws. React Compiler is not enabled
 * in this project, so that was a real render rather than a memo away.
 */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  return now;
}

export function ShelfHeader({
  filter,
  meta,
  importing,
  onClippings,
  onSource,
  onImport,
  onImportFolder,
  inPlace,
  onInPlaceChange,
  onCalibre,
  trashEmpty = true,
  onEmptyTrash,
}: {
  filter: LibraryFilter;
  meta: { title: string; subtitle: string };
  importing: boolean;
  onClippings: () => void;
  onSource: () => void;
  onImport: () => void;
  /** Scan an external Calibre library. Labelled, and disabled in the web build
   *  where there is no directory to pick; the scan itself is read-only. */
  onCalibre: () => void;
  /** The folder row in the 导入书籍 menu. Desktop-only: the browser has no
   *  directory to hand over. */
  onImportFolder: () => void;
  /** Read the next batch from its original path instead of copying it in.
   *  Desktop-only: the browser has no persistent path to remember. */
  inPlace: boolean;
  onInPlaceChange: (value: boolean) => void;
  /** Whether the bin is empty — the only state in which 清空回收站 has nothing
   *  to do. Defaults to `true` so a caller that forgets cannot offer a button
   *  that empties a bin it never measured. */
  trashEmpty?: boolean;
  onEmptyTrash?: () => void;
}) {
  const m = useMotion();
  const now = useNow();
  const keyOverrides = useSettings((state) => state.keyOverrides);
  const [importKey] = effectiveKeys("book.import", [IMPORT_BOOKS_SHORTCUT], keyOverrides) ?? [];
  // One primary, two sources. A native dialog picks files *or* a folder, never
  // both at once, so the desktop keeps the choice in a menu on the button;
  // the browser has no directory to pick and keeps a direct click.
  const importButton = (
    <GlassButton
      size="md"
      variant="accent-glass"
      className="group"
      disabled={importing}
      onClick={isDesktopRuntime ? undefined : onImport}
      trailing={
        isDesktopRuntime ? (
          <>
            {/* The mode outlives this panel. Without a mark on the trigger, a
                choice made for an earlier batch is invisible on the next one. */}
            <span
              data-import-in-place-mark
              aria-hidden={!inPlace}
              className="grid min-w-0 shrink-0"
              style={{
                gridTemplateColumns: inPlace ? "1fr" : "0fr",
                // One of the two flex gaps stays even at zero width; take it
                // back so the closed mark leaves no trace next to ⌘O.
                marginLeft: inPlace ? "0px" : "-8px",
                opacity: inPlace ? 1 : 0,
                pointerEvents: inPlace ? "auto" : "none",
                transition: m.reduce ? undefined : MODE_FOLD,
              }}
            >
              <span className="text-accent overflow-hidden text-[11px] leading-none whitespace-nowrap opacity-80">
                · 原地
              </span>
            </span>
            {/* A real keycap, not faint text glued to the label: the border gives
                ⌘O a shape so the letter O cannot be read as a zero, and mono keeps
                the two glyphs distinct. The fill is deliberately faint — the
                border, not a tinted block, is what makes it read as a key. One
                keycap is one chord, so the space is dropped here; the settings
                panel keeps it, where the text is longer and needs the room. */}
            {importKey && (
              <kbd className="border-accent/30 bg-accent/4 text-accent -ml-1 rounded border px-1.5 py-1 font-mono text-[11px] leading-none">
                {formatShortcut(importKey).replace(/\s/g, "")}
              </kbd>
            )}
          </>
        ) : (
          // The web build has no directory dialog, so the useful hint there is
          // the one it can actually honour.
          <span className="text-[11px] opacity-75">可拖入文件</span>
        )
      }
    >
      <motion.span
        data-import-mode-icon
        aria-hidden="true"
        className="inline-flex h-4 w-4 shrink-0 items-center justify-center"
        animate={{
          scaleX: m.reduce ? 1 : inPlace ? 1.18 : 1,
          x: m.reduce ? 0 : inPlace ? 1 : 0,
        }}
        transition={m.reduce ? { duration: 0 } : m.enter}
      >
        <FilePlus
          size={15}
          className={`${TOOLBAR_ICON} motion-safe:group-hover:-translate-y-0.5`}
        />
      </motion.span>{" "}
      导入书籍
    </GlassButton>
  );
  return (
    <header className="px-8 pt-8 pb-6">
      <p className="text-text-2 text-sm">{greeting(now)}</p>
      <div className="mt-1 flex flex-wrap items-end justify-between gap-3">
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.div
            key={filter}
            initial={{ opacity: 0, y: m.reduce ? 0 : 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: m.reduce ? 0 : -8 }}
            transition={{ duration: m.reduce ? 0 : DURATION.fast, ease: EASE_OUT }}
          >
            <h1 className="text-text-1 text-2xl font-semibold tracking-tight">{meta.title}</h1>
            {/* Same `mt-1.5` the shared `PageHeader` uses, so the shelf's
                heading and every other page's read as one thing. */}
            <p className="text-text-2 mt-1.5 text-sm leading-relaxed">{meta.subtitle}</p>
          </motion.div>
        </AnimatePresence>
        <div className="flex items-center gap-2">
          {/* The bin offers one action, and it is the one no other shelf has.
              The three import buttons would be answering "how do I get a book
              in here", which is the opposite question. */}
          {filter === "trash" ? (
            <GlassButton
              size="md"
              className="text-danger"
              // Only one thing can make this button useless, and it is an empty
              // bin — an import in flight has nothing to do with it.
              disabled={trashEmpty}
              onClick={onEmptyTrash}
            >
              <Trash size={15} /> 清空回收站
            </GlassButton>
          ) : (
            <>
              {/* The three slower paths read first, then a hairline, then the
                  one warm liquid-glass pane at the far right. Ending on the
                  primary keeps it away from the page title beside this row. */}
              <FoldLabelButton
                label="Calibre"
                disabled={!isDesktopRuntime}
                title={
                  isDesktopRuntime ? "扫描 Calibre 书库（只读原库，可导入方册）" : "仅桌面版可用"
                }
                onClick={onCalibre}
                trailing={
                  !isDesktopRuntime ? (
                    <span className="text-text-3 text-[11px]">仅桌面</span>
                  ) : undefined
                }
              >
                {(open) =>
                  m.reduce ? (
                    <FolderOpen size={15} />
                  ) : (
                    <IconSwap
                      state={open ? "open" : "closed"}
                      className="h-4 w-4"
                      // The folder opening is the one glyph here with a real
                      // choreography, so it borrows the same landing bezier the
                      // cover and the import arrow use — a 0.22s settle instead
                      // of the IconSwap default's 0.15s expo flick.
                      transition={{ duration: DURATION.base, ease: EASE_LAND }}
                    >
                      {open ? (
                        <FolderOpen size={15} className={TOOLBAR_ICON} />
                      ) : (
                        <Folder size={15} className={TOOLBAR_ICON} />
                      )}
                    </IconSwap>
                  )
                }
              </FoldLabelButton>
              <FoldLabelButton label="导入摘录" onClick={onClippings}>
                {(open) =>
                  m.reduce ? (
                    <Highlighter size={15} className={TOOLBAR_ICON} />
                  ) : (
                    <IconSwap
                      state={open ? "active" : "idle"}
                      className="h-4 w-4"
                      transition={{ duration: DURATION.base, ease: EASE_LAND }}
                    >
                      {open ? (
                        <HighlighterCircle size={15} className={TOOLBAR_ICON} />
                      ) : (
                        <Highlighter size={15} className={TOOLBAR_ICON} />
                      )}
                    </IconSwap>
                  )
                }
              </FoldLabelButton>
              <FoldLabelButton label="在线找书" onClick={onSource}>
                {(open) =>
                  m.reduce ? (
                    <Globe size={15} className={TOOLBAR_ICON} />
                  ) : (
                    <IconSwap
                      state={open ? "active" : "idle"}
                      className="h-4 w-4"
                      transition={{ duration: DURATION.base, ease: EASE_LAND }}
                    >
                      {open ? (
                        <GlobeHemisphereWest size={15} className={TOOLBAR_ICON} />
                      ) : (
                        <Globe size={15} className={TOOLBAR_ICON} />
                      )}
                    </IconSwap>
                  )
                }
              </FoldLabelButton>
              <span
                data-shelf-header-divider
                aria-hidden="true"
                className="bg-hairline mx-1 h-5 w-px shrink-0"
              />
              {isDesktopRuntime ? (
                <GlassMenu
                  label="导入书籍"
                  trigger={importButton}
                  widthClass="w-64"
                  // Light keeps its exact `glass backdrop-blur-xl`; dark gets
                  // the dense liquid pane so bright covers cannot wash out the
                  // 11px hint (see `.import-menu-legible` in globals.css).
                  panelClassName="glass backdrop-blur-xl import-menu-legible"
                >
                  <GlassMenuItem
                    icon={<FilePlus size={15} />}
                    label="选择书籍文件（可多选）"
                    onClick={onImport}
                  />
                  <GlassMenuItem
                    icon={<FolderSimple size={15} />}
                    label="选择整个文件夹"
                    onClick={onImportFolder}
                  />
                  {/* A mode for both imports above, not a third action. The two
                      strategies are peers now that books can migrate either
                      way, so they read as a two-way choice rather than a
                      default with an opt-in checkbox. */}
                  <div aria-hidden="true" className="bg-hairline mx-2.5 my-1 h-px" />
                  <div className="px-2.5 pt-0.5 pb-1">
                    {/* The label shares the row with a content-sized stadium —
                        a full-width track turns two short choices into a long
                        bar, while the shelf's grid/list picker stays compact. */}
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-text-3 shrink-0 text-[11px] whitespace-nowrap">
                        导入方式
                      </span>
                      <div className="glass import-mode-track inline-flex h-9 items-stretch rounded-md p-1">
                        {(
                          [
                            { value: false, label: "复制进书库" },
                            { value: true, label: "原地读" },
                          ] as const
                        ).map((option) => {
                          const active = inPlace === option.value;
                          return (
                            <label
                              key={option.label}
                              className={cn(
                                "focus-within:focus-ring relative flex cursor-pointer items-center justify-center rounded-[calc(var(--radius-md)-5px)] px-2.5 text-[12px] whitespace-nowrap transition-colors",
                                active ? "text-text-1" : "text-text-3 hover:text-text-2",
                              )}
                            >
                              <input
                                type="radio"
                                role="menuitemradio"
                                name="importMode"
                                aria-checked={active}
                                checked={active}
                                onChange={() => onInPlaceChange(option.value)}
                                className="sr-only"
                              />
                              {active && (
                                <motion.span
                                  layoutId="import-mode-thumb"
                                  className="glass-thumb absolute inset-0 rounded-[calc(var(--radius-md)-5px)]"
                                  transition={m.reduce ? { duration: 0 } : SPRING.layout}
                                />
                              )}
                              <span className="relative">{option.label}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                    <MeasuredHeight reduce={m.reduce}>
                      <p className="text-text-3 text-[11px] leading-relaxed">
                        {inPlace
                          ? "原地读：直接读原位置，不占书库空间；原文件移走或删除后会断链，可重新定位或一键复制进书库。"
                          : "复制进书库：书库持有独立副本，随书库备份；以后也可转为原地读。"}
                      </p>
                    </MeasuredHeight>
                    <p className="text-text-3 mt-1.5 text-[11px]">也可以直接拖入文件或文件夹</p>
                  </div>
                </GlassMenu>
              ) : (
                importButton
              )}
            </>
          )}
        </div>
      </div>
    </header>
  );
}
