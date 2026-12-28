// Which link addresses outside content may keep as links: Office previews (server/docview.ts), mail (web/MailBody.tsx)
// and Slack messages (web/slackview.ts). Web pages, mail, phone and anchors in the page; anything else (taskdesk:,
// file:, javascript:, an app's own scheme) would reach the app or run code. Links an agent sends have their own rule
// (safeHref in web/links.ts), which also lets Dreamshift's own addresses through.

export const CONTENT_HREF = /^(https?:|mailto:|tel:|#)/i;

/** Whether a link in outside content may stay a link. Pure. */
export function contentHref(href: string): boolean {
  return CONTENT_HREF.test(href.trim());
}
