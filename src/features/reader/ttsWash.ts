/**
 * The read-aloud wash as a value: which shape it draws, and in what ink.
 *
 * One module for all three rendering paths, because the marker has to read the
 * same whichever format is speaking: the prose path paints a `<mark>`, the
 * Kindle path an SVG group inside foliate's overlayer, and the PDF path a
 * `::highlight` rule. Only the last two have their own idea of how a colour
 * arrives, and both differences are handled here rather than in the callers.
 *
 * The colour arithmetic is deliberately `selection.ts::inkWash` — the same one
 * the reader's own annotations go through, so a wash and a highlight of the
 * same hex are the same ink. `null` follows the live accent: the DOM paths use
 * its CSS token, the book iframe gets the resolved hex from the caller.
 */
import type { CSSProperties } from "react";

import { normalizeHex, rgbBytes } from "@/lib/color";

import { inkWash } from "./selection";

/** The shapes readest offers, in picker order. */
export type TtsWashStyle = "highlight" | "underline" | "strikethrough" | "squiggly" | "outline";

export const TTS_WASH_STYLES: { key: TtsWashStyle; label: string }[] = [
  { key: "highlight", label: "荧光笔" },
  { key: "underline", label: "下划线" },
  { key: "strikethrough", label: "删除线" },
  { key: "squiggly", label: "波浪线" },
  { key: "outline", label: "轮廓" },
];

/** `null` is a real choice, not "unset": it means the app's own tint. */
export type TtsWashColor = string | null;

/**
 * A hex a reader typed, in the form the renderers want, or `null` when it is
 * not a colour yet.
 *
 * The leading `#` is optional and three digits expand the way CSS expands them:
 * a field that refuses `56aee2` because it wanted `#56aee2` is a field that gets
 * in the way. Everything that survives comes back lowercase, so two spellings
 * of one ink compare equal — the pinned-colours list and the "is this one
 * already in the row" check both lean on that.
 */
