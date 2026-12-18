import type { TokenizerAndRendererExtension } from "marked";

/**
 * Dynamic-import seam for the deferred KaTeX math increment
 * (`docs/development/MARKDOWN_READEST_MIGRATION.md` §9.1).
 *
 * The first version ships without math: `$…$` / `$$…$$` stay literal text and
 * `sanitizeHtml` runs without MathML, so neither KaTeX nor its CSS enters any
 * bundle. When the increment lands, this function is the one place that
 * `await import("marked-katex-extension")` and `await import("katex")` (with
 * `output: "mathml"`), returning the extension so `md.ts` can register it on
 * its scoped parser and flip `sanitizeHtml`'s `mathMl` option on. It returns
 * `null` until then, which keeps `enableMath` an inert reserved switch.
 */
export type MathExtension = {
  extensions: TokenizerAndRendererExtension[];
};

export async function loadMathExtension(): Promise<MathExtension | null> {
  return null;
}
