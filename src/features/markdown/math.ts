/**
 * Math rendering for Markdown: `$…$` / `$$…$$` through KaTeX in MathML output.
 *
 * Adapted from Readest (AGPL-3.0-or-later), commit 377459ac1c786304b93ceae2b0da07963b388a14.
 * Source: apps/readest-app/src/utils/md.ts — Copyright (c) Readest contributors.
 * The Pandoc-style inline dollar rule and the MathML-only KaTeX options come
 * from readest's `md.ts`.
 *
 * 方册 adaptation: KaTeX and `marked-katex-extension` are imported lazily
 * inside `loadMathExtension()`, so the first-screen bundle, the Markdown book
 * chunk and the plain-text lexer never carry the renderer; `lexerMathExtension`
 * exposes the same tokenizers without it for the browser importer.
 */
import type { TokenizerAndRendererExtension } from "marked";

export type MathExtension = {
  extensions: TokenizerAndRendererExtension[];
};

/** MathML only: no KaTeX stylesheet or webfonts ship with Fangce. */
export const KATEX_OPTIONS = { throwOnError: false, output: "mathml" } as const;

// Inline math takes Pandoc's rule for `$…$`: a non-space right inside each `$`
// and no digit right after the closing one, so prices like `$5 and $10` stay
// text. No space is needed before the opening `$`, so CJK text like
// `（记为 $N_T$）` renders. `$$…$$` is display math anywhere.
const INLINE_MATH =
  /^\$\$(?!\$)((?:\\.|[^\\\n])*?(?:\\.|[^\\\n$]))\$\$|^\$(?![\s$])((?:\\.|[^\\\n$])*?(?:\\.|[^\\\s$]))\$(?!\d)/;

// The block fence rule marked-katex-extension uses: `$$` alone on its line,
// the TeX body on the following lines, then a closing `$$` line.
const BLOCK_MATH = /^(\${1,2})\n((?:\\[^]|[^\\])+?)\n\1(?:\n|$)/;

export type MathRenderer = (tex: string, displayMode: boolean) => string;

function inlineMathExtension(render: MathRenderer): TokenizerAndRendererExtension {
  return {
    name: "inlineMath",
    level: "inline",
    // Only where math opens: a `$` run that opens none (`$$$x$$$`) is skipped
    // whole, or its `$$x$$` tail would be retried one `$` later.
    start: (src) => {
      for (let index = src.indexOf("$"); index >= 0;) {
        const rest = src.slice(index);
        if (INLINE_MATH.test(rest)) return index;
        index = src.indexOf("$", index + (/^\$+/.exec(rest)?.[0].length ?? 1));
      }
      return undefined;
    },
    tokenizer: (src) => {
      const match = INLINE_MATH.exec(src);
      if (!match) return undefined;
      const displayMode = match[1] !== undefined;
      const text = (displayMode ? match[1] : match[2]) ?? "";
      return { type: "inlineMath", raw: match[0], text: text.trim(), displayMode };
    },
    renderer: (token) => render(String(token.text ?? ""), Boolean(token.displayMode)),
  };
}

function blockMathExtension(render: MathRenderer): TokenizerAndRendererExtension {
  return {
    name: "blockKatex",
    level: "block",
    tokenizer: (src) => {
      const match = BLOCK_MATH.exec(src);
      if (!match) return undefined;
      return {
        type: "blockKatex",
        raw: match[0],
        text: (match[2] ?? "").trim(),
        displayMode: match[1] === "$$",
      };
    },
    renderer: (token) => `${render(String(token.text ?? ""), true)}\n`,
  };
}

const escapeMathSource: MathRenderer = (tex) =>
  tex.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * Tokenizer-only math extensions for the plain-text lexer
 * (`src/lib/local/markdown.ts`). Its renderer escapes the TeX source instead of
 * producing markup, so a stray `parse()` call can never emit raw math HTML.
 */
export function lexerMathExtension(): MathExtension {
  return {
    extensions: [blockMathExtension(escapeMathSource), inlineMathExtension(escapeMathSource)],
  };
}

/** Loads KaTeX + marked-katex-extension on demand (their own lazy chunk). */
export async function loadMathExtension(): Promise<MathExtension> {
  const [{ default: katex }, { default: markedKatex }] = await Promise.all([
    import("katex"),
    import("marked-katex-extension"),
  ]);
  const render: MathRenderer = (tex, displayMode) =>
    katex.renderToString(tex, { ...KATEX_OPTIONS, displayMode });
  // Keep marked-katex-extension's block rule; its inline rule is replaced by
  // the Pandoc-style one above (the same swap readest makes).
  const block =
    markedKatex(KATEX_OPTIONS).extensions?.filter((extension) => extension.name === "blockKatex") ??
    [];
  return { extensions: [...block, inlineMathExtension(render)] };
}
