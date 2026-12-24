/**
 * pdf.js's own annotation layer, wired to the reader's navigation and external
 * link handling.
 *
 * A PDF's embedded annotations are part of the document: internal links jump
 * between pages, external links open in the system browser, and author highlights
 * or stickies are drawn where the publisher put them. Rolling our own overlay
 * would mean reimplementing pdf.js's quad and border geometry; the layer it
 * ships already knows all of that and only needs a small `linkService` adapter.
 */

import type { PDFDocumentProxy, PDFPageProxy, PageViewport } from "pdfjs-dist";
import { AnnotationLayer } from "pdfjs-dist";

import { openExternal } from "./external";

/**
 * The subset of `PDFLinkService` that `AnnotationLayer` calls. Internal
 * destinations are resolved to a 0-based page index and handed back to the
 * reader; external URLs go through the same `openExternal` EPUB links use.
 */
export function createPdfLinkService(opts: {
  doc: PDFDocumentProxy;
  onNavigate: (pageIdx: number) => void;
  onStep?: (dir: 1 | -1) => void;
}) {
  const resolvePage = async (dest: unknown): Promise<number | null> => {
    let explicit = dest;
    if (typeof dest === "string") {
      try {
        explicit = await opts.doc.getDestination(dest);
      } catch {
        return null;
      }
    }
    if (!Array.isArray(explicit)) return null;
    const ref = explicit[0];
    if (ref && typeof ref === "object") {
      try {
        return await opts.doc.getPageIndex(ref as Parameters<PDFDocumentProxy["getPageIndex"]>[0]);
      } catch {
        return null;
      }
    }
    return Number.isInteger(ref) ? (ref as number) : null;
  };

  return {
    externalLinkEnabled: true,
    addLinkAttributes(link: HTMLAnchorElement, url: string) {
      link.href = "#";
      link.title = url;
      link.addEventListener("click", (event) => {
        event.preventDefault();
        openExternal(url);
      });
    },
    getDestinationHash: () => "#",
    getAnchorUrl: () => "#",
    async goToDestination(dest: unknown) {
      const page = await resolvePage(dest);
      if (page !== null) opts.onNavigate(page);
    },
    async executeNamedAction(action: string) {
      if (action === "NextPage") opts.onStep?.(1);
      if (action === "PrevPage") opts.onStep?.(-1);
    },
    async getAttachmentContent() {
      return null;
    },
    executeSetOCGState() {},
  };
}

/** Renders the page's embedded annotations into `div`, over the text layer. */
export async function renderPdfAnnotations(opts: {
  doc: PDFDocumentProxy;
  page: PDFPageProxy;
  div: HTMLDivElement;
  viewport: PageViewport;
  linkService: ReturnType<typeof createPdfLinkService>;
}): Promise<AnnotationLayer> {
  const annotations = await opts.page.getAnnotations();
  const layer = new AnnotationLayer({
    div: opts.div,
    page: opts.page,
    viewport: opts.viewport.clone({ dontFlip: true }),
    linkService: opts.linkService,
  } as ConstructorParameters<typeof AnnotationLayer>[0]);
  // pdf.js v6's own AnnotationLayerBuilder passes only these fields to render;
  // the published types still list constructor fields as required here.
  await layer.render({
    annotations,
    imageResourcesPath: `${import.meta.env.BASE_URL}pdfjs/images/`,
    renderForms: false,
    enableAnnotationEditing: false,
    enableScripting: false,
  } as Parameters<AnnotationLayer["render"]>[0]);
  return layer;
}
