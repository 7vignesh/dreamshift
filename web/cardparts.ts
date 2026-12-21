/**
 * Card parts: how the markdown of a card (ask_user's question and context, report_done's summary) turns into the
 * controls the person uses, so the agent composes a card freely from plain markdown:
 * - a paragraph or list item that is only one link (bare, `<…>` or `[label](…)`) → a link row with an Open button;
 * - only `code` → a copy line (copyline.ts, also in the chat);
 * - a numbered list → steps;
 * - a quote that starts with [!NOTE], [!TIP], [!IMPORTANT], [!WARNING] or [!CAUTION] → a callout;
 * - any other quote → a text to send or keep, with a Copy button;
 * - a table → key facts.
 * The pure rules here are shared with the iPhone and Android apps: the cases in cardparts.cases.json.
 */
export type LinkLine = { url: string; label: string };
export type Callout = 'note' | 'tip' | 'important' | 'warning' | 'caution';

const URL_ = String.raw`https?://(?:[^\s<>\`()\[\]]|\([^\s<>\`()\[\]]*\)){1,1999}(?:\([^\s<>\`()\[\]]*\)|[^\s<>\`()\[\].,;:!?'"])`;
const BARE = new RegExp(`^(${URL_})$`);
const ANGLE = /^<(https?:\/\/[^\s<>`]{1,2000})>$/;
const MDLINK = /^\[([^\]\n`]{1,160})\]\((https?:\/\/(?:[^\s<>`()]|\([^\s<>`()]*\)){1,2000})\)$/;

/** The link row of one paragraph or list item's markdown source (only one link, nothing else), or null. */
export function linkLine(src: string): LinkLine | null {
  const s = src.trim();
  const b = BARE.exec(s) ?? ANGLE.exec(s);
  if (b) return { url: b[1], label: '' };
  const m = MDLINK.exec(s);
  if (m) return { url: m[2], label: m[1].trim() === m[2] ? '' : m[1].trim() };
  return null;
}

/** The site a link row names under its label: host and path, without "www." and the query. */
export function linkPlace(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '');
    return u.hostname.replace(/^www\./, '') + path;
  } catch {
    return url;
  }
}

/** Second-level labels that are part of a country's suffix (co.uk, com.au, ac.jp), not a site's name. A short name
 *  alone is not enough: web.de, gmx.de and x.ai are sites. The same list is in the iPhone and Android apps. */
const SUFFIX_SECOND = new Set(['ac', 'co', 'com', 'edu', 'gob', 'gov', 'ltd', 'mil', 'ne', 'net', 'nhs', 'or', 'org', 'plc', 'sch']);

/** The site's own name for a link row's icon and its label when the link has none: "stripe" for
 *  dashboard.stripe.com, "bbc" for www.bbc.co.uk, "gmx" for mail.gmx.de. */
export function siteOf(url: string): string {
  let host = '';
  try {
    host = new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
  const parts = host.split('.');
  if (parts.length < 2 || /^\d+$/.test(parts[parts.length - 1])) return host;
  const i = parts.length >= 3 && SUFFIX_SECOND.has(parts[parts.length - 2]) && parts[parts.length - 1].length === 2 ? parts.length - 3 : parts.length - 2;
  return parts[i];
}

const ALERT = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/i;

/** The callout kind of a quote's text (its first line is `[!WARNING]` etc.) and the text after it, or null. */
export function calloutOf(text: string): { kind: Callout; rest: string } | null {
  const m = ALERT.exec(text.trimStart());
  if (!m) return null;
  return { kind: m[1].toLowerCase() as Callout, rest: text.trimStart().slice(m[0].length).trim() };
}

/** The message a card's form sends (ask_user `fields`): one "label: value" line per field; a value of several lines
 *  goes below its label, indented. Empty fields say so, so the agent knows they were left out on purpose. */
export function fieldsReply(fields: { label: string }[], values: string[]): string {
  return fields
    .map((f, i) => {
      const v = (values[i] ?? '').trim();
      if (!v) return `${f.label}: (left empty)`;
      return v.includes('\n') ? `${f.label}:\n${v.split('\n').map((l) => `  ${l}`).join('\n')}` : `${f.label}: ${v}`;
    })
    .join('\n');
}

/** An option's reply with the card's filled-in fields in front (ask_user `fields` + `options`): a value the person typed
 *  must reach the agent whichever button they press. Empty fields are left out; no filled field: the reply as it is. */
export function replyWithFields(fields: { label: string }[] | undefined, values: string[], reply: string): string {
  if (!fields?.length) return reply;
  const filled = fields.map((f, i) => ({ f, v: values[i] ?? '' })).filter((x) => x.v.trim());
  if (!filled.length) return reply;
  return `${fieldsReply(filled.map((x) => x.f), filled.map((x) => x.v))}\n${reply}`;
}

/** URLs already shown as link rows in a card's markdown (trailing slash stripped), so LinkChips does not repeat them. */
export function linkRowUrls(...texts: (string | undefined)[]): Set<string> {
  const out = new Set<string>();
  for (const t of texts) {
    if (!t) continue;
    let fence = false;
    for (const raw of t.replace(/\r\n/g, '\n').split('\n')) {
      const s = raw.trim();
      if (s.startsWith('```') || s.startsWith('~~~')) {
        fence = !fence;
        continue;
      }
      if (fence) continue;
      const line = s.replace(/^(?:>\s*)+/, '').replace(/^(?:[-*+•]|\d{1,3}[.)])\s+/, '');
      const row = linkLine(line);
      if (row) out.add(row.url.replace(/\/$/, ''));
    }
  }
  return out;
}

/** Links not already shown as link rows in the card's own text. */
export function extraLinks<T extends { url: string }>(links: T[], ...texts: (string | undefined)[]): T[] {
  if (!links.length) return links;
  const shown = linkRowUrls(...texts);
  return shown.size ? links.filter((l) => !shown.has(l.url.replace(/\/$/, ''))) : links;
}
