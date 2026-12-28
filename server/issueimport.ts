// The imports of the To-dos page (advanced view, ⋯ › Import…, docs/todos.md "Import"): Linear, GitHub Issues and a CSV
// file (Jira, Asana, Trello, ClickUp, Notion, Linear's own export …). Each brings the open issues with their key,
// status, priority, labels (with their colors), due date, description and who does it, into a shared group (a Linear
// team, a GitHub repository, the file's project). Run again, it adds the new ones and moves the ones imported before
// to the status they have there now when that changed there (server/issues.ts `importIssues`, `followsOutside`).
//
// Who reads what: Linear with the person's own key (LINEAR_API_KEY in their Keys, Settings › Passwords and keys), else
// the server's key, which reads the whole workspace (then only an admin imports); GitHub with the person's own `gh`
// login, run as them; a CSV file is what the person uploads. People are matched by email, GitHub login or name.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { linearKeyFor } from './linear.ts';
import { importIssues, importUpdates, importedCount, openImported, personByRef, type ImportedIssue } from './issues.ts';
import { DATA_DIR } from './store.ts';
import { getPerson, isMultiplayer, listPeople, type Person } from './people.ts';
import { githubLogin, githubLoginNow } from './github.ts';
import { runAs } from './runas.ts';
import { capOutput } from './capout.ts';
import { cleanEnv } from './env.ts';
import type { IssueStatus } from '../web/issues.ts';
import { personZone } from './cronzone.ts';
import { wallOf } from '../web/wallclock.ts';
import { clip } from '../web/imagerefs.ts';
import { csvSeparator } from './csvsep.ts';
import { plainInput } from '../web/textin.ts';

export type ImportResult = { added: number; updated: number; skipped: number; groups: string[] };

/** A group key from a name: its first letters, upper case ("taskdesk" → "TAS"); issues.ts makes another when taken. */
export const keyFrom = (name: string): string => {
  const k = name.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^[0-9]+/, '').slice(0, 3);
  return k.length >= 2 ? k : 'IMP';
};

// ---------- Linear ----------

export type LinearNode = {
  id: string;
  identifier: string;
  title: string;
  description?: string | null;
  priority: number;
  dueDate?: string | null;
  url: string;
  createdAt: string;
  state: { name: string; type: string };
  team: { key: string; name: string };
  labels: { nodes: { name: string; color?: string | null; parent?: { name: string } | null }[] };
  assignee?: { email?: string | null; name?: string | null } | null;
  /** In Linear's trash (deleted there): its state still says what it was before. */
  trashed?: boolean | null;
};

/** Linear's state → ours: a started state named like "review" is In review. */
export function statusOf(state: { name: string; type: string }): IssueStatus {
  switch (state.type) {
    case 'completed':
      return 'done';
    case 'canceled':
    case 'duplicate': // a closed type of its own in Linear
      return 'canceled';
    case 'started':
      return /review/i.test(state.name) ? 'review' : 'progress';
    case 'unstarted':
      return 'todo';
    default:
      return 'backlog';
  }
}

/** One Linear issue as ours. `personOf`: a person id for an email (or null). Grouped labels read "Size: M". */
export function fromLinear(n: LinearNode, personOf: (email: string) => string | null): ImportedIssue {
  const labelColors: Record<string, string> = {};
  const labels = n.labels.nodes.map((l) => {
    // clip, not slice: a limit inside an emoji drops one character, never half a surrogate pair.
    const name = clip(l.parent?.name ? `${l.parent.name}: ${l.name}` : l.name, 30);
    if (l.color) labelColors[name] = l.color;
    return name;
  });
  const assignee = n.assignee?.email ? personOf(n.assignee.email) : null;
  const status = n.trashed ? 'canceled' : statusOf(n.state);
  return {
    ext: { linear: n.id, linearTeam: n.team.key, url: n.url },
    key: n.identifier,
    text: n.title,
    ...(n.description ? { notes: n.description } : {}),
    // Not started and nobody on it: the backlog; started by someone not on this server: Todo, nobody yet.
    status: status === 'todo' && !assignee ? 'backlog' : status,
    priority: Math.max(0, Math.min(4, Math.round(n.priority || 0))),
    labels,
    labelColors,
    group: { name: n.team.name, key: n.team.key.toUpperCase() },
    assignee,
    ...(n.dueDate ? { due: n.dueDate } : {}),
    at: Date.parse(n.createdAt) || Date.now(),
  };
}

