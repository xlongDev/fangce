/**
 * Best-effort language detection for a Markdown book that declares none.
 *
 * Readest runs franc plus the ISO-639 tables; Fangce does not want those
 * dictionaries in the renderer for a metadata field the reader only uses to
 * pick a read-aloud voice. Reading the dominant script covers the case that
 * actually matters (CJK books) and falls back to English otherwise.
 */
export function detectLanguage(text: string): string {
  const sample = text.slice(0, 4096);
  const count = (pattern: RegExp): number => sample.match(pattern)?.length ?? 0;
  const latinWords = count(/\p{Script=Latin}+/gu);
  const hangul = count(/\p{Script=Hangul}/gu);
  const kana = count(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu);
  const han = count(/\p{Script=Han}/gu);
  const cjk = hangul + kana + han;
  if (cjk > latinWords) {
    if (hangul >= kana && hangul >= han) return "ko";
    if (kana > 0) return "ja";
    return "zh";
  }
  const cyrillic = count(/\p{Script=Cyrillic}+/gu);
  if (cyrillic > latinWords) return "ru";
  const arabic = count(/\p{Script=Arabic}+/gu);
  if (arabic > latinWords) return "ar";
  const hebrew = count(/\p{Script=Hebrew}+/gu);
  if (hebrew > latinWords) return "he";
  return "en";
}
