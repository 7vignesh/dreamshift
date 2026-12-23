// A Bot's work list (docs/bots.md, "Work list"): the rules live in web/worklist.ts (shared with the web); here only
// how a routine's run ended, from its end text (the same rules as schedgate.ts).
import { endText, isFailedEnd, isQuietEnd } from './schedgate.ts';
import { clip } from '../web/imagerefs.ts';
import type { JobLast } from '../web/worklist.ts';
export * from '../web/worklist.ts';

/** The last run of a routine as the work list shows it: how it ended and its last words, from the run's end text. */
export function jobLast(lastText: string, now = Date.now()): JobLast {
  const end: JobLast['end'] = isFailedEnd(lastText) ? 'failed' : isQuietEnd(lastText) ? 'quiet' : 'report';
  const text = endText(lastText.replace(/\s+/g, ' ').trim());
  // clip, not slice: the last words never end in half an emoji.
  return { at: now, end, text: text.length > 160 ? `${clip(text, 159)}…` : text };
}
