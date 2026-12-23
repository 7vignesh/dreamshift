// Nightly care for every person (docs/care.md): one "Nightly care" task per person with a nightly workflow job. Each
// run is the retro (reads the day's interruptions, GET /api/retro/episodes, labels them, keeps a ledger in the person's
// ~/.claude/retro and opens "retro:" PRs that make the agents need the person less; kit/retro/NIGHTLY.md) and the
// care steps (updates, the failure log, upstream reports; `careNightlyNote`, added by startRun in runner.ts). Report +
// PR mode: nothing merges by itself. On servers and computers alike (not a computer linked to a server: the server runs
// it there). A person who ends its workflow (removes the job) is off for good (retro.json);
// Settings › Maintenance pauses and resumes it (`setNightly`); TASKDESK_RETRO=off turns it off for everyone.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR, addEvent, createTask, getEvents, getTask, listTasks, updateTask, type Task } from './store.ts';
import { setAside } from './setaside.ts';
import { isMultiplayer, listPeople, getPerson } from './people.ts';
import { insideHome, personHome } from './authz.ts';
import { jobZone, nextCron, personZone } from './cronzone.ts';
import { retroIntro, retroRunPrompt } from './prompts.ts';
import { userName } from './settings.ts';
import { isServer } from './mode.ts';
import { linkedServer } from './linkedserver.ts';
import { careForJob, loadCare } from './care.ts';
import { dayMessages } from './memoryday.ts';
import { serverUpdate } from './serverupdate.ts';
import { thisComputerChannel } from './devices.ts';
import { versionInfo } from './serverversion.ts';
import { fileURLToPath } from 'node:url';
import { defaultProvider, looksReady } from './modelready.ts';
import { getProvider, tierModelsFor, type Provider } from './providers.ts';
import { tierModels } from './fallback.ts';
import { extract } from '../kit/retro/extract.mjs';

export const RETRO_CRON = '30 3 * * *';
const FILE = path.join(DATA_DIR, 'retro.json');
const SINGLE = '_'; // single-user mode: the one person
/** `sonnet`: the one-time move of a task Dreamshift had put on Opus to Sonnet is done (a person's later pick stays). */
type Entry = { taskId: string | null; off?: boolean; sonnet?: boolean };
export const NIGHTLY_TITLE = 'Nightly care';
/** The model of a nightly care task on Claude. */
export const NIGHTLY_MODEL = 'sonnet';
const OLD_TITLE = 'Nightly retro';

/** Where the kit's runbooks are for the agents: the server's copy, else the running checkout's (a computer). */
export const retroKit = () => (isServer() ? '/opt/taskdesk/kit' : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'kit'));

function load(): Record<string, Entry> {
  try {
    const v = JSON.parse(fs.readFileSync(FILE, 'utf8')) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v as Record<string, Entry>;
  } catch (e) {
    // Only a missing file starts empty; a file that does not read is kept aside, not saved over.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') setAside(FILE, e);
    return {};
  }
}
/** Through a temp file and a rename, so a stop in the middle of a save leaves the old file, not a cut-off one. */
function save(s: Record<string, Entry>) {
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, FILE);
}

/** A task's retro job: a workflow job that runs the nightly retro. */
export const isRetroJob = (prompt: string) => prompt.includes('kit/retro/NIGHTLY.md');
const hasRetroJob = (t: Task | undefined) => !!t && !!t.workflow?.jobs?.some((j) => isRetroJob(j.prompt));

/** No nightly care on this install: turned off for everyone, or a computer linked to a server (the server runs it there). */
export const nightlyOffHere = () => process.env.TASKDESK_RETRO === 'off' || (!isServer() && !!linkedServer());

