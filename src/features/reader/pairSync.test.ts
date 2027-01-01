import { describe, expect, it } from "vitest";

import type { PairPosition } from "@/features/reader/pairLayout";
import { seekTargetFor } from "@/features/reader/pairSync";

function pos(patch: Partial<PairPosition> = {}): PairPosition {
  return {
    kind: "prose",
    section: 0,
    fraction: 0,
    total: 10,
    progress: 0,
    user: true,
    ...patch,
  };
}

describe("seekTargetFor", () => {
  it("keeps the section gap recorded at 联动 on", () => {
    // Companion was one section ahead when the link was made (e.g. the
    // original has extra front matter), and the gap stays as the primary moves.
    const target = seekTargetFor(pos({ section: 3, fraction: 0.4 }), pos({ section: 4 }), {
      from: 2,
      other: 3,
    });
    expect(target).toEqual({ mode: "section", section: 4, fraction: 0.4 });
  });

  it("keeps a negative gap and clamps at either end of the other book", () => {
    expect(seekTargetFor(pos({ section: 4 }), pos({ section: 1 }), { from: 4, other: 1 })).toEqual({
      mode: "section",
      section: 1,
      fraction: 0,
    });

    // Moving the primary to the last section cannot push the companion past its end.
    expect(
      seekTargetFor(pos({ section: 9 }), pos({ section: 4, total: 5 }), {
        from: 0,
        other: 1,
      }),
    ).toEqual({ mode: "section", section: 4, fraction: 0 });

    // And moving back to the start clamps at section 0.
    expect(seekTargetFor(pos({ section: 0 }), pos({ section: 3 }), { from: 5, other: 2 })).toEqual({
      mode: "section",
      section: 0,
      fraction: 0,
    });
  });

  it("falls back to whole-book progress for mixed formats or missing anchors", () => {
    const foliate = pos({ kind: "foliate", section: 2, progress: 0.3 });
    const pdf = pos({ kind: "pdf", section: 7, total: 20, progress: 0.1 });
    expect(seekTargetFor(foliate, pdf, { from: 2, other: 7 })).toEqual({
      mode: "progress",
      progress: 0.3,
    });

    expect(
      seekTargetFor(pos({ section: 2, progress: 0.2 }), pos(), { from: null, other: 0 }),
    ).toEqual({ mode: "progress", progress: 0.2 });
  });
});
