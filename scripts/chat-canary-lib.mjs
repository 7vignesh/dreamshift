// The chat canary's rules (scripts/chat-canary.mjs, docs/chat-canary.md): which card is open, what the agent said, whether
// a step's expectation holds, whether a failure is only a used-up plan (skipped, never red), the ChatItem contract on
// real events, and the report. Pure, tested in chat-canary-lib.test.mjs.
import { deflateSync } from 'node:zlib';
import { failureFromText } from '../server/turnfailure.ts';
import { itemProblems } from '../shared/contracts/validate.ts';
import { fieldsReply } from '../web/cardparts.ts';
import { askIsOpen, combineReplies, withNote } from '../web/dock.ts';
import { ATTACHED, fileLine } from '../web/imagerefs.ts';
import { openStackOf } from '../web/stack.ts';

export { combineReplies, fieldsReply, withNote };

/** The step kinds a scenario may use, and the fields each takes. */
const STEP_KEYS = {
  send: ['send', 'attach'],
  expect: ['expect'],
  pick: ['pick', 'note'],
  picks: ['picks', 'note'],
  answer: ['answer'],
  fill: ['fill'],
  run: ['run'],
  explain: ['explain', 'text'],
  stackPick: ['stackPick', 'flush'],
  next: ['next', 'note'],
  switch: ['switch'],
};
const EXPECT_KEYS = ['ask', 'stack', 'done', 'says', 'answered', 'onNext'];
/** The files a scenario may attach or find in its working folder (made by `fixtureFiles`). */
export const FIXTURES = ['red.png', 'word.txt', 'canary.png'];

export const stepKind = (step) => Object.keys(STEP_KEYS).find((k) => k in step) ?? null;

/** Every problem of a scenario catalog (empty: fine). The first step of each scenario that runs first in a chat must
 *  be a `send`; ids are unique; every action step is followed by an `expect`. */
export function catalogProblems(cat) {
  const out = [];
  if (!Array.isArray(cat?.scenarios) || !cat.scenarios.length) return ['no scenarios'];
  const ids = new Set();
  for (const s of cat.scenarios) {
    const at = `scenario ${s?.id ?? '?'}`;
    if (!s?.id || !/^[a-z0-9-]+$/.test(s.id)) out.push(`${at}: id must be lower-case words with dashes`);
    if (ids.has(s.id)) out.push(`${at}: id used twice`);
    ids.add(s.id);
    if (!s.title) out.push(`${at}: no title`);
    if (!Array.isArray(s.steps) || !s.steps.length) {
      out.push(`${at}: no steps`);
      continue;
    }
    if (stepKind(s.steps[0]) !== 'send') out.push(`${at}: the first step must be a send`);
    s.steps.forEach((step, i) => {
      const kind = stepKind(step);
      if (!kind) return out.push(`${at} step ${i + 1}: unknown step ${JSON.stringify(step)}`);
      for (const k of Object.keys(step)) if (!STEP_KEYS[kind].includes(k)) out.push(`${at} step ${i + 1}: ${kind} takes no ${k}`);
      for (const f of step.attach ?? []) if (!FIXTURES.includes(f)) out.push(`${at} step ${i + 1}: no fixture ${f}`);
      if (kind === 'expect') for (const k of Object.keys(step.expect ?? {})) if (!EXPECT_KEYS.includes(k)) out.push(`${at} step ${i + 1}: expect takes no ${k}`);
      if (kind !== 'expect' && kind !== 'switch' && stepKind(s.steps[i + 1] ?? {}) !== 'expect') out.push(`${at} step ${i + 1}: ${kind} needs an expect after it`);
    });
  }
  return out;
}

/** Fills {name} placeholders. */
export const fill = (text, vars) => text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));

const shown = (e) => !e.hidden;

/** The question card that waits for the person: the newest open ask by the apps' own rule (web/dock.ts askIsOpen),
 *  not a merge, split or other proposal card. */
export function openAsk(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind === 'ask' && !e.proposal && askIsOpen(e)) return e;
  }
  return null;
}

/** The open decision stack that still waits for the person (web/stack.ts openStackOf). */
export function openStack(events) {
  return openStackOf(events) ?? null;
}

/** A message that moves the chat on: not a question on a card (cardQ, Explain). */
const movesOn = (e) => e.kind === 'user' && !e.cardQ && !e.explain;

/** The newest done card after the person's last message, or null. */
export function lastDone(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (!shown(e)) continue;
    if (movesOn(e)) return null;
    if (e.kind === 'done') return e;
  }
  return null;
}

