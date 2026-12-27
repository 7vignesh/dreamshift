// A mail client's quote header by its shape, in any language (#2484, #3060): the line names the sender's <address>
// with a date or time beside it, or starts with a short date and a time as Thunderbird writes it, and ends with ":" or
// "：", right above "> " lines. "Le lun. 14 déc. 2026 à 10:15, Jane Weber
// <jane@example.com> a écrit :", "El lun, 14 dic 2026 a las 10:15, Jane (<jane@example.com>) escribió:". Only the
// header: the person's own words between quoted lines are not part of it. Shared by kit/lib/inboxsync.mjs (the Inbox)
// and server/email.ts (the Email channel). Pure, no dependencies.

/** An address in <…>, also when the line wraps right after the "<" ("Ada <" / "ada@example.com>"). */
const BRACKETED = /<\s?[^\s<>@]+@[^\s<>]+>/
/** Thunderbird's header names the sender without an address, in every language: a short date and a time within its
 *  first words ("Le 14/12/2026 à 10:15, Jane Weber a écrit :", "El 14/12/26 a las 10:15, Jane escribió:", "W dniu
 *  14.12.2026 o 10:15, Jan pisze:"). A date further in is the person's own line ("Moved to 14.12.2026 at 10:15:"). */
const SHORT_DATE_TIME = /^\s*(?:\S+\s+){0,2}\d{1,4}[./-]\d{1,2}[./-]\d{2,4}\D{1,12}\d{1,2}:\d{2}(?!\d)/u
const namesSender = (s) => s.length <= 400 && /[:：]\s*$/.test(s) && (BRACKETED.test(s) ? /\d/.test(s.replace(BRACKETED, '')) : SHORT_DATE_TIME.test(s))
const isQuote = (l) => /^\s*>/.test(l)
/** The next line with text is a "> " line. */
const quoteBelow = (lines, i) => isQuote(lines.slice(i).find((l) => l.trim()) ?? '')

/** How many lines (0, 1 or 2) at `lines[i]` are such a header. Two when the client wrapped it in or right before the address. */
export function quoteHeadAt(lines, i) {
  const l = lines[i] ?? ''
  const n = lines[i + 1] ?? ''
  if (isQuote(l)) return 0
  if (namesSender(l) && quoteBelow(lines, i + 1)) return 1
  // Wrapped: the break is in or right before the address; else the first line is the person's own ("At 10:" / "Ask Ada <…>:").
  if (n.trim() && !isQuote(n) && !/[:：]\s*$/.test(l) && (l.includes('<') || n.trimStart().startsWith('<'))
    && !namesSender(n) && namesSender(`${l.trimEnd()} ${n.trim()}`) && quoteBelow(lines, i + 2)) return 2
  return 0
}

/** A field by its shape: a short label and ":" ("De :", "Enviado el:", "件名："). */
const FIELD = /^\s*\p{L}[\p{L}\p{M}'’. -]{0,30}[:：]/u
/** A year and then a time: "lundi 14 décembre 2026 10:15", "2026年12月14日 10:15", "14. joulukuuta 2026 10.15". */
export const WHEN = /\d{4}.*\d{1,2}[:.h]\d{2}/

/**
 * Whether Outlook's header of the earlier mail starts at `lines[i]`, in any language: the sender's <address>, a date with
 * a time, a recipient's <address> and one more field (Cc or the subject), each behind a label and in this order. Strict,
 * because Outlook puts no "> " before the earlier mail: all below the header is cut. One empty line between two fields
 * is fine (a mail in HTML only).
 */
export function outlookHeadAt(lines, i) {
  const at = (k) => (lines[k] ?? '').slice(0, 1000)
  const below = (k) => (at(k + 1).trim() ? k + 1 : k + 2)
  if (!FIELD.test(at(i)) || !BRACKETED.test(at(i))) return false
  const sent = below(i)
  if (!FIELD.test(at(sent)) || !WHEN.test(at(sent).slice(0, 200))) return false
  const to = below(sent)
  if (!FIELD.test(at(to)) || !BRACKETED.test(at(to))) return false
  // A long list of recipients can go on for some lines before the next field.
  for (let k = below(to), n = 0; n < 50; k = below(k), n++) {
    if (FIELD.test(at(k))) return true
    if (!BRACKETED.test(at(k))) return false
  }
  return false
}

/** The line a mail app writes above the earlier mail in a reply, in the app's languages: "-----Original Message-----",
 *  "-----Ursprüngliche Nachricht-----", "-----Mensaje original-----", "-----Message d'origine-----". */
export const ORIGINAL_MESSAGE = /^\s*-{2,}\s*(Original Message|Ursprüngliche Nachricht|Mensaje original|Message d['’]origine)\s*-{2,}/i

/**
 * "Sent from my iPhone" and the like, that mail apps add at the end, in the app's languages. In Spanish and French also the
 * apps that name themselves ("Enviado desde Outlook para iOS", "Envoyé à partir de Outlook pour iOS"), each in full:
 * "Enviado desde la oficina" can be the person's own line.
 */
export const SENT_FROM = /^(sent from (my )?|von meinem |gesendet von |enviado desde (mi |outlook para |yahoo mail |correo(<[^\s<>]*>)? para windows)|envoyé (de mon |depuis (mon |yahoo mail )|à partir de (outlook pour |courrier(<[^\s<>]*>)? pour windows))|(télécharger|obtenir) outlook pour (ios|android)\s*(<[^\s<>]*>)?$|get outlook for )/i

/** Where the mail app's lines at the end of `lines` start (`SENT_FROM`, blank lines between them), or `lines.length`
 *  when there are none. The first line never counts: a mail that is only "Sent from my iPhone" keeps it. */
export function sentFromAt(lines) {
  let at = lines.length
  for (let k = lines.length - 1; k > 0; k--) {
    if (!lines[k].trim()) continue
    if (!SENT_FROM.test(lines[k].trim())) break
    at = k
  }
  return at
}