const FIELDS = 'id identifier title description priority dueDate url createdAt state { name type } team { key name } labels { nodes { name color parent { name } } } assignee { email name } trashed';
const QUERY = `query($after: String, $teams: [String!]) { issues(first: 100, after: $after, filter: { state: { type: { nin: ["completed", "canceled", "duplicate"] } }, team: { key: { in: $teams } } }) { nodes { ${FIELDS} } pageInfo { hasNextPage endCursor } } }`;
const allTeams = (query: string) => query.replace(', $teams: [String!]', '').replace(', team: { key: { in: $teams } }', '');
const QUERY_ALL = allTeams(QUERY);
// With the archived ones: Linear archives a done issue after a while and a deleted one at once (its trash), and lists
// neither without includeArchived, so they would stay open here for good.
const QUERY_IDS = `query($ids: [ID!], $teams: [String!]) { issues(first: 100, includeArchived: true, filter: { id: { in: $ids }, team: { key: { in: $teams } } }) { nodes { ${FIELDS} } } }`;
const QUERY_IDS_ALL = allTeams(QUERY_IDS);

export const NO_LINEAR_KEY = 'No Linear key yet: add your Linear API key as LINEAR_API_KEY (Settings › Passwords and keys › Keys). Linear makes one under Settings › Account › Security & access › Personal API keys.';

