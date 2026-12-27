import { applyDueFields } from './duefields.ts';
// The person's to-do list (docs/todos.md): the issues they do themselves (server/issues.ts), with a due date,
// reminders and a group. The open to-dos of their done cards are issues too (`syncCardTodos` in issues.ts). The
// reminders: a timer every 30 s sends a push to the person's phones for every reminder that is due (push.ts
// `notifyTodo`), and the open apps get a `todo-due` message. The rules of when and what are pure in web/todos.ts
// (tested in todos.test.ts).
import { getEvents, listTasks, patchEvent, type ChatEvent, type Task } from './store.ts';
import { isMultiplayer, listPeople } from './people.ts';
import { dueZone, personZone } from './cronzone.ts';
import { dueFires, pastFires, remindLabel, type Fire } from '../web/todos.ts';
import { addGroup as addIssueGroup, addIssue, allGroups, allIssues, findIssue, issueZone, listIssues, meOf, myTodos, remindsWhom, removeGroup as removeIssueGroup, removeIssue, resetIssuesCache, saveFired, text, updateGroup as updateIssueGroup, updateIssue, type Group, type Issue } from './issues.ts';

// The to-dos are issues now (server/issues.ts): "my to-dos" are the issues a person does themselves. These calls keep
// the to-do API (/api/todos, the phone apps, the agents' `api` calls) as it was.
export type { Group } from './issues.ts';
export type OwnTodo = Issue;

/** For tests: forget what was read. */
export function resetTodosCache() {
  resetIssuesCache();
}

/** `cards`: also the done cards' to-dos (they are issues now). Left out by default, since older phone apps read them
 *  from their task's `openTodos` and would show them twice. */
export function listTodos(person: string | null, o: { cards?: boolean } = {}): { todos: Issue[]; groups: Group[] } {
  return { todos: myTodos(person, o), groups: listIssues(person).groups };
}

/** A new to-do: an issue the person does themselves (Todo), unless the call says otherwise. */
export function addTodo(person: string | null, body: Record<string, unknown>): Issue {
  return addIssue({ person }, { assignee: 'me', ...body });
}

export function updateTodo(person: string | null, id: string, body: Record<string, unknown>): Issue {
  return updateIssue({ person }, id, body);
}

/** One to-do (any issue the person sees), or undefined. */
export function getTodo(person: string | null, id: string): Issue | undefined {
  return findIssue(person, id);
}

export function removeTodo(person: string | null, id: string) {
  removeIssue(person, id);
}

export function addGroup(person: string | null, name: unknown): Group {
  // A to-do group (the phone apps, agents' addTodo) stays the person's own, as before.
  return addIssueGroup(person, { name, shared: false });
}

export function updateGroup(person: string | null, id: string, body: Record<string, unknown>): Group {
  return updateIssueGroup(person, id, body);
}

/** Removes a group; its issues stay, without a group (also the card to-dos that had it). */
export function removeGroup(person: string | null, id: string) {
  removeIssueGroup(person, id);
  for (const task of tasksOf(person)) {
    const card = doneCard(task.id);
    if (card?.todos?.some((t) => t.group === id)) patchEvent(task.id, card.id, { todos: card.todos.map((t) => (t.group === id ? { ...t, group: undefined } : t)) });
  }
}

/** A group's id from its id or name (the card to-dos' group field). `names`: an unknown one's error lists the person's
 *  groups (their own agent); off when someone else may be asking (a teammate's edit), whose groups those are not. */
function cardGroup(person: string | null, v: unknown, names: boolean): { id: string | null } | { error: string } {
  if (v === null || v === '') return { id: null };
  const groups = listIssues(person).groups;
  const g = groups.find((x) => x.id === v) ?? groups.find((x) => x.name.toLowerCase() === String(v).trim().toLowerCase());
  if (g) return { id: g.id };
  return { error: names ? `No group "${String(v)}". Groups: ${groups.map((x) => x.name).join(', ') || 'none yet'}.` : `No group "${String(v)}".` };
}

/** The fields a card to-do can get (text, group, due, remind). */
function fieldsOf(person: string | null, body: Record<string, unknown>, names: boolean): { error?: string; set: { text?: string; group?: string | null; due?: string | null; remind?: number[] } } {
  const set: { text?: string; group?: string | null; due?: string | null; remind?: number[] } = {};
  if ('text' in body) {
    const t = text(body.text, 500);
    if (!t) return { error: 'A to-do needs a text.', set };
    set.text = t;
  }
  if ('group' in body) {
    const g = cardGroup(person, body.group, names);
    if ('error' in g) return { error: g.error, set };
    set.group = g.id;
  }
  const error = applyDueFields(body, set);
  if (error) return { error, set };
  return { set };
}

