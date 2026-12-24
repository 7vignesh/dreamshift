/**
 * The list a task shows in: one rule for the web and Mac app (App.tsx), the server's push and badge logic (push.ts),
 * and, written again, the iPhone app (`TaskItem.view` in ios/Dreamshift/API.swift) and the Android app (`ViewRule.kt`).
 * Change all of them together; the cases are in view.cases.json, run by view.test.ts, the iOS ViewTests and Android's
 * ViewRuleTest.
 */
export type View = 'input' | 'working' | 'workflows' | 'reminders' | 'archived';

export type ViewTask = {
  status: 'working' | 'input' | 'archived';
  busy: boolean;
  pending: 'ask' | 'done' | 'reply' | 'stopped' | 'error' | 'limit' | null;
  asking?: boolean | null;
  remindAt?: number | null;
  workflow?: { jobs: unknown[] } | null;
  bot?: unknown;
  channel?: unknown;
};

/**
 * The task waits for the person: an open card, or a stop (done, error, limit, stopped) not yet put away. Not while its
 * agent is at work (busy, or status working: between its own turns) unless a card is open.
 */
export const needsYou = (t: ViewTask) =>
  !!t.asking || (!t.busy && t.status !== 'working' && !!t.pending && t.pending !== 'reply');

/**
 * 1. Archived without a schedule: Archived. (Archive does not stop a workflow; "End this schedule" does.)
 * 2. A running task without an open card stays in Working, including when a reminder is set.
 * 3. Hidden until later: Reminders.
 * 4. Needs the person: Needs input (also a workflow, also while its agent works on with a card open).
 * 5. A task with a schedule, idle between its runs: Workflows. Not with a reply to read: a run or an answer that ended
 *    with something for the person shows under Needs input until they send it back (Archive). A Bot that is not ended
 *    counts as one even without routines: it wakes by itself (a scan, a message), and Archive on it is Back to Bots
 *    (server bots.ts backToBots), which leaves it idle here; botAway then keeps it in the Bots section only. An archived
 *    Bot without routines is an ended one (rule 1).
 * 6. Else: Needs input (a reply to read).
 */
export function viewOf(t: ViewTask, now = Date.now()): View {
  const workflow = !!t.workflow?.jobs.length;
  if (t.status === 'archived' && !workflow) return 'archived';
  if (!t.asking && (t.busy || t.status === 'working')) return 'working';
  if (t.remindAt && t.remindAt > now) return 'reminders';
  if (needsYou(t)) return 'input';
  if ((workflow || !!t.bot) && !(t.status === 'input' && t.pending === 'reply')) return 'workflows';
  return 'input';
}

/**
 * A Bot between its runs is not listed: it lives in the Bots section and leaves Workflows (the web, the Mac app and the
 * iPhone, `TaskItem.botAway` in ios/Dreamshift/API.swift). Whenever it works or needs the person it shows in Working or
 * Needs you like every task. `botsOn`: Bots are on for the person (`caps.bots`). The web lists it again while a search
 * runs. Cases: view.cases.json (`bot: true`, view "bots").
 */
export const botAway = (t: ViewTask & { bot?: unknown }, view: View, botsOn: boolean) =>
  botsOn && !!t.bot && view === 'workflows' && !needsYou(t);

/**
 * Dreamshift's fixed Bots (the Personal Assistant's chat and the Inbox manager) have no row in the lists between their
 * turns; they live in Bots. Like every Bot they show in Working while they work and in Needs you when they need the
 * person (a card, a stop). A reply to read is not enough: the assistant answers in its messenger and the manager in the
 * Inbox, where the person reads it. One rule for the web and the phones' list (server/fixedbots.ts).
 */
export const fixedBotListed = (t: ViewTask, now = Date.now()) => viewOf(t, now) === 'working' || needsYou(t);

/**
 * The nightly care task (`quiet`, server retro.ts) is not listed in Needs you or Working while it has nothing for the
 * person: its report and its run stay in its chat, Scheduled and Settings › Maintenance. An open card, an error, a usage
 * limit or a stop shows like any task's. The web lists it again while a search runs.
 */
