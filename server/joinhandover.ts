// The move from the person's computer to their new server (the join, electron/joinhandover.cjs): the desktop app ran
// Dreamshift on this computer first (the local service: the welcome tour, the setup session, connectors), then the setup
// session helped set up a server of the person's own and the app joined it. Before the app opens the server, it reads
// what the person set up here (`GET /api/join-handover/bundle` on the local service) and hands it to the server
// (`POST /api/join-handover`, as the person over the Dreamshift network), so the server does not start from zero:
//
//   name, settings     the person's name (on a shared server into people.json) and their own settings (language,
//                      features, how Automatic picks, voice, memory mode, context size, …)
//   welcome tour       counts as done there; the marks (who did which step) come along
//   setup checklist    the marks (done, Later, No) come along; checks on the server still decide what is done there
//   setup session      continues on the server: the chat so far is copied into a new task there, which goes on where
//                      it stopped (the runner gives a new session the conversation, `unseenConversation`)
//   connectors, keys,  through the kit, the same import as "Import from your computer" (`_export-bundle` here,
//   memory, CLAUDE.md, `_import-from-computer` there, kit/lib/export.mjs): keys go only into the person's key store,
//   git name/email     never into a task, a log or an answer
//
//   Claude accounts    the computer's long-lived setup-token accounts (Settings › Claude accounts, the Keychain):
//                      they do not rotate, so both machines can use them; on a shared server they become the
//                      person's own accounts (accounts.ts adoptMovedAccount), no sign-in needed
//
// Not moved: Claude Code's own login and the GitHub login. Both are OAuth logins of this computer whose refresh tokens
// rotate: two machines that refresh one login log each other out (computerimport.ts says the same); a plain GitHub CLI
// token would reach every repository, which the server signs out (kit/lib/github.mjs onlyAppLogin). Instead the server
// starts both sign-ins itself right after the move and puts ONE card with the links into the moved session
// (movedsignin.ts): Claude is one Authorize click and a pasted code, GitHub one Authorize click with a shown code. This file is the pure part (tested in
// joinhandover.test.ts); routes/joinhandover.ts reads and applies.
import { clip } from '../web/imagerefs.ts';
import { nameGuess } from '../web/tourname.ts';
import type { ChatEvent } from './store.ts';
import { isStepId, type StepId, type Tour } from './onboarding.ts';
import { isItemId, type ItemId, type Stored } from './setupitems.ts';

export const BUNDLE_V = 1;

/** The settings that are the person's own and mean the same on a server. Not: keep awake, the default model (the
 *  server's providers differ), Mac-only switches, the sidebar's own folders (task ids differ). */
export const MOVED_SETTINGS = ['language', 'namesInAppLanguage', 'features', 'routeMode', 'voice', 'fullContext', 'quietFyi', 'defaultFolder', 'sameTask', 'smartOrder', 'workingChip', 'onlyMine', 'bots', 'bugOffers', 'careRepair', 'careReports', 'fallback', 'doneWindow', 'todoStyle', 'chatSteps'] as const;
export type MovedSetting = (typeof MOVED_SETTINGS)[number];

/** One message of the setup session as it moves: what the person and the agent said, and the cards (answered). */
export type MovedEvent =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'ask'; question: string; context?: string; options: { label: string; description?: string }[] }
  | { kind: 'done'; summary: string };

export type Bundle = {
  v: typeof BUNDLE_V;
  /** Made per move on the computer: the same move sent twice is applied once. */
  id: string;
  /** The computer's name, for the notes ("Moved over from <from>"). */
  from: string;
  name: string;
  settings: Partial<Record<MovedSetting, unknown>>;
  tour: Pick<Tour, 'marks' | 'finishedAt' | 'finishedBy'> | null;
  onboardedAt: number | null;
  items: Pick<Stored, 'done' | 'skipped' | 'declined'> | null;
  task: { title: string; events: MovedEvent[] } | null;
  /** Names only: who is signed in on the computer (the server signs in on its own). */
  logins: { claude: string | null; github: string | null };
  /** The computer's setup-token Claude accounts (long-lived, never rotated): they work on both machines. */
  claudeTokens: { email: string; plan: string; token: string }[];
  /** The kit's bundle (`taskdesk _export-bundle --json`): connectors with their keys, memory, CLAUDE.md. */
  kit: Record<string, unknown> | null;
  git: { name: string; email: string } | null;
};

