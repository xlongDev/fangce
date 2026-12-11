import { describe, expect, it } from "vitest";

import { PREVIEW_CHILDREN, previewTree, type PreviewNode } from "./mindmapPreview";

const node = (content: string, children: PreviewNode[] = []): PreviewNode => ({
  content,
  children,
});

describe("previewTree", () => {
  it("keeps a map that already fits and says nothing extra", () => {
    const root = node(
      "# 章",
      Array.from({ length: 7 }, (_, i) => node(`## ${i}`)),
    );
    const preview = previewTree(root);

    expect(preview.children).toHaveLength(7);
    expect(preview.children.some((child) => child.content.includes("还有"))).toBe(false);
  });

  it("folds a flat list and says how many it folded", () => {
    // The case that produced a blank box: 34 bullets under one heading, all
    // fitted into 230px at 9%.
    const root = node(
      "# 章",
      Array.from({ length: 34 }, (_, i) => node(`- ${i}`)),
    );
    const preview = previewTree(root);

    expect(preview.children).toHaveLength(PREVIEW_CHILDREN + 1);
    expect(preview.children[PREVIEW_CHILDREN]?.content).toBe("…… 还有 26 项");
  });

  it("prunes at every level, not only the root", () => {
    const branch = node(
      "## 分支",
      Array.from({ length: 12 }, (_, i) => node(`- ${i}`)),
    );
    const root = node("# 章", [branch]);
    const preview = previewTree(root);

    expect(preview.children[0]?.children).toHaveLength(PREVIEW_CHILDREN + 1);
  });

  it("leaves the original tree alone", () => {
    // `transformer.transform` hands back a tree the enlarged view may still
    // draw; the preview must not shorten it.
    const root = node(
      "# 章",
      Array.from({ length: 10 }, (_, i) => node(`- ${i}`)),
    );
    previewTree(root);
    expect(root.children).toHaveLength(10);
  });
});
