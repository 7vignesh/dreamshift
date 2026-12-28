// A new task's first title, like Claude Code's session titles: the task shows the start of its first message at once,
// then one small-model call (summarize in runner.ts, together with the one-sentence brief) gives it a short name.
// Only a title that is still the automatic one is replaced: a title the person, the agent (set_title), a to-do or a
// next step gave stays. Pure, tested in firsttitle.test.ts.

import { clip, clipDots } from '../shared/text/clip.ts';
import { fullStops } from '../web/textin.ts';

const IMAGE_REF = /\[image[ \u00A0]#\d+\]/gi;
const ATTACHED_MARKERS = ['\n\nAttached files (open them with the Read tool):', '\n\nElements picked in the local browser', '\n\nElements picked in the preview'];
const LEADING_MARKERS = ['Attached files (open them with the Read tool):', 'Elements picked in the local browser', 'Elements picked in the preview'];

/** Strips attached-file footers and inline `[image #n]` markers from a prompt before deriving a display title. */
export function cleanPromptText(prompt: string): string {
  let text = prompt;
  for (const m of ATTACHED_MARKERS) {
    const i = text.indexOf(m);
    if (i >= 0) text = text.slice(0, i);
  }
  const trimmed = text.trim();
  if (LEADING_MARKERS.some((m) => trimmed.startsWith(m))) return '';
  return text.replace(IMAGE_REF, ' ');
}

/** The title a task gets from its text before the model's: the first non-empty line without image chips, at most 80 characters. */
export function promptTitle(prompt: string): string {
  const first =
    cleanPromptText(prompt)
      .split('\n')
      .map((l) => l.replace(/[ \t]+/g, ' ').trim())
      .find(Boolean) ?? '';
  return clipDots(first, 80) || 'New chat';
}

/** The small model's instructions: one title line and one summary line. */
export const BRIEF_TITLE_SYSTEM = 'You name and summarize requests for a chat list. Reply with exactly two lines and nothing else.';

/** `lang`: the language to write both lines in (the person's setting "Task names in the app's language"); without it
 *  both follow the language the task is written in, like an agent's answer. */
export function briefTitlePrompt(owner: string, prompt: string, lang?: string): string {
  const inLang = lang ? `Write it in ${lang}.` : 'Write it in the language the request is written in.';
  return `Request as ${owner} wrote it:\n${clip(prompt, 6000)}\n\nReply with exactly two lines:
Title: a short title for the chat list, 3 to 5 words, at most 38 characters so it fits the sidebar in one line, sentence case (only the first word and names capitalized), no quotes, no emoji, no period at the end. Say what the chat does, starting with a verb when it fits (e.g. "Fix login redirect on mobile", "Explain task naming", "Plan trip to Lisbon"). ${inLang}
Summary: one short sentence (max 25 words) that says what the request is. ${inLang}`;
}

/** A title without Markdown's marks, but with the same characters where they belong to the text: `user_id`, `C#`, `#123`,
 *  `*.ts`. Code marks go, so do bold and italics around words and a heading's `#` at the start. */
const unmark = (s: string) =>
  s
    .replace(/`/g, '')
    .trim()
    .replace(/^#+(?:\s+|$)/, '')
    .replace(/(?<!\/)\*{2,}(?!\/)/g, '') // also a single one: the label before the title may have taken its partner
    .replace(/(?<![\p{L}\p{N}*])\*(?=[^\s*])([^*]*[^\s*])\*(?![\p{L}\p{N}*])/gu, '$1')
    .replace(/^(__?)(?=[^\s_])([^_]*\s[^_]*[^\s_])\1$/, '$2'); // only around the whole title: `__init__` is a name

/** A quote mark, not an apostrophe inside a word ("don't" has none). */
const QUOTE_MARK = /(?<![\p{L}\p{N}])["'“”„«»‘’]|["'“”„«»‘’](?![\p{L}\p{N}])/gu;

/** The model's quotes around the whole value go ("\"Fix login\"" → "Fix login"), and so does a stray one at an end with
 *  no partner; a quoted word at the end keeps both of its quotes ("Explain \"git rebase\"" stays). */
export function unwrapQuotes(s: string): string {
  for (let i = 0; i < 2; i++) {
    const n = s.match(QUOTE_MARK)?.length ?? 0;
    const open = /^["'“„«‘]/.test(s);
    const close = /["'”“»’]$/.test(s);
    if (open && close && n === 2 && s.length > 1) s = s.slice(1, -1).trim();
    else if ((open || close) && n === 1) s = (open ? s.slice(1) : s.slice(0, -1)).trim();
    else break;
  }
  return s;
}

/** The labels of the two lines. A model that writes them in the app's language often translates the label too. */
const TITLE = 'title|titel|titre|t[ií]tulo';
const SUMMARY = 'summary|zusammenfassung|r[ée]sumé|resumen';
const BEFORE = '^\\s*(?:[-*•]|\\d+[.)])?\\s*(?:\\*\\*)?\\s*';
const TITLE_LABEL = new RegExp(`${BEFORE}(?:${TITLE})\\s*(?:\\*\\*)?\\s*:\\s*(?:\\*\\*(?!\\*))?`, 'i');
const SUMMARY_LABEL = new RegExp(`${BEFORE}(?:${SUMMARY})\\s*(?:\\*\\*)?\\s*:\\s*(?:\\*\\*)?`, 'i');

/** A model title cleaned for the list; '' when it is not usable. */
export function cleanTitle(raw: string): string {
  const t0 = unmark(
    raw
      .replace(TITLE_LABEL, '')
      .replace(IMAGE_REF, ' '),
  )
    .trim();
  const u = unwrapQuotes(t0)
    .replace(/\p{Sentence_Terminal}+$/u, (end) => (fullStops(end) ? '' : end)) // ".", "。", not "?"
    .replace(/\s+/g, ' ')
    .trim();
  // Once more after the period: quotes before a final period ("Fix login".) go too.
  const t = unwrapQuotes(u);
  if (!t || t.length > 60) return '';
  return t;
}

/** Reads the model's two lines. A reply without the labels counts as a summary only (the older format). */
export function parseBriefTitle(text: string): { title: string; brief: string } {
  const lines = text.normalize('NFC').split('\n').map((l) => l.trim()).filter(Boolean);
  const titleLine = lines.find((l) => TITLE_LABEL.test(l));
  const briefLine = lines.find((l) => SUMMARY_LABEL.test(l));
  const title = titleLine ? cleanTitle(titleLine) : '';
  const rawBrief = (briefLine ? briefLine.replace(SUMMARY_LABEL, '') : titleLine ? '' : text).trim();
  const brief = briefLine && /^\s*(?:[-*•]|\d+[.)])?\s*\*\*/.test(briefLine) && (rawBrief.match(/\*\*/g)?.length ?? 0) % 2 === 1 ? rawBrief.replace(/\*\*$/, '').trim() : rawBrief;
  return { title, brief: clip(unwrapQuotes(brief), 300) };
}

/** Whether the model's title may replace the task's: only while the title is still the one made from the text. */
export function mayRetitle(task: { title: string; prompt: string }): boolean {
  return task.title === promptTitle(task.prompt);
}
