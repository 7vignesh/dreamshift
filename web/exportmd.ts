// Export a task's chat as clean Markdown (docs, bug reports, handing a task to someone else). Pure; tested in exportmd.test.ts.
import { marked } from 'marked';
import type { ChatEvent, Task } from './api.ts';
import { toItems, type Ev } from './chatitems.ts';
import { splitCite } from './cite.ts';
import { cardAnswers, doneAnswers, type CardAnswer, type DoneAnswer } from './dock.ts';
import { splitAttachments } from './imagerefs.ts';
import { pagesOf } from './multiask.ts';
import { splitPicks } from './picker.ts';
import { splitQuote } from './quote.ts';

export type ExportOptions = {
  /** Multiplayer: resolve a person id to a display name. */
  personName?: (id: string) => string;
};

type Section = {
  kind: 'user' | 'assistant' | 'card' | 'done' | 'error';
  heading?: string;
  speaker?: string;
  parts: string[];
};

const formatQuote = (text: string) =>
  text
    .split('\n')
    .map((l) => (l ? `> ${l}` : '>'))
    .join('\n');

/** A safe `.md` filename derived from the task's title: letters, marks and digits of every script, at most 60 characters. */
export function exportFileName(title: string): string {
  const s = title
    .toLowerCase()
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  // Cut by code point, never through a surrogate pair; 60 of at most 4 bytes stay under the file system's 255.
  const cut = Array.from(s).slice(0, 60).join('').replace(/-+$/, '');
  return `${cut || 'chat'}.md`;
}

/** The Content-Disposition value for the export of a task with this title (RFC 6266): Node refuses a header value
 *  outside Latin-1, so the name goes percent-encoded in `filename*` and a plain ASCII `filename` is the fallback. */
export function exportDisposition(title: string): string {
  const name = exportFileName(title);
  return `attachment; filename="${/^[a-z0-9.-]+$/.test(name) ? name : 'chat.md'}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function formatUserMessage(ev: Ev<'user'>): string {
  if (ev.explain) {
    const m = /"([^"]+)"/.exec(ev.text);
    return m ? `Explain "${m[1]}"` : 'Explain';
  }
  const { body: withPicks, files } = splitAttachments(ev.text);
  const { body: whole, picks } = splitPicks(withPicks);
  const { quote, body: rest } = splitQuote(whole);
  const chunks: string[] = [];
  if (quote) chunks.push(formatQuote(quote.excerpt));
  const clean = closeFence(rest.trim());
  if (clean) chunks.push(clean);
  if (picks.length) chunks.push(picks.map((p) => p.what).join(', '));
  if (files.length) chunks.push(`Attached: ${files.map((f) => `\`${f}\``).join(', ')}`);
  if (!chunks.length && ev.voice) chunks.push('*(Voice message)*');
  return chunks.join('\n\n');
}

function formatAssistantMessage(ev: Ev<'assistant'>): string {
  const { on, quote, body } = splitCite(ev.text);
  const chunks: string[] = [];
  if (on) chunks.push(`*On: ${on}*`);
  if (quote) chunks.push(formatQuote(quote.excerpt));
  const clean = closeFence(body.trim());
  if (clean) chunks.push(clean);
  return chunks.join('\n\n');
}

/** Chat renders each message separately. In one file an unfinished fence would also capture later turns. */
function closeFence(text: string): string {
  if (!/`{3}|~{3}/.test(text)) return text;
  // Only a top-level block can continue beyond the message, so leave lists and quotes to the chat's parser.
  const last = marked.lexer(text).at(-1);
  if (last?.type !== 'code') return text;
  const open = /^ {0,3}(`{3,}|~{3,})/.exec(last.raw)?.[1];
  const close = /\n {0,3}(`{3,}|~{3,})[ \t]*$/.exec(last.raw)?.[1];
  return open && !close?.startsWith(open) ? `${text}\n${open}` : text;
}

function formatAskCard(ev: Ev<'ask'>, answer: CardAnswer | undefined): string[] {
  const parts: string[] = [];
  // A card with several questions lists them all; its answers are in the one message that follows it.
  pagesOf(ev).forEach((page, n) => {
    if (page.question.trim()) parts.push(closeFence(page.question.trim()));
    if (n === 0 && ev.context?.trim()) parts.push(closeFence(ev.context.trim()));
    const optLines: string[] = [];
    page.options.forEach((o, i) => {
      if (o.kind === 'remind') return;
      const mark = n === 0 && answer?.picked.includes(i) ? 'x' : ' ';
      const label = o.description ? `**${o.label}** — ${o.description}` : o.label;
      optLines.push(`- [${mark}] ${label}`);
    });
    if (optLines.length) parts.push(optLines.join('\n'));
  });
  if (ev.approval?.done) parts.push('- [x] Approved with your passkey');
  if (ev.byOrchestrator) parts.push('*Answered by Dreamshift*');
  if (ev.closed) parts.push(`*No longer needed: ${ev.closed}*`);
  if (answer?.note?.trim()) parts.push(formatQuote(answer.note.trim()));
  return parts;
}