/** A new due date or new reminders: the ones already past never fire late. The due date is in `person`'s zone. */
function rearm<T extends { due?: string | null; remind?: number[]; fired?: string[] }>(t: T, person: string | null, now = Date.now()) {
  t.fired = t.due ? pastFires(t.due, t.remind ?? [], now, dueZone(personZone(person))) : [];
}

// ---------- card to-dos ----------

type Done = Extract<ChatEvent, { kind: 'done' }>;
const doneCard = (taskId: string): Done | undefined => getEvents(taskId).findLast((e): e is Done => e.kind === 'done' && !(e as { hidden?: boolean }).hidden);
const tasksOf = (person: string | null): Task[] => listTasks().filter((t) => person === null || t.owner === person);

/** The fields of a done card's to-do that the editors change (due, remind, group, text); used by the `todo` action. */
export function cardTodoFields(person: string | null, current: { due?: string | null; remind?: number[]; fired?: string[] }, body: Record<string, unknown>, o: { names?: boolean } = {}): Record<string, unknown> {
  const { error, set } = fieldsOf(person, body, o.names ?? true);
  if (error) throw new Error(error);
  const out: Record<string, unknown> = {};
  for (const k of ['text', 'group', 'due', 'remind'] as const) if (k in set) out[k] = set[k] ?? undefined;
  const next = { due: 'due' in out ? (out.due as string | undefined) : current.due, remind: 'remind' in out ? (out.remind as number[]) : current.remind };
  if (next.due !== current.due || JSON.stringify(next.remind ?? []) !== JSON.stringify(current.remind ?? [])) {
    const t = { ...next, fired: [] as string[] };
    rearm(t, person);
    out.fired = t.fired;
  }
  return out;
}

// ---------- reminders ----------

export type DueNote = { person: string | null; key: string; title: string; body: string; ref: { todo?: string; taskId?: string; i?: number }; fire: Fire };

/** The title of a reminder: "Due now" or "Due in 1 day"; the body: the to-do, with its group. */
export function noteText(text: string, fire: Fire, group?: string): { title: string; body: string } {
  const title = fire.before === 0 ? 'To-do due now' : `To-do due in ${remindLabel(fire.before)}`;
  return { title, body: group ? `${text} · ${group}` : text };
}

/** One pass: sends what is due, marks it. `send` is the push (and anything else) for one reminder. */
export function checkTodoReminders(send: (n: DueNote) => void, now = Date.now()) {
  const people: (string | null)[] = isMultiplayer() ? listPeople().map((p) => p.id) : [null];
  const groups = allGroups();
  const groupName = (id?: string | null) => (id ? groups.find((g) => g.id === id)?.name : undefined);
  // An issue reminds the person who does it; one an agent does (or nobody yet) reminds the person who made it.
  const toWhom = (i: Issue): string | null => {
    const who = remindsWhom(i);
    return who === 'me' || !isMultiplayer() ? null : who;
  };
  let changed = false;
  for (const t of allIssues()) {
    if (t.done || t.status === 'canceled' || !t.due) continue;
    // The due date is that person's wall-clock time, so it fires at their 15:00, not the server's.
    const { send: fire, skip } = dueFires(t.due, t.remind ?? [], t.fired ?? [], now, issueZone(t));
    if (!fire.length && !skip.length) continue;
    t.fired = [...(t.fired ?? []), ...fire.map((x) => x.key), ...skip.map((x) => x.key)];
    changed = true;
    const person = toWhom(t);
    if (isMultiplayer() && (!person || !people.includes(person))) continue;
    for (const x of fire) send({ person, key: `${t.id}:${x.key}`, ...noteText(t.text, x, groupName(t.group)), ref: { todo: t.id, ...(t.taskId ? { taskId: t.taskId } : {}) }, fire: x });
  }
  // The done cards' to-dos are issues too (issues.ts `syncCardTodos`): the loop above reminds of them.
  if (changed) saveFired();
}

let timer: NodeJS.Timeout | null = null;
export function startTodoReminders(send: (n: DueNote) => void) {
  if (timer || process.env.TASKDESK_TODO_REMINDERS === '0') return;
  const tick = () => {
    try {
      checkTodoReminders(send);
    } catch (e) {
      console.error(`[todos] ${(e as Error).message}`);
    }
  };
  setTimeout(tick, 5000).unref();
  timer = setInterval(tick, 30_000);
  timer.unref();
}
