// The desktop panel and the phone panel use the same chat link and PR patterns.
import { urlChar, urlEnd } from './urlfind.ts';

// A bracket is part of an address only in pairs, as in the chat's Markdown: "…/wiki/Mercury_(planet)" is one link, and the
// ")" of "(see https://example.com/a)" is text (as `PAIR` in web/mailview.ts and `terminalLinks`). A bare address also
// ends at the punctuation of every other script (urlChar in web/urlfind.ts; iPhone and Android ChatLinks have the same rule).
export const URL_RE = new RegExp(String.raw`\[([^\]]+)\]\((https?:\/\/(?:\([^()\s]*\)|[^)\s])+)\)|(https?:\/\/(?:\(${urlChar(String.raw`()<>"'\x60\]`)}*\)|${urlChar(String.raw`)<>"'\x60\]`)})+)`, 'gu');
export const PR_RE = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/;
export const LOCAL_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/;
/** A link found in an agent's text, ending where the chat's Markdown (marked's GFM autolinks) ends it: a `.`, `,`, `;`,
 *  `:`, `!` or `?` after it is not part of it, nor the `*`, `_` or `~` of bold, italics or strikethrough around it
 *  (`**http://localhost:5173**`, #4721). The L list, the side panel and a message's artifact links use it; the phone
 *  apps' `ChatLinks` strip the same signs with their own list (`trailingPunct`, `TRAILING_PUNCT`). */
export const trimLinkEnd = (url: string) => urlEnd(url, true);
