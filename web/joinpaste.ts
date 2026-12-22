// An invite link (taskdesk://join) pasted anywhere on the wizard's server screens (web/ServerWizard.tsx): the link, or null.
// The handler then always takes the paste over (preventDefault), also in the join field itself: the browser's own paste
// would put the code in a second time after the field took it from us (a doubled code, "no valid key").

import { canonicalLink } from './deeplink.ts';

/** Either name of the scheme (deeplink.ts); the link comes back in its taskdesk:// form. Stop before brackets,
 *  quotes and CJK punctuation that often follow a link with no space in Chinese or Japanese sentences. */
const JOIN_RE = /(?:taskdesk|dreamshift):\/\/join\?[^\s"'‘’“”«»‹›()[\]{}<>，。；：！？、（）【】《》〈〉「」『』]+/iu;

/** The invite link in a paste on the part `part` of the server screens, or null (none, or the install is being watched). */
export function pastedJoin(text: string | null | undefined, part: string): string | null {
  if (part === 'watch') return null;
  const m = JOIN_RE.exec(text ?? '');
  if (!m) return null;
  // Trailing ASCII sentence punctuation after a copied link ("...join?key=abc.") is not part of it.
  return canonicalLink(m[0].replace(/[.,;:!?]+$/, ''));
}
