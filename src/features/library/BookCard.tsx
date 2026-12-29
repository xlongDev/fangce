import { useEffect, useRef, useState, type MouseEvent } from "react";
import { AnimatePresence, motion, useAnimationControls } from "motion/react";
import {
  BookOpen,
  Check,
  Crosshair,
  DownloadSimple,
  Export,
  PaperPlaneTilt,
  PencilSimple,
  Star,
  Tag,
  Trash,
  WarningCircle,
} from "@phosphor-icons/react";

import { GlassDialog } from "@/components/glass/overlay";
import { GlassButton, GlassIconButton } from "@/components/glass/button";
import { MarqueeText } from "@/components/common/MarqueeText";
import { authorLine, authorNames, formatFileSize } from "@/features/library/format";
import { cn } from "@/lib/cn";
import { isDesktopRuntime } from "@/lib/ipc";
import { EASE_LAND, SPRING, useMotion } from "@/lib/motion";
import { displayTitle } from "@/lib/title";
import { useLandingBox } from "@/hooks/useLandingBox";
import { boxOf, useBookHandoff, type CoverBox } from "@/stores/book-handoff";
import type { BookSummary } from "@/types/ipc";

interface BookCardProps {
  book: BookSummary;
  busy?: boolean;
  /** Entrance offset inside a staggered shelf; see `staggerDelay`. */
  delay?: number;
  /**
   * Whether this tile arrived with the content (a filter, a sort, a first paint
   * of the shelf: it should animate in) or because the window slid under it,
   * which is scrolling and should show no motion at all. Read once, on mount.
   */
  entering?: boolean;
  /**
   * Keep the label line's space when the book has no labels. Rows have to be one
   * height for the window to compute them; only worth doing on a shelf whose
   * books carry labels at all (see `LibraryPage`).
   */
  reserveTags?: boolean;
  onOpen: (book: BookSummary, origin?: "tile" | "continue") => void;
  onToggleFavorite: (book: BookSummary) => void;
  onAskDelete: (book: BookSummary) => void;
  onAskExport: (book: BookSummary) => void;
  /** Desktop + EPUB only. The icon is not rendered for other formats. */
  onSendToKindle?: (book: BookSummary) => void;
  /** This book's send result, injected by the shelf. Idle when absent. */
  kindlePhase?: KindleSendPhase;
  /** The browser's export: a download of the book's own file. The desktop has
   *  somewhere to write and a panel to ask, so it offers `onAskExport`
   *  (a `.ctz`) instead — only one of the two is ever rendered. */
  onExportFile: (book: BookSummary) => void;
  onEditTags: (book: BookSummary) => void;
  onEditMeta: (book: BookSummary) => void;
  /** Desktop only: relink an in-place book whose original file has gone. */
  onRelink?: (book: BookSummary) => void;
  /** Single-author cards only: filter the shelf by that name. Multi-author
   *  lines stay inert — clicking one would have to guess which name was meant. */
  onSearchAuthor?: (name: string) => void;
  /** Label lines filter the tag shelf. A short run picks the label under the
   *  pointer; a scrolling one asks which label was meant. */
  onSearchTag?: (name: string) => void;
  /** Batch-manage mode: clicks toggle selection instead of opening. */
  selecting?: boolean;
  selected?: boolean;
  onToggleSelect?: (book: BookSummary) => void;
  /** `grid` is the cover-on-top tile; `list` is a shallow row with the cover
   *  beside the text. Same gesture either way. */
  variant?: "grid" | "list";
}

/** One hover action on the cover: black glass, white icon — keyed to the cover
 *  art rather than the theme, so it holds on any cover in either palette. */
const coverAction =
  "h-6 w-6 rounded-full border-white/15 bg-black/45 text-white/90 backdrop-blur-[2px] " +
  "hover:bg-black/65 hover:text-white";

/** One book's trip to Kindle, as told to its card. The card owns the icon;
 *  the shelf only knows which book is in flight and how it ended. */
export type KindleSendPhase = "sending" | "success" | "error";

