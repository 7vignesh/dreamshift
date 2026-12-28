// What markup inside Markdown text may not bring along (md.tsx). A person's message, an agent's reply, a card and a
// Markdown file are all drawn by the same component, and some of that text comes from outside: a webhook delivery (a
// pull request's body), a teammate's message, a cloned repository's README. Markup in it must stay inside its message.
// DOMPurify's own list keeps `style`, `class`, <style> and <form>: enough to lay a link over the whole window
// (`position: fixed`, or one of the app's own class names such as `lightbox`), to hide the sidebar and the reply box,
// or to post what a person types to another site.
import type { MarkedExtension } from 'marked';

/** Elements that are dropped; their text stays. */
export const FORBID_TAGS = ['style', 'form', 'button', 'textarea', 'select', 'dialog'];

/** The elements the browser's HTML parser reads in their own way (the HTML standard's raw text and RCDATA elements, and
 *  <template>): everything after one up to its end tag, or to the end of the message, is plain text inside it or
 *  content that is never shown. Written in a message ("the <title> tag", "a <script> block"), they hid the text after
 *  them, on a card also its question, so they show as written (`textTags`). The sanitizer cannot undo it
 *  afterwards: DOMPurify keeps <title> and <template> with the rest of the message inside, unseen, and drops <script>
 *  with it, whatever FORBID_CONTENTS says. */
export const TEXT_TAGS = ['title', 'script', 'style', 'textarea', 'template', 'noscript', 'iframe', 'xmp', 'noembed', 'noframes', 'plaintext'];
const TEXT_TAG = new RegExp(String.raw`<(?=\/?(?:${TEXT_TAGS.join('|')})(?![\w-]))`, 'gi');
const TEXT_TAG_START = new RegExp(String.raw`^ {0,3}${TEXT_TAG.source}`, 'i');
/** A comment, processing instruction or declaration that is never closed (`<!--`, `<?php`, `<!DOCTYPE`): the parser
 *  reads the rest of the message as one comment, which the sanitizer drops with all of it. A closed one stays markup. */
const OPEN_COMMENT = /<(?=!--(?![\s\S]*?-->)|\?(?![^>]*>)|!(?!--)(?![^>]*>))/g;

/** For marked (md.tsx): a tag of `TEXT_TAGS` and an unclosed comment are text. At a line's start such a tag begins a
 *  paragraph (undefined), not a block of HTML, which for <script>, <style> and <textarea> runs to the end tag and has
 *  no Markdown; `false`: marked's own rule. The finished HTML writes their `<` as `&lt;` wherever markup let them
 *  through (an HTML block, an inline tag, the text after an inline <script> that marked passes on as it is). Code has
 *  no `<` left by then, so it keeps every tag as written. */
export const textTags: MarkedExtension = {
  tokenizer: { html: (src) => (TEXT_TAG_START.test(src) ? undefined : false) },
  hooks: { postprocess: (html) => html.replace(TEXT_TAG, '&lt;').replace(OPEN_COMMENT, '&lt;') },
};

/** Attributes that are dropped on every element. `overflow` and `transform` let an <svg> draw over the whole window
 *  (overflow="visible" with a large shape, transform="scale(80)"), `role="dialog"` turns a card's keys off (Stack.tsx). */
export const FORBID_ATTR = ['style', 'overflow', 'transform', 'role'];

/** The chat's own chips, which Chat.tsx writes into a message's text (`withRefChips`): an image and a picked element. */
const CHIPS = new Set(['img-ref', 'pick-ref', 'pick-ico']);

/** The class names markup in a message keeps: a code block's language (`language-bash`, written by marked and read by
 *  shellblock.ts) and the chat's own chips. Every other class name is the app's and stays the app's. */
export function keptClasses(value: string): string {
  return value
    .split(/\s+/)
    .filter((c) => /^language-\S+$/.test(c) || CHIPS.has(c))
    .join(' ');
}

/** The one form control a message keeps: the check box of a task list (`- [ ]`). */
export const keptInput = (type: string | null) => type?.toLowerCase() === 'checkbox';
