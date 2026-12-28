import { describe, expect, it } from "vitest";

import { locateLayerText, setTtsWashRule } from "./pdfTextSelection";

/**
 * `locateLayerText` anchors the read-aloud wash in a page's text layer. The
 * layer is real DOM here: one span per pdf.js text item, exactly as the
 * viewer builds them.
 */

const layer = (...spans: string[]): HTMLElement => {
  const div = document.createElement("div");
  for (const text of spans) {
    const span = document.createElement("span");
    span.textContent = text;
    div.append(span);
  }
  return div;
};

describe("locateLayerText", () => {
  it("finds the needle exactly when the whitespace agrees", () => {
    // Layer: "Hello world of PDF" — needle starts at 6.
    const hit = locateLayerText(layer("Hello ", "world of PDF"), "world of", 0, 5);
    expect(hit).toEqual({ start: 6, end: 11 });
  });

  it("resolves a span inside the needle, not just its head", () => {
    // Layer: "Hello world of PDF" — "of" sits at 12.
    const hit = locateLayerText(layer("Hello ", "world of PDF"), "world of PDF", 6, 8);
    expect(hit).toEqual({ start: 12, end: 14 });
  });

  it("collapses whitespace when the two pipelines disagree", () => {
    // Layer: "Hello  world" (two spaces, pdf.js item spacing); the spoken
    // sentence has one. Exact match fails, the collapsed one must not.
    const hit = locateLayerText(layer("Hel", "lo  wo", "rld"), "Hello world", 6, 11);
    expect(hit).toEqual({ start: 7, end: 12 });
  });

  it("carries the span across the collapse", () => {
    // Layer: "A  big  cat"; needle "A big cat", span "big" at 2..5.
    const hit = locateLayerText(layer("A  big  cat"), "A big cat", 2, 5);
    expect(hit).toEqual({ start: 3, end: 6 });
  });

  it("still anchors when extraction dropped a glyph the layer draws", () => {
    // Real page 4 of 不被替代的人: pdf-extract drops 工 (工作方式) and 年
    // (10年前), so neither the exact nor the collapsed match finds the
    // sentence, and the whole sentence was read with no wash on the page.
    const page = layer(
      "我不假思索地回答：“",
      "一觉醒来，发现现在的AI只是一场梦，工作方式一下",
      "回到了10年前。",
      "”",
      "对！没有AI可用。",
    );
    const needle = "我不假思索地回答：“一觉醒来，发现现在的AI只是一场梦，作方式一下回到了10前。”";
    expect(locateLayerText(page, needle, 0, needle.length)).toEqual({ start: 0, end: 43 });
    // The word being read maps across the dropped glyph, not to the needle's
    // own offsets.
    expect(locateLayerText(page, needle, 29, 31)).toEqual({ start: 30, end: 32 });
    expect(locateLayerText(page, needle, 33, 36)).toEqual({ start: 34, end: 37 });
    expect(locateLayerText(page, needle, 39, 41)).toEqual({ start: 41, end: 43 });
  });

  it("publishes the wash background for the canvas overlay on theme changes", () => {
    setTtsWashRule("background-color: rgba(201, 138, 46, 0.36); border-radius: 2px;");
    expect(
      getComputedStyle(document.documentElement).getPropertyValue("--pdf-tts-wash-bg").trim(),
    ).toBe("rgba(201, 138, 46, 0.36)");
    setTtsWashRule("background-color: rgba(233, 161, 59, 0.36); border-radius: 2px;");
    expect(
      getComputedStyle(document.documentElement).getPropertyValue("--pdf-tts-wash-bg").trim(),
    ).toBe("rgba(233, 161, 59, 0.36)");
  });

  it("returns null when the text is not on the page", () => {
    expect(locateLayerText(layer("Hello world"), "Goodbye", 0, 3)).toBeNull();
  });

  it("returns null for an empty or degenerate span", () => {
    expect(locateLayerText(layer("Hello"), "", 0, 0)).toBeNull();
    expect(locateLayerText(layer("Hello"), "Hello", 2, 2)).toBeNull();
  });
});
