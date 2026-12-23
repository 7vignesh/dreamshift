// All Bots' Archived section (#1351): GET /api/bots leaves out an archived Bot without wake-ups (it is fired, and the
// sidebar and the phone apps list only Bots at work), so All Bots lists those from the task list instead, to open
// one again or bring it back (Unarchive in its chat).
import type { Bot, Task } from './api.ts';

/** The archived Bots that GET /api/bots left out (`live`), newest archived first. `mine` keeps the person's own in a team. */
export function archivedBots(tasks: readonly Task[], live: readonly { id: string }[], mine: (t: Task) => boolean = () => true): Task[] {
  const shown = new Set(live.map((b) => b.id));
  return tasks
    .filter((t) => !!t.bot && t.status === 'archived' && !t.channel && !shown.has(t.id) && mine(t))
    .sort((a, b) => (b.archivedAt ?? b.updatedAt) - (a.archivedAt ?? a.updatedAt));
}

/** Whether GET /api/bots (`live`) is behind the task list: it lacks a Bot at work (just unarchived or hired) or still
 *  has one archived without wake-ups. All Bots joins the two lists, so in between such a Bot is in neither (or in the
 *  wrong one): App reads the list again at once then, not after its usual pause (#1365). `mine` as in archivedBots. */
export function botsBehind(tasks: readonly Task[], live: readonly { id: string }[], mine: (t: Task) => boolean = () => true): boolean {
  const listed = new Set(live.map((b) => b.id));
  return tasks.some((t) => !!t.bot && !t.channel && mine(t) && (t.status !== 'archived' || !!t.workflow?.jobs?.length) !== listed.has(t.id));
}

/** Whether a tracked Bot goal has a live, unpaused check job (a missing job is inactive, never active). */
export function isGoalTrackingActive(task: Pick<Task, 'workflow'>, goal: Pick<NonNullable<Bot['goal']>, 'id' | 'tracking'>): boolean {
  if (!goal.tracking) return false;
  const job = task.workflow?.jobs.find((j) => j.id === goal.id);
  return !!job && !job.paused;
}

/** Keeps the handover owner pick valid after a team change: if the picked person left the team, resets to the Bot's owner. */
export function ownerAfterTeam(owner: string, taskOwner: string | undefined, team: readonly string[]): string {
  return taskOwner && owner !== taskOwner && !team.includes(owner) ? taskOwner : owner;
}
