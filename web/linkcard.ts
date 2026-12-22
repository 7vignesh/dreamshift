// The card of a page the agent opened or a visual it made (activity rows `page` and `widget`), pure: what each app
// shows on it. The web draws them in Chat.tsx (PageCard, Widget.tsx); the phone apps draw a card from this (iOS
// LinkCard.swift, Android LinkCard.kt) with an Open button: a page opens like any link (the in-app browser or the
// preview), a visual opens its page in the preview. web/linkcard.cases.json holds the cases for all three apps.

/** A text to translate (`key` with `vars`) or one that reads the same in every language (`text`). */
export type CardText = { key: string; vars?: Record<string, string> } | { text: string };
export type LinkCard = { kind: 'page' | 'widget'; title: CardText; sub: CardText; url: string | null };

/** The longest title a card shows. */
export const CARD_TITLE_MAX = 120;

/** What a card reads of an activity event. */
export type CardEvent = { kind?: unknown; act?: unknown; url?: unknown; label?: unknown; title?: unknown; where?: unknown };

const str = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
const cut = (s: string) => {
  const chars = Array.from(s);
  return chars.length <= CARD_TITLE_MAX ? s : `${chars.slice(0, CARD_TITLE_MAX - 1).join('').trimEnd()}…`;
};

/** A web page's address (http or https) and its host, or null. */
function webUrl(raw: unknown): { url: string; host: string } | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s || /[\u0000-\u001f\u007f\s]/.test(s)) return null;
  const m = /^(https?):\/\/([^/?#@]*@)?([^/?#:]+)(:\d+)?([/?#].*)?$/i.exec(s);
  if (!m || !m[3]) return null;
  return { url: s, host: m[3].toLowerCase() + (m[4] ?? '') };
}

/** A visual's page: the task's own local browser address (`/local-browser/…` or legacy `/preview/…`), or a web page. */
function widgetUrl(raw: unknown): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s || /[\u0000-\u001f\u007f\s]/.test(s)) return null;
  if (s.startsWith('/local-browser/') || s.startsWith('/preview/')) return s;
  return webUrl(s)?.url ?? null;
}

/** The card of a `page` or `widget` activity, or null (any other event, or a page without a web address: the app
 *  shows the plain activity row then). */
export function linkCardOf(ev: CardEvent | null | undefined): LinkCard | null {
  if (!ev || typeof ev !== 'object' || ev.kind !== 'activity') return null;
  if (ev.act === 'page') {
    const web = webUrl(ev.url);
    if (!web) return null;
    const label = cut(str(ev.label));
    return {
      kind: 'page',
      title: { text: label || web.host },
      sub: { key: ev.where === 'browser' ? '{host}, opened in the browser' : '{host}, opened in the preview', vars: { host: web.host } },
      url: web.url,
    };
  }
  if (ev.act === 'widget') {
    const title = cut(str(ev.title));
    return { kind: 'widget', title: title ? { text: title } : { key: 'Visual' }, sub: { key: 'Visual made by the agent' }, url: widgetUrl(ev.url) };
  }
  return null;
}

type Tr = (key: string, vars?: Record<string, string>) => string;
/** A card text in the app's language. */
export const cardText = (t: CardText, tr: Tr): string => ('text' in t ? t.text : tr(t.key, t.vars));

/** Every key a card uses (each has German on the web, iOS and Android; web/linkcard.test.ts). */
export const CARD_KEYS = ['{host}, opened in the browser', '{host}, opened in the preview', 'Visual', 'Visual made by the agent', 'Open'];
