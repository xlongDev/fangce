import { describe, expect, it } from "vitest";

import {
  SEARCH_HIT_HEX,
  TTS_WASH_STYLES,
  contrastOnSurface,
  foliateWash,
  legibleOn,
  parseWashHex,
  washCss,
  washInk,
  washRule,
} from "./ttsWash";

const MARKER = "#ffd12e";
const JADE_DARK = "#5cc28a";
const JADE_LIGHT = "#267a55";

/** `rgba(r, g, b, a)` — the alpha is the fourth component. */
const alphaOf = (rgba: string) => Number(rgba.slice(0, -1).split(", ")[3]);

const lum = (bytes: readonly number[]) => {
  const [r, g, b] = bytes.map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};

describe("the read-aloud wash", () => {
  it("falls back to the theme ink per surface, and lends it to a line", () => {
    expect(washInk(null, true)).toBe("#e9a13b");
    // A line-style wash is nudged toward black for contrast on white paper;
    // the accent itself stays #c98a2e everywhere else.
    expect(washInk(null, false)).toBe("#976823");
    expect(washInk(MARKER, true)).toBe(MARKER);
    expect(washCss("underline", null, true).textDecorationColor).toBe(washInk(null, true));
  });

  it("takes the live accent instead of the theme's old amber", () => {
    expect(washInk(null, true, JADE_DARK)).toBe(JADE_DARK);
    expect(washInk(null, false, JADE_LIGHT)).toBe(JADE_LIGHT);
    expect(washCss("underline", null, true, JADE_DARK).textDecorationColor).toBe(JADE_DARK);
    expect(washCss("highlight", null, false, JADE_LIGHT).backgroundColor).toBe(
      "rgba(38, 122, 85, 0.36)",
    );
    expect(foliateWash("highlight", null, false, JADE_LIGHT)).toEqual({
      draw: "highlight",
      color: "rgba(38, 122, 85, 0.36)",
      opacity: 1,
    });
  });

  it("lays the theme band strong enough to see on both papers, without burying the text", () => {
    expect(washCss("highlight", null, true).backgroundColor).toBe("rgba(233, 161, 59, 0.36)");
    expect(washCss("highlight", null, false).backgroundColor).toBe("rgba(201, 138, 46, 0.36)");
    expect(washRule("highlight", null, true)).toBe(
      "background-color: rgba(233, 161, 59, 0.36); border-radius: 2px;",
    );
    // The band is a wash over the reading surface: composite it, then check the
    // reader's text against what actually lands on the page.
    for (const [dark, surface, text, ink] of [
      [true, [21, 24, 29], [201, 206, 216], [233, 161, 59]],
      [false, [251, 251, 253], [27, 29, 34], [201, 138, 46]],
    ] as const) {
      const band = ink.map((v, i) => v * 0.36 + surface[i]! * 0.64);
      const ratio =
        (Math.max(lum(text), lum(band)) + 0.05) / (Math.min(lum(text), lum(band)) + 0.05);
      expect(ratio, dark ? "dark" : "light").toBeGreaterThanOrEqual(4.5);
    }
  });

  it("lays a marker on at the annotation highlights' own strength", () => {
    expect(washCss("highlight", MARKER, true).backgroundColor).toBe("rgba(255, 209, 46, 0.26)");
    expect(washCss("highlight", MARKER, false).backgroundColor).toBe("rgba(255, 209, 46, 0.36)");
  });

  it("keeps a line-style wash readable on both papers", () => {
    // Presets already clear 4.5:1, so a line keeps the accent the reader chose.
    expect(legibleOn(JADE_DARK, true)).toBe(JADE_DARK);
    expect(legibleOn(JADE_LIGHT, false)).toBe(JADE_LIGHT);
    // A pale custom yellow would be 1.4:1 on paper; it is nudged, not dropped.
    expect(contrastOnSurface(MARKER, false)).toBeLessThan(4.5);
    expect(contrastOnSurface(legibleOn(MARKER, false), false)).toBeGreaterThanOrEqual(4.5);
    expect(contrastOnSurface(legibleOn("#0a1a2a", true), true)).toBeGreaterThanOrEqual(4.5);
    expect(legibleOn("nope", false)).toBe("#000000");
  });

  it("draws every line style in a readable ink", () => {
    for (const { key } of TTS_WASH_STYLES) {
      if (key === "highlight") continue;
      for (const dark of [true, false]) {
        const css = washCss(key, MARKER, dark, JADE_DARK);
        const ink = dark ? MARKER : washInk(MARKER, false);
        expect(JSON.stringify(css), key).toContain(ink);
        expect(contrastOnSurface(ink, dark), key).toBeGreaterThanOrEqual(4.5);
        // A line is opaque: a translucent rule reads as a rendering defect.
        expect(JSON.stringify(css), key).not.toMatch(/rgba\(/);
        expect(css.backgroundColor, key).toBeUndefined();
      }
    }
  });

  it("gives every style a shape of its own", () => {
    const shapes = TTS_WASH_STYLES.map(({ key }) => JSON.stringify(washCss(key, MARKER, true)));
    expect(new Set(shapes).size).toBe(TTS_WASH_STYLES.length);
  });

  it("outlines the glyphs rather than boxing the run, so a wrapped run cannot be framed", () => {
    const css = washCss("outline", MARKER, true);
    expect(css.outline).toBeUndefined();
    expect(css.backgroundColor).toBeUndefined();
    // Four offsets: one per side, or the ink covers the letter instead.
    expect(String(css.textShadow).split(", ")).toHaveLength(4);
  });

  it("lets the search hit draw a thinner outline without changing the voice", () => {
    // 朗读高亮、标注仍用 vendor 的 1px，搜索命中单独收细到 0.5px。
    expect(washCss("outline", null, false)).toEqual({
      textShadow: `1px 0 0 #976823, -1px 0 0 #976823, 0 1px 0 #976823, 0 -1px 0 #976823`,
    });
    const thin = washCss("outline", null, false, "#c98a2e", SEARCH_HIT_HEX, "0.5px");
    expect(thin.textShadow).toContain(`0.5px 0 0 ${SEARCH_HIT_HEX}`);
    expect(thin.textShadow).not.toContain("1px");
  });

  it("serialises to real CSS, with every length carrying its unit", () => {
    const rule = washRule("highlight", MARKER, true);
    expect(rule).toBe("background-color: rgba(255, 209, 46, 0.26); border-radius: 2px;");
    expect(washRule("squiggly", MARKER, true)).toContain("text-decoration: underline wavy;");
    expect(washRule("underline", MARKER, true)).toContain("text-underline-offset: 3px;");
    // A bare number is not a length: the browser drops the declaration, and the
    // PDF wash then draws at the default weight instead of the chosen one.
    for (const { key } of TTS_WASH_STYLES) {
      const serialised = washRule(key, MARKER, true);
      expect(serialised, key).not.toMatch(/:\s*[\d.]+\s*;/);
    }
  });

  it("divides the custom colour back up for foliate's own opacity", () => {
    // foliate paints the group at 0.3, so the colour has to carry the rest.
    expect(alphaOf(foliateWash("highlight", MARKER, true, JADE_DARK).color) * 0.3).toBeCloseTo(
      0.26,
      6,
    );
    // White paper asks for 0.36, more than a colour can carry — it tops out.
    expect(foliateWash("highlight", MARKER, false, JADE_LIGHT).color).toBe("rgba(255, 209, 46, 1)");
  });

  it("takes an ink off the reader's keyboard, however they spell it", () => {
    expect(parseWashHex("#56AEE2")).toBe("#56aee2");
    // The `#` is optional, because half of what a reader pastes does not have one.
    expect(parseWashHex("56aee2")).toBe("#56aee2");
    expect(parseWashHex("  #56aee2  ")).toBe("#56aee2");
    // Three digits expand the way CSS expands them.
    expect(parseWashHex("#f0a")).toBe("#ff00aa");
    // Anything that is not a colour is not a colour — the field reverts on
    // blur rather than storing a broken ink every renderer would then agree on.
    expect(parseWashHex("")).toBeNull();
    expect(parseWashHex("#56aee")).toBeNull();
    expect(parseWashHex("#gggggg")).toBeNull();
    expect(parseWashHex("blue")).toBeNull();
    expect(parseWashHex("rgb(1,2,3)")).toBeNull();
  });

  it("hands the line painters a readable ink, the same as an annotation does", () => {
    expect(foliateWash("underline", MARKER, true, JADE_DARK)).toEqual({
      draw: "underline",
      color: MARKER,
    });
    expect(foliateWash("squiggly", null, false, JADE_LIGHT)).toEqual({
      draw: "squiggly",
      color: JADE_LIGHT,
    });
    expect(foliateWash("outline", null, true, JADE_DARK)).toEqual({
      draw: "outline",
      color: JADE_DARK,
    });
  });

  it("lets a search line take the fixed hit ink without touching the voice", () => {
    // 四种线形在「跟随主题色」下都画搜索命中的琥珀色，不再做纸面对比适配。
    for (const { key } of TTS_WASH_STYLES) {
      if (key === "highlight") continue;
      for (const dark of [true, false]) {
        const css = washCss(key, null, dark, "#c98a2e", SEARCH_HIT_HEX);
        expect(JSON.stringify(css), `${key} ${dark}`).toContain(SEARCH_HIT_HEX);
        expect(JSON.stringify(css), `${key} ${dark}`).not.toContain("#976823");
        // 朗读高亮没传覆盖参数，仍走原来的 legibleOn 适配。
        expect(JSON.stringify(washCss(key, null, dark, "#c98a2e"))).not.toContain(SEARCH_HIT_HEX);
      }
      expect(foliateWash(key, null, true, JADE_DARK, SEARCH_HIT_HEX)).toEqual({
        draw: key,
        color: SEARCH_HIT_HEX,
      });
      expect(foliateWash(key, null, true, JADE_DARK).color, key).not.toBe(SEARCH_HIT_HEX);
    }
    // 读者挑的自定义色也不被覆盖。
    expect(washCss("underline", MARKER, false, "#c98a2e", undefined).textDecorationColor).toBe(
      washInk(MARKER, false),
    );
  });
});
