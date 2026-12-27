// Snippets of the Inbox (docs/inbox.md "Snippets", web/snippets.ts the rules): saved texts per person, one file each:
// <data>/snippets.json (single-user) or <data>/people/<id>/snippets.json. The person and their own agents read and
// change them (routes/snippets.ts); nothing here sends anything.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from './store.ts';
import { setAside } from './setaside.ts';
import { cleanSnippet, MAX_SNIPPETS, type Snippet } from '../web/snippets.ts';

export type { Snippet } from '../web/snippets.ts';

const fileOf = (person: string | null) => (person ? path.join(DATA_DIR, 'people', person, 'snippets.json') : path.join(DATA_DIR, 'snippets.json'));

export function listSnippets(person: string | null): Snippet[] {
  try {
    const raw = JSON.parse(fs.readFileSync(fileOf(person), 'utf8')) as { snippets?: unknown };
    return Array.isArray(raw.snippets) ? (raw.snippets as Snippet[]).filter((s) => s && typeof s.id === 'string' && typeof s.name === 'string') : [];
  } catch (e) {
    setAside(fileOf(person), e);
    return [];
  }
}

function write(person: string | null, list: Snippet[]) {
  const file = fileOf(person);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ snippets: list }, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Makes or changes one snippet (an `id` that is not there yet makes it with that id: Undo of a delete). */
export function saveSnippet(person: string | null, body: unknown): { snippet: Snippet; before: Snippet | null } | { error: string; status: number } {
  const want = (body as { id?: unknown } | null)?.id;
  if (want != null && (typeof want !== 'string' || !ID.test(want))) return { error: 'Not a snippet id', status: 400 };
  const list = listSnippets(person);
  const i = typeof want === 'string' ? list.findIndex((s) => s.id === want) : -1;
  if (i < 0 && list.length >= MAX_SNIPPETS) return { error: `At most ${MAX_SNIPPETS} snippets.`, status: 400 };
  const r = cleanSnippet(body, typeof want === 'string' ? want : randomUUID().slice(0, 12));
  if ('error' in r) return { error: r.error, status: 400 };
  const name = r.snippet.name.toLowerCase();
  if (list.some((s, j) => j !== i && s.name.toLowerCase() === name)) return { error: `A snippet named "${r.snippet.name}" is there already.`, status: 409 };
  const before = i >= 0 ? list[i] : null;
  if (i >= 0) list[i] = r.snippet;
  else list.push(r.snippet);
  write(person, list);
  return { snippet: r.snippet, before };
}

export function deleteSnippet(person: string | null, id: string): Snippet | null {
  const list = listSnippets(person);
  const s = list.find((x) => x.id === id);
  if (!s) return null;
  write(person, list.filter((x) => x.id !== id));
  return s;
}