/** One shelf tile: cover, title, authors and quiet hover actions. */
/**
 * Whether a tile is on screen at all.
 *
 * A cover flying home needs somewhere to land, and a tile scrolled out of sight
 * is not it — the flight dissolves rather than aiming at something nobody can
 * see. Module scope so the identity is stable: the tracker keeps this in its
 * effect deps, and an inline arrow would restart the loop on every render.
 */
const onShelf = (box: Omit<CoverBox, "radius">) => box.y + box.h > 0 && box.y < window.innerHeight;

export function BookCard({
  book,
  busy,
  delay = 0,
  entering = true,
  reserveTags = false,
  onOpen,
  onToggleFavorite,
  onAskDelete,
  onAskExport,
  onSendToKindle,
  kindlePhase,
  onExportFile,
  onEditTags,
  onEditMeta,
  onRelink,
  onSearchAuthor,
  onSearchTag,
  selecting = false,
  selected = false,
  onToggleSelect,
  variant = "grid",
}: BookCardProps) {
  const names = authorNames(book);
  const authors = authorLine(book);
  const missingSource = book.external && !book.sourceExists;
  /** Which author the line stands for when there is only one. */
  const soloAuthor = names.length === 1 ? names[0] : null;
  /** Same for labels: one label has no choice to offer, however long it is. */
  const soleTag = book.tags.length === 1 ? book.tags[0] : null;
  const [authorPicker, setAuthorPicker] = useState(false);
  const [tagPicker, setTagPicker] = useState(false);
  /** The grid paints the raw title and lets the slot truncate it; hover then
   *  slides the whole string into view. The tooltip always names the subtitle,
   *  whether it lives in its own field or inside the title. */
  const fullTitle =
    book.subtitle && !book.title.includes(book.subtitle)
      ? `${book.title}：${book.subtitle}`
      : book.title;
  /** Some records keep the subtitle inside `title`; the list view still needs
   *  it on its own line, so split at the same colon `displayTitle` uses. */
  const colon = book.title.search(/[:：]/);
  const inlineSubtitle = colon >= 2 ? book.title.slice(colon + 1).trim() : "";
  const subtitleLine = book.subtitle?.trim() || inlineSubtitle || null;
  /** All labels stay in one slot; the marquee reveals the tail on hover. */
  const tagLine = book.tags.map((tag) => `#${tag}`).join("  ");
  // The grid paints the whole string so hover can reveal it. The list has a
  // separate subtitle line, so its title keeps only the main part.
  const paintedTitle = variant === "list" ? displayTitle(book.title) : book.title;
  const canSend = isDesktopRuntime && book.format === "epub" && !!onSendToKindle;
  const canRelink = missingSource && isDesktopRuntime && !!onRelink;
  const canSearchAuthor = !!onSearchAuthor && !selecting && names.length > 0;
  const canSearchTag = !!onSearchTag && !selecting && book.tags.length > 0;
  // The list can afford one target per name; the whole line must not light up
  // when only one of them is under the pointer.
  const splitAuthors = variant === "list" && names.length > 1;
  const authorTitle = !canSearchAuthor
    ? undefined
    : soloAuthor
      ? `筛选《${soloAuthor}》的全部书籍`
      : variant === "grid"
        ? "选择作者"
        : "点击作者筛选";
  const m = useMotion();
  const star = useAnimationControls();
  const halo = useAnimationControls();
  const plane = useAnimationControls();
  const sendHalo = useAnimationControls();
  const beginHandoff = useBookHandoff((s) => s.begin);
  const coverRef = useRef<HTMLSpanElement>(null);
  /**
   * `entering` as it was when this tile appeared. A scroll after the fact must
   * not turn a tile's own exit animation off: the flag is about how the card
   * arrived, not about what the shelf is doing now.
   */
  const [animated] = useState(entering);

  /** Hands the cover off to the reader's header before the route changes. */
  const open = () => {
    const cover = coverRef.current;
    if (cover) {
      beginHandoff({
        id: book.id,
        coverUrl: book.coverUrl ?? null,
        from: boxOf(cover),
        side: "shelf",
        origin: "tile",
      });
    }
    onOpen(book, "tile");
  };

  /**
   * The star answers the tap itself: a short press-and-settle, with one soft
   * bloom when it lights up. Nothing else on the shelf moves — a favourite is
   * a mark on one book, not a change to the shelf.
   */
  const toggleFavorite = (event: MouseEvent) => {
    event.stopPropagation();
    if (!m.reduce) {
      void star.start(
        book.favorite
          ? {
              scale: [1, 0.86, 1],
              transition: { duration: 0.22, times: [0, 0.45, 1], ease: EASE_LAND },
            }
          : {
              scale: [1, 1.34, 0.94, 1],
              transition: { duration: 0.38, times: [0, 0.28, 0.62, 1], ease: EASE_LAND },
            },
      );
      if (!book.favorite) {
        void halo.start({
          scale: [0.5, 1.5],
          opacity: [0.4, 0],
          transition: { duration: 0.42, ease: EASE_LAND },
        });
      }
    }
    onToggleFavorite(book);
  };

  /**
   * Send to Kindle is the one action here with a delay between intent and
   * result — the SMTP round-trip. The click gets an immediate take-off (so the
   * tap is never unanswered), and the phase coming back from the shelf swaps
   * the glyph to a check or a warning. Both are finite: nothing pulses while
   * the reader waits, because an indeterminate spinner would promise an
   * arrival this command cannot time.
   */
  useEffect(() => {
    if (!kindlePhase || m.reduce) return;
    if (kindlePhase === "sending") {
      void plane.start({
        x: [0, 3, 0],
        y: [0, -2, 0],
        scale: [1, 1.16, 0.94, 1],
        transition: { duration: 0.44, times: [0, 0.26, 0.62, 1], ease: EASE_LAND },
      });
      void sendHalo.start({
        scale: [0.5, 1.55],
        opacity: [0.45, 0],
        transition: { duration: 0.5, ease: EASE_LAND },
      });
    } else if (kindlePhase === "error") {
      void plane.start({
        x: [0, -2, 2, -1, 0],
        transition: { duration: 0.32, times: [0, 0.25, 0.5, 0.75, 1], ease: EASE_LAND },
      });
    }
  }, [kindlePhase, m.reduce, plane, sendHalo]);

  // The other end of the same gesture. When this book's cover is in the air —
  // on its way back from the reader — this tile is the landing pad, and it
  // keeps its own cover hidden until the flight arrives so the two are never
  // both on screen (the same trick the reader's header thumbnail uses on the
  // way in). A shelf that comes back scrolled somewhere else leaves the flight
  // to dissolve rather than sending the cover to a tile nobody can see.
  const flying = useBookHandoff((s) => s.id === book.id);
  // Tracked rather than taken once: the shelf is still rising out of its own
  // entrance when the flight arrives, and a box captured then is ten pixels
  // below where the tile settles — the cover would hop into place at the end.
  useLandingBox(book.id, coverRef, "shelf", onShelf, "tile");

  return (
    // layout: shared-layout FLIP, so resorting or filtering the shelf glides
    // cards to their new slots instead of snapping the grid into place.
    <motion.div
      layout
      // A tile a cover is flying home to skips its own entrance. It is invisible
      // either way — its cover stays hidden until the flight arrives — while a
      // wrapper still scaling up from 0.96 would move the box the flight is
      // aiming at (about 5px on a 138px cover), and a flight whose target moves
      // restarts its transition on every frame the target moves.
      initial={animated && !flying ? { opacity: 0, scale: m.reduce ? 1 : 0.96 } : false}
      animate={{ opacity: 1, scale: 1 }}
      // No `exit`: the grid does not keep a removed tile alive for one (see
      // `LibraryPage` — with a window, tiles leave on every scroll, and the ones
      // held back for an exit put the grid out of step with the list it stands
      // for). A tile that scrolls out simply stops being rendered; a filter or a
      // sort still reads as motion, because the survivors glide into their new
      // slots and the arriving cards enter on the stagger.
      transition={{ ...m.layout, delay: animated ? delay : 0 }}
      whileTap={busy || m.reduce ? undefined : { scale: 0.985 }}
      className={cn(
        "group relative",
        variant === "list" && "flex items-center gap-4 rounded-lg px-2 py-2",
      )}
    >
      <button
        type="button"
        onClick={(event) => {
          // The author line lives inside this button, so the hit test keeps the
          // DOM flat: no nested button, no second tab stop. Keyboard users still
          // reach the same books through the shelf's search field.
          const target = event.target as HTMLElement;
          const hit = target.closest('[data-marquee-kind="author"]');
          if (canSearchAuthor && hit) {
            const picked = target.closest("[data-author]")?.getAttribute("data-author");
            if (soloAuthor) onSearchAuthor?.(soloAuthor);
            else if (variant === "list" && picked) onSearchAuthor?.(picked);
            // A grid author line scrolls; a name can be off-screen at the
            // moment of the click, so the whole line asks which one was meant.
            else if (variant === "grid") setAuthorPicker(true);
            else {
              if (selecting) onToggleSelect?.(book);
              else open();
              return;
            }
            return;
          }
          // Labels use the same flat hit test. One label has no choice to
          // make; a short run lets the pointer pick its label; a scrolling run
          // can hide labels off-screen, so it asks instead of guessing.
          const tagHit = target.closest('[data-marquee-kind="tags"]');
          if (canSearchTag && tagHit) {
            const picked = target.closest("[data-tag]")?.getAttribute("data-tag");
            if (soleTag) onSearchTag?.(soleTag);
            else if (tagHit.getAttribute("data-overflow") !== "true" && picked)
              onSearchTag?.(picked);
            else setTagPicker(true);
            return;
          }
          if (selecting) onToggleSelect?.(book);
          else open();
        }}
        aria-pressed={selecting ? selected : undefined}
        className={cn(
          "focus-visible:focus-ring text-left disabled:opacity-50",
          // In the list the actions take their own flex cell on the right, so
          // this must give up `w-full` and share the row. Absolute actions used
          // to sit on top of the format/size line at the row's right edge.
          variant === "grid"
            ? "w-full rounded-md"
            : "flex min-w-0 flex-1 items-center gap-4 rounded-lg",
        )}
        disabled={busy}
      >
        {/* The cover carries the whole hover gesture — it rises, deepens its
            shadow and catches a band of light — while the title below stays
            put. The book lifts off the shelf; the label does not. */}
        <span
          ref={coverRef}
          data-book-cover
          className={cn(
            "glass relative block aspect-[3/4] overflow-hidden rounded-md",
            variant === "list" && "w-16 shrink-0",
            // Tailwind v4 moves `translate-y-*` with the `translate` property,
            // not `transform` — listing `transform` here would leave the lift
            // un-animated and snapping into place.
            //
            // `opacity` is deliberately not in this list. It only ever changes
            // for the handoff, and that has to be instant at both ends: while
            // the flight is in the air it is exactly on top of this cover, so
            // hiding and revealing it are invisible — but taking 300 ms over
            // the reveal is what made the cover look redrawn once the flight
            // landed (measured: the flight at 0.04 opacity, this cover at 0,
            // then a 0.53/0.86/0.93 ramp back up).
            //
            // The lift is slower and softer than the 300 ms twitch it replaced:
            // the previous `cubic-bezier(0.16,1,0.3,1)` had already done 95% of
            // the travel by 200 ms, so the eye saw a snap. The `--ease-land`
            // curve (90% at 60% of the time) reads as the book being *picked
            // up* — it should still be settling when the eye arrives. 350 ms is
            // the shortest this curve can be and still read as a lift rather
            // than a hop; a pointer crossing the shelf is not left waiting.
            "transition-[translate,box-shadow] duration-350 ease-[cubic-bezier(0.33,1,0.68,1)]",
            "group-hover:-translate-y-1.5 group-hover:shadow-[var(--shadow-cover-lift)]",
            "motion-reduce:transition-none motion-reduce:group-hover:translate-y-0",
            // Hidden only while this card's cover is in the air; the flight
            // ends the handoff and this cover is the one that lands.
            flying && "opacity-0",
          )}
        >
          {book.coverUrl ? (
            <img
              src={book.coverUrl}
              alt=""
              loading="lazy"
              className="h-full w-full object-cover"
              draggable={false}
            />
          ) : (
            <span className="bg-surface-1 text-text-3 flex h-full w-full items-center justify-center">
              <BookOpen size={28} weight="duotone" />
            </span>
          )}
          {/* Light sweeping the gloss: one pass per hover, no pointer tracking,
              so a 200-book shelf stays cheap. The sweep waits for the cover
              to finish its lift so the two motions feel layered rather than
              racing. */}
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute inset-0 -translate-x-full",
              "bg-gradient-to-r from-transparent via-white/12 to-transparent",
              "transition-[translate] duration-1000 ease-[cubic-bezier(0.33,1,0.68,1)] group-hover:translate-x-full",
              "group-hover:delay-200 motion-reduce:hidden",
            )}
          />
          {/* Only a broken in-place link is flagged, in the upper-right corner.
              It yields to the top hover toolbar so the two never overlap.
              A healthy in-place book is a storage choice, not an anomaly: use
              the shelf's 导入方式 filter to find those without cluttering covers. */}
          {missingSource && (
            <span
              data-missing-source
              title="原文件已缺失，请重新定位或重新导入"
              className="text-danger absolute top-2 right-2 grid size-[18px] place-items-center rounded-full bg-black/45 backdrop-blur-[2px] group-focus-within:opacity-0 group-hover:opacity-0"
            >
              <WarningCircle size={11} weight="bold" />
            </span>
          )}
          {(book.progress ?? 0) > 0 && (
            <span className="absolute right-0 bottom-0 left-0 block h-1 bg-black/30">
              <span
                className="bg-accent block h-full transition-[width] duration-500 ease-out motion-reduce:transition-none"
                style={{ width: `${Math.round(Math.min(book.progress ?? 0, 1) * 100)}%` }}
              />
            </span>
          )}
        </span>
        <span className={cn("block min-w-0", variant === "list" && "flex-1")}>
          <MarqueeText
            kind="title"
            title={fullTitle}
            className="text-text-1 mt-2 block min-w-0 text-sm font-medium"
          >
            {paintedTitle}
          </MarqueeText>
          {variant === "list" && subtitleLine && (
            <MarqueeText
              kind="subtitle"
              title={subtitleLine}
              className="text-text-3 mt-0.5 block min-w-0 text-[11px]"
            >
              {subtitleLine}
            </MarqueeText>
          )}
          {/* Author truncates; format and size never do — a long author name
              used to push the size out of the line entirely, and the format was
              only ever shown for a book with no author at all. The author now
              marquees on hover when the name is longer than the slot. */}
          <p className="text-text-3 mt-0.5 flex items-center gap-1.5 text-xs">
            {/* The author slot stays in the line even for a book with no author
                at all. It is `flex-1`, so it is the thing holding the
                format/size block against the tile's right edge: leaving it out
                put `PDF · 17.1 MB` at the *left* edge of a book with no author
                while its neighbour in the same row had `PDF · 11.0 MB` at the
                right one (measured on the 6-column shelf). An empty slot keeps
                every row's second line lined up with the tiles beside it — the
                same reason `reserveTags` keeps an empty label line. */}
            {authors ? (
              // `flex-1` claims the rest of the line; `min-w-0` lets the flex
              // actually shrink the slot — without it the inner span would
              // measure wider than its parent and the marquee would never
              // see overflow.
              <MarqueeText
                kind="author"
                title={authorTitle}
                className={cn(
                  "min-w-0 flex-1",
                  canSearchAuthor && "cursor-pointer",
                  canSearchAuthor && !splitAuthors && "hover:text-accent",
                )}
              >
                {splitAuthors
                  ? names.map((name, index) => (
                      <span key={name} data-author={name} className="hover:text-accent">
                        {index > 0 && " / "}
                        {name}
                      </span>
                    ))
                  : authors}
              </MarqueeText>
            ) : (
              <span className="min-w-0 flex-1" aria-hidden="true" />
            )}
            <span className="shrink-0 text-[11px] tracking-wide">
              {book.format.toUpperCase()}
              {book.fileSize > 0 && ` · ${formatFileSize(book.fileSize)}`}
            </span>
          </p>
          {/* Labels get one extra line rather than reflowing the grid. On a shelf
              where any book at all has labels, every tile keeps that line — an
              empty one still holds its height — because the window counts rows
              and cannot know that this tile is a line shorter than the ones
              beside it. A shelf with no labels keeps the two-line rhythm it had.
              A long run of labels now slides on hover like the author line, so
              the third tag is reachable without counting the chips by eye. */}
          {(book.tags.length > 0 || reserveTags) &&
            (book.tags.length > 0 ? (
              <MarqueeText
                kind="tags"
                title={tagLine}
                className={cn(
                  "text-accent mt-1 block min-w-0 text-[11px]",
                  canSearchTag && "cursor-pointer",
                )}
              >
                {book.tags.map((tag, index) => (
                  <span
                    key={tag}
                    data-tag={tag}
                    className={cn(
                      canSearchTag &&
                        // The label already wears the accent colour, so "turn
                        // accent on hover" (the author line's cue) cannot work
                        // here. Brighten it and underline the exact label under
                        // the pointer instead.
                        "hover:decoration-accent/70 transition-[filter,text-decoration-color] duration-150 hover:underline hover:underline-offset-2 hover:brightness-125",
                    )}
                  >
                    {index > 0 ? "  #" : "#"}
                    {tag}
                  </span>
                ))}
              </MarqueeText>
            ) : (
              <span className="text-accent mt-1 block min-w-0 text-[11px]" aria-hidden="true">
                {"\u00a0"}
              </span>
            ))}
        </span>
      </button>

      {selecting ? (
        <span
          // The circle is a sibling of the card button, so it has to let clicks
          // through to the cover underneath — otherwise its own 24px area is a
          // dead spot in the middle of the card's selection target.
          className={cn(
            "pointer-events-none absolute top-2 left-2 flex h-6 w-6 items-center justify-center rounded-full",
            selected ? "glass-accent-liquid" : "glass-liquid text-text-2 [--liquid-density:92%]",
          )}
        >
          <motion.span
            initial={false}
            animate={{ scale: selected ? 1 : 0.4, opacity: selected ? 1 : 0 }}
            transition={SPRING.tap}
            className="flex"
          >
            <Check size={13} weight="bold" />
          </motion.span>
        </span>
      ) : (
        <div
          data-book-actions
          className={cn(
            // Five cells across the cover's own width, plus one for Send to
            // Kindle and one for a broken in-place link: the cells shrink with
            // the cover, so the actions fit a tile at any breakpoint instead
            // of riding out past the cover's edge (what a fixed-width pill did
            // on the 6-column shelf).
            //
            // The grid tiles slide the row in under the lift; a list row is too
            // shallow for that — its own centering uses `translate-y`, which
            // would fight the slide — so it fades in place instead.
            variant === "grid"
              ? cn(
                  "absolute inset-x-1.5 top-1.5 grid place-items-center gap-0.5",
                  canSend && canRelink
                    ? "grid-cols-7"
                    : canSend || canRelink
                      ? "grid-cols-6"
                      : "grid-cols-5",
                )
              : // Its own cell at the row's right edge, not an overlay: the
                // format/size line ends there too, and an absolutely placed
                // toolbar covered it on hover. Transparent-but-present keeps
                // the row from reflowing when it appears.
                "flex shrink-0 items-center gap-1",
            variant === "grid" ? "translate-y-2 group-hover:translate-y-0" : "",
            // The row follows the lift rather than racing it: it waits well
            // past the cover (180 ms vs the cover's 60 ms) and travels the
            // `ease-land` curve so the chips settle in last, like they were
            // laid down on top of the lifted book. Longer than the 300 ms
            // cubic-bezier it replaced — the old curve had done 95% of the
            // travel in 100 ms, which read as the buttons snapping into place.
            "opacity-0 transition-all duration-[450ms] ease-[cubic-bezier(0.33,1,0.68,1)]",
            // Hidden state also drops pointer events — an invisible button that
            // still clicks is a mis-tap waiting to happen.
            "pointer-events-none group-hover:pointer-events-auto group-hover:opacity-100 group-hover:delay-[180ms]",
            "focus-within:pointer-events-auto focus-within:opacity-100",
            "motion-reduce:transition-none",
          )}
        >
          {/* The chips are inked against the cover (black glass, white icons)
              rather than against the theme: a shelf tile is always read
              against its cover art, never against the page behind it, so the
              same chip must hold on a white cover in day mode and a black one
              at night. Filled icons carry the "on" state — an accent colour
              would flip contrast between the themes. */}
          <GlassIconButton
            label={book.favorite ? "取消收藏" : "收藏"}
            onClick={toggleFavorite}
            className={coverAction}
          >
            <span className="relative flex">
              <motion.span
                aria-hidden
                className="pointer-events-none absolute inset-0 rounded-full bg-white/35 blur-[3px]"
                initial={{ scale: 0.5, opacity: 0 }}
                animate={halo}
              />
              <motion.span animate={star} className="relative flex">
                <Star size={13} weight={book.favorite ? "fill" : "regular"} />
              </motion.span>
            </span>
          </GlassIconButton>
          <GlassIconButton
            label="标签"
            onClick={(event) => {
              event.stopPropagation();
              onEditTags(book);
            }}
            className={coverAction}
          >
            <Tag size={13} weight={book.tags.length > 0 ? "fill" : "regular"} />
          </GlassIconButton>
          <GlassIconButton
            label="编辑信息"
            onClick={(event) => {
              event.stopPropagation();
              onEditMeta(book);
            }}
            className={coverAction}
          >
            <PencilSimple size={13} />
          </GlassIconButton>
          {canRelink && (
            <GlassIconButton
              label="重新定位原文件"
              onClick={(event) => {
                event.stopPropagation();
                onRelink(book);
              }}
              className={cn(coverAction, "hover:bg-danger/70")}
            >
              <Crosshair size={13} weight="bold" />
            </GlassIconButton>
          )}
          {/* One slot, one export button. The desktop dialog holds all four
              shapes — original file, pack, encrypted pack and catalogue CSV —
              so the card does not need a menu in front of another panel. The
              browser can only download the book's own file, hence no dialog. */}
          {isDesktopRuntime ? (
            <GlassIconButton
              label="导出"
              onClick={(event) => {
                event.stopPropagation();
                onAskExport(book);
              }}
              className={coverAction}
            >
              <Export size={13} />
            </GlassIconButton>
          ) : (
            <GlassIconButton
              label="导出文件"
              onClick={(event) => {
                event.stopPropagation();
                onExportFile(book);
              }}
              className={coverAction}
            >
              <DownloadSimple size={13} />
            </GlassIconButton>
          )}
          {canSend && (
            <GlassIconButton
              label="发送到 Kindle"
              onClick={(event) => {
                event.stopPropagation();
                onSendToKindle?.(book);
              }}
              className={cn(
                coverAction,
                kindlePhase === "success" && "text-accent",
                kindlePhase === "error" && "text-danger",
              )}
            >
              <span className="relative flex">
                <motion.span
                  aria-hidden
                  className="pointer-events-none absolute inset-0 rounded-full bg-white/35 blur-[3px]"
                  initial={{ scale: 0.5, opacity: 0 }}
                  animate={sendHalo}
                />
                <motion.span animate={plane} className="relative flex">
                  <AnimatePresence mode="wait" initial={false}>
                    <motion.span
                      key={
                        kindlePhase === "success" ? "ok" : kindlePhase === "error" ? "bad" : "go"
                      }
                      initial={{ opacity: 0, scale: m.reduce ? 1 : 0.6 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: m.reduce ? 1 : 0.6 }}
                      transition={{ duration: m.reduce ? 0 : 0.16, ease: EASE_LAND }}
                      className="flex"
                    >
                      {kindlePhase === "success" ? (
                        <Check size={13} weight="bold" />
                      ) : kindlePhase === "error" ? (
                        <WarningCircle size={13} weight="bold" />
                      ) : (
                        <PaperPlaneTilt size={13} />
                      )}
                    </motion.span>
                  </AnimatePresence>
                </motion.span>
              </span>
            </GlassIconButton>
          )}
          <GlassIconButton
            label="删除"
            onClick={(event) => {
              event.stopPropagation();
              onAskDelete(book);
            }}
            className={cn(coverAction, "hover:bg-danger/70")}
          >
            <Trash size={13} />
          </GlassIconButton>
        </div>
      )}

      {canSearchAuthor && variant === "grid" && names.length > 1 && (
        <GlassDialog
          open={authorPicker}
          onOpenChange={(next) => {
            if (!next) setAuthorPicker(false);
          }}
          title="选择作者"
          description={`《${book.title}》有多位作者，选一位查看其书籍。`}
          widthClass="w-[min(92vw,360px)]"
        >
          <div className="space-y-1.5">
            {names.map((name) => (
              <GlassButton
                key={name}
                size="sm"
                variant="subtle"
                className="w-full justify-start"
                onClick={() => {
                  setAuthorPicker(false);
                  onSearchAuthor?.(name);
                }}
              >
                {name}
              </GlassButton>
            ))}
          </div>
        </GlassDialog>
      )}

      {canSearchTag && book.tags.length > 1 && (
        <GlassDialog
          open={tagPicker}
          onOpenChange={(next) => {
            if (!next) setTagPicker(false);
          }}
          title="选择标签"
          description={`《${book.title}》有多个标签，选一个查看其书籍。`}
          widthClass="w-[min(92vw,360px)]"
        >
          <div className="space-y-1.5">
            {book.tags.map((tag) => (
              <GlassButton
                key={tag}
                size="sm"
                variant="subtle"
                className="w-full justify-start"
                onClick={() => {
                  setTagPicker(false);
                  onSearchTag?.(tag);
                }}
              >
                {tag}
              </GlassButton>
            ))}
          </div>
        </GlassDialog>
      )}
    </motion.div>
  );
}

