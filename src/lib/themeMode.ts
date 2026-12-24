import type { ThemeMode } from "@/stores/settings";

const THEME_MEDIA = "(prefers-color-scheme: light)";

/** Resolve a stored mode to the appearance actually shown on screen. */
export function resolveTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  if (typeof window === "undefined") return "dark";
  return window.matchMedia(THEME_MEDIA).matches ? "light" : "dark";
}

let switchRaf = 0;

/**
 * Write the theme to the document immediately.
 *
 * 🔴 Called from the store action, not only from `useTheme`'s effect: the
 * effect runs after React commits, i.e. after motion has already started the
 * thumb's spring. A whole-tree style recalc (~200ms at 4x CPU throttle) then
 * lands in the middle of that animation and the thumb visibly hitches. Writing
 * the attribute in the click handler puts the recalc before the first frame.
 * The effect keeps calling this too — setting the same value is a no-op.
 *
 * Colour transitions on hundreds of controls would stretch that one recalc
 * into ~300ms of per-frame recalcs on the settings page; `data-theme-switching`
 * suppresses them for the frame that paints the new theme while the thumb's
 * transform transition keeps gliding.
 */
export function applyThemeNow(mode: ThemeMode): void {
  const root = document.documentElement;
  const next = resolveTheme(mode);
  if (root.getAttribute("data-theme") === next) return;
  root.setAttribute("data-theme-switching", "");
  root.setAttribute("data-theme", next);
  if (switchRaf) cancelAnimationFrame(switchRaf);
  switchRaf = requestAnimationFrame(() => {
    switchRaf = requestAnimationFrame(() => {
      root.removeAttribute("data-theme-switching");
      switchRaf = 0;
    });
  });
}