const MAX_EVENTS = 400;
const MAX_TEXT = 20_000;
const MAX_ALL = 600_000;

// clip: a cut never ends on the first half of an emoji (a lone half is not text, and strict model APIs refuse it).
const cut = (s: unknown, n = MAX_TEXT) => (typeof s === 'string' ? (s.length > n ? `${clip(s, n)}…` : s) : '');

/** The setup session's chat as it moves: the person's messages, the agent's text, cards (as answered) and done
 *  reports; no tool calls (they name this computer's files), no hidden (rewound) rows, no cards Dreamshift itself made. The newest at most MAX_EVENTS,
 *  the person's first message always kept (the goal). Pure. */
export function movedEvents(events: ChatEvent[]): MovedEvent[] {
  const out: MovedEvent[] = [];
  for (const ev of events) {
    if (ev.hidden) continue;
    if (ev.kind === 'user' && ev.text.trim()) out.push({ kind: 'user', text: cut(ev.text) });
    else if (ev.kind === 'assistant' && ev.text.trim()) out.push({ kind: 'assistant', text: cut(ev.text) });
    // Dreamshift's own cards (a bug report offer, a split or merge proposal) belong to that computer's task, not the chat.
    else if (ev.kind === 'ask' && !ev.proposal && ev.question.trim())
      out.push({ kind: 'ask', question: cut(ev.question, 2000), ...(ev.context ? { context: cut(ev.context, 4000) } : {}), options: (ev.options ?? []).slice(0, 12).map((o) => ({ label: cut(o.label, 200), ...(o.description ? { description: cut(o.description, 500) } : {}) })) });
    else if (ev.kind === 'done' && ev.summary.trim()) out.push({ kind: 'done', summary: cut(ev.summary, 8000) });
  }
  let keep = out.length > MAX_EVENTS ? out.slice(-MAX_EVENTS) : out;
  const first = out.find((e) => e.kind === 'user');
  if (first && !keep.includes(first)) keep = [first, ...keep.slice(1)];
  // A cap on the whole: the oldest after the first message go first.
  const size = (l: MovedEvent[]) => l.reduce((n, e) => n + JSON.stringify(e).length, 0);
  while (keep.length > 2 && size(keep) > MAX_ALL) keep = keep[0] === first ? [keep[0], ...keep.slice(2)] : keep.slice(1);
  return keep;
}

/** The person's own settings that move (only the known keys). Pure. */
export function movedSettings(s: Record<string, unknown>): Bundle['settings'] {
  const out: Bundle['settings'] = {};
  for (const k of MOVED_SETTINGS) if (s[k] !== undefined && s[k] !== null) out[k] = s[k];
  return out;
}

/** The tour on the server after the move: the computer's marks where the server has none. Finished only when it was
 *  finished on either side: a person who joined from the desktop app's first screen (before its tour ran) gets the
 *  server's own tour (name, how they use Dreamshift, the model). Pure. */
export function mergedTour(here: Tour, there: Bundle['tour'], now = Date.now()): Tour {
  const marks: Tour['marks'] = { ...here.marks };
  for (const [k, m] of Object.entries(there?.marks ?? {})) {
    if (!isStepId(k) || marks[k as StepId] || !m || (m.state !== 'done' && m.state !== 'skipped')) continue;
    marks[k as StepId] = { state: m.state, by: m.by === 'agent' ? 'agent' : 'person', at: typeof m.at === 'number' ? m.at : now, ...(m.value !== undefined ? { value: m.value } : {}), note: 'on your computer' };
  }
  const finishedAt = here.finishedAt ?? there?.finishedAt;
  if (!finishedAt) return { ...here, marks };
  const t: Tour = { ...here, marks, finishedAt, finishedBy: here.finishedBy ?? (there?.finishedBy === 'agent' ? 'agent' : 'person') };
  if (!t.then) t.then = 'agent';
  return t;
}

/** Whether the computer's welcome tour ran to its end before the join (then the server's does not start again). Pure. */
export const tourDoneThere = (b: Pick<Bundle, 'tour' | 'onboardedAt'>) => b.onboardedAt !== null || !!b.tour?.finishedAt;