/** Makes sure every person has their nightly retro task (once; never again after they turned it off). */
export function ensureRetro(): string[] {
  if (nightlyOffHere()) return [];
  const state = load();
  const made: string[] = [];
  const people = isMultiplayer() ? listPeople().map((p) => p.id) : [SINGLE];
  for (const id of people) {
    const owner = id === SINGLE ? undefined : id;
    const entry = state[id];
    if (entry?.off) continue;
    const person = owner ? getPerson(owner) : undefined;
    if (entry?.taskId) {
      // The person ended its workflow: they turned it off. (Archive only puts the card away; the retro goes on.)
      if (!hasRetroJob(getTask(entry.taskId))) state[id] = { taskId: entry.taskId, off: true };
      else {
        homeFix(getTask(entry.taskId), person);
        promptFix(getTask(entry.taskId), owner ?? null);
        renameOld(getTask(entry.taskId));
        quietFix(getTask(entry.taskId));
        modelFix(getTask(entry.taskId), owner ?? null);
        if (!entry.sonnet) { sonnetFix(getTask(entry.taskId)); state[id] = { ...state[id], sonnet: true }; }
      }
      continue;
    }
    // A retro the person scheduled by hand before this existed: take it over.
    const own = listTasks().find((t) => (t.owner ?? undefined) === owner && hasRetroJob(t));
    if (own) { homeFix(own, person); renameOld(own); quietFix(own); modelFix(own, owner ?? null); state[id] = { taskId: own.id }; continue; }
    const name = person?.name ?? userName();
    const cwd = person ? personHome(person) : os.homedir();
    // On Claude (Sonnet: the runbook is routine work, Opus costs several times more); else the person's default provider
    // on its fast model.
    const use = defaultProvider(owner ?? null);
    const p = getProvider(use.provider);
    const model = use.model ?? nightlyModel(p);
    const task = createTask({ prompt: retroIntro(name), cwd, model, provider: p.id, title: NIGHTLY_TITLE, quiet: true, ...(owner ? { owner, createdBy: { kind: 'person', person: owner } } : {}) });
    const next = nextCron(RETRO_CRON, Date.now(), personZone(owner)) ?? Date.now() + 864e5;
    updateTask(task.id, { status: 'input', pending: 'done', workflow: { jobs: [{ id: randomUUID().slice(0, 8), cron: RETRO_CRON, prompt: retroRunPrompt(owner ?? null, retroKit()), nextRunAt: next }] } });
    addEvent(task.id, { kind: 'done', summary: task.prompt, links: [] });
    fastLater(task.id, p, owner ?? null);
    state[id] = { taskId: task.id, sonnet: true };
    made.push(task.id);
  }
  save(state);
  return made;
}

/**
 * The nightly care task is made at the first start, often before any model is connected: it then sits on the first
 * provider (Claude) without a login, and its run at night fails with "Not logged in" (and the app says a Claude login
 * expired). While its provider is not ready and the person's default one is, it moves there (checked every hour).
 */
/** Nightly care's model: Sonnet on Claude, another provider's fast model from its list (routine work), '' its default. */
const nightlyModel = (p: { kind: string; models: string[] }) => (p.kind === 'claude' ? NIGHTLY_MODEL : tierModels(p.kind as Parameters<typeof tierModels>[0], p.models.filter(Boolean).map((id) => ({ id }))).fast || (p.models.find(Boolean) ?? ''));

export function modelFix(task: Task | undefined, owner: string | null): boolean {
  if (!task) return false;
  const now = getProvider(task.provider ?? 'claude');
  if (looksReady(now, owner)) return false;
  const use = defaultProvider(owner);
  const p = getProvider(use.provider);
  if (p.id === now.id || !looksReady(p, owner)) return false;
  const model = use.model ?? nightlyModel(p);
  updateTask(task.id, { provider: p.id, model });
  fastLater(task.id, p, owner);
  return true;
}

/** A subscription without a saved model list (Codex, Antigravity) left nightly care on '' (its default, often the
 *  strong model): once its catalog answers, the task moves to the fast model, unless someone picked one meanwhile. */
function fastLater(taskId: string, p: Provider, owner: string | null) {
  if (p.kind === 'claude' || getTask(taskId)?.model) return;
  void tierModelsFor(p, owner)
    .then((t) => {
      const now = getTask(taskId);
      if (t.fast && now && now.provider === p.id && !now.model) updateTask(taskId, { model: t.fast });
    })
    .catch(() => {});
}

/**
 * Nightly care ran on Opus before; it is routine work, so a task Dreamshift had put on Opus moves to Sonnet once
 * (retro.json `sonnet`). A model the person picks after that stays.
 */
export function sonnetFix(task: Task | undefined): boolean {
  if (!task || task.model !== 'opus' || getProvider(task.provider ?? 'claude').kind !== 'claude') return false;
  updateTask(task.id, { model: NIGHTLY_MODEL });
  return true;
}

/**
 * The folder a person's retro task must run in, when its own one cannot work: a retro made while the server was
 * still single-user sits in the service's home, and the move to several people gave it an owner but kept that folder.
 * The run-as wrapper only starts a person's sessions inside their own home, so every run failed ("exited with code 2").
 * null: the folder is fine (or nobody owns the task).
 */
