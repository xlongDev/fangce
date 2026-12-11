/**
 * The inline mind map is a preview of the map's shape, not all of it.
 *
 * markmap fits whatever it is handed into a 230px box. A model that answers with
 * a flat list — one heading and thirty-four bullets — hands it 35 nodes, and the
 * fit lands at 9%: a box that reads as empty. Keeping the first few children of
 * each node and saying how many were folded keeps the preview legible; the
 * enlarged view still shows every node.
 */

/** Children kept per node in the preview. */
export const PREVIEW_CHILDREN = 8;

/** The subset of markmap's node shape this module rewrites. */
export interface PreviewNode {
  content: string;
  children: PreviewNode[];
  payload?: { [key: string]: unknown };
}

export function previewTree(node: PreviewNode, max: number = PREVIEW_CHILDREN): PreviewNode {
  const children = node.children ?? [];
  const kept = children.slice(0, max).map((child) => previewTree(child, max));
  if (children.length <= max) return { ...node, children: kept };
  return {
    ...node,
    children: [...kept, { content: `…… 还有 ${children.length - max} 项`, children: [] }],
  };
}