/** Everything the agent said in `events`: its text, card questions, stack cards, done summaries, and answers on cards. */
export function agentText(events) {
  const parts = [];
  for (const e of events) {
    if (!shown(e)) continue;
    if (e.kind === 'assistant') parts.push(e.text ?? '');
    else if (e.kind === 'done') parts.push(e.summary ?? '');
    else if (e.kind === 'ask') parts.push(e.question ?? '', e.context ?? '', ...(e.qa ?? []).map((q) => q.a ?? ''));
    else if (e.kind === 'stack') parts.push(e.title ?? '', ...(e.cards ?? []).flatMap((c) => [c.question ?? '', c.context ?? '', ...(c.qa ?? []).map((q) => q.a ?? '')]));
  }
  return parts.join('\n');
}

// Match the whole word or phrase, even in Markdown. "colored" isn't "red" and ORCA-51500 isn't ORCA-5150.
function has(text, word) {
  const literal = String(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?<![\\p{L}\\p{M}\\p{N}])' + literal + '(?![\\p{L}\\p{M}\\p{N}])', 'iu').test(text);
}

/**
 * What is wrong with `expect` against the events since the step's action (`since`) and all events (`all`, for cards
 * that changed in place). Empty: the step passed.
 */
export function expectProblems(expect, since, all = since) {
  const out = [];
  if (expect.ask) {
    const a = openAsk(all);
    if (!a) out.push('no open question card');
    else {
      if (expect.ask.options !== undefined && (a.options ?? []).length !== expect.ask.options) out.push(`the card has ${(a.options ?? []).length} options, not ${expect.ask.options}`);
      if (expect.ask.multi && !a.multi) out.push('the card does not allow several picks');
      if (expect.ask.input && !a.input) out.push('the card has no text field');
      if (expect.ask.fields !== undefined && (a.fields ?? []).length !== expect.ask.fields) out.push(`the card has ${(a.fields ?? []).length} fields, not ${expect.ask.fields}`);
      if (expect.ask.commands !== undefined && (a.commands ?? []).length !== expect.ask.commands) out.push(`the card has ${(a.commands ?? []).length} commands, not ${expect.ask.commands}`);
    }
  }
  if (expect.stack) {
    const st = openStack(all);
    if (!st) out.push('no open decision stack');
    else if (typeof expect.stack === 'object') {
      if (expect.stack.cards !== undefined && (st.cards ?? []).length !== expect.stack.cards) out.push(`the stack has ${(st.cards ?? []).length} cards, not ${expect.stack.cards}`);
    }
  }
  if (expect.done) {
    const d = lastDone(all);
    if (!d) out.push('no done card');
    else if (typeof expect.done === 'object') {
      if (expect.done.nextSteps !== undefined && (d.nextSteps ?? []).length !== expect.done.nextSteps) out.push(`the done card has ${(d.nextSteps ?? []).length} next steps, not ${expect.done.nextSteps}`);
      if (expect.done.media !== undefined && (d.media ?? []).length !== expect.done.media) out.push(`the done card has ${(d.media ?? []).length} media, not ${expect.done.media}`);
    }
  }
  if (expect.says) {
    const text = agentText(since);
    for (const w of expect.says) if (!has(text, w)) out.push(`the agent did not say "${w}"`);
  }
  if (expect.answered) {
    const answers = all.filter((e) => e.kind === 'ask' && shown(e)).flatMap((e) => (e.qa ?? []).map((q) => q.a ?? '')).join('\n');
    for (const w of expect.answered) if (!has(answers, w)) out.push(`no card answer with "${w}"`);
  }
  for (const e of since) if (shown(e) && e.kind === 'error') out.push(`error: ${String(e.text ?? '').slice(0, 300)}`);
  return out;
}

/** Events whose typed item breaks the ChatItem contract (shared/contracts/chatitem.schema.json). */
export function contractProblems(events) {
  const out = [];
  for (const e of events) {
    if (!e.item) continue;
    const p = itemProblems(e.item);
    if (p.length) out.push(`${e.kind} ${e.id}: ${p.slice(0, 3).join('; ')}`);
  }
  return out;
}

/** Maps a provider id (`claude`, `codex`, `antigravity`, `openrouter`, …) to its raw-stream engine family. */
export function rawEngineOf(provider) {
  const base = String(provider ?? '').replace(/-\d+$/, '');
  if (base === 'claude') return 'claude';
  if (base === 'codex') return 'codex';
  if (base === 'antigravity' || base === 'acp') return 'acp';
  return 'loop';
}