export function retroHome(task: Pick<Task, 'cwd'>, person: { linuxUser: string } | undefined): string | null {
  if (!person || insideHome(person, task.cwd)) return null;
  return personHome(person);
}

/** The run prompt Dreamshift wrote before the Memory step (only a job with exactly this text is brought up to date). */
export const retroRunPromptV1 = (person: string | null) => `Nightly retro run. Follow /opt/taskdesk/kit/retro/NIGHTLY.md exactly (report + PR mode)${person ? ` for person id "${person}"` : ''}. Get the interruptions since the last run with the taskdesk \`api\` tool: GET /api/retro/episodes?since=<lastRun from ~/.claude/retro/ledger.json, or 24 hours ago> (it returns { metrics, episodes } of your own chats; save them as runs/<day>/metrics.json and episodes.jsonl). Label them with /opt/taskdesk/kit/retro/taxonomy.md (subagents on model sonnet for more than 150 episodes), update ~/.claude/retro/ledger.json, write ~/.claude/retro/reports/<day>.md, check what is already fixed, and open at most 3 new retro: PRs for recurring open patterns (do not merge them). Never loosen hard limits (production, money, messages to other people, prompt text the assistant reads, secrets, AI attribution). End with one ask_user card: metrics line and 7-day trend, top 5 open patterns, PR links, and the exact proposed memory/rule/access changes, options "Apply all (Recommended)", "Review one by one", "Skip tonight's changes". If there were no episodes, write a one-line report and end without a card.`;

/** A retro job with a run prompt Dreamshift wrote gets the current one (a new step reaches existing retros); one a person or an agent changed stays. */
export function promptFix(task: Task | undefined, owner: string | null): boolean {
  const jobs = task?.workflow?.jobs;
  if (!task || !jobs) return false;
  const want = retroRunPrompt(owner, retroKit());
  // The prompt before cards had their own Skip (19.12.2026): it offered "Skip tonight's changes" as an option.
  const v2 = want.replace(`"Review one by one" (the card's own Skip leaves tonight's changes out).`, `"Review one by one", "Skip tonight's changes".`);
  const ours = new Set([retroRunPromptV1(owner), retroRunPromptV1(null), v2]);
  let changed = false;
  const next = jobs.map((j) => {
    if (j.prompt === want || !ours.has(j.prompt)) return j;
    changed = true;
    return { ...j, prompt: want };
  });
  if (changed) updateTask(task.id, { workflow: { ...task.workflow!, jobs: next } });
  return changed;
}

function homeFix(task: Task | undefined, person: { linuxUser: string } | undefined) {
  const home = task ? retroHome(task, person) : null;
  if (!task || !home) return;
  console.error(`retro: task ${task.id} ran in ${task.cwd}, outside its owner's home: moved to ${home}`);
  updateTask(task.id, { cwd: home });
}

/** The nightly retro became nightly care (docs/care.md): a task Dreamshift named "Nightly retro" gets the new name. */
function renameOld(task: Task | undefined) {
  if (task && task.title === OLD_TITLE) updateTask(task.id, { title: NIGHTLY_TITLE });
}

/** The nightly care task of an install from before `quiet` gets the flag (its idle row stays out of the task lists). */
function quietFix(task: Task | undefined) {
  if (task && !task.quiet) updateTask(task.id, { quiet: true });
}

/** The person's own nightly job(s) in their nightly care task: retro jobs that run for them (not a colleague's). */
function ownJobs(t: Task | undefined, owner: string | null) {
  return (t?.workflow?.jobs ?? []).filter((j) => isRetroJob(j.prompt) && careForJob(j.prompt, owner));
}

export type NightlyStatus = { available: boolean; on: boolean; taskId: string | null; cron?: string; nextRunAt?: number; lastRunAt?: number; last?: string; why?: string };

/** The person's nightly care for Settings › Maintenance. */
export function nightlyStatus(person: string | null): NightlyStatus {
  if (process.env.TASKDESK_RETRO === 'off') return { available: false, on: false, taskId: null, why: 'Turned off for this whole install (TASKDESK_RETRO=off).' };
  if (!isServer() && linkedServer()) return { available: false, on: false, taskId: null, why: 'Your server runs it.' };
  const entry = load()[person ?? SINGLE];
  const task = entry?.taskId ? getTask(entry.taskId) : undefined;
  const jobs = ownJobs(task, person);
  if (!task || !jobs.length) return { available: true, on: false, taskId: task?.id ?? null };
  const j = jobs[0];
  return { available: true, on: jobs.some((x) => !x.paused), taskId: task.id, cron: j.cron, nextRunAt: j.nextRunAt, ...(j.lastRunAt ? { lastRunAt: j.lastRunAt } : {}), ...(j.last ? { last: j.last.text } : {}) };
}

