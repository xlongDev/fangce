/**
 * Decodes a text file, guessing the encoding when UTF-8 does not fit.
 *
 * Chinese `.txt` / `.md` files are as often GB18030 as UTF-8, and a wrong
 * guess is not a subtle failure — it is a page of replacement characters. The
 * guess is the cheap one: decode as UTF-8 (fatal off), and if the result is
 * littered with U+FFFD, decode again as GB18030, which every browser supports
 * and which is a superset of GBK.
 */
export function decodeText(bytes: ArrayBuffer): string {
  const utf8 = new TextDecoder("utf-8").decode(bytes);
  const broken = (utf8.match(/\uFFFD/g) ?? []).length;
  if (broken < Math.max(2, utf8.length / 2000)) return utf8;
  try {
    return new TextDecoder("gb18030").decode(bytes);
  } catch {
    return utf8;
  }
}