async function linear<T>(key: string, query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch('https://api.linear.app/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: key },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await res.json().catch(() => ({}))) as { data?: T; errors?: { message: string }[] };
  if (!body.data) throw new Error(`Linear: ${body.errors?.[0]?.message ?? `HTTP ${res.status}`}`);
  return body.data;
}

/** The Linear teams this key sees, for the team picker. */
export async function linearTeams(key: string): Promise<{ key: string; name: string }[]> {
  const d = await linear<{ teams: { nodes: { key: string; name: string }[] } }>(key, '{ teams(first: 250) { nodes { key name } } }');
  return d.teams.nodes.map((t) => ({ key: t.key, name: t.name })).sort((a, b) => a.name.localeCompare(b.name));
}

/** A person for an email: on a shared server by their git email; alone, everyone is "me". */
function personByEmail(): (email: string) => string | null {
  if (!isMultiplayer()) return () => 'me';
  const people = listPeople();
  return (email) => {
    const e = email.toLowerCase();
    return people.find((p) => p.git.email.toLowerCase() === e)?.id ?? null;
  };
}

export async function importLinear(person: string | null, key: string, teams?: string[]): Promise<ImportResult> {
  const nodes: LinearNode[] = [];
  const selection = teams?.length ? { teams } : undefined;
  let after: string | null = null;
  // To the last page, however many: a run that stopped early would stop at the same issue every time.
  const read = new Set<string | null>();
  for (;;) {
    read.add(after);
    type Page = { issues: { nodes: LinearNode[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } };
    const d: Page = await linear<Page>(key, selection ? QUERY : QUERY_ALL, { after, ...selection });
    nodes.push(...d.issues.nodes);
    if (!d.issues.pageInfo.hasNextPage) break;
    after = d.issues.pageInfo.endCursor;
    // More to come, but from no new place: never ask for the same page forever.
    if (read.has(after)) throw new Error('Linear stopped sending the list of issues partway. Nothing was imported; try again.');
  }
  // Spend the lookup budget on picked teams first. Keep the provider's team filter: an issue may have moved
  // since the last import, and an unchecked team's issues must not be changed.
  const open = new Set(nodes.map((n) => n.id));
  const picked = new Set(selection?.teams.map((team) => team.toUpperCase()));
  const matching: string[] = [], unknown: string[] = [], other: string[] = [];
  for (const ext of openImported(person, 'linear')) {
    const id = ext.linear!;
    if (open.has(id)) continue;
    // Older rows have no saved team. The original Linear URL is independent of the to-do's local key or group.
    const team = selection && (ext.linearTeam ?? /^https:\/\/linear\.app\/[^/]+\/issue\/([a-z0-9][a-z0-9-]*)-\d+(?:[/?#]|$)/i.exec(ext.url ?? '')?.[1]);
    if (!team) unknown.push(id);
    else if (picked.has(team.toUpperCase())) matching.push(id);
    else other.push(id);
  }
  const gone = matching.concat(unknown, other).slice(0, 1000);
  for (let i = 0; i < gone.length; i += 100) {
    const d = await linear<{ issues: { nodes: LinearNode[] } }>(key, selection ? QUERY_IDS : QUERY_IDS_ALL, { ids: gone.slice(i, i + 100), ...selection });
    nodes.push(...d.issues.nodes.filter((n) => !selection || selection.teams.includes(n.team.key)));
  }
  const personOf = personByEmail();
  return importIssues(person, nodes.map((n) => fromLinear(n, personOf)));
}

// ---------- GitHub ----------

/** One GitHub issue as `gh api … --jq` gives it (GH_ISSUE). */
export type GithubIssue = {
  number: number;
  title: string;
  body?: string | null;
  state: 'open' | 'closed';
  reason?: string | null;
  labels: { name: string; color?: string | null }[];
  assignees: string[];
  due?: string | null;
  url: string;
  created: string;
};
const GH_ISSUE = '{number, title, body, state, reason: .state_reason, labels: [.labels[] | {name, color}], assignees: [.assignees[].login], due: .milestone.due_on, url: .html_url, created: .created_at}';

/** A priority from a label ("P1", "priority: high", "urgent"); 0 without one. */
export function priorityFromLabels(labels: string[]): number {
  for (const l of labels) {
    const s = l.toLowerCase().replace(/^(priority|prio)\s*[:/-]?\s*/, '').trim();
    if (/^(p0|urgent|critical|blocker)$/.test(s)) return 1;
    if (/^(p1|high)$/.test(s)) return 2;
    if (/^(p2|medium|normal)$/.test(s)) return 3;
    if (/^(p3|p4|low|minor)$/.test(s)) return 4;
  }
  return 0;
}

/** One GitHub issue of `repo` ("owner/name") as ours. */
export function fromGithub(repo: string, g: GithubIssue, personOf: (login: string) => string | null): ImportedIssue {
  const name = repo.split('/')[1] ?? repo;
  // clip, not slice (the color is keyed by the same cut name): no label name ends in half an emoji.
  const labels = g.labels.map((l) => clip(l.name, 30));
  const labelColors = Object.fromEntries(g.labels.filter((l) => l.color).map((l) => [clip(l.name, 30), l.color!]));
  const assignee = g.assignees.map(personOf).find((p) => p) ?? null;
  const status: IssueStatus = g.state === 'closed' ? (g.reason === 'not_planned' || g.reason === 'duplicate' ? 'canceled' : 'done') : assignee ? 'todo' : 'backlog';
  return {
    ext: { github: `${repo}#${g.number}`, url: g.url },
    key: `${repo}#${g.number}`,
    num: g.number,
    text: g.title,
    ...(g.body ? { notes: g.body } : {}),
    status,
    priority: priorityFromLabels(labels),
    labels,
    labelColors,
    group: { name, key: keyFrom(name), generatedKey: true },
    assignee,
    ...(g.due ? { due: g.due.slice(0, 10) } : {}),
    at: Date.parse(g.created) || Date.now(),
  };
}

const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const GH_CAP = 32 * 1024 * 1024;

/** Runs `gh api <args>` as the person (their own login) or, alone, as this user; its stdout. The output goes through
 *  base64 on a shared server: the wrapper's terminal must not touch the JSON. */
function ghApi(person: Person | undefined, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const fail = (why: string) => reject(new Error(why || 'GitHub did not answer. Is the GitHub CLI signed in (Settings › General › GitHub)?'));
    if (person) {
      let child: ReturnType<typeof runAs>;
      try {
        child = runAs(person, 'pty', ['-c', 'set -o pipefail; env -u GH_TOKEN -u GITHUB_TOKEN gh api --hostname github.com "$@" 2>/dev/null | base64 -w0', 'taskdesk-import', ...args], {
          cwd: path.join(process.env.TASKDESK_PEOPLE_HOME ?? '/home', person.linuxUser),
          unit: `td-import-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        });
      } catch (e) {
        return fail((e as Error).message);
      }
      const out = capOutput(child, [child.stdout], GH_CAP);
      child.stderr?.resume();
      const timer = setTimeout(() => child.kill(), 120_000);
      child.once('error', (e) => (clearTimeout(timer), fail(e.message)));
      child.once('exit', (code) => {
        clearTimeout(timer);
        if (code !== 0 || out.over) return fail(out.over ? 'GitHub sent more than 32 MB.' : '');
        resolve(Buffer.from(out.text.replace(/\s+/g, ''), 'base64').toString('utf8'));
      });
      return;
    }
    execFile('gh', ['api', '--hostname', 'github.com', ...args], { env: cleanEnv(), timeout: 120_000, maxBuffer: GH_CAP }, (err, out) => (err ? fail('') : resolve(String(out))));
  });
}

/** One JSON value per line (`--jq` output). */
const lines = <T>(out: string): T[] =>
  out
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as T);

/** The repositories the person's GitHub login can read, most recently pushed first (the repo picker): every page, as
 *  a login in an organization often sees more than 100. */
export async function githubRepos(person: Person | undefined): Promise<{ name: string; private: boolean; open: number }[]> {
  const out = await ghApi(person, ['--paginate', 'user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member', '--jq', '.[] | select(.has_issues) | {name: .full_name, private, open: .open_issues_count}']);
  return lines<{ name: string; private: boolean; open: number }>(out);
}

/** A person for a GitHub login: alone, the own login is "me"; on a shared server each person's own login. */
async function personByGithub(person: Person | undefined): Promise<(login: string) => string | null> {
  if (!isMultiplayer()) {
    const mine = (await githubLoginNow(undefined))?.toLowerCase();
    return (l) => (mine && l.toLowerCase() === mine ? 'me' : null);
  }
  const people = listPeople();
  if (person) await githubLoginNow(person);
  return (l) => people.find((p) => githubLogin(p)?.toLowerCase() === l.toLowerCase())?.id ?? null;
}

/** Previously imported issues missing from the selected repositories' open lists. */
export function missingGithubIssues(repos: string[], current: string[], previous: string[]): string[] {
  // GitHub ignores case in both owner and repository names. Keep the original spelling for the lookup.
  const selected = new Set(repos.map((repo) => repo.toLowerCase()));
  const open = new Set(current.map((id) => id.toLowerCase()));
  return previous.filter((id) => !open.has(id.toLowerCase()) && selected.has(id.split('#')[0].toLowerCase()));
}

export async function importGithub(personId: string | null, repos: string[]): Promise<ImportResult> {
  const person = personId && isMultiplayer() ? getPerson(personId) : undefined;
  const list = repos.filter((r) => REPO.test(r));
  if (!list.length) throw new Error('Pick at least one repository.');
  const personOf = await personByGithub(person);
  const items: ImportedIssue[] = [];
  for (const repo of list) {
    // The open issues (pull requests are issues too on GitHub's list: left out).
    const out = await ghApi(person, ['--paginate', `repos/${repo}/issues?state=open&per_page=100`, '--jq', `.[] | select(.pull_request | not) | ${GH_ISSUE}`]);
    items.push(...lines<GithubIssue>(out).map((g) => fromGithub(repo, g, personOf)));
  }
  // Imported before, still open here, no longer open there: ask each one's state (closed, or gone: left as it is).
  const previous = openImported(personId, 'github').map((e) => e.github!);
  const gone = missingGithubIssues(list, items.map((x) => x.ext.github!), previous).slice(0, 200);
  for (const id of gone) {
    const [repo, n] = id.split('#');
    try {
      const g = JSON.parse(await ghApi(person, [`repos/${repo}/issues/${n}`, '--jq', GH_ISSUE])) as GithubIssue;
      // Moved to another repository: GitHub answers with the issue there, whose number is another issue's here.
      if (g.number === Number(n)) items.push(fromGithub(repo, g, personOf));
    } catch {
      // deleted there: it stays as it is here
    }
  }
  return importIssues(personId, items);
}

// ---------- CSV ----------

/** RFC 4180 rows; the separator as `csvSeparator` finds it. A header with none of them is a
 * list of one column: each line is one cell, so a title with a comma ("Buy milk, eggs and bread") stays whole. */
export function parseCsv(text: string): string[][] {
  const { sep, body: t } = csvSeparator(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (quoted) {
      if (c === '"' && t[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && cell.trim() === '') {
      cell = '';
      quoted = true;
    } else if (c === sep) row.push(cell), (cell = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && t[i + 1] === '\n') i++;
      row.push(cell), rows.push(row), (row = []), (cell = '');
    } else cell += c;
  }
  if (cell !== '' || row.length) row.push(cell), rows.push(row);
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

export type CsvField = 'title' | 'id' | 'status' | 'priority' | 'assignee' | 'labels' | 'due' | 'notes' | 'created' | 'group' | 'completed' | 'url';

/** The header names each field goes by in the common exports (Jira, Asana, Trello, ClickUp, Notion, Linear, GitHub). */
const HEADERS: Record<CsvField, string[]> = {
  title: ['summary', 'title', 'name', 'task name', 'card name', 'task', 'issue', 'subject'],
  id: ['issue key', 'key', 'id', 'issue id', 'task id', 'card id', 'identifier', 'task custom id', 'number'],
  status: ['status', 'state', 'list name', 'section/column', 'list', 'column', 'stage'],
  priority: ['priority'],
  assignee: ['assignee', 'assignee email', 'assignees', 'owner', 'assigned to', 'members'],
  // Every column of these names, together (Jira repeats Labels; its Issue Type, Bug or Story, is a label too).
  labels: ['labels', 'label', 'tags', 'tag', 'issue type', 'type'],
  due: ['due date', 'due', 'due at', 'deadline', 'due on'],
  notes: ['description', 'notes', 'card description', 'task content', 'content', 'body', 'details'],
  created: ['created', 'created at', 'created date', 'date created', 'created on'],
  group: ['project', 'team', 'board name', 'board', 'project name', 'projects', 'space'],
  completed: ['completed at', 'completed', 'done', 'closed', 'resolved', 'date done', 'archived'],
  url: ['url', 'link', 'card url', 'task url', 'issue url'],
};

/** Which column each field reads (labels may come from several: Jira repeats its Labels column). */
export function csvColumns(header: string[]): Partial<Record<CsvField, number[]>> {
  const norm = header.map((h) => h.trim().toLowerCase().replace(/\s+/g, ' '));
  const out: Partial<Record<CsvField, number[]>> = {};
  const used = new Set<number>();
  for (const f of Object.keys(HEADERS) as CsvField[]) {
    if (f === 'labels') {
      const at = norm.flatMap((h, i) => (HEADERS.labels.includes(h) && !used.has(i) ? [i] : []));
      if (at.length) out.labels = at;
      continue;
    }
    if (f === 'group' || f === 'completed') {
      const at: number[] = [];
      for (const name of HEADERS[f]) {
        const i = norm.findIndex((h, idx) => h === name && !used.has(idx));
        if (i < 0) continue;
        at.push(i);
        used.add(i);
      }
      if (at.length) out[f] = at;
      continue;
    }
    for (const name of HEADERS[f]) {
      const at = norm.findIndex((h, i) => h === name && !used.has(i));
      if (at < 0) continue;
      out[f] = [at];
      used.add(at);
      if (f === 'assignee' && name === 'assignee') {
        const email = norm.indexOf('assignee email');
        if (email >= 0) out[f].push(email);
      }
      break;
    }
  }
  return out;
}

/** A status or priority cell as the tables below write it: lower case, straight apostrophe, `_` and `-` as spaces. */
// Full-width letters and digits from a Chinese or Japanese spreadsheet read as ASCII (web/textin.ts).
const cellKey = (s: string) => plainInput(s).trim().toLowerCase().replace(/[’‘]/g, "'").replace(/[\s_-]+/g, ' ');

/** The standard statuses Jira, Linear, Asana, ClickUp, Trello, Notion and GitHub Projects export → ours. A team's own
 *  status names are not guessed: anything else is To do. */
const STATUSES: Record<string, IssueStatus> = {
  'to do': 'todo', todo: 'todo', open: 'todo', new: 'todo', reopened: 'todo', ready: 'todo', planned: 'todo', 'not started': 'todo', unstarted: 'todo', 'selected for development': 'todo',
  'in progress': 'progress', doing: 'progress', started: 'progress', active: 'progress', 'in development': 'progress', blocked: 'progress',
  'in review': 'review', review: 'review', 'code review': 'review', 'in qa': 'review', qa: 'review', testing: 'review',
  done: 'done', closed: 'done', complete: 'done', completed: 'done', resolved: 'done', finished: 'done', shipped: 'done', released: 'done',
  canceled: 'canceled', cancelled: 'canceled', "won't do": 'canceled', "won't fix": 'canceled', declined: 'canceled', rejected: 'canceled', duplicate: 'canceled', obsolete: 'canceled', 'not planned': 'canceled',
  backlog: 'backlog', icebox: 'backlog', triage: 'backlog', someday: 'backlog', unscheduled: 'backlog',
};

/** A status cell → ours (STATUSES; To do for anything else, also "Not done"). */
export function csvStatus(s: string): IssueStatus {
  const v = cellKey(s);
  return Object.hasOwn(STATUSES, v) ? STATUSES[v] : 'todo';
}

/** A ticked box in a checkbox column: Yes (Notion), TRUE (Excel, Google Sheets), checked (Airtable), 1 (against 0). */
const TICKS = new Set(['yes', 'true', 'checked', '1']);

/** A completion cell (Completed At, Resolved, Done): done when it is a date, reads as done in STATUSES or is a tick.
 *  Anything else stays open: Jira's "Unresolved", a "-", "No", an unticked box. */
function csvDone(s: string): boolean {
  const v = s.trim();
  return !!v && (TICKS.has(cellKey(v)) || csvStatus(v) === 'done' || csvDate(v) !== null || csvDate(v, true) !== null);
}

/** The standard priorities of the same tools → 1 urgent … 4 low (Linear's scale); 0 none for anything else. */
const PRIORITIES: Record<string, number> = {
  '1': 1, urgent: 1, highest: 1, critical: 1, blocker: 1, p0: 1,
  '2': 2, high: 2, major: 2, p1: 2,
  '3': 3, medium: 3, normal: 3, p2: 3,
  '4': 4, low: 4, lowest: 4, minor: 4, trivial: 4, p3: 4, p4: 4,
};

export function csvPriority(s: string): number {
  const v = cellKey(s);
  return Object.hasOwn(PRIORITIES, v) ? PRIORITIES[v] : 0;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad = (n: number) => String(n).padStart(2, '0');
function ymd(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1) return null;
  const year = y < 100 ? 2000 + y : y;
  const lastDay = new Date(Date.UTC(year, m, 0)).getUTCDate();
  return d <= lastDay ? `${year}-${pad(m)}-${pad(d)}` : null;
}

// 12/16/2026 or 16-12-2026: the same separator twice, so 16/12-2026 is no date.
const NUMERIC_DATE = /^(\d{1,2})([/-])(\d{1,2})\2(\d{2,4})/;

/** Whether a column's d/d/yyyy dates put the day first (UK, Europe, India: 16/12/2026, 16-12-2026) rather than the
 *  month (US): one date whose first number cannot be a month, and none whose second one cannot, as a spreadsheet
 *  decides. */
export function dayFirstDates(cells: string[]): boolean {
  let dayFirst = false;
  for (const cell of cells) {
    const match = NUMERIC_DATE.exec(plainInput(cell).trim());
    if (!match) continue;
    const [first, second, year] = [match[1], match[3], match[4]].map(Number);
    // Only a real date can decide the order. A valid US date still wins in a mixed column.
    if (second > 12 && ymd(year, first, second)) return false;
    if (first > 12 && ymd(year, second, first)) dayFirst = true;
  }
  return dayFirst;
}

function dayInZone(ms: number, tz?: string | null): string | null {
  if (!Number.isFinite(ms)) return null;
  const d = new Date(wallOf(ms, tz ?? undefined));
  return ymd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

// The US zone names a text time stamp may end with (RFC 2822), as minutes east of UTC.
const US_ZONES: Record<string, number> = { est: -300, edt: -240, cst: -360, cdt: -300, mst: -420, mdt: -360, pst: -480, pdt: -420 };
// A time, then its zone: Z, UTC or GMT (with an offset or not), an offset (±hh, ±hhmm, ±hh:mm) or a US zone name, in
// brackets too as Notion writes it ("(GMT+5:30)", "(EST)"), and a name in brackets after an offset ("-0500 (EST)").
const ZONED = /^(.*?(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:\s*([ap]m))?)\s*\(?(?:(z)|(?:utc|gmt)(?:([+-])(\d{1,2})(?::?(\d{2}))?)?|([+-])(\d{2})(?::?(\d{2}))?|([ecmp][sd]t))\)?(?:\s*\([a-z]{3,4}\))?$/i;

/** The day a date cell names, as written (no zone): ISO, Jira's 16/Dec/26, US 12/16/2026 or 12-16-2026 (16/12/2026 with
 *  `dayFirst`), German 16.12.2026, or text with a year ("Dec 16, 2026", "Wed, 16 Dec 2026"). */
function writtenDay(v: string, dayFirst: boolean): string | null {
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (m) return ymd(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})\/([A-Za-z]{3})[a-z]*\/(\d{2,4})/.exec(v);
  if (m && MONTHS.includes(m[2].toLowerCase())) return ymd(+m[3], MONTHS.indexOf(m[2].toLowerCase()) + 1, +m[1]);
  m = NUMERIC_DATE.exec(v);
  if (m) return dayFirst ? ymd(+m[4], +m[3], +m[1]) : ymd(+m[4], +m[1], +m[3]);
  m = /^(\d{1,2})\.(\d{1,2})\.(\d{2,4})/.exec(v);
  if (m) return ymd(+m[3], +m[2], +m[1]);
  // Text needs its year: "Dec 16" alone names no date.
  if (!/[a-z]/i.test(v) || !/\b\d{4}\b/.test(v)) return null;
  const t = Date.parse(v);
  if (Number.isNaN(t)) return null;
  const d = new Date(t);
  return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
}

/** A date cell as YYYY-MM-DD. The written day (`writtenDay`), except that a time with a zone ("2026-12-16T23:30:00Z",
 *  "Dec 16, 2026 11:30 PM EST") and a Unix time in ms or s (ClickUp's Due Date and Date Created) give the day that
 *  instant is in `tz` (the person's zone, personZone; the service's own without one). Null for anything else. */
export function csvDate(s: string, dayFirst = false, tz?: string | null): string | null {
  // "２０２６－１２－１６" from a Chinese or Japanese spreadsheet reads like its ASCII form (web/textin.ts).
  const v = plainInput(s).trim();
  if (/^\d{10}(?:\d{3})?$/.test(v)) {
    // ClickUp keeps a day without a time at 4:00 where the person set it: in UTC that is still the day before for
    // anyone more than 4 hours east, so a server reads the day in the person's zone (#4696).
    return dayInZone(v.length === 10 ? +v * 1000 : +v, tz);
  }
  const z = ZONED.exec(v);
  const day = writtenDay(z ? z[1] : v, dayFirst);
  if (!day || !z) return day;
  const [, , hh, mm, ss, ampm, utc, gmtSign, gmtH, gmtM, sign, offH, offM, us] = z;
  let east = 0;
  if (us) east = US_ZONES[us.toLowerCase()];
  else if (!utc && (gmtSign || sign)) {
    const h = Number(gmtH ?? offH);
    const m = Number(gmtM ?? offM ?? 0);
    if (h > 14 || m > 59) return null;
    east = ((gmtSign ?? sign) === '-' ? -1 : 1) * (h * 60 + m);
  }
  const hour = ampm ? (Number(hh) % 12) + (/p/i.test(ampm) ? 12 : 0) : Number(hh);
  if (hour > 23 || Number(mm) > 59) return null;
  const [y, mo, d] = day.split('-').map(Number);
  return dayInZone(Date.UTC(y, mo - 1, d, hour, Number(mm), Number(ss ?? 0)) - east * 60_000, tz);
}

const KEY_LIKE = /^([A-Za-z][A-Za-z0-9]{0,9})-(\d{1,7})$/;

/** A person for an assignee cell (email, name or id); alone, anyone named is "me". */
function personByCell(): (cell: string) => string | null {
  if (!isMultiplayer()) return (c) => (c.trim() ? 'me' : null);
  const people = listPeople();
  return (cell) => {
    for (const part of cell.split(/[,;]/).map((x) => x.trim()).filter(Boolean)) {
      const p = personByRef(people, part);
      if (p) return p.id;
    }
    return null;
  };
}

/** A cell that lists several values, without the square brackets ClickUp puts around the whole list: its Assignees
 *  are "[Ada Lovelace,Bob Marsh]", its Tags "[bug,urgent]", an empty list "[]". Only a pair around the whole cell
 *  goes, so a single label that has brackets inside ("[WIP] docs") stays as it is. */
export const listCell = (cell: string): string => {
  const c = cell.trim();
  return c.startsWith('[') && c.endsWith(']') ? c.slice(1, -1) : c;
};

/** The rows of a CSV file as ours. `name`: the file's name, the group when the file names no project; `tz`: the
 *  person's time zone, for Unix times (csvDate). */
export function fromCsv(rows: string[][], name: string, personOf: (cell: string) => string | null = personByCell(), tz?: string | null): { items: ImportedIssue[]; columns: Partial<Record<CsvField, string>> } {
  const [header = [], ...body] = rows;
  const col = csvColumns(header);
  const columns = Object.fromEntries(Object.entries(col).map(([f, at]) => [f, [...new Set(at!.map((i) => header[i].trim()))].join(', ')])) as Partial<Record<CsvField, string>>;
  if (col.title === undefined) return { items: [], columns };
  const cell = (r: string[], f: CsvField) => (col[f] ? (r[col[f]![0]] ?? '').trim() : '');
  // Each date column reads its d/d/yyyy dates in one order, the one its cells show.
  const dayFirst = (f: CsvField) => dayFirstDates(body.map((r) => cell(r, f)));
  const dueDayFirst = dayFirst('due');
  const createdDayFirst = dayFirst('created');
  const fileGroup = clip(name.replace(/\.(csv|tsv|txt)$/i, '').replace(/[_-]+/g, ' ').trim(), 60) || 'Imported';
  const items: ImportedIssue[] = [];
  const seen = new Map<string, number>();
  for (const r of body) {
    const text = cell(r, 'title');
    if (!text) continue;
    const id = cell(r, 'id');
    const key = KEY_LIKE.test(id) ? id.toUpperCase() : '';
    // First non-empty group column wins (e.g. Linear's Project, falling back to Team). Asana's Projects lists several.
    let group = '';
    for (const i of col.group ?? []) {
      const v = (r[i] ?? '').trim();
      if (!v) continue;
      group = header[i].trim().toLowerCase() === 'projects' ? v.split(/[,;]/)[0].trim() : v;
      if (group) break;
    }
    const groupName = clip(group, 60) || fileGroup;
    const completed = (col.completed ?? []).some((i) => csvDone(r[i] ?? ''));
    let status = csvStatus(cell(r, 'status'));
    if (completed && status !== 'canceled') status = 'done';
    const email = col.assignee?.[1];
    const assignee = personOf(listCell(cell(r, 'assignee'))) ?? (email === undefined ? null : personOf(listCell(r[email] ?? '')));
    if (status === 'todo' && !assignee) status = 'backlog';
    const labels = [...new Set((col.labels ?? []).flatMap((i) => listCell(r[i] ?? '').split(/[,;|]/).map((l) => clip(l.trim(), 30)).filter(Boolean)))];
    const due = csvDate(cell(r, 'due'), dueDayFirst, tz);
    const created = csvDate(cell(r, 'created'), createdDayFirst, tz);
    const notes = cell(r, 'notes');
    const url = cell(r, 'url');
    // The same row again (the same file once more, or a newer export): its id, else its title, group and date.
    // Two id-less rows can share that identity (monthly "Pay rent" rows with different due dates): number the
    // repeats within the file, so both import and the same file again still matches row for row.
    let ext = `${groupName.toLowerCase()}/${id || createHash('sha1').update(`${text}\n${created ?? ''}`).digest('hex').slice(0, 12)}`;
    if (!id) {
      const n = (seen.get(ext) ?? 0) + 1;
      seen.set(ext, n);
      if (n > 1) ext = `${ext}#${n}`;
    }
    items.push({
      ext: { csv: ext, ...(/^https?:\/\//.test(url) ? { url } : {}) },
      key,
      ...(key ? { num: Number(KEY_LIKE.exec(key)![2]) } : {}),
      text,
      ...(notes ? { notes } : {}),
      status,
      priority: csvPriority(cell(r, 'priority')),
      labels,
      group: { name: groupName, key: key ? KEY_LIKE.exec(key)![1].toUpperCase().slice(0, 6) : keyFrom(groupName), generatedKey: !key },
      assignee,
      ...(due ? { due } : {}),
      at: created ? Date.parse(`${created}T12:00:00Z`) : Date.now(),
    });
  }
  return { items, columns };
}

export type CsvPreview = { columns: Partial<Record<CsvField, string>>; rows: number; open: number; /** to-dos here already whose status the file changes */ updates: number; groups: string[]; sample: { key: string; text: string; status: IssueStatus; priority: number; labels: string[]; due?: string; assigned: boolean }[] };

/** What a CSV file would bring, without importing (the dialog shows it first). */
export function previewCsv(text: string, name: string, person: string | null = null): CsvPreview {
  const { items, columns } = fromCsv(parseCsv(text), name, undefined, personZone(person));
  const open = items.filter((x) => x.status !== 'done' && x.status !== 'canceled');
  return {
    columns,
    rows: items.length,
    open: open.length,
    updates: importUpdates(person, items),
    groups: [...new Set(open.map((x) => x.group.name))],
    sample: open.slice(0, 5).map((x) => ({ key: x.key, text: x.text, status: x.status, priority: x.priority, labels: x.labels, ...(x.due ? { due: x.due } : {}), assigned: !!x.assignee })),
  };
}

export function importCsv(person: string | null, text: string, name: string): ImportResult {
  const { items } = fromCsv(parseCsv(text), name, undefined, personZone(person));
  if (!items.length) throw new Error('No to-dos found: the file needs a header row with a title column (Summary, Title, Name, Task name or Card name).');
  return importIssues(person, items);
}

// ---------- The runs (Settings › To-dos › Import) ----------

export type ImportSource = 'linear' | 'github' | 'csv';
/** One import run: when, what it read (teams, repositories, the file's name) and what it did. */
export type ImportRun = { source: ImportSource; at: number; what: string[] } & ImportResult;
const RUNS = () => path.join(DATA_DIR, 'issue-imports.json');
const KEEP = 20;

function readRuns(): Record<string, ImportRun[]> {
  try {
    const v = JSON.parse(fs.readFileSync(RUNS(), 'utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** Keeps the person's last runs (the newest first), so the Import page can say what came in when. */
export function recordRun(person: string | null, source: ImportSource, what: string[], r: ImportResult): ImportResult {
  const all = readRuns();
  const k = person ?? '';
  all[k] = [{ source, at: Date.now(), what: what.slice(0, 20), ...r }, ...(all[k] ?? [])].slice(0, KEEP);
  const tmp = `${RUNS()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
  fs.renameSync(tmp, RUNS());
  return r;
}

export type SourceStatus = { all: number; open: number; runs: ImportRun[] };
/** Per source: the to-dos from it this person sees here and their last runs of it (3, newest first). */
export function importStatus(person: string | null): Record<ImportSource, SourceStatus> {
  const runs = readRuns()[person ?? ''] ?? [];
  const one = (s: ImportSource): SourceStatus => ({ ...importedCount(person, s), runs: runs.filter((r) => r.source === s).slice(0, 3) });
  return { linear: one('linear'), github: one('github'), csv: one('csv') };
}
