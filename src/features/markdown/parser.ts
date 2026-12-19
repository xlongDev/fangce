/**
 * The scoped Marked parser shared by the Markdown reader (`md.ts`) and the
 * browser importer (`src/lib/local/markdown.ts`).
 *
 * `marked` itself is a shared singleton also imported by the annotation note
 * renderer and the export dialog, and must not gain footnote parsing as a side
 * effect — so every Markdown consumer builds its own `Marked` instance here.
 */
import { Marked } from "marked";
import markedFootnote from "marked-footnote";

import type { MathExtension } from "./math";
import {
  FOOTNOTE_PREFIX_ID,
  expandInlineFootnotes,
  normalizeFootnoteDefinitionIndent,
} from "./mdFootnotes";

export function createMarkdownParser(math: MathExtension | null = null): Marked {
  const parser = new Marked({ gfm: true }).use(markedFootnote({ prefixId: FOOTNOTE_PREFIX_ID }), {
    hooks: {
      preprocess: (src) => expandInlineFootnotes(normalizeFootnoteDefinitionIndent(src)),
    },
  });
  if (math) parser.use({ extensions: math.extensions });
  return parser;
}
