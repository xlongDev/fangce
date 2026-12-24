/**
 * How a PDF's pages pair up in a two-page spread.
 *
 * A book's cover stands alone, and every later spread puts an even-numbered
 * left page (1-based) beside the odd-numbered one after it: [1], [2,3],
 * [4,5]… In 0-based indices that is [0], [1,2], [3,4]…, so any page index
 * canonicalises onto the left index of its spread. Keeping the mapping in one
 * place stops the rendered pages, the turn step, the jump target, the prefetch
 * and the progress fraction from drifting apart.
 */

/** 0-based left-page index of the spread containing `pageIdx`. */
export function pdfSpreadStart(pageIdx: number): number {
  return pageIdx <= 0 ? 0 : 1 + 2 * Math.floor((pageIdx - 1) / 2);
}

/** The 0-based pages shown in one double-page spread at `start`. */
export function pdfSpreadPages(
  start: number,
  total: number,
): { left: number; right: number | null } {
  const left = Math.max(0, Math.min(start, total - 1));
  const right = left === 0 ? null : left + 1;
  return { left, right: right !== null && right < total ? right : null };
}

/** The next spread's left index in direction `dir`, or null at either end. */
export function pdfNextSpread(start: number, total: number, dir: 1 | -1): number | null {
  if (total <= 1) return null;
  const last = pdfSpreadStart(total - 1);
  const cur = pdfSpreadStart(start);
  const next = dir === 1 ? (cur === 0 ? 1 : cur + 2) : cur <= 1 ? 0 : cur - 2;
  if (next < 0 || next > last || next === cur) return null;
  return next;
}
