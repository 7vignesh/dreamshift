// The server browser's address bar suggestions: Chrome's own history of the profile (its `History` database: every
// page with its title, visits, typed count and last visit), read from a copy (Chrome keeps the file open) at most
// every 30 s, ranked by web/omnibox.ts. Pages the person removed (Shift+Delete on a suggestion) are kept out in a
// file of our own: Chrome's database cannot be changed while Chrome runs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { matches, type HistEntry } from '../web/omnibox.ts';

/** Chrome's times are microseconds since 1601-01-01 (too big for a JS number: the query divides them to ms). */
const CHROME_EPOCH_MS = 11_644_473_600_000;
export const chromeTime = (ms1601: number) => Math.round(ms1601 - CHROME_EPOCH_MS);
const FRESH_MS = 30_000;
const ROWS = 5000;

type Cache = { at: number; list: HistEntry[]; loading: Promise<HistEntry[]> | null };
const caches = new Map<string, Cache>();

/** The profile's history, newest first (at most ROWS pages); [] when it has none yet or cannot be read. */
export async function chromeHistory(profileDir: string, now = Date.now()): Promise<HistEntry[]> {
  let c = caches.get(profileDir);
  if (!c) caches.set(profileDir, (c = { at: 0, list: [], loading: null }));
  if (now - c.at < FRESH_MS) return c.list;
  const cache = c;
  cache.loading ??= readHistory(profileDir)
    .then((list) => {
      cache.list = list;
      cache.at = Date.now();
      return list;
    })
    .catch(() => cache.list)
    .finally(() => {
      cache.loading = null;
    });
  return cache.loading;
}

/** Reads a copy of the database (and its journal) in a private temp folder, then removes it. */
export async function readHistory(profileDir: string): Promise<HistEntry[]> {
  const db = path.join(profileDir, 'Default', 'History');
  if (!fs.existsSync(db)) return [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-hist-'));
  try {
    const copy = path.join(tmp, 'History');
    fs.copyFileSync(db, copy);
    for (const ext of ['-journal', '-wal']) if (fs.existsSync(db + ext)) fs.copyFileSync(db + ext, copy + ext);
    const { DatabaseSync } = await import('node:sqlite');
    const d = new DatabaseSync(copy, { readOnly: true });
    try {
      const rows = d
        .prepare('SELECT url, title, visit_count AS v, typed_count AS t, last_visit_time / 1000 AS l FROM urls WHERE hidden = 0 ORDER BY last_visit_time DESC LIMIT ?')
        .all(ROWS) as { url: string; title: string | null; v: number; t: number; l: number }[];
      return rows.filter((r) => /^https?:\/\//i.test(r.url)).map((r) => ({ url: r.url, title: r.title ?? '', visits: Number(r.v) || 0, typed: Number(r.t) || 0, last: chromeTime(Number(r.l) || 0) }));
    } finally {
      d.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** The pages removed from the suggestions, per profile (a file next to the profile's other files). */
function hiddenFile(dataDir: string, profile: string) {
  return path.join(dataDir, 'browser', `history-hidden-${profile}.json`);
}
export function hiddenOf(dataDir: string, profile: string): Set<string> {
  try {
    const a = JSON.parse(fs.readFileSync(hiddenFile(dataDir, profile), 'utf8'));
    return new Set(Array.isArray(a) ? a.filter((u): u is string => typeof u === 'string') : []);
  } catch {
    return new Set();
  }
}
export function hide(dataDir: string, profile: string, url: string) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || url.length > 2048) return;
  const all = [...hiddenOf(dataDir, profile), url.split('#')[0]].slice(-5000);
  fs.mkdirSync(path.dirname(hiddenFile(dataDir, profile)), { recursive: true });
  fs.writeFileSync(hiddenFile(dataDir, profile), JSON.stringify([...new Set(all)]), { mode: 0o600 });
}

/** The best pages for what was typed (removed ones left out). */
export async function suggestFor(dataDir: string, profile: string, profileDir: string, q: string, limit = 8): Promise<HistEntry[]> {
  const text = String(q ?? '').slice(0, 300);
  if (!text.trim()) return [];
  const hidden = hiddenOf(dataDir, profile);
  const list = (await chromeHistory(profileDir)).filter((e) => !hidden.has(e.url.split('#')[0]));
  return matches(list, text, Date.now(), limit, hidden);
}
