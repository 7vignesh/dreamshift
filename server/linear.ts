// Linear issues a task works on: keys found in the session, with their live status from Linear.
// The key is the person's own (LINEAR_API_KEY in their Keys, Settings › Passwords and keys), else the server's:
// LINEAR_API_KEY in its environment or env file, or on a Mac the old Keychain item (`linearKeyFor`, `linearKey`).
// On a shared server the server's key reads only for an admin; the others need their own key.
import { execFileSync } from 'node:child_process';
import type { ChatEvent } from './store.ts';
import { isServer } from './mode.ts';
import { serverSecret } from './secrets.ts';

export type LinearIssue = {
  identifier: string;
  title: string;
  url: string;
  state: { name: string; type: string; color: string };
  assignee: string | null;
};

const KEY_RE = /\b([A-Z][A-Z0-9]{1,6}-\d{1,6})\b/g;
const URL_RE = /https:\/\/linear\.app\/[^/\s]+\/issue\/([A-Za-z][A-Za-z0-9]{1,6}-\d{1,6})/g;
const MAX_KEYS = 25;
const TTL = 60_000;

let apiKey: string | null | undefined;
export function linearKey(): string | null {
  if (apiKey !== undefined) return apiKey;
  apiKey = process.env.LINEAR_API_KEY || null;
  // Server mode: no Keychain; the key comes from the service's env file like the provider keys.
  if (!apiKey && isServer()) apiKey = process.env.TASKDESK_SECRET_LINEAR_ADMIN_API_KEY || process.env.TASKDESK_SECRET_LINEAR_API_KEY || null;
  if (!apiKey && process.platform === 'darwin') {
    for (const account of ['LINEAR_ADMIN_API_KEY', 'LINEAR_API_KEY']) {
      try {
        const v = execFileSync('security', ['find-generic-password', '-s', 'taskdesk', '-a', account, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        // taskdesk stores values as hex when they are not plain ASCII.
        apiKey = /^[0-9a-f]+$/i.test(v) && v.length % 2 === 0 && !v.startsWith('lin_') ? Buffer.from(v, 'hex').toString('utf8') : v;
        if (apiKey) break;
      } catch {
        // Not in the Keychain: try the next name.
      }
    }
  }
  return apiKey ?? null;
}

/** The Linear key this person reads with: their own (LINEAR_API_KEY in their Keys), else the server's. */
export function linearKeyFor(person: string | null): { key: string; own: boolean } | null {
  const own = serverSecret(person, 'LINEAR_API_KEY') ?? serverSecret(person, 'LINEAR_ADMIN_API_KEY');
  if (own) return { key: own, own: true };
  const k = linearKey();
  return k ? { key: k, own: false } : null;
}

/** Issue keys the session mentions, newest first. Tool results are skipped: a list_issues result names dozens. */
export function issueKeys(events: ChatEvent[]): string[] {
  const seen = new Map<string, number>();
  const note = (k: string, at: number) => seen.set(k.toUpperCase(), Math.max(at, seen.get(k.toUpperCase()) ?? 0));
  for (const ev of events) {
    const texts: string[] = [];
    if (ev.kind === 'user' || ev.kind === 'assistant') texts.push(ev.text);
    else if (ev.kind === 'ask') texts.push(ev.question, ev.context ?? '', ...ev.links.map((l) => `${l.label} ${l.url}`));
    else if (ev.kind === 'done') texts.push(ev.summary, ...ev.links.map((l) => `${l.label} ${l.url}`));
    else if (ev.kind === 'tool' && /linear/i.test(ev.name)) texts.push(ev.input);
    for (const t of texts) {
      for (const m of t.matchAll(URL_RE)) note(m[1], ev.at);
      for (const m of t.matchAll(KEY_RE)) note(m[1], ev.at);
    }
  }
  return [...seen.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k).slice(0, MAX_KEYS);
}

const cache = new Map<string, { at: number; issue: LinearIssue | null }>();

/** Looks the keys up in Linear (one request, cached for a minute per key). Keys that are not issues drop out.
 *  `serverKeyOk`: whether the server's key may stand in for the person's own. It reads the whole workspace, so on a
 *  shared server only an admin reads with it (as the import, routes/issues.ts); everyone else needs their own key. */
export async function linearIssues(keys: string[], person: string | null, serverKeyOk = true): Promise<{ issues: LinearIssue[]; error?: string }> {
  if (!keys.length) return { issues: [] };
  const found = linearKeyFor(person);
  const k = found && (found.own || serverKeyOk) ? found.key : null;
  if (!k) return { issues: [], error: 'no-key' };
  const now = Date.now();
  const stale = keys.filter((id) => (cache.get(`${k}\n${id}`)?.at ?? 0) < now - TTL);
  if (stale.length) {
    // One filter query: unlike aliased issue(id:) lookups, a key that is not an issue just does not match.
    const or = stale.map((id) => {
      const [team, num] = id.split('-');
      // Explicit and: Linear ORs the fields of an or-branch object together.
      return `{ and: [{ team: { key: { eq: ${JSON.stringify(team)} } } }, { number: { eq: ${Number(num)} } }] }`;
    });
    const q = `query { issues(first: ${stale.length}, includeArchived: true, filter: { or: [${or.join(', ')}] }) { nodes { identifier title url state { name type color } assignee { name } } } }`;
    try {
      const res = await fetch('https://api.linear.app/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: k },
        body: JSON.stringify({ query: q }),
        signal: AbortSignal.timeout(8000),
      });
      type Node = Omit<LinearIssue, 'assignee'> & { assignee: { name: string } | null };
      const body = (await res.json()) as { data?: { issues: { nodes: Node[] } }; errors?: { message: string }[] };
      if (!body.data) return { issues: [], error: body.errors?.[0]?.message ?? `HTTP ${res.status}` };
      const found = new Map(body.data.issues.nodes.map((n) => [n.identifier, n]));
      for (const id of stale) {
        const r = found.get(id);
        cache.set(`${k}\n${id}`, { at: now, issue: r ? { ...r, assignee: r.assignee?.name ?? null } : null });
      }
    } catch (err) {
      return { issues: [], error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { issues: keys.map((id) => cache.get(`${k}\n${id}`)?.issue).filter((x): x is LinearIssue => !!x) };
}
