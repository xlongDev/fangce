import type { PairPosition, PairSeekTarget } from "@/features/reader/pairLayout";

/**
 * Where the other pane should go when `from` moved.
 *
 * Same-kind panes (two foliate books, two prose books, two PDFs) sync by
 * section index plus the fraction inside it, keeping the section gap recorded
 * when 联动 was switched on — readest's model, so two translations whose
 * chapters line up stay on the same chapter even when front matter differs.
 * Mixed kinds (EPUB beside a PDF or a text book) have no comparable section
 * indices and fall back to whole-book progress.
 */
export function seekTargetFor(
  from: PairPosition,
  other: PairPosition,
  anchors: { from: number | null | undefined; other: number | null | undefined },
): PairSeekTarget {
  if (from.kind === other.kind && anchors.from != null && anchors.other != null) {
    const last = Math.max(0, other.total - 1);
    const section = Math.max(0, Math.min(last, from.section + (anchors.other - anchors.from)));
    return { mode: "section", section, fraction: from.fraction };
  }
  return { mode: "progress", progress: from.progress };
}
