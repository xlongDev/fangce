import { describe, expect, it } from "vitest";

import { mindmapSvgMarkup } from "./mindmapExport";

describe("mindmapSvgMarkup", () => {
  it("frames the whole map and drops the on-screen zoom", () => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.innerHTML =
      '<style>.markmap-node{color:red}</style><g transform="translate(-120,-80) scale(0.5)"><text>node</text></g>';
    const markup = mindmapSvgMarkup(
      svg,
      { x1: 10, y1: 20, x2: 210, y2: 120 },
      "rgb(255, 0, 0)",
      "rgb(20, 22, 28)",
    );

    expect(markup).toContain('viewBox="-6 4 232 132"');
    expect(markup).toContain('width="232"');
    expect(markup).toContain('height="132"');
    expect(markup).not.toContain("translate(-120,-80)");
    expect(markup).toContain(".markmap-node{color:red}");
    expect(markup).toContain("rgb(255, 0, 0)");
    expect(markup).toContain('fill="rgb(20, 22, 28)"');
  });
});
