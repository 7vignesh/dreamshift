#!/usr/bin/env node
// Nightly retro, step 1: turn Dreamshift task events into "interruption episodes" for one person.
// An episode is a moment the person had to act: a question card and the answer, a correction after a done card,
// a message while the agent worked, an error. `extract()` is pure (the Dreamshift server calls it for
// GET /api/retro/episodes); the CLI reads a data folder (backfill, a Mac):
// node kit/retro/extract.mjs --data /srv/taskdesk/data --person alice --since 2026-11-20 [--until ...] [--events extraDir]... [--metrics m.json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dreamshiftPaths from '../lib/dreamshift-paths.cjs';
import { clip, clipDots, clipEnd } from '../lib/clip.mjs';

const MAX = 600;
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const short = (s, n = MAX) => clipDots(oneLine(s), n + 1);

// A request can come before or after a long paste. Keep the opening and give most of the space to the end.
function shortReply(text) {
  const s = oneLine(text);
  if (s.length <= MAX) return s;
  const head = 100;
  const gap = ' … ';
  const start = clip(s, head).trimEnd();
  const end = clipEnd(s, MAX - head - gap.length).trimStart();
  return start + gap + end;
}

// A person's own message. Notes from other tasks' agents come as by 'system' (or carry the note header).
// A background push (a sibling task's <task-notification>, a Monitor's <event>) arrives as a normal 'user' event
// too, by design — the running agent must read it like any other message — but it is not something the person
// typed, so the retro must not count it as an interruption.
const isPerson = (e) => e.kind === 'user' && (e.by === 'person' || e.by === 'tim' || e.by === undefined)
  && !/^\[A note from the agent of the (?:task|chat) /.test(e.text ?? '') && !/^<task-notification>/.test(e.text ?? '');

/** tasks: [{id, title, cwd, owner}]; eventsOf(id) → the task's visible events, oldest first. */
export function extract({ tasks, eventsOf, person = null, since, until = Date.now() }) {
  const episodes = [];
  const m = { tasks: 0, asks: 0, dones: 0, personMsgs: 0, corrections: 0, interjections: 0, errors: 0, escalations: 0,
    autoContinues: 0, restarts: 0, waitMinutes: 0, macWaits: 0 };
  for (const t of tasks) {
    const evs = eventsOf(t.id).filter((e) => !e.hidden && e.at).sort((a, b) => a.at - b.at);
    const owner = t.owner ?? evs.find((e) => isPerson(e) && e.person)?.person ?? null;
    if (person && owner && owner !== person) continue;
    if (!evs.some((e) => e.at >= since && e.at <= until)) continue;
    m.tasks++;
    const first = evs.find(isPerson);
    const base = { task: t.id, title: short(t.title ?? first?.text, 90), cwd: t.cwd };
    let last = null; // the last agent stop: ask | done
    let lastEsc = null;
    for (const e of evs) {
      const win = e.at >= since && e.at <= until;
      if (e.kind === 'ask' || e.kind === 'done') {
        if (e.proposal) continue; // Dreamshift's own merge/split cards
        last = e;
        if (win) {
          if (e.kind === 'ask') { m.asks++; if (/^Waits for your Mac|^Run on your Mac/.test(e.question ?? '')) m.macWaits++; }
          else m.dones++;
        }
        continue;
      }
      if (e.kind === 'orchestrator') {
        lastEsc = e;
        if (win) { if (e.action === 'escalate') m.escalations++; else if (e.action === 'continue') m.autoContinues++; }
        continue;
      }
      if (!win) { if (isPerson(e)) last = null; continue; }
      if (e.kind === 'error') { m.errors++; episodes.push({ ...base, type: 'error', at: e.at, text: short(e.text, 300) }); continue; }
      if (e.kind === 'user' && e.by === 'system' && /restarted/.test(e.text ?? '')) { m.restarts++; continue; }
      if (!isPerson(e) || e === first) continue;
      m.personMsgs++;
      const reply = shortReply(e.text);
      if (last?.kind === 'ask') {
        const wait = Math.round((e.at - last.at) / 60000);
        m.waitMinutes += wait;
        episodes.push({ ...base, type: 'ask', at: last.at, question: short(last.question), context: short(last.context, 400),
          options: (last.options ?? []).map((o) => o.label), commands: (last.commands ?? []).map((c) => short(c.label ?? c.command, 120)),
          orchestrator: lastEsc && lastEsc.at >= last.at - 5000 ? short(lastEsc.reason, 300) : undefined,
          reply, waitMin: wait });
      } else if (last?.kind === 'done') {
        m.corrections++;
        episodes.push({ ...base, type: 'after-done', at: e.at, done: short(last.summary, 400), reply });
      } else {
        m.interjections++;
        episodes.push({ ...base, type: 'interjection', at: e.at, reply });
      }
      last = null;
    }
    // A card still open at the end is a blocker too.
    const lastStop = [...evs].reverse().find((e) => (e.kind === 'ask' && !e.proposal) || isPerson(e));
    if (lastStop?.kind === 'ask' && lastStop.at >= since && lastStop.at <= until) {
      episodes.push({ ...base, type: 'ask-open', at: lastStop.at, question: short(lastStop.question), options: (lastStop.options ?? []).map((o) => o.label) });
    }
  }
  episodes.sort((a, b) => a.at - b.at);
  m.asksPerDone = m.dones ? +(m.asks / m.dones).toFixed(2) : null;
  m.since = new Date(since).toISOString(); m.until = new Date(until).toISOString(); m.person = person;
  return { metrics: m, episodes: episodes.map((ep) => ({ ...ep, at: new Date(ep.at).toISOString() })) };
}

/** Reads a Dreamshift data folder (and copies of events folders, e.g. the Mac's); events de-duplicated by id. */
export function readData(data, extraEventDirs = []) {
  const tasks = new Map();
  try { for (const t of JSON.parse(fs.readFileSync(path.join(data, 'tasks.json'), 'utf8'))) tasks.set(t.id, t); } catch { /* a copied events folder */ }
  const byTask = new Map();
  for (const dir of [path.join(data, 'events'), ...extraEventDirs]) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const id = f.replace(/\.jsonl$/, '');
      const list = byTask.get(id) ?? new Map();
      for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
        if (!line) continue;
        let e; try { e = JSON.parse(line); } catch { continue; }
        if (e.patch) { const o = list.get(e.patch); if (o) Object.assign(o, e.fields); continue; }
        if (e.id && e.at) list.set(e.id, e);
      }
      byTask.set(id, list);
      if (!tasks.has(id)) tasks.set(id, { id });
    }
  }
  return { tasks: [...tasks.values()], eventsOf: (id) => [...(byTask.get(id)?.values() ?? [])] };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : def; };
  const optAll = (name) => args.flatMap((a, i) => (a === '--' + name ? [args[i + 1]] : []));
  const { tasks, eventsOf } = readData(opt('data', process.env.TASKDESK_DATA ?? dreamshiftPaths.homeDataDir(process.env.HOME)), optAll('events'));
  const r = extract({ tasks, eventsOf, person: opt('person', null),
    since: Date.parse(opt('since', new Date(Date.now() - 864e5).toISOString())), until: Date.parse(opt('until', new Date().toISOString())) });
  for (const ep of r.episodes) process.stdout.write(JSON.stringify(ep) + '\n');
  const metricsFile = opt('metrics', null);
  if (metricsFile) fs.writeFileSync(metricsFile, JSON.stringify(r.metrics, null, 2));
  else process.stderr.write(JSON.stringify(r.metrics) + '\n');
}
