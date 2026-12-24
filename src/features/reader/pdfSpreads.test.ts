import { describe, expect, it } from "vitest";

import { pdfNextSpread, pdfSpreadPages, pdfSpreadStart } from "./pdfSpreads";

describe("pdfSpreadStart", () => {
  it("gives the cover its own spread and pairs every later page from an even left page", () => {
    // 0-based: [0], [1,2], [3,4], [5,6]…
    expect([0, 1, 2, 3, 4, 5, 6].map(pdfSpreadStart)).toEqual([0, 1, 1, 3, 3, 5, 5]);
  });

  it("keeps a negative index at the cover", () => {
    expect(pdfSpreadStart(-3)).toBe(0);
  });
});

describe("pdfSpreadPages", () => {
  it("shows the cover alone", () => {
    expect(pdfSpreadPages(0, 7)).toEqual({ left: 0, right: null });
  });

  it("pairs an even left page with the odd page after it", () => {
    expect(pdfSpreadPages(1, 7)).toEqual({ left: 1, right: 2 });
    expect(pdfSpreadPages(3, 7)).toEqual({ left: 3, right: 4 });
    expect(pdfSpreadPages(5, 7)).toEqual({ left: 5, right: 6 });
  });

  it("leaves the final page alone on an odd-count book", () => {
    expect(pdfSpreadPages(7, 8)).toEqual({ left: 7, right: null });
  });

  it("clamps a start past the end onto the last page", () => {
    expect(pdfSpreadPages(99, 4)).toEqual({ left: 3, right: null });
  });
});

describe("pdfNextSpread", () => {
  it("walks cover → [2,3] → [4,5] → … and back", () => {
    expect(pdfNextSpread(0, 7, 1)).toBe(1);
    expect(pdfNextSpread(1, 7, 1)).toBe(3);
    expect(pdfNextSpread(3, 7, 1)).toBe(5);
    expect(pdfNextSpread(5, 7, 1)).toBe(null);
    expect(pdfNextSpread(5, 7, -1)).toBe(3);
    expect(pdfNextSpread(3, 7, -1)).toBe(1);
    expect(pdfNextSpread(1, 7, -1)).toBe(0);
    expect(pdfNextSpread(0, 7, -1)).toBe(null);
  });

  it("canonicalises a right-page index before stepping", () => {
    expect(pdfNextSpread(2, 7, 1)).toBe(3);
    expect(pdfNextSpread(2, 7, -1)).toBe(0);
  });

  it("has no spread to turn to in a one-page book", () => {
    expect(pdfNextSpread(0, 1, 1)).toBe(null);
    expect(pdfNextSpread(0, 1, -1)).toBe(null);
  });

  it("lands on the last page alone when the book has an odd page count", () => {
    expect(pdfNextSpread(5, 8, 1)).toBe(7);
    expect(pdfNextSpread(7, 8, 1)).toBe(null);
  });
});
