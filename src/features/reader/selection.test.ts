import { describe, expect, it } from "vitest";

import {
  charRange,
  contextAround,
  highlightSegments,
  joinedText,
  matchRanges,
  paragraphAt,
  paragraphStart,
  segmentText,
  selectionBottom,
} from "./selection";
import type { Annotation } from "@/types/ipc";

const paragraphs = ["你好世界", "abc", "🎉x"]; // 4 + 3 + 3 chars → joined "你好世界\nabc\n🎉x"

function annotation(chapterIdx: number, startChar: number, endChar: number): Annotation {
  return {
    id: "a",
    bookId: "b",
    chapterIdx,
    startChar,
    endChar,
    text: "",
    cfi: null,
    color: null,
    style: null,
    note: null,
    createdAt: 0,
  };
}

describe("joinedText / paragraphStart", () => {
  it("joins with newlines and sums preceding lengths plus separators", () => {
    expect(joinedText(paragraphs)).toBe("你好世界\nabc\n🎉x");
    expect(paragraphStart(paragraphs, 0)).toBe(0);
    expect(paragraphStart(paragraphs, 1)).toBe(5);
    expect(paragraphStart(paragraphs, 2)).toBe(9);
  });
});

describe("charRange", () => {
  it("maps paragraph-local positions onto the joined text", () => {
    expect(charRange(paragraphs, 1, 0, 1, 3)).toEqual({ start: 5, end: 8, text: "abc" });
  });

  it("spans paragraphs and keeps the newline separator", () => {
    // End of para 0 through "ab" of para 1.
    expect(charRange(paragraphs, 0, 2, 1, 2)).toEqual({
      start: 2,
      end: 7,
      text: "世界\nab",
    });
  });

  it("counts a surrogate pair as two UTF-16 units", () => {
    // "🎉" is length 2 in UTF-16.
    expect(charRange(paragraphs, 2, 0, 2, 2)).toEqual({ start: 9, end: 11, text: "🎉" });
  });

  it("rejects empty and inverted ranges", () => {
    expect(charRange(paragraphs, 0, 1, 0, 1)).toBeNull();
    expect(charRange(paragraphs, 1, 3, 1, 0)).toBeNull();
  });
});

describe("contextAround", () => {
  it("keeps whole sentences on both sides of the selection", () => {
    const full = "第一句。第二句。目标句子。第四句。第五句。";
    const start = full.indexOf("目标");
    const range = { start, end: start + 4, text: "目标句子" };
    expect(contextAround(full, range)).toBe("第二句。第四句。");
  });

  it("drops the fragment the radius cuts into, not the whole window", () => {
    const full = `甲${"字".repeat(240)}。前文尾巴。目标。后文开头。${"字".repeat(240)}乙`;
    const start = full.indexOf("目标");
    const range = { start, end: start + 2, text: "目标" };
    // The last break before `start` is right after 尾巴; the first after the
    // selection closes 后文开头 — neither side leaks the padded filler.
    expect(contextAround(full, range)).toBe("前文尾巴。后文开头。");
  });

  it("keeps a long sentence whole rather than returning nothing", () => {
    const full = `${"长".repeat(300)}目标${"文".repeat(300)}`;
    const range = { start: 300, end: 302, text: "目标" };
    expect(contextAround(full, range)).toBe(`${"长".repeat(250)}${"文".repeat(250)}`);
  });

  it("handles boundaries and UTF-16 offsets without clipping a surrogate pair", () => {
    expect(contextAround("目标。后文。", { start: 0, end: 2, text: "目标" })).toBe("后文。");
    expect(contextAround("前文。目标", { start: 3, end: 5, text: "目标" })).toBe("前文。");
    const full = "🎉前文。目标。";
    // "🎉" is two UTF-16 units: offsets must stay in the same unit space, and
    // the leading surrogate pair must not be sliced in half.
    expect(contextAround(full, { start: 5, end: 7, text: "目标" })).toBe("🎉前文。");
  });
});

