// Typed text as the app reads it (.claude/rules/cjk-input.md). A Chinese, Japanese or Korean
// keyboard (IME) types full-width signs (１２３ ，；：／＠！？ and the ideographic space), its own list comma and full stop
// (、。) and, on the Japanese one, the long vowel mark ー on the minus key. What the person wrote is kept and shown as
// typed; only a copy is made plain where the app understands text: a time, a command, a code, a number, a pick.
//
// The same rule runs on the server (it imports this file), the iPhone (TextIn.swift) and Android (TextIn.kt), all
// three over web/textin.cases.json. Change them together.

/** The ASCII form of what was typed, for parsing only: Unicode NFKC (full-width letters, digits and signs, half-width
 *  katakana, the ideographic space), then what NFKC leaves: the list comma 、 as ",", the full stop 。 as "." and the
 *  long vowel mark ー between two ASCII signs as "-" (a code typed as ABCDーEFGH). Never store or show the result. */
export function plainInput(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/、/g, ",")
    .replace(/。/g, ".")
    .replace(/(?<=[!-~])ー(?=[!-~])/g, "-");
}

/** A number typed in a field (a port, minutes, a cap, an amount): "80", "８０", " 12.5 ", "１２．５"; null when it is no
 *  plain decimal number. A comma is no decimal sign here (it would be a thousands separator in English). */
export function parseNumber(s: string): number | null {
  const t = plainInput(s).trim();
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}
