import { useMemo } from "react";

import { useFonts } from "@/hooks/useFonts";
import { useSettings } from "@/stores/settings";
import type { LocalFont } from "@/types/ipc";

const NO_FONTS: LocalFont[] = [];
import {
  FONT_LABELS,
  FONT_STACKS,
  catalogFontOptions,
  customFontKey,
} from "@/features/reader/theme";

/** The font picker's options, shared by 阅读设置 and 设置 › 外观 so a global
 *  default and a per-book choice can never offer different faces. */
export function useFontOptions(): { key: string; label: string }[] {
  const loaded = useFonts().data;
  const fonts = loaded ?? NO_FONTS;
  const downloadedFonts = useSettings((state) => state.downloadedFonts);
  return useMemo(
    () => [
      ...FONT_STACKS.map((option) => ({
        key: option.key,
        label: FONT_LABELS[option.key as keyof typeof FONT_LABELS] ?? option.label,
      })),
      ...catalogFontOptions(downloadedFonts),
      ...fonts.map((font) => ({ key: customFontKey(font.id), label: font.name })),
    ],
    [downloadedFonts, fonts],
  );
}
