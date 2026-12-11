import { useEffect, useRef, useState } from "react";
import { Transformer } from "markmap-lib";
import { Markmap } from "markmap-view";
import { ArrowsOut, DownloadSimple } from "@phosphor-icons/react";

import { GlassButton, GlassIconButton } from "@/components/glass/button";
import { GlassDialog } from "@/components/glass/overlay";
import { useSavePath } from "@/hooks/useSavePath";
import { cn } from "@/lib/cn";
import { filename } from "@/lib/filename";
import { ipc, isDesktopRuntime } from "@/lib/ipc";
import { downloadBytes } from "@/lib/local/save";
import { showToast } from "@/stores/toasts";

import { mindmapSvgMarkup } from "./mindmapExport";
import { previewTree } from "./mindmapPreview";

/** Parsing the same Markdown twice is pure cost, and a conversation may redraw
 *  the same map on every render. */
const transformer = new Transformer();

/**
 * The map itself, drawn by markmap.
 *
 * The colours come from `currentColor` rather than from markmap's own defaults:
 * its stylesheet ships a light palette (`#333` text) and switches to a dark one
 * on `prefers-color-scheme`, which this app does not use — it has its own theme
 * switch, so a reader on the light theme with a dark OS would get dark text on a
 * white card, and vice versa. `currentColor` makes the map inherit whatever the
 * surrounding text is, which is correct by construction.
 *
 * `compact` is the inline preview in the drawer: fewer levels expanded and
 * smaller type, because a 320px column cannot show a whole map legibly.
 */
export function MindmapCanvas({
  markdown,
  compact = false,
  mapRef,
}: {
  markdown: string;
  compact?: boolean;
  /** Lets the enlarged view export the map it is actually showing. */
  mapRef?: React.MutableRefObject<Markmap | null>;
}) {
  const svgRef = useRef<SVGSVGElement>(null);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;

    const { root } = transformer.transform(markdown);
    // Only the preview is pruned: the dialog is big enough for the whole map,
    // and it is where the reader goes when the preview says there is more.
    const data = compact ? previewTree(root) : root;
    const map = Markmap.create(
      svg,
      {
        // No entry animation: this mounts inside a drawer that is already
        // animating, and two motions on one gesture read as a stutter.
        duration: 0,
        autoFit: true,
        scrollForPan: false,
        paddingX: compact ? 4 : 12,
        spacingVertical: compact ? 6 : 10,
        spacingHorizontal: compact ? 40 : 70,
        initialExpandLevel: compact ? 2 : -1,
        maxWidth: compact ? 160 : 260,
      },
      data,
    );
    if (mapRef) mapRef.current = map;

    // A fit can measure a box that has not been laid out yet — the drawer is
    // still sliding in, the lazy chunk arrived mid-animation — and markmap turns
    // a zero-width box into `scale(0)`, which is a blank map that never
    // recovers on its own. Fit again on the next frame, and once more after the
    // sheet has settled; a redundant fit costs a transform write.
    const frame = requestAnimationFrame(() => {
      void map.fit();
    });
    const settled = setTimeout(() => {
      void map.fit();
    }, 500);

    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(settled);
      map.destroy();
      if (mapRef) mapRef.current = null;
    };
  }, [markdown, compact, mapRef]);

  return (
    <svg
      ref={svgRef}
      // `markmap` is the class its stylesheet keys on; the inline custom
      // properties below override the palette it would otherwise apply.
      className={cn("markmap text-text-2 h-full w-full", compact ? "text-[11px]" : "text-[13px]")}
      style={
        {
          "--markmap-text-color": "currentColor",
          "--markmap-circle-open-bg": "transparent",
          "--markmap-code-bg": "transparent",
          "--markmap-code-color": "currentColor",
          "--markmap-font": compact
            ? "400 11px/15px var(--font-sans, system-ui)"
            : "400 13px/18px var(--font-sans, system-ui)",
        } as React.CSSProperties
      }
      aria-label="思维导图"
    />
  );
}

/**
 * The inline map, with a way to see it bigger.
 *
 * The drawer is 320px wide and the row is 230px tall, which shows a map's shape
 * and none of its leaves. Markmap does its own zooming and folding, so the
 * enlarged view is the same component in a bigger box rather than a second
 * implementation.
 */
export function MindmapView({
  markdown,
  compact = false,
}: {
  markdown: string;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const mapRef = useRef<Markmap | null>(null);
  const { choose, error: panelError } = useSavePath();

  const save = async () => {
    const map = mapRef.current;
    const svg = map?.svg.node();
    if (!map || !svg) return;
    setSaveError(null);
    setSaving(true);
    try {
      const style = getComputedStyle(svg);
      const markup = mindmapSvgMarkup(
        svg as SVGSVGElement,
        map.state.rect,
        style.color,
        style.getPropertyValue("--surface-3").trim() || "#fff",
      );
      const blob = new Blob([markup], { type: "image/svg+xml;charset=utf-8" });
      const name = `${filename(markdown.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? "", "思维导图")}.svg`;

      if (!isDesktopRuntime) {
        downloadBytes(blob, name, "image/svg+xml;charset=utf-8");
        showToast("success", `已下载 ${name}`);
        return;
      }
      const path = await choose({
        title: "保存思维导图",
        defaultPath: name,
        filters: [{ name: "SVG 图片", extensions: ["svg"] }],
      });
      if (path === null) return;
      // The card's save command is a plain byte write; the SVG's bytes are
      // already rendered here, exactly as the card's PNG bytes are.
      await ipc.cardSave(path, [...new Uint8Array(await blob.arrayBuffer())]);
      showToast("success", `已保存到 ${path}`);
    } catch (error) {
      setSaveError(String(error instanceof Error ? error.message : error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="relative h-full w-full">
        <MindmapCanvas markdown={markdown} compact={compact} />
        {compact ? (
          <GlassIconButton
            size="sm"
            variant="subtle"
            label="放大思维导图"
            onClick={() => setOpen(true)}
            className="absolute top-1 right-1"
          >
            <ArrowsOut size={13} />
          </GlassIconButton>
        ) : null}
      </div>

      <GlassDialog
        open={open}
        onOpenChange={setOpen}
        title="思维导图"
        widthClass="w-[min(94vw,1100px)]"
      >
        <div className="mb-2 flex items-center justify-end gap-2">
          {(saveError ?? panelError) && (
            <span className="text-danger mr-auto text-xs">{saveError ?? panelError}</span>
          )}
          <GlassButton
            size="sm"
            variant="subtle"
            onClick={() => void save()}
            disabled={saving}
            aria-label="下载思维导图"
          >
            <DownloadSimple size={13} /> {saving ? "正在保存…" : "下载 SVG"}
          </GlassButton>
        </div>
        <div className="h-[70vh]">
          <MindmapCanvas markdown={markdown} mapRef={mapRef} />
        </div>
      </GlassDialog>
    </>
  );
}
