// Browser notifications (the web UI in a browser, for example a server over the Dreamshift network): one system notification
// when a task newly lands in Needs you while the tab is in the background. Needs HTTPS or localhost.
import type { Task } from './api.ts';
import { t as tr } from './i18n.ts';

/** 'on': allowed; 'ask': the browser can ask; 'off': not possible here (no API, insecure page or blocked). */
export function canNotify(): 'on' | 'ask' | 'off' {
  if (typeof Notification === 'undefined' || !window.isSecureContext) return 'off';
  return Notification.permission === 'granted' ? 'on' : Notification.permission === 'default' ? 'ask' : 'off';
}

/** Reads the browser's notification permission again for Settings: the row's state and App's "notifications on"
 *  together, so allowing or blocking the site keeps Web Push and the notification kinds in step. */
export function readNotifyPermission(onChange: (on: boolean) => void): ReturnType<typeof canNotify> {
  const now = canNotify();
  onChange(now === 'on');
  return now;
}

let seen: Set<string> | null = null;

const WHY: Record<string, string> = {
  ask: 'has a question',
  done: 'is done',
  limit: 'hit a usage limit',
  error: 'stopped with an error',
  reply: 'waits for your reply',
};

/** Tasks that are new in Needs you since the last call. The first call only remembers the list. */
export function newInNeedsInput(input: Task[]): Task[] {
  const ids = new Set(input.map((t) => t.id));
  const fresh = seen ? input.filter((t) => !seen!.has(t.id) && t.pending !== 'stopped') : [];
  seen = ids;
  return fresh;
}

/** A system notification for a task that newly needs the person while the tab is in the background; a click brings
 *  the tab forward and opens that task (`open`). Returns the tasks that are new in Needs you (for the chime). */
export function notifyNew(input: Task[], open?: (id: string) => void): Task[] {
  const fresh = newInNeedsInput(input);
  if (!fresh.length || canNotify() !== 'on' || !document.hidden) return fresh;
  const t = fresh[0];
  const more = fresh.length > 1 ? tr(' (+{n} more)', { n: fresh.length - 1 }) : '';
  const n = new Notification(`${t.title}${more}`, { body: tr('Needs you: {why}', { why: tr(WHY[t.pending ?? ''] ?? 'needs you') }), tag: `taskdesk-${t.id}` });
  n.onclick = () => {
    window.focus();
    open?.(t.id);
    n.close();
  };
  return fresh;
}

/** Multiplayer: a teammate replied on or answered one of my tasks. A system notification while the tab is in the
 *  background (true); otherwise false, and the app shows it as a toast. Its click brings the tab forward and opens
 *  that task (`open`). */
export function notifyTeammate(text: string, taskId: string, open?: (id: string) => void): boolean {
  if (canNotify() !== 'on' || !document.hidden) return false;
  const n = new Notification(text, { tag: `taskdesk-mate-${taskId}` });
  n.onclick = () => {
    window.focus();
    open?.(taskId);
    n.close();
  };
  return true;
}
