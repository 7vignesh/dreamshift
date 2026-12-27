// The separator of a CSV file, for the to-do import (issueimport.ts) and the password import (pwimport.ts).
// Tested through both imports (issueimport.test.ts, pwimport.test.ts).

/** Blank lines at the start, with an optional BOM. */
const LEADING_BLANK = /^\uFEFF?(?:[^\S\r\n]*(?:\r\n|\r|\n))*/;

/** A CSV text's separator and the text without its leading blank lines and Excel's `sep=` line. The separator is the
 * one that line names (Excel on European Windows re-saves CSVs with `;`), else the one of , ; or tab the header line
 * has most of, quoted names left out (so "Due date, local" in a ;-file is no comma separator); null when the header
 * has none of them. */
export function csvSeparator(text: string): { sep: string | null; body: string } {
  let body = text.replace(LEADING_BLANK, '');
  const directive = /^sep=([,;\t|])(?:\r\n?|\n)/i.exec(body);
  if (directive) body = body.slice(directive[0].length).replace(LEADING_BLANK, '');
  if (directive) return { sep: directive[1], body };
  const head = (/^[^\r\n]*/.exec(body)?.[0] ?? '').replace(/"(?:[^"]|"")*"/g, '');
  const [best, parts] = [',', ';', '\t'].map((s) => [s, head.split(s).length] as const).sort((a, b) => b[1] - a[1])[0];
  return { sep: parts > 1 ? best : null, body };
}
