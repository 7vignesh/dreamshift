// Published pages (like Conductor's Publish): a page the agent showed with `widget` can be made public by the
// person's own click. Anyone with the link opens it in any browser, without Dreamshift and without signing in.
//
// What is public: only the pages published here, nothing else of Dreamshift. They are served by their own small
// service, server/pagesd.ts (taskdesk-pages.service), on the server's public address; it reads only this folder.
// Dreamshift's own web UI and API stay behind the network as before.
//
// Layout: <data>/published/<key>/meta.json and v1.html, v2.html, … The key is 128 random bits (base64url), one per
// task and page title, so every version of a page shares one link: /p/<key>/ shows the newest, /p/<key>/v2 that
// version. Publishing a page that did not change gives back the newest version instead of adding one. Unpublish
// deletes the folder: the link stops working and every published version is gone.
//
// Where: TASKDESK_PUBLISH_URL is the public base (https://<server>:8443), set by scripts/server/pages.sh. Without it
// Publish is not offered. Tests: server/publish.test.ts, server/pagesd.test.ts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from './writeatomic.ts';

export type PublishedVersion = { n: number; at: number; sha: string; /** the chat event it came from */ event: string };
export type Published = { key: string; task: string; owner?: string; title: string; at: number; versions: PublishedVersion[] };

export const KEY_RE = /^[A-Za-z0-9_-]{22}$/;

/** The public base address, without a trailing slash, or null when publishing is not set up here. */
export function publishBase(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = (env.TASKDESK_PUBLISH_URL ?? '').trim().replace(/\/+$/, '');
  return /^https:\/\/[^/\s]+$/.test(v) ? v : null;
}

export const pageUrl = (base: string, key: string, n?: number) => `${base}/p/${key}/${n ? `v${n}` : ''}`;

const sha = (html: string) => crypto.createHash('sha256').update(html).digest('hex');

function readMeta(dir: string, key: string): Published | null {
  if (!KEY_RE.test(key)) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, key, 'meta.json'), 'utf8')) as Published;
  } catch {
    return null;
  }
}


/** Every published page of one task (or of all tasks), newest first. */
export function listPublished(dir: string, task?: string): Published[] {
  let keys: string[] = [];
  try {
    keys = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return keys
    .map((k) => readMeta(dir, k))
    .filter((p): p is Published => !!p && (!task || p.task === task))
    .sort((a, b) => b.at - a.at);
}

export const getPublished = (dir: string, key: string) => readMeta(dir, key);

/** Publish one version of a page: a new key the first time for this task and title, else the next version, or the
 *  newest one again when the page is the same. */
export function publishPage(dir: string, p: { task: string; owner?: string; title: string; html: string; event: string }, now = Date.now()): { page: Published; version: PublishedVersion; added: boolean } {
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  const digest = sha(p.html);
  let page = listPublished(dir, p.task).find((x) => x.title === p.title) ?? null;
  if (!page) {
    const key = crypto.randomBytes(16).toString('base64url');
    fs.mkdirSync(path.join(dir, key), { mode: 0o750 });
    page = { key, task: p.task, ...(p.owner ? { owner: p.owner } : {}), title: p.title, at: now, versions: [] };
  }
  const last = page.versions[page.versions.length - 1];
  if (last && last.sha === digest) return { page, version: last, added: false };
  const version: PublishedVersion = { n: (last?.n ?? 0) + 1, at: now, sha: digest, event: p.event };
  writeAtomic(path.join(dir, page.key, `v${version.n}.html`), p.html, { mode: 0o640 });
  page = { ...page, at: now, versions: [...page.versions, version] };
  writeAtomic(path.join(dir, page.key, 'meta.json'), JSON.stringify(page), { mode: 0o640 });
  return { page, version, added: true };
}

/** Unpublish: the link stops working and every published version is deleted. */
export function unpublish(dir: string, key: string): boolean {
  if (!readMeta(dir, key)) return false;
  fs.rmSync(path.join(dir, key), { recursive: true, force: true });
  return true;
}

/** A task was deleted: its published pages go with it. */
export function unpublishTask(dir: string, task: string): number {
  const list = listPublished(dir, task);
  for (const p of list) unpublish(dir, p.key);
  return list.length;
}
