import { cn } from "@/lib/cn";

interface GeneratedCoverProps {
  /** Stable id: the ground is hashed from it, so renaming a book keeps its
   *  colour. */
  id: string;
  /** The cover's only text. Author, format and labels already sit under the
   *  tile — printing them again within 40px is the same fact twice. */
  title: string;
  className?: string;
}

const TONES = 6;

/** FNV-1a: cheap, deterministic, spreads ids across the six tones evenly. */
function toneOf(id: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % TONES;
}

/**
 * A typographic cover for a book that has no picture of its own.
 *
 * Pure view: nothing is written and `coverUrl` stays null, so exports and
 * backups never pick up a pretend cover, and the title follows a rename for
 * free. Ground + spine hairline + centred serif title.
 *
 * One DOM for three sizes: a grid tile shows the title; anything narrower than
 * 96px (list row, continue-reading card) falls back to the first character.
 * The box must be sized by the caller — this fills it.
 */
export function GeneratedCover({ id, title, className }: GeneratedCoverProps) {
  const mark = Array.from(title.trim())[0] ?? "";
  return (
    <span
      aria-hidden
      data-generated-cover
      className={cn(
        "@container relative flex h-full w-full items-center justify-center overflow-hidden text-center",
        className,
      )}
      style={{ backgroundColor: `var(--cover-tone-${toneOf(id)})`, color: "var(--cover-ink)" }}
    >
      <span
        className="absolute inset-y-0 left-[8%] w-px"
        style={{ backgroundColor: "var(--cover-spine)" }}
      />
      <span className="hidden min-w-0 px-[13%] @min-[96px]:flex @min-[96px]:items-center">
        <span className="line-clamp-3 font-serif text-[length:clamp(13px,11cqw,15px)] leading-[1.4] font-medium">
          {title}
        </span>
      </span>
      <span className="font-serif text-[20px] leading-none font-medium @min-[96px]:hidden">
        {mark}
      </span>
    </span>
  );
}