/**
 * Settings › Maintenance's switch: off pauses the person's own nightly job(s) (their task and its other jobs stay as they
 * are), on resumes them, or makes the task again when it was ended (retro.json `off`).
 */
export function setNightly(person: string | null, on: boolean): NightlyStatus {
  const state = load();
  const key = person ?? SINGLE;
  const entry = state[key];
  const task = entry?.taskId ? getTask(entry.taskId) : undefined;
  const jobs = ownJobs(task, person);
  if (on && (!task || !jobs.length)) {
    // Ended before (or never made): make it again.
    delete state[key];
    save(state);
    ensureRetro();
    return nightlyStatus(person);
  }
  if (on && entry?.off) {
    delete entry.off;
    save(state);
  }
  if (task?.workflow) {
    const ids = new Set(jobs.map((j) => j.id));
    // A next run that passed while care was off goes to the job's own next time (Scheduled › Edit schedule may have
    // moved it from 03:30), as Resume does (resume-job).
    const next = (j: { cron: string; tz?: string | null }) => nextCron(j.cron, Date.now(), jobZone(task, j)) ?? Date.now() + 864e5;
    updateTask(task.id, { workflow: { jobs: task.workflow.jobs.map((j) => (ids.has(j.id) ? (on ? { ...j, paused: null, failures: 0, nextRunAt: j.nextRunAt > Date.now() ? j.nextRunAt : next(j) } : { ...j, paused: Date.now() }) : j)) } });
  }
  return nightlyStatus(person);
}

/** The interruptions of one person's own tasks since a time (the retro's first step). */
export function retroEpisodes(person: string | null, since: number, until = Date.now()) {
  const tasks = listTasks().filter((t) => !t.incognito && (person === null || t.owner === person));
  return extract({ tasks, eventsOf: (id) => getEvents(id), person, since, until });
}

/** Nightly care runs at least this often, also with nothing new (the weekly memory clean-up, Sundays' checks). */
export const NIGHTLY_MAX_GAP = 7 * 86400_000;

export type NightSignals = { episodes: number; messages: number; openFailures: number; updateProblem: boolean; lastRunAt?: number };

/**
 * Whether tonight's care run has work (pure): a quiet night (no interruptions, no messages of the person, no open
 * failure, the update fine) costs no model call. It still runs once a week. Returns the reason, or null to skip.
 * Nightly care's own chat (its morning card, the answer to it) does not count toward a quiet night.
 */
export function nightWork(s: NightSignals, now = Date.now()): string | null {
  if (s.episodes > 0) return `${s.episodes} interruption(s)`;
  if (s.messages > 0) return `${s.messages} message(s) to capture`;
  if (s.openFailures > 0) return `${s.openFailures} open failure(s)`;
  if (s.updateProblem) return 'the update needs a look';
  if (!s.lastRunAt || now - s.lastRunAt >= NIGHTLY_MAX_GAP) return 'the weekly run';
  return null;
}

/** The signals for one person's nightly care since its last run (all local reads, no model call). */
export function nightSignals(owner: string | null, lastRunAt: number | undefined, now = Date.now(), nightlyTask?: string): NightSignals {
  const since = lastRunAt ?? now - 864e5;
  const tasks = listTasks().filter((t) => !t.incognito && (owner === null || t.owner === owner) && t.id !== nightlyTask);
  const episodes = extract({ tasks, eventsOf: (id) => getEvents(id), person: owner, since, until: now }).episodes.length;
  const messages = dayMessages(tasks, (id) => getEvents(id), owner, since, { max: 1 }).messages;
  const openFailures = loadCare(owner).failures.filter((f) => !f.fixedAt && !f.cause).length;
  let updateProblem = false;
  try {
    if (isServer()) {
      const u = serverUpdate();
      updateProblem = u.state === 'failed' || !!versionInfo(u.channel).behind?.stale;
    } else updateProblem = !!versionInfo(thisComputerChannel()).behind?.stale;
  } catch {
    // no version info: nothing to say
  }
  return { episodes, messages, openFailures, updateProblem, ...(lastRunAt ? { lastRunAt } : {}) };
}