/** Structural event signature for one native engine event (for comparing live streams against fixtures). */
export function eventSignature(engine, ev) {
  if (!ev || typeof ev !== 'object') return 'invalid';
  if (engine === 'claude') {
    if (ev.type === 'stream_event') return `stream_event:${ev.event?.type ?? 'unknown'}`;
    return ev.subtype ? `${ev.type}:${ev.subtype}` : String(ev.type ?? 'unknown');
  }
  if (engine === 'codex') {
    if (typeof ev.method === 'string') {
      const itemType = ev.params?.item?.type;
      if ((ev.method === 'item/started' || ev.method === 'item/completed') && typeof itemType === 'string') {
        return `${ev.method}:${itemType}`;
      }
      return ev.method;
    }
    if (typeof ev.type === 'string') {
      const itemType = ev.item?.type;
      if ((ev.type === 'item.started' || ev.type === 'item.completed' || ev.type === 'item.updated') && typeof itemType === 'string') {
        return `${ev.type}:${itemType}`;
      }
      return ev.type;
    }
    if ('result' in ev) return 'rpc:result';
    if ('error' in ev) return 'rpc:error';
    return 'unknown';
  }
  if (engine === 'acp') {
    const u = ev.method === 'session/update' ? ev.params?.update : ev;
    if (typeof u?.sessionUpdate === 'string') return `sessionUpdate:${u.sessionUpdate}`;
    if (typeof ev.method === 'string') return ev.method;
    if ('result' in ev) return 'rpc:result';
    if ('error' in ev) return 'rpc:error';
    return 'unknown';
  }
  return String(ev.type ?? 'unknown');
}

/** Parses an NDJSON string into objects (ignoring blank or non-JSON lines). */
export function parseNdjson(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || !t.startsWith('{')) continue;
    try {
      out.push(JSON.parse(t));
    } catch {}
  }
  return out;
}

/** Compares live recorded native events against recorded fixture events for `engine`. */
export function streamDiff(engine, recordedEvents, fixtureEvents) {
  const known = new Set(fixtureEvents.map((e) => eventSignature(engine, e)));
  const counts = new Map();
  for (const e of recordedEvents) {
    const sig = eventSignature(engine, e);
    counts.set(sig, (counts.get(sig) ?? 0) + 1);
  }
  const observed = [...counts.keys()].sort();
  const unknown = observed.filter((sig) => !known.has(sig));
  return {
    engine,
    total: recordedEvents.length,
    observed,
    unknown,
    counts: Object.fromEntries([...counts.entries()].sort(([a], [b]) => a.localeCompare(b))),
  };
}

// A busy API can say "not your usage limit". Only fall back to plan wording the runner did not recognize.
function usedUp(text) {
  const { kind } = failureFromText(text);
  return kind === 'quota' || (kind === 'unknown' && /usage limit|weekly limit|out of usage/i.test(text));
}

/**
 * Why a failed step is only a used-up plan (the canary reports it skipped, never red), or null: the task says it hit a
 * limit, Dreamshift moved it to another provider, or the error names a limit.
 */
export function capacityReason(task, events, provider) {
  if (task?.limitNoModel) return 'no model with capacity left';
  if (task?.pending === 'limit') return 'every account of the provider is at its usage limit';
  if (task?.limitFailed) return `limit: ${task.limitFailed}`;
  if (task?.providerRetryAt && task.providerRetryAt > Date.now()) return 'the provider is limited until it resets';
  if (provider && task?.provider && task.provider !== provider && !String(task.provider).startsWith(`${provider}-`)) return `Dreamshift moved the chat to ${task.provider} (limit)`;
  for (const e of events) {
    if (!shown(e)) continue;
    const t = e.kind === 'error' || e.kind === 'status' || e.kind === 'activity' ? String(e.text ?? '') : '';
    if (t && usedUp(t)) return t.slice(0, 200);
    if (e.kind === 'ask' && e.proposal && usedUp(e.question ?? '')) return String(e.question).slice(0, 200);
  }
  return null;
}

/** Whether a provider has no capacity before the run: every account's 5-hour or weekly window is used up. */
export function noCapacity(status) {
  if (!status) return null;
  if (status.limitedUntil && status.limitedUntil > Date.now()) return 'limited until it resets';
  const accounts = Array.isArray(status.accounts) && status.accounts.length ? status.accounts : [status];
  const full = (a) => (a.usage ?? []).some((u) => typeof u.pct === 'number' && u.pct >= 100);
  return accounts.every(full) ? 'every account used 100% of its plan' : null;
}

/** The message a send step becomes: the text plus the file list the composer adds ("Attached files ..."). */
export function messageWith(text, uploads) {
  if (!uploads.length) return text;
  let image = 0;
  const lines = uploads.map((u) => fileLine(u.path, /\.(png|jpe?g|gif|webp)$/i.test(u.path) ? ++image : undefined));
  return `${text}\n\n${ATTACHED}\n${lines.join('\n')}`;
}

/** The next engine after `cur` in the run (the handover scenario's target) that satisfies `ok`, or null if none. */
export function nextEngine(engines, cur, ok = () => true) {
  if (engines.length < 2) return null;
  const start = engines.findIndex((e) => e.id === cur);
  for (let step = 1; step < engines.length; step++) {
    const cand = engines[(start + step) % engines.length];
    if (cand.id !== cur && ok(cand)) return cand;
  }
  return null;
}