/** The checklist marks after the move: the server's own marks stay, the computer's fill the rest. The `place` item is
 *  the server itself; `desktop` is seen by itself. Pure. */
export function mergedItems(here: Stored, there: Bundle['items']): Stored {
  const out: Stored = { ...here, skipped: { ...here.skipped }, declined: { ...(here.declined ?? {}) }, done: { ...here.done } };
  const marked = (id: ItemId) => !!(out.done[id] || out.skipped[id] || out.declined?.[id]);
  const skip = (id: string) => !isItemId(id) || id === 'place' || id === 'desktop';
  for (const [id, m] of Object.entries(there?.done ?? {})) {
    if (skip(id) || marked(id as ItemId) || !m) continue;
    out.done[id as ItemId] = { by: m.by === 'agent' ? 'agent' : 'person', at: typeof m.at === 'number' ? m.at : Date.now(), note: cut(m.note ? `${m.note} (on your computer)` : 'on your computer', 200) };
  }
  for (const kind of ['skipped', 'declined'] as const) {
    for (const [id, at] of Object.entries(there?.[kind] ?? {})) {
      if (skip(id) || marked(id as ItemId) || typeof at !== 'number') continue;
      out[kind]![id as ItemId] = at;
    }
  }
  return out;
}

/** A bundle from the computer, checked (shape and sizes); the reason when it is not one. Pure. */
export function checkBundle(b: unknown): Bundle | string {
  if (!b || typeof b !== 'object') return 'bundle: an object';
  const o = b as Record<string, unknown>;
  if (o.v !== BUNDLE_V) return `bundle.v must be ${BUNDLE_V} (update Dreamshift on your computer or on the server)`;
  if (typeof o.id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(o.id)) return 'bundle.id: 8 to 64 letters, digits, - or _';
  const str = (v: unknown, n: number) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
  const task = obj(o.task);
  const logins = obj(o.logins) ?? {};
  const git = obj(o.git);
  return {
    v: BUNDLE_V,
    id: o.id,
    from: str(o.from, 80).replace(/[\r\n]/g, ' ') || 'your computer',
    name: str(o.name, 40).replace(/[\u0000-\u001f\u007f]/g, ''),
    settings: movedSettings(obj(o.settings) ?? {}),
    tour: obj(o.tour) ? (o.tour as Bundle['tour']) : null,
    onboardedAt: typeof o.onboardedAt === 'number' ? o.onboardedAt : null,
    items: obj(o.items) ? (o.items as Bundle['items']) : null,
    task: task && Array.isArray(task.events) ? { title: str(task.title, 120) || 'Set up Dreamshift', events: movedEvents(task.events as ChatEvent[]) } : null,
    logins: { claude: str(logins.claude, 200) || null, github: str(logins.github, 100) || null },
    claudeTokens: claudeTokensOf(o.claudeTokens),
    kit: obj(o.kit),
    git: git ? { name: str(git.name, 100), email: str(git.email, 200) } : null,
  };
}

const MAX_TOKENS = 5;
/** The bundle's setup-token accounts, checked: an email and a token string each (accounts.ts checks the token). */
function claudeTokensOf(v: unknown): Bundle['claudeTokens'] {
  if (!Array.isArray(v)) return [];
  const out: Bundle['claudeTokens'] = [];
  for (const a of v.slice(0, MAX_TOKENS)) {
    if (!a || typeof a !== 'object') continue;
    const { email, plan, token } = a as Record<string, unknown>;
    if (typeof email !== 'string' || !/^[^\s@]{1,100}@[^\s@]{1,100}$/.test(email.trim())) continue;
    if (typeof token !== 'string' || token.length < 20 || token.length > 400 || /\s/.test(token)) continue;
    out.push({ email: email.trim().toLowerCase(), plan: typeof plan === 'string' ? plan.trim().slice(0, 40) : '', token });
  }
  return out;
}

