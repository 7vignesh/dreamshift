// The text of a CSV file the person picks for the to-do import (Settings › To-dos › Import, web/TodoSettings.tsx), the
// same rule as the iPhone's CsvText.swift and Android's CsvText.kt, with the cases of csvtext.cases.json. A byte order
// mark decides first (UTF-8, or UTF-16 as Excel's "Unicode Text" writes it). Without one, bytes that are valid UTF-8
// are UTF-8, and anything else is Windows-1252: Excel on Windows saves "CSV (Comma delimited)" in the system's code
// page, so "Müller" is one byte for the ü (the CSV preview, server/docview.ts, reads files with this same function).

const WINDOWS_1252_C1 = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f" + "\u0090‘’“”•–—˜™š›œ\u009džŸ";

/** Some Node builds decode this range as Latin-1 control characters. Map any that remain to the Windows-1252 index. */
export function decodeWindows1252(bytes: Uint8Array): string {
  return new TextDecoder("windows-1252").decode(bytes).replace(/[\u0080-\u009f]/g, (ch) => WINDOWS_1252_C1[ch.charCodeAt(0) - 0x80]!);
}

/** The file's text, without its byte order mark. */
export function csvText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return decodeWindows1252(bytes);
  }
}