export function parseWashHex(text: string): string | null {
  const value = text.trim().replace(/^#/, "").toLowerCase();
  if (!/^([0-9a-f]{3}|[0-9a-f]{6})$/.test(value)) return null;
  const full = value.length === 3 ? [...value].map((digit) => digit + digit).join("") : value;
  return `#${full}`;
}

/** The `--accent` values in `globals.css`, for callers with no live setting. */
const FALLBACK_ACCENT = { dark: "#e9a13b", light: "#c98a2e" } as const;
const SURFACE: Record<"dark" | "light", [number, number, number]> = {
  dark: [22, 25, 31],
  light: [251, 251, 253],
};
const MIN_CONTRAST = 4.5;

// shortcut: copied from lib/color.ts so this maths stays in the lazy wash chunk,
// not the 500 kB index; upgrade if the colour helpers get their own shared chunk.
const relativeLuminance = (bytes: [number, number, number]): number => {
  const [r, g, b] = bytes.map((byte) => {
    const channel = byte / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrastRatio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

/** WCAG contrast of a hex against the reading surface, for line-style washes. */
export function contrastOnSurface(hex: string, dark: boolean): number {
  const bytes = rgbBytes(hex);
  if (!bytes) return 1;
  return contrastRatio(
    relativeLuminance(bytes),
    relativeLuminance(SURFACE[dark ? "dark" : "light"]),
  );
}

/**
 * An accent as a rule on paper. Presets already clear 4.5:1; a custom pale
 * yellow on light paper does not, so nudge it toward black/white until it does.
 * The band wash stays translucent and keeps the exact hex — only lines need
 * this, where a 1.4:1 rule is simply invisible.
 */
export function legibleOn(hex: string, dark: boolean): string {
  const bytes = rgbBytes(hex);
  if (!bytes) return dark ? "#ffffff" : "#000000";
  if (contrastOnSurface(hex, dark) >= MIN_CONTRAST) return normalizeHex(hex)!;
  const target = dark ? 255 : 0;
  const surface = relativeLuminance(SURFACE[dark ? "dark" : "light"]);
  for (let step = 1; step <= 20; step += 1) {
    const mix = step / 20;
    const candidate = bytes.map((channel) => Math.round(channel + (target - channel) * mix)) as [
      number,
      number,
      number,
    ];
    if (contrastRatio(relativeLuminance(candidate), surface) >= MIN_CONTRAST) {
      return `#${candidate.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
    }
  }
  return dark ? "#ffffff" : "#000000";
}

/**
 * `--accent-soft`'s own strength. A wash inside a book cannot inherit that
 * token, so foliate gets the same alpha pre-divided by its overlay opacity.
 */
const SOFT_ALPHA = { dark: 0.16, light: 0.12 } as const;

/** foliate's `Overlayer.highlight` bakes this into its group. */
const OVERLAYER_OPACITY = 0.3;

/**
 * Markers are laid on at the strength the annotation highlights use. The theme
 * tint is not, and never has been: it sits under a voice that never stops
 * moving, so it stays the faint one — `--accent-soft`'s own 0.16 / 0.12 on the
 * page, and their pre-divided twins inside a book. Two regimes, each with a
 * reason.
 */
const MARKER_ALPHA = { dark: 0.26, light: 0.36 } as const;

/**
 * Search hits on the theme ink, in 荧光笔 shape, carry more ink than the
 * read-aloud wash — a word being looked for has to be found on the page. Only
 * this one combination (highlight + `null`) is strengthened; every custom ink,
 * every line shape, and the spoken wash keep their own strength. Shared so the
 * foliate painter, the prose class and the PDF rule stay in step; the two CSS
 * paths carry the same literal in `globals.css`.
 */
export const SEARCH_THEME_BAND_ALPHA = 0.45;

/** The fixed ink every search hit shares, in both themes. Kept here beside
 *  the band alpha so the foliate painter reads the same pair; the prose and
 *  PDF paths carry the same literal as `--search-hit-rgb` in `globals.css`. */
export const SEARCH_HIT_HEX = "#f9ab3a";

/**
 * The ink a line is drawn in. Lines are drawn at full strength, the way an
 * annotation's underline is: a half-transparent rule reads as a defect. `null`
 * is the live accent, not the theme's old amber — the caller that can read the
 * setting passes it in; the fallback only covers painters without one.
 */
export function washInk(
  color: TtsWashColor,
  dark: boolean,
  accent: string = FALLBACK_ACCENT[dark ? "dark" : "light"],
): string {
  return legibleOn(color ?? accent, dark);
}

/** The band's fill. The theme case stays the token itself rather than a copy of
 *  its two values, so the wash and `--accent-soft` cannot drift apart. */
function washBand(color: TtsWashColor, dark: boolean): string {
  if (color === null) return "var(--accent-soft)";
  const alpha = dark ? MARKER_ALPHA.dark : MARKER_ALPHA.light;
  return inkWash(color, alpha);
}

/**
 * One wash as inline style. Used by the prose path directly and, serialised by
 * `washRule`, by the PDF path — one source, so the two cannot drift.
 *
 * `inkOverride` is the search hit's fixed amber. A line drawn for a search
 * follows the hex the settings panel shows (#f9ab3a) instead of the legibleOn
 * ink a spoken line needs on paper. Only the search path passes it; the voice,
 * annotations and custom inks keep their own readable colour.
 *
 * 轮廓 is drawn as a four-way `text-shadow` rather than CSS `outline`: an
 * outline is never broken across lines, so a run that wraps would get one box
 * spanning several lines, while a shadow follows the glyphs and takes no part
 * in layout — which also keeps a wash from reflowing the column it is drawn on.
 */
export function washCss(
  style: TtsWashStyle,
  color: TtsWashColor,
  dark: boolean,
  accent?: string,
  inkOverride?: string,
  outlineWidth = "1px",
): CSSProperties {
  const ink = inkOverride ?? washInk(color, dark, accent);
  switch (style) {
    case "underline":
      return {
        textDecoration: "underline",
        textDecorationColor: ink,
        // Lengths are written with their unit: `washRule` serialises these into
        // a rule, where a bare number is not a length and gets dropped.
        textDecorationThickness: "2px",
        textUnderlineOffset: "3px",
      };
    case "strikethrough":
      return {
        textDecoration: "line-through",
        textDecorationColor: ink,
        textDecorationThickness: "2px",
      };
    case "squiggly":
      return {
        textDecoration: "underline wavy",
        textDecorationColor: ink,
        textDecorationThickness: "1.5px",
        textUnderlineOffset: "3px",
      };
    case "outline":
      return {
        textShadow: `${outlineWidth} 0 0 ${ink}, -${outlineWidth} 0 0 ${ink}, 0 ${outlineWidth} 0 ${ink}, 0 -${outlineWidth} 0 ${ink}`,
      };
    default:
      return { backgroundColor: washBand(color, dark), borderRadius: "2px" };
  }
}

const kebab = (key: string) => key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/** `washCss` as the body of a `::highlight` rule. */
export function washRule(
  style: TtsWashStyle,
  color: TtsWashColor,
  dark: boolean,
  accent?: string,
): string {
  return Object.entries(washCss(style, color, dark, accent))
    .map(([key, value]) => `${kebab(key)}: ${String(value)};`)
    .join(" ");
}

/**
 * What foliate's overlayer needs: which painter, and the colour to hand it.
 *
 * `Overlayer.highlight` paints its group at `--overlayer-highlight-opacity`, so
 * the colour is divided back up to land where the prose path lands. The four
 * line painters take a colour as-is, which is what the annotation highlights
 * pass them too. On white paper the divided marker alpha tops out at 1 — one
 * notch lighter than the prose path's band, and the only place the two paths
 * disagree.
 */
export function foliateWash(
  style: TtsWashStyle,
  color: TtsWashColor,
  dark: boolean,
  accent: string,
  inkOverride?: string,
): { draw: TtsWashStyle; color: string } {
  if (style !== "highlight")
    return { draw: style, color: inkOverride ?? washInk(color, dark, accent) };
  const alpha =
    color === null
      ? dark
        ? SOFT_ALPHA.dark
        : SOFT_ALPHA.light
      : dark
        ? MARKER_ALPHA.dark
        : MARKER_ALPHA.light;
  return {
    draw: "highlight",
    color: inkWash(color ?? accent, Math.min(1, alpha / OVERLAYER_OPACITY)),
  };
}
