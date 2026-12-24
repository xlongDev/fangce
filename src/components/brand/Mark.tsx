interface BrandMarkProps {
  /** Rendered edge of the (square) canvas; the spectrum inside is the mark. */
  height?: number;
}

/**
 * The 方册 mark on its own: a five-bar muted spectrum, no wordmark.
 *
 * Used by the sidebar wordmark, where a bare spectrum sits next to the
 * 方册 text. The About card uses the bundle's squircle app icon PNG instead,
 * so the two are deliberately different shapes.
 */
export function BrandMark({ height = 22 }: BrandMarkProps) {
  return (
    <svg width={height} height={height} viewBox="0 0 22 22" aria-hidden className="shrink-0">
      <rect x="2" y="4" width="18" height="2.4" rx="1.2" fill="#F0A93B" />
      <rect x="2" y="8.2" width="18" height="2.4" rx="1.2" fill="#E0735C" />
      <rect x="2" y="12.4" width="18" height="2.4" rx="1.2" fill="#B0679B" />
      <rect x="2" y="16.6" width="18" height="2.4" rx="1.2" fill="#5C7FBF" />
      <rect x="2" y="16.6" width="10" height="2.4" rx="1.2" fill="#4FA89B" />
    </svg>
  );
}
