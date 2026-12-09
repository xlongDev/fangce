/**
 * A mindmap as a standalone SVG file.
 *
 * A markmap on screen is more than its markup: its stylesheet is injected into
 * the page head, `currentColor` is resolved by the app's theme classes, and the
 * drawn `<g>` carries the current pan/zoom. Copying the live SVG without
 * dealing with those three gives a file that renders blank or clipped when
 * opened on its own.
 */

const SVG_NS = "http://www.w3.org/2000/svg";
const PADDING = 16;

/** Only the layout bounds are needed; the live map has them in `state.rect`. */
export interface MindmapRect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/**
 * The serialized SVG, with its bounds and colours made explicit.
 *
 * `ink`/`paper` are resolved from the live element by the caller: they are the
 * app's theme colours, which a standalone file cannot inherit.
 */
export function mindmapSvgMarkup(
  svg: SVGSVGElement,
  rect: MindmapRect,
  ink: string,
  paper: string,
): string {
  const copy = svg.cloneNode(true) as SVGSVGElement;
  copy.setAttribute("xmlns", SVG_NS);

  const x = rect.x1 - PADDING;
  const y = rect.y1 - PADDING;
  const width = Math.max(1, Math.ceil(rect.x2 - rect.x1 + PADDING * 2));
  const height = Math.max(1, Math.ceil(rect.y2 - rect.y1 + PADDING * 2));
  copy.setAttribute("viewBox", `${x} ${y} ${width} ${height}`);
  copy.setAttribute("width", String(width));
  copy.setAttribute("height", String(height));

  // The `<g>`'s transform is d3-zoom's fit-to-viewport. In a standalone file
  // the viewBox above already frames the whole map, so drop the pan/zoom.
  for (const child of Array.from(copy.children)) {
    if (child.tagName.toLowerCase() === "g") child.removeAttribute("transform");
  }

  copy.style.color = ink;
  const computed = getComputedStyle(svg);
  copy.style.setProperty(
    "--markmap-font",
    `${computed.fontStyle} ${computed.fontWeight} ${computed.fontSize}/${computed.lineHeight} ${computed.fontFamily}`,
  );

  const background = document.createElementNS(SVG_NS, "rect");
  background.setAttribute("x", String(x));
  background.setAttribute("y", String(y));
  background.setAttribute("width", String(width));
  background.setAttribute("height", String(height));
  background.setAttribute("fill", paper);
  copy.insertBefore(background, copy.firstChild);

  return new XMLSerializer().serializeToString(copy);
}