interface DeleteDialogProps {
  book: BookSummary | null;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (book: BookSummary, deleteSources: boolean) => void;
}

/** Confirmation for taking a book off the shelf.
 *
 *  Says 「移到回收站」 and means it: the file, the highlights and the position all
 *  survive, so the dialog no longer has to threaten the reader to be honest.
 *  An in-place book can opt into deleting its own file — that branch skips the
 *  bin entirely, because a restored book with a deleted original is a lie.
 */
export function DeleteBookDialog({ book, busy, onCancel, onConfirm }: DeleteDialogProps) {
  const [deleteSources, setDeleteSources] = useState(false);
  const external = book?.external ?? false;
  const close = () => {
    setDeleteSources(false);
    onCancel();
  };
  return (
    <GlassDialog
      open={book !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={deleteSources ? "彻底删除这本书？" : "删除这本书？"}
      description={
        deleteSources
          ? `《${book?.title ?? ""}》和磁盘上的原文件会一并永久删除，无法撤销。`
          : `《${book?.title ?? ""}》会移到回收站，笔记和阅读进度都还在，可以随时恢复。${
              external ? "原文件会保留。" : ""
            }`
      }
      widthClass="w-[min(92vw,420px)]"
    >
      {external && (
        <label className="flex cursor-pointer items-start gap-2 text-left">
          <input
            type="checkbox"
            checked={deleteSources}
            onChange={(event) => setDeleteSources(event.target.checked)}
            disabled={busy}
            className="glass-checkbox mt-0.5 h-4 w-4 rounded"
          />
          <span className="text-text-2 text-xs leading-relaxed">
            同时删除原文件
            <span className="text-text-3 block">勾选后直接彻底删除，不进回收站，不可撤销。</span>
          </span>
        </label>
      )}
      <div className="flex justify-end gap-2 pt-3">
        <GlassButton variant="subtle" onClick={close} disabled={busy}>
          取消
        </GlassButton>
        <GlassButton
          variant="ghost"
          className="text-danger"
          onClick={() => {
            if (!book) return;
            onConfirm(book, deleteSources);
            setDeleteSources(false);
          }}
          disabled={busy || !book}
        >
          {deleteSources ? "彻底删除" : "删除"}
        </GlassButton>
      </div>
    </GlassDialog>
  );
}
