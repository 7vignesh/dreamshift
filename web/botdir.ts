// A Bot's folder (docs/bots.md): one rule for the server (bots.ts botFrom) and the web (Hire a Bot's first message
// names it), so the agent knows where its folder is from its first turn, not only from a later wake-up note.
import { asciiFold } from '../kit/lib/letters.mjs';

/** Lowercase letters, digits and dashes. Accents are dropped ("Müller Bot" → "muller-bot") and letters NFKD does not
 *  split (ß, ø, ł, ı, ə, …) are spelled in ASCII (asciiFold), as in the folder slug (server/folderpick.ts). */
export const slugOf = (name: string) =>
  asciiFold(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'bot';

/** The data folder a new Bot's folder goes under: `.dreamshift` once that home's data folder moved to the name
 *  Dreamshift (`~/.taskdesk` is then a link to it), else `.taskdesk`, the name that works in every state
 *  (docs/dreamshift-paths.md). The server decides per home (`botDataDirFor` in server/botdatadir.ts). */
export type BotDataDir = '.dreamshift' | '.taskdesk';

/** The folder a new Bot gets, under the person's home ("~/..."). It stays when the Bot is renamed. The name is cut
 *  like botFrom cuts it, so Hire a Bot names the same folder before the Bot is saved. Without `data`: the old name,
 *  which is right before and after the move (never makes a `~/.dreamshift` that would stop the move). */
export const botDirOf = (name: string, taskId: string, data: BotDataDir = '.taskdesk') =>
  `~/${data}/bots/${slugOf(name.trim().slice(0, 40))}-${taskId.slice(0, 6)}`;

/** A fixed Bot's default name, face and description (docs/bots.md "Fixed Bots"): the Personal Assistant (`whatsapp`)
 *  names the messengers linked now (`via`), else the Inbox manager. The one copy: the server shows it under what the
 *  person changed and never stores it in task.bot (server/bots.ts fixedBotOf), the web until GET /api/bots answers. */
export function fixedBotDefault(channel: string, via: string[] = []): { name: string; face: string; job: string } {
  return channel === 'whatsapp'
    ? { name: 'Personal Assistant', face: 'g:smile', job: `Your personal assistant in ${via.join(', ') || 'WhatsApp'}: travel and bookings, reminders, mails and the daily summary. You talk to it there; it runs there.` } // i18n-ignore: shown through tr (App.tsx)
    : { name: 'Inbox manager', face: 'g:smile', job: 'Goes through every new message of your Inbox: archives what your sorting rules say, writes drafts where a reply makes sense, and sums up what you need to know.' }; // i18n-ignore: shown through tr (App.tsx)
}

/** The setup steps after the Bot has its name: bot.md, wake-ups, one look around, one card. */
const setupSteps = (id: string, dir: string, wake: string, first: number) => [
  `${first}. Write your bot.md in your Bot folder ${dir} (make it if it is missing; GET /api/tasks/${id}/bot gives your settings with the folder as \`dir\`): the outcome you own, how you measure it, your routines, what needs a card first, and your style. Start memory.md, threads.md and journal.md there.`,
  `${first + 1}. Schedule your wake-ups with the schedule tool: ${wake}, fresh runs, a gate where a shell command can tell whether there is anything new (it remembers the last item it saw and prints only newer ones), a short title for each, a fast model for routine checks, and only the connectors you need.`,
  `${first + 2}. Look around once: the current state of what you own, the biggest gaps, quick wins.`,
  `${first + 3}. Set your status line (POST /api/tasks/${id}/bot with {"metric": "…"}) and end with one card: what you found, your plan for the first week, and questions only I can answer.`,
];

/** A start for the agent (a template picked in Hire a Bot): what it was, so the draft can keep what fits. */
export type HireStart = { name: string; face: string; job: string; wake: string; budget: number; level: number };

/** The first message of a Bot made by its agent (Hire a Bot's default, like a GPT builder): the person says in their
 *  own words what they want; the agent drafts name, face, job, company, team, level, budget and wake-ups itself, makes the
 *  task a Bot at once (so it shows in Bots and Bot settings can change anything), asks only what it cannot decide,
 *  then sets itself up. */
/** What the person set in Hire a Bot's "Name, schedule and trust" (a template fills it too); a field left out: the agent picks it. */
export type HireChosen = { name?: string; face?: string; wake?: string; level?: number; budget?: number; company?: string; unit?: string };
const LEVEL_WORDS = ['observe only', 'draft & ask', 'act safely', 'full autonomy'];
/** The chosen settings in words for the agent, or nothing. */
export function chosenLine(c: HireChosen = {}): string {
  const parts = [
    c.name?.trim() && `name "${c.name.trim()}"`,
    c.face && `face ${c.face}`,
    c.wake && `wakes up ${c.wake}`,
    c.level !== undefined && `level ${c.level} (${LEVEL_WORDS[c.level] ?? ''})`,
    c.budget !== undefined && `$${c.budget} a month for company spend`,
    c.company?.trim() && `company "${c.company.trim()}"`,
    c.unit?.trim() && `team "${c.unit.trim()}"`,
  ].filter(Boolean);
  return parts.length ? `I already set: ${parts.join(', ')}. Use these exactly; draft only the rest.` : '';
}

export function builderPrompt(id: string, want: string, companies: string[], start?: HireStart, units: string[] = [], voice = false, chosen?: HireChosen): string {
  const words = want.trim() ? [want.trim().split('\n').map((l) => `> ${l}`).join('\n'), ''] : [];
  const set = chosenLine(chosen);
  return [
    `I want a new Bot: a standing teammate with a job that does not end, in this chat. In my words:`,
    '',
    ...words,
    ...(voice ? [`${words.length ? 'More in' : 'I said it in'} my voice message: its transcript is at the end of this message.`, ''] : []),
    ...(set ? [set, ''] : []),
    ...(start ? [`I started from the template "${start.name}" (face \`${start.face}\`; its usual setup: wakes up ${start.wake}, level ${start.level}, $${start.budget} a month). Keep its name, let the server choose its face unless I picked one, and suggest its usual setup in your card.`, ''] : []),
    'Build the Bot yourself, like a GPT builder; I should not have to fill in a form:',
    `1. Draft it now from my words: a short name (2-3 words), an automatic face (omit "face" unless the person explicitly picked one), the job as the outcome it owns (1-3 sentences, concrete), a company only when clear${companies.length ? ` (mine: ${companies.join(', ')}, or "Personal" for my own matters)` : ' ("Personal" for my own matters)'}, a team in my org only when clear${units.length ? ` (teams in use: ${units.join(', ')}; "Team / Subteam" for a subteam)` : ' ("Team / Subteam" for a subteam)'}, a level to start at (0 observe only or 1 draft & ask; 1 unless my words say otherwise; a higher one, 2 act safely or 3 full autonomy, I approve on its own card after your plan), a monthly budget for real company spend (0 unless the job clearly needs paid tools), and when it wakes up. Make this chat the Bot at once: POST /api/tasks/${id}/bot with {"name", "face", "job", "level", "budget", "company", "unit"} ("unit" is its team). It then shows in my Bots; I can change anything later in its settings or by telling you here.`,
    `2. Find out yourself what you can (repos, folders under ~/Source, connectors, accounts, memory). Post one ask_user card proposing: (a) the concrete steps you can execute for me, (b) what you need to execute them (which account, repo, inbox, or missing connector/login — offer to connect it with me), and (c) whether I want you to track and optimize a specific measurable outcome/KPI (suggest a concrete metric if one fits). Put your suggested plan first so one tap takes it ("Go with this plan"), plus when you wake up and any open questions. Set anything I change with POST /api/tasks/${id}/bot, then go on. A level above the one you have gets its own card, which I approve; until then you work at the level you have.`,
    '3. Your folder is the `dir` of GET /api/tasks/self/bot (it comes from the name you gave it). Then set yourself up and work:',
    ...setupSteps(id, '(the `dir` above)', 'the rhythm you chose', 4),
  ].join('\n');
}
