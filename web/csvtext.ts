// The text of a CSV file the person picks for the to-do import (Settings › To-dos › Import, web/TodoSettings.tsx), the
// same rule as the iPhone's CsvText.swift and Android's CsvText.kt, with the cases of csvtext.cases.json. A byte order
// mark decides first (UTF-8, or UTF-16 as Excel's "Unicode Text" writes it). Without one, bytes that are valid UTF-8
// are UTF-8, and anything else is Windows-1252: Excel on Windows saves "CSV (Comma delimited)" in the system's code
// page, so "Müller" is one byte for the ü (the CSV preview, server/docview.ts, reads files with this same function).
// Excel on a Japanese, Chinese or Korean Windows saves in that region's code page instead: when the person's languages
// ask for one of them, that code page is tried before Windows-1252 (.claude/rules/todos-issues.md).

const WINDOWS_1252_C1 = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f" + "\u0090‘’“”•–—˜™š›œ\u009džŸ";

/** Some Node builds decode this range as Latin-1 control characters. Map any that remain to the Windows-1252 index. */
export function decodeWindows1252(bytes: Uint8Array): string {
  return new TextDecoder("windows-1252").decode(bytes).replace(/[\u0080-\u009f]/g, (ch) => WINDOWS_1252_C1[ch.charCodeAt(0) - 0x80]!);
}

/** The regional code page a language's Excel on Windows saves "CSV (Comma delimited)" in, and the letters its text
 *  has. */
const REGIONAL: { lang: RegExp; encoding: string; letters: RegExp }[] = [
  { lang: /^ja(-|$)/i, encoding: "shift_jis", letters: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u },
  { lang: /^ko(-|$)/i, encoding: "euc-kr", letters: /\p{Script=Hangul}/u },
  { lang: /^zh-(hant|tw|hk|mo)(-|$)/i, encoding: "big5", letters: /\p{Script=Han}/u },
  { lang: /^zh(-|$)/i, encoding: "gb18030", letters: /\p{Script=Han}/u },
];

/** A CJK letter: the scripts, and the long vowel mark ー inside katakana words (the phones' regexes know no
 *  Script_Extensions, so this stays with plain scripts on all three). */
const CJK_LETTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30fc]/u;

/** Whether the CJK letters stand in words: at least half of them next to another one. A Windows-1252 file often
 *  decodes without an error in these code pages too (Shift_JIS, Big5 and EUC-KR read "Äp" as one letter), but then
 *  each accented letter turns into one CJK letter between Latin ones ("Äpfel" as "훡fel"). */
function inWords(text: string): boolean {
  const chars = [...text];
  let letters = 0;
  let joined = 0;
  chars.forEach((ch, i) => {
    if (!CJK_LETTER.test(ch)) return;
    letters++;
    if (CJK_LETTER.test(chars[i - 1] ?? "") || CJK_LETTER.test(chars[i + 1] ?? "")) joined++;
  });
  return letters > 0 && joined * 2 >= letters;
}

/** GB18030 reads nearly any byte pair as a hanzi, also an accented letter and the comma after it. Chinese text is
 *  mostly in its GB2312 block (both bytes 0xA1 and up); a Latin text's accented letters are followed by ASCII. */
function mostlyGb2312(bytes: Uint8Array): boolean {
  let pairs = 0;
  let gb = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i]! < 0x80) continue;
    pairs++;
    if (bytes[i]! >= 0xa1 && (bytes[i + 1] ?? 0) >= 0xa1) gb++;
    i++;
  }
  return pairs > 0 && gb / pairs >= 0.8;
}

/** The person's languages, most wanted first (the browser's or the desktop app's; none on the server). */
const ownLanguages = (): readonly string[] => (typeof window !== "undefined" && typeof navigator !== "undefined" ? navigator.languages ?? [] : []);

/** The text in the regional code page of one of `languages` (Japanese Shift_JIS, Chinese GB18030 or Big5, Korean
 *  EUC-KR), in their order: the first that decodes without an error and has that language's letters, in words. */
function regional(bytes: Uint8Array, languages: readonly string[]): string | null {
  const tried = new Set<string>();
  for (const l of languages) {
    const r = REGIONAL.find((x) => x.lang.test(l));
    if (!r || tried.has(r.encoding)) continue;
    tried.add(r.encoding);
    let text: string;
    try {
      text = new TextDecoder(r.encoding, { fatal: true }).decode(bytes);
    } catch {
      continue;
    }
    if (text.includes("\ufffd") || !r.letters.test(text) || !inWords(text)) continue;
    if (r.encoding === "gb18030" && !mostlyGb2312(bytes)) continue;
    return text;
  }
  return null;
}

/** The languages of an Accept-Language header, most wanted first ("ja-JP,ja;q=0.9,en;q=0.8" → ja-JP, ja, en): what a
 *  page the server makes knows of the person's languages (server/docview.ts). */
export function acceptLanguages(header: string | undefined): string[] {
  return (header ?? "")
    .split(",")
    .map((part, i) => {
      const [tag, ...params] = part.trim().split(";");
      const q = Number(/^\s*q=([\d.]+)/.exec(params.find((p) => /^\s*q=/.test(p)) ?? "")?.[1] ?? 1);
      return { tag: tag!.trim(), q: Number.isFinite(q) ? q : 0, i };
    })
    .filter((x) => x.tag && x.tag !== "*" && x.q > 0)
    .sort((a, b) => b.q - a.q || a.i - b.i)
    .map((x) => x.tag);
}

/** The file's text, without its byte order mark. `languages`: the person's languages, most wanted first
 *  (`navigator.languages` in the app). */
export function csvText(bytes: Uint8Array, languages: readonly string[] = ownLanguages()): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return regional(bytes, languages) ?? decodeWindows1252(bytes);
  }
}