/** What the kit imports on the server (`taskdesk _import-from-computer`): the kit's parts and the git identity. Pure. */
export function kitImport(b: Bundle): Record<string, unknown> | null {
  const k = b.kit ?? {};
  const out: Record<string, unknown> = { from: b.from };
  if (k.connectors) out.connectors = k.connectors;
  if (k.memory) out.memory = k.memory;
  if (k.claudeMd && typeof (k.claudeMd as { text?: unknown }).text === 'string') out.claudeMd = k.claudeMd;
  if (b.git && (b.git.name || b.git.email)) out.git = b.git;
  return Object.keys(out).length > 1 ? out : null;
}

export type MoveResult = {
  /** The task the setup session goes on in, on the server. */
  task: string | null;
  /** One short line per part: what came over. */
  moved: string[];
  /** Logins the server signs in to again (`claude`, `github`), with the computer's account names. */
  signIn: { id: 'claude' | 'github'; account: string | null }[];
  /** Parts that failed (with why); the rest is in. */
  failed: string[];
};

/** The first message of the moved setup session (before the server's setup brief): where it is, what came over and
 *  what the agent does first. The first line is what the chat shows. Pure. */
export function movedNote(o: { name: string; from: string; result: Omit<MoveResult, 'task'>; claudeReady: boolean; githubReady: boolean; security: boolean; signInCard?: boolean }): string {
  const who = nameGuess(o.name) || 'the person';
  const lines = [
    `Moved from ${o.from} to this server: the setup session goes on here where it stopped.`,
    '',
    `[Dreamshift: ${who} set up Dreamshift on ${o.from} first; that setup session helped set up this server, and the desktop app has joined it. Dreamshift moved the setup over: this is the same setup session, now on the server, with the chat so far. The welcome tour counts as done here: never start it again and never ask ${who} again for what the chat already settled (the name, how they use Dreamshift, the choices on the cards).`,
    `What came over: ${o.result.moved.length ? o.result.moved.join('; ') : 'nothing besides the chat'}.${o.result.failed.length ? ` Did not come over: ${o.result.failed.join('; ')} (offer Import from your computer for it, \`POST /api/import-computer/open\`).` : ''}`,
    `${o.from} stays linked: it is a place agents can use when ${who} allows it. Chats so far stay on ${o.from}; new chats run here.`,
  ];
  const sign: string[] = [];
  const claude = o.result.signIn.find((s) => s.id === 'claude');
  const gh = o.result.signIn.find((s) => s.id === 'github');
  if (claude && !o.claudeReady) sign.push(`Claude${claude.account ? ` (${claude.account})` : ''}: its login belongs to ${o.from} and is not copied (a shared login would sign the other machine out). ${who} adds it here once: ⇧A › Add account (the server's own sign-in, POST /api/accounts/add).`);
  if (gh && !o.githubReady) sign.push(`GitHub${gh.account ? ` (${gh.account})` : ''}: the same reason; put \`taskdesk github login\` on a command card (a one-time code at github.com/login/device), as the github item says.`);
  if (sign.length && o.signInCard)
    lines.push(`Sign-ins: Dreamshift itself puts one card "Connect … on your server" into this chat with the links (Claude, GitHub). Never repeat it or add another card for them; once they are in, go on. Only when that card is closed as failed, offer the missing one: ${sign.join(' ')}`);
  else if (sign.length) lines.push(`Sign in again on this server, say it to ${who} in one line each, no more: ${sign.join(' ')}`);
  if (o.security)
    lines.push(
      `First, before the open items: offer the security hardening of this server (setup item \`security\`), one \`ask_user\` card, "Harden the server (Recommended)" first. In two lines: a firewall that lets in only what Dreamshift needs, every other way in only over the Dreamshift network, automatic security updates, a check of the open ports afterwards. Do it with \`POST /api/server-security {action: "apply"}\` (closing public SSH is ${who}'s own click: \`{action: "apply", closeSsh: true}\` from you only puts Dreamshift's card for it up; suggest closing public SSH once ${who} has tested the SSH command in Settings › Environments › Advanced), wait for \`GET /api/server-security\` to say done, and report the open ports it lists in one short line each. It keeps a way back by itself (\`{action: "undo"}\`, again ${who}'s click).`,
    );
  lines.push(`Then go on with the open items below, starting with a short "We're on your server now" in ${who}'s language.]`);
  return lines.join('\n');
}
