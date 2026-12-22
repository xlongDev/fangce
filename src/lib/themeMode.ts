import type { ThemeMode } from "@/stores/settings";

const THEME_MEDIA = "(prefers-color-scheme: light)";

/** Resolve a stored mode to the appearance actually shown on screen. */
export function resolveTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  if (typeof window === "undefined") return "dark";
  return window.matchMedia(THEME_MEDIA).matches ? "light" : "dark";
}

/**
 * Write the theme to the document immediately.
 *
 * 🔴 Called from the store action, not only from `useTheme`'s effect: the
 * effect runs after React commits, i.e. after motion has already started the
 * thumb's spring. A whole-tree style recalc (~200ms at 4x CPU throttle) then
 * lands in the middle of that animation and the thumb visibly hitches. Writing
 * the attribute in the click handler puts the recalc before the first frame.
 * The effect keeps calling this too — setting the same value is a no-op.
 */
export function applyThemeNow(mode: ThemeMode): void {
  document.documentElement.setAttribute("data-theme", resolveTheme(mode));
}
