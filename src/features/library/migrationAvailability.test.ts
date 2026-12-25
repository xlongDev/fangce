import { describe, expect, it } from "vitest";

import { migrationAvailability } from "@/features/library/migrationAvailability";

const external = { external: true };
const library = { external: false };

describe("migrationAvailability", () => {
  it("disables both actions when nothing is selected", () => {
    const state = migrationAvailability([], true);
    expect(state.canCopyInto).toBe(false);
    expect(state.canCopyOut).toBe(false);
  });

  it("disables 复制进书库 when every selected book is already in the library", () => {
    const state = migrationAvailability([library, library], true);
    expect(state.canCopyInto).toBe(false);
    expect(state.copyIntoTip).toBe("所选书籍已在书库内");
    expect(state.canCopyOut).toBe(true);
    expect(state.copyOutTip).toContain("2 本书库副本");
  });

  it("disables 转为原地读 when every selected book is already external", () => {
    const state = migrationAvailability([external, external], true);
    expect(state.canCopyOut).toBe(false);
    expect(state.copyOutTip).toBe("所选书籍已是原地读");
    expect(state.canCopyInto).toBe(true);
    expect(state.copyIntoTip).toContain("2 本原地读书");
  });

  it("keeps both actions available for a mixed selection and names the skipped count", () => {
    const state = migrationAvailability([external, external, library], true);
    expect(state.externalCount).toBe(2);
    expect(state.libraryCount).toBe(1);
    expect(state.canCopyInto).toBe(true);
    expect(state.canCopyOut).toBe(true);
    expect(state.copyIntoTip).toContain("其中 2 本为原地读");
    expect(state.copyIntoTip).toContain("其余 1 本跳过");
    expect(state.copyOutTip).toContain("其中 1 本为书库副本");
    expect(state.copyOutTip).toContain("其余 2 本跳过");
  });

  it("disables both actions outside the desktop runtime", () => {
    const state = migrationAvailability([external, library], false);
    expect(state.canCopyInto).toBe(false);
    expect(state.canCopyOut).toBe(false);
  });
});
