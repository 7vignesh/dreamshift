#!/usr/bin/env node
// Nightly retro, step 3: fold one run's labels into the long-lived ledger and print a summary (markdown).
// node kit/retro/ledger.mjs --ledger ~/.claude/retro/ledger.json --episodes episodes.jsonl --labels labels.jsonl --day 2026-11-21 [--metrics metrics.json]
// labels.jsonl: one line per episode, same order as episodes.jsonl (field "i" = line index), see taxonomy.md.
import fs from 'node:fs';
import { clip } from '../lib/clip.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const read = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const ledgerFile = opt('ledger');
const day = opt('day', new Date().toISOString().slice(0, 10));
const episodes = read(opt('episodes'));
const labels = read(opt('labels'));
const metrics = opt('metrics') ? JSON.parse(fs.readFileSync(opt('metrics'), 'utf8')) : null;

let ledger = { patterns: {}, days: {} };
try { ledger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8')); } catch { /* first run */ }

const cats = {}; const today = {};
labels.forEach((l, n) => {
  const ep = episodes[l.i ?? n] ?? {};
  cats[l.category] = (cats[l.category] ?? 0) + 1;
  if (!l.pattern || l.category === 'new-request') return;
  const p = ledger.patterns[l.pattern] ??= { count: 0, firstSeen: day, lastSeen: day, status: 'open', category: l.category,
    remedy_layer: l.remedy_layer, remedy: l.remedy, examples: [] };
  p.count++; p.lastSeen = day;
  if (l.avoidable !== 'no') p.avoidable = (p.avoidable ?? 0) + 1;
  if (p.examples.length < 5) p.examples.push({ day, task: ep.task, q: clip(ep.question ?? ep.reply ?? '', 160), reply: clip(ep.reply ?? '', 120) });
  today[l.pattern] = (today[l.pattern] ?? 0) + 1;
  // A fixed pattern that comes back is open again: the fix did not hold.
  if (p.status === 'fixed' && p.fixedOn && day > p.fixedOn) { p.status = 'regressed'; }
});
ledger.days[day] = { metrics, categories: cats, patterns: today };
fs.writeFileSync(ledgerFile, JSON.stringify(ledger, null, 2));

const avoid = labels.filter((l) => l.avoidable === 'yes').length;
const out = [`# Retro ${day}`, '', metrics ? `Chats ${metrics.tasks} · cards ${metrics.asks} · done ${metrics.dones} · cards per done ${metrics.asksPerDone} · corrections after done ${metrics.corrections} · service restarts in turns ${metrics.restarts}` : '',
  `Interruptions labeled: ${labels.length}, avoidable: ${avoid}`, '', '## Categories',
  ...Object.entries(cats).sort((a, b) => b[1] - a[1]).map(([k, v]) => `- ${k}: ${v}`), '', '## Top patterns (all time, open or regressed)',
  ...Object.entries(ledger.patterns).filter(([, p]) => p.status !== 'fixed' && p.status !== 'wontfix')
    .sort((a, b) => b[1].count - a[1].count).slice(0, 20)
    .map(([k, p]) => `- **${k}** ×${p.count} (today ${today[k] ?? 0}, ${p.status}) [${p.remedy_layer}] ${p.remedy}`)];
console.log(out.join('\n'));