/** Parses "claude:sonnet,codex,antigravity,openrouter:moonshotai/kimi-k2" into {id, provider, model}. */
export function parseEngines(spec) {
  return String(spec)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const i = s.indexOf(':');
      const provider = i < 0 ? s : s.slice(0, i);
      const model = i < 0 ? '' : s.slice(i + 1);
      return { id: model ? `${provider}:${model}` : provider, provider, model };
    });
}

/** The run's verdict: red when a scenario failed (not one skipped for capacity). */
export function verdict(results) {
  const counts = { pass: 0, fail: 0, skip: 0 };
  for (const r of results) counts[r.state]++;
  return { ...counts, ok: counts.fail === 0 };
}

/**
 * Whether the nightly check wakes its agent (`{ run: true, reason }`) or skips (`{ run: false, reason }`).
 * A missing or stale report (> maxAgeMs, default 26 h), a red run, or a green run while a canary issue is still open
 * wakes the agent; a fresh green run with no open issue skips (zero AI cost on green nights).
 */
export function gateDecision({ result, now = Date.now(), maxAgeMs = 26 * 3600_000, openIssues = 0 }) {
  if (!result || typeof result !== 'object') return { run: true, reason: 'no canary report found' };
  const ended = Number(result.ended ?? result.started ?? 0);
  if (!Number.isFinite(ended) || ended <= 0) return { run: true, reason: 'canary report has no timestamp' };
  if (now - ended > maxAgeMs) return { run: true, reason: `latest canary report is ${Math.round((now - ended) / 3600_000)} h old` };
  if (!result.verdict?.ok) return { run: true, reason: `canary is red (${result.verdict?.fail ?? '?'} failed)` };
  const drift = (result.streamDrift ?? []).filter((d) => (d.unknown?.length ?? 0) > 0);
  if (drift.length) {
    const summary = drift.map((d) => `${d.engine}: ${d.unknown.join(', ')}`).join('; ');
    return { run: true, reason: `new raw stream event type(s) not in fixtures (${summary})` };
  }
  if (openIssues > 0) return { run: true, reason: `canary is green again while ${openIssues} canary issue(s) remain open` };
  return { run: false, reason: 'canary is green and no canary issue is open' };
}

const MARK = { pass: '✅', fail: '❌', skip: '⏭️' };
// Skipped: the provider had no capacity, was not set up, or the scenario needs a second engine. Never red.

/** The report: one row per scenario, one column per engine, then what failed and any raw stream drift vs fixtures. */
export function report({ run, commit, engines, scenarios, results, started, ended, streamDrift = [] }) {
  const v = verdict(results);
  const cell = (s, e) => {
    const r = results.find((x) => x.scenario === s && x.engine === e);
    return r ? MARK[r.state] : '·';
  };
  const lines = [
    `# Chat canary ${run}`,
    '',
    `${v.ok ? 'Green' : 'Red'}: ${v.pass} passed, ${v.fail} failed, ${v.skip} skipped. Commit ${commit || 'unknown'}, ${new Date(started).toISOString()}, ${Math.round((ended - started) / 1000)} s.`,
    '',
    `| Scenario | ${engines.map((e) => e.id).join(' | ')} |`,
    `| --- | ${engines.map(() => '---').join(' | ')} |`,
    ...scenarios.map((s) => `| ${s.title} | ${engines.map((e) => cell(s.id, e.id)).join(' | ')} |`),
  ];
  const bad = results.filter((r) => r.state !== 'pass');
  if (bad.length) {
    lines.push('', '## Not passed', '');
    for (const r of bad) lines.push(`- ${MARK[r.state]} **${r.engine}** · ${r.scenario}: ${r.why}`);
  }
  const drifted = streamDrift.filter((d) => (d.unknown?.length ?? 0) > 0);
  if (drifted.length) {
    lines.push('', '## Stream drift vs fixtures', '');
    for (const d of drifted) {
      lines.push(`- **${d.engine}** (${d.total} raw events): ${d.unknown.map((u) => `\`${u}\` (${d.counts?.[u] ?? 1}×)`).join(', ')}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/** A PNG of one color (RGB), for the image scenarios: no image library. */
export function solidPng(w, h, [r, g, b]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat())]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** The fixture files by name (FIXTURES). */
export function fixtureFiles() {
  return {
    'red.png': solidPng(96, 96, [220, 20, 20]),
    'word.txt': Buffer.from('Chat canary file.\nThe code word is ZEBRA-4417.\n'),
    'canary.png': solidPng(64, 64, [30, 90, 220]),
  };
}