function formatDoneCard(ev: Ev<'done'>, answer: DoneAnswer | undefined): string[] {
  const parts: string[] = [];
  const summary = closeFence(ev.summary.trim());
  if (summary) parts.push(summary);
  if (ev.todos?.length) {
    parts.push(ev.todos.map((t) => `- [${t.done ? 'x' : ' '}] ${t.text}`).join('\n'));
  }
  const indices = ev.chosenMany?.length ? ev.chosenMany : ev.chosen !== undefined ? [ev.chosen] : [];
  const chosen = indices.map((i) => ev.nextSteps?.[i]).filter((s): s is NonNullable<typeof s> => Boolean(s));
  if (chosen.length) parts.push(`**Picked:** ${chosen.map((s) => s.label).join(' · ')}`);
  if (answer?.note?.trim()) parts.push(formatQuote(answer.note.trim()));
  return parts;
}

/** Converts a task and its chat events into a clean Markdown transcript. */
export function eventsToMarkdown(
  task: Pick<Task, 'title' | 'cwd' | 'incognito'>,
  events: ChatEvent[],
  opts?: ExportOptions,
): string {
  const title = task.title?.trim() || 'Untitled chat';
  const header: string[] = [`# ${title}`];
  if (task.cwd?.trim() && !task.incognito) header.push(`Folder: \`${task.cwd.trim()}\``);

  const answers = cardAnswers(events);
  const dones = doneAnswers(events);
  const picks = new Set([
    ...Object.values(answers).filter((a) => a.picked.length > 0).map((a) => a.evId),
    ...Object.values(dones).map((a) => a.evId),
  ]);

  const sections: Section[] = [];
  const pushTurn = (kind: 'user' | 'assistant', heading: string, speaker: string, text: string) => {
    const prev = sections[sections.length - 1];
    if (prev && prev.kind === kind && prev.speaker === speaker) prev.parts.push(text);
    else sections.push({ kind, heading, speaker, parts: [text] });
  };

  for (const item of toItems(events)) {
    if (item.type === 'tools') continue;
    const ev = item.ev;
    if (ev.hidden) continue;

    switch (ev.kind) {
      case 'user': {
        if (ev.by === 'orchestrator' || ev.by === 'system' || ev.voice?.state === 'empty') break;
        if (ev.local && ev.sendState === 'failed') break;
        if (picks.has(ev.id)) break;
        const text = formatUserMessage(ev);
        if (!text) break;
        const speaker = ev.by === 'coordinator' ? 'Coordinator' : (ev.person && opts?.personName?.(ev.person)) || 'You';
        pushTurn('user', speaker, speaker, text);
        break;
      }
      case 'assistant': {
        const text = formatAssistantMessage(ev);
        if (!text) break;
        pushTurn('assistant', 'Agent', 'Agent', text);
        break;
      }
      case 'ask': {
        const parts = formatAskCard(ev, answers[ev.id]);
        if (parts.length) sections.push({ kind: 'card', heading: 'Question', parts }); // i18n-ignore: the file's headings, not UI text
        break;
      }
      case 'stack': {
        const lines = ev.cards
          .filter((c) => c.state !== 'withdrawn')
          .map((c) => {
            // One list item per card: its further lines are indented, so a code block in its question or note stays in
            // it. Behind a closing fence the pick would keep the block open (it is no fence then), so after a question of
            // several lines the pick goes on a line of its own, and a note of several lines under it as a quote.
            const note = c.decision?.note;
            const pick = `${c.question.includes('\n') ? '\n' : ' '}— ${c.decision ? `**${c.decision.label}**` : '*(open)*'}`;
            const after = !note ? '' : note.includes('\n') ? `\n${formatQuote(note)}` : ` (${note})`;
            return `- ${c.question}${pick}${after}`.replace(/\n/g, '\n  ');
          });
        if (lines.length) sections.push({ kind: 'card', heading: ev.title?.trim() || 'Decisions', parts: [lines.join('\n')] }); // i18n-ignore
        break;
      }
      case 'done': {
        const parts = formatDoneCard(ev, dones[ev.id]);
        if (parts.length) sections.push({ kind: 'done', heading: 'Done', parts }); // i18n-ignore
        break;
      }
      case 'error': {
        const clean = ev.text.trim();
        if (clean) sections.push({ kind: 'error', parts: [`> **Error:** ${clean.replace(/\n/g, '\n> ')}`] });
        break;
      }
      default:
        break;
    }
  }

  const body = sections.map((s) => (s.heading ? `## ${s.heading}\n\n${s.parts.join('\n\n')}` : s.parts.join('\n\n')));
  return `${[header.join('\n\n'), ...body].join('\n\n')}\n`;
}
