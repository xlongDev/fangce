/**
 * The in-memory book shape `makeMarkdownBook` hands to foliate-js.
 *
 * Readest keeps these in `@/libs/document`; Fangce has no single document
 * module, so the Markdown path declares the slice it actually returns here,
 * next to the code that produces it. `BookMetadata` is a type alias (not an
 * interface) so it stays assignable to foliate's `Record<string, unknown>`
 * metadata bag in `src/types/foliate-js.d.ts`.
 */

/** Metadata carried by a standalone Markdown book (frontmatter + defaults). */
export type BookMetadata = {
  title: string;
  author: string | string[];
  language: string;
  subtitle?: string;
  description?: string;
  subject?: string | string[];
  identifier?: string;
  isbn?: string;
  publisher?: string;
  published?: string;
  series?: string;
  seriesIndex?: number;
  /** Reserved for the deferred cover work; frontmatter does not set it yet. */
  coverImageUrl?: string;
};

/** One entry of the heading outline built from `<h1>`–`<h6>`. */
export type TocItem = {
  label: string;
  href: string;
  subitems?: TocItem[];
};

/** One `<h1>`-delimited section of the rendered Markdown book. */
export type BookSection = {
  id: string;
  cfi: string;
  size: number;
  linear: "yes";
  /** Lazy `blob:` URL of the raw XHTML section (revoked by `destroy`). */
  load: () => string;
  /** Transformed XHTML for the paginator; cached until `unload`. */
  loadContent: () => Promise<string>;
  unload: () => void;
  loadText: () => Promise<string>;
  createDocument: () => Promise<Document>;
};

/** The foliate-compatible document returned by `buildHtmlBook`. */
export type BookDoc = {
  metadata: BookMetadata;
  rendition: { layout: "reflowable" };
  dir: "ltr" | "rtl";
  toc: TocItem[];
  sections: BookSection[];
  transformTarget: EventTarget;
  splitTOCHref: (href: string) => string[];
  getTOCFragment: (doc: Document, id: string) => Element | null;
  resolveHref: (
    href: string,
  ) => { index: number; anchor: (doc: Document) => Element | null } | null;
  isExternal: (uri: string) => boolean;
  getCover: () => Promise<Blob | null>;
  destroy: () => void;
};