export const quietAway = (t: ViewTask & { quiet?: boolean }, view: View) =>
  !!t.quiet && (view === 'input' || view === 'working') && !t.asking && !['ask', 'error', 'limit', 'stopped'].includes(t.pending ?? '');

/** Needs the person in Scheduled (its badge and the sidebar's count): `needsYou`, without the nightly care task's quiet report. */
export const needsYouShown = (t: ViewTask & { quiet?: boolean }, now = Date.now()) => needsYou(t) && !quietAway(t, viewOf(t, now));

/**
 * The chats on the Scheduled page and in its sidebar section (wide screen): every chat with a schedule, Bots aside,
 * from whichever list it is in. A reminder moves a chat to Later, but its runs go on, so it stays listed here.
 * `quiet`: the nightly care task, which the lists leave out.
 */
export const scheduledTasks = <T extends ViewTask>(lists: Record<Exclude<View, 'archived'>, T[]>, quiet: T[] = []): T[] =>
  [...lists.workflows, ...lists.input, ...lists.working, ...lists.reminders, ...quiet].filter((t, i, all) => !!t.workflow?.jobs.length && !t.bot && all.indexOf(t) === i);

/** The people side of a task (multiplayer): its owner, and for a Bot its team, manager and who it asks. */
export type PeopleTask = {
  owner?: string;
  followers?: string[];
  bot?: { team?: string[]; manager?: string | null; notify?: 'manager' | 'team' } | null;
  ownerOffer?: { to: string; taken?: boolean } | null;
};

/** A standing offer of this task (or Bot) to `person` that they have not taken yet (server handover.ts). */
export const offeredTo = (t: PeopleTask, person: string) => !!t.ownerOffer && t.ownerOffer.to === person && !t.ownerOffer.taken;

/** The list a task is in for `person` (null: single-user): a teammate's task offered to them is in their Needs you,
 *  wherever it is for its owner (archived, a reminder, working): it waits for their Take it over or No. The same in
 *  the phone apps (`TeamRule.viewFor`, `Store.viewFor`) and the server's badge (push.ts). */
export const viewFor = (t: ViewTask & PeopleTask, person: string | null, now = Date.now()): View =>
  person && t.owner !== person && offeredTo(t, person) ? 'input' : viewOf(t, now);

/** A task a Bot started follows the Bot's manager and team (server store.ts `followersOf`): it is theirs to watch too. */
export const follows = (t: PeopleTask, person: string) => !!t.followers?.includes(person);

/** Whose Bot this is: the owner and the people on its team (they see it in their Bots and talk to it like a group). */
export const inBotTeam = (t: PeopleTask, person: string) => !t.owner || t.owner === person || !!t.bot?.team?.includes(person);

/**
 * Whom the task's Needs you is for: the owner; a Bot's manager (default the owner), or with `notify: "team"` everyone
 * on its team. Also the list a person's push and badge count.
 */
export function needsPerson(t: PeopleTask, person: string): boolean {
  const b = t.bot;
  if (!b || !t.owner) return !t.owner || t.owner === person || follows(t, person);
  if (b.notify === 'team') return inBotTeam(t, person);
  return (b.manager || t.owner) === person;
}

/** Archive on a task with a schedule sends it back to Scheduled (its runs go on): the buttons say so. */
export const archiveLabel = (t: ViewTask) => (t.workflow?.jobs.length ? 'Back to Scheduled' : 'Archive');
/** The same as a translation key for the web (web/i18n.ts): "Archive##verb" reads "Archive" in English, the verb in German. */
// A Bot's chat goes back to the Bots list (its wake-ups go on); "End Bot" is what stops it.
export const archiveKey = (t: ViewTask) => (t.bot && !t.channel ? 'Back to Bots' : t.workflow?.jobs.length ? 'Back to Scheduled' : 'Archive##verb');