describe("segmentText", () => {
  it("splits a paragraph around a single range", () => {
    expect(segmentText("你好世界", [{ range: [1, 3] }])).toEqual([
      { text: "你", highlighted: false },
      { text: "好世", highlighted: true },
      { text: "界", highlighted: false },
    ]);
  });

  it("returns the whole text untouched without ranges", () => {
    expect(segmentText("abc", [])).toEqual([{ text: "abc", highlighted: false }]);
    expect(segmentText("", [{ range: [0, 1] }])).toEqual([]);
  });

  it("clamps a range that bleeds past the text", () => {
    expect(segmentText("abc", [{ range: [5, 12] }])).toEqual([{ text: "abc", highlighted: false }]);
  });

  it("keeps two touching ranges from merging", () => {
    expect(segmentText("abcd", [{ range: [0, 2] }, { range: [2, 4] }])).toEqual([
      { text: "ab", highlighted: true },
      { text: "cd", highlighted: true },
    ]);
  });

  it("reports the owning annotation on covered runs", () => {
    expect(segmentText("abcd", [{ range: [1, 3], id: "a1" }])).toEqual([
      { text: "a", highlighted: false },
      { text: "bc", highlighted: true, annotationId: "a1" },
      { text: "d", highlighted: false },
    ]);
  });
});

describe("highlightSegments", () => {
  it("marks the part of the paragraph an annotation covers", () => {
    const segments = highlightSegments(paragraphs, 0, [annotation(0, 1, 3)], "");
    expect(segments).toEqual([
      { text: "你", highlighted: false },
      { text: "好世", highlighted: true, annotationId: "a" },
      { text: "界", highlighted: false },
    ]);
  });

  it("covers a whole paragraph when the highlight runs into the next one", () => {
    const segments = highlightSegments(paragraphs, 1, [annotation(0, 5, 12)], "");
    expect(segments).toEqual([{ text: "abc", highlighted: true, annotationId: "a" }]);
  });

  it("marks every occurrence of the search query", () => {
    const segments = highlightSegments(["aXbXc"], 0, [], "x");
    expect(segments).toEqual([
      { text: "a", highlighted: false },
      { text: "X", highlighted: true },
      { text: "b", highlighted: false },
      { text: "X", highlighted: true },
      { text: "c", highlighted: false },
    ]);
  });

  it("keeps annotations and query matches together", () => {
    const segments = highlightSegments(paragraphs, 1, [annotation(0, 5, 6)], "c");
    expect(segments).toEqual([
      { text: "a", highlighted: true, annotationId: "a" },
      { text: "b", highlighted: false },
      { text: "c", highlighted: true },
    ]);
  });
});

describe("matchRanges", () => {
  it("finds overlapping-free occurrences and ignores case", () => {
    expect(matchRanges("Rust in rust", "rust")).toEqual([
      [0, 4],
      [8, 12],
    ]);
  });

  it("returns nothing for a blank query", () => {
    expect(matchRanges("anything", "  ")).toEqual([]);
  });
});

describe("paragraphAt", () => {
  it("locates the paragraph holding an offset of the joined text", () => {
    expect(paragraphAt(paragraphs, 0)).toBe(0);
    expect(paragraphAt(paragraphs, 4)).toBe(0);
    expect(paragraphAt(paragraphs, 5)).toBe(1);
    expect(paragraphAt(paragraphs, 9)).toBe(2);
  });

  it("falls back to the last paragraph past the end", () => {
    expect(paragraphAt(paragraphs, 999)).toBe(2);
    expect(paragraphAt([], 0)).toBe(0);
  });
});

/** A line box; `width` is 0 for the caret-width boxes a line break adds. */
const line = (top: number, bottom: number, width = 40): DOMRect =>
  ({
    top,
    bottom,
    left: 0,
    right: width,
    width,
    height: bottom - top,
    x: 0,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;

describe("selectionBottom", () => {
  it("takes the lowest line that carries text", () => {
    const box = line(100, 160);
    expect(selectionBottom([line(100, 130), line(130, 160)], box)).toBe(160);
  });

  it("ignores the zero-width box a line break adds on the following line", () => {
    // The reader stopped at the end of a line, so the range reports the line
    // it selected plus a caret-width box one line down — the bounding box's
    // own bottom, which would drop the toolbar a whole line below the words.
    const box = line(100, 190);
    expect(selectionBottom([line(100, 130), line(130, 160), line(160, 190, 0)], box)).toBe(160);
  });

  it("falls back to the bounding box when no line has width", () => {
    const box = line(100, 130);
    expect(selectionBottom([line(100, 130, 0)], box)).toBe(130);
    expect(selectionBottom([], box)).toBe(130);
  });
});
