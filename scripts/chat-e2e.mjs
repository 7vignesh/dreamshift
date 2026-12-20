#!/usr/bin/env node
// Phase 2 of the chat test matrix (docs/chat-canary.md): runs every scenario of scripts/chat-canary.scenarios.json
// against deterministic fake engines through a REAL Dreamshift test instance AND the REAL built Web UI in headless
// Chrome (scripts/headless.mjs). Clicks real card options, attaches real files via <input type="file">, types notes,
// asks "?" card questions, clicks Done next steps, verifies card media images actually load in the DOM, checks every
// emitted ChatItem against shared/contracts/validate.ts, asserts zero uncaught page errors, and saves a screenshot of
// every card type as an artifact.
//
//   pnpm build && node scripts/chat-e2e.mjs [--out dir] [--scenarios text,ask-single]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, newPage } from './headless.mjs';
import { startFakeEngine } from './chat-e2e-fakes.mjs';
import {
  catalogProblems,
  contractProblems,
  expectProblems,
  fill,
  fixtureFiles,
  lastDone,
  openAsk,
  parseNdjson,
  report,
  stepKind,
  streamDiff,
  verdict,
} from './chat-canary-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/chat-canary.scenarios.json'), 'utf8'));
const catErrs = catalogProblems(catalog);
if (catErrs.length) {
  console.error(`The scenario catalog is broken:\n${catErrs.map((p) => `  ${p}`).join('\n')}`);
  process.exit(2);
}
if (!fs.existsSync(path.join(ROOT, 'dist/index.html'))) {
  console.error('dist/index.html is missing: run `pnpm build` first.');
  process.exit(2);
}

const run = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
const only = opt('scenarios', '');
const scenarios = only ? catalog.scenarios.filter((s) => only.split(',').includes(s.id)) : catalog.scenarios;
const out = path.resolve(opt('out', path.join(os.tmpdir(), `chat-e2e-${run}`)));
const shotsDir = path.join(out, 'shots');
fs.mkdirSync(shotsDir, { recursive: true });
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'td-chat-e2e-'));
const log = (...a) => console.log(`[chat-e2e ${new Date().toISOString().slice(11, 19)}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

async function startInstance(home) {
  const port = await freePort();
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('TASKDESK_') || k.startsWith('CANARY_')) delete env[k];
  Object.assign(env, {
    HOME: home,
    TASKDESK_DATA: path.join(data, 'data'),
    TASKDESK_PORT: String(port),
    TASKDESK_OWN_LOOP: '1',
    TASKDESK_LOOP_CONTEXT: '128000',
    TASKDESK_CLAUDE: path.join(data, 'no-claude'),
    TASKDESK_MOBILE: '0',
    TASKDESK_BROWSER: 'off',
    TASKDESK_PUSH_RELAY: 'off',
    TASKDESK_RETRO: 'off',
    TASKDESK_CARE_REPAIR: 'off',
    TASKDESK_RELOGIN: 'off',
    TASKDESK_WHATSAPP: 'off',
    TASKDESK_TELEGRAM: 'off',
    TASKDESK_SLACK: 'off',
    TASKDESK_DISCORD: 'off',
    TASKDESK_EMAIL: 'off',
    TASKDESK_INBOX_SYNC: 'off',
    TASKDESK_VERSION_CHECK: 'off',
    TASKDESK_REPORT_URL: 'off',
    TASKDESK_HEAVY_SLOTS: 'off',
    TASKDESK_RELAY: 'off',
    TASKDESK_RECORD_RAW_STREAMS: path.join(out, 'raw-streams'),
  });
  const logFile = fs.openSync(path.join(out, 'service.log'), 'w');
  const child = spawn(process.execPath, [path.join(ROOT, 'server/index.ts')], { env, stdio: ['ignore', logFile, logFile] });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw new Error(`test instance exited (${child.exitCode}); see ${out}/service.log`);
    if (await fetch(`${url}/api/settings`, { headers: { 'x-taskdesk': '1' } }).then((r) => r.ok, () => false)) return { child, url };
    await sleep(250);
  }
  child.kill();
  throw new Error('test instance did not answer within 30 s');
}

let base = '';
async function api(method, p, body) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { 'x-taskdesk': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${typeof json === 'string' ? json.slice(0, 200) : JSON.stringify(json).slice(0, 300)}`);
  return json;
}

const events = async (id) => {
  const v = await api('GET', `/api/tasks/${id}/events`);
  return Array.isArray(v) ? v : (v.events ?? []);
};

async function settle(id, timeoutMs = 45_000) {
  const t0 = Date.now();
  let seenBusy = false;
  let idleSince = 0;
  for (;;) {
    const t = await api('GET', `/api/tasks/${id}`);
    const busy = t.busy || (t.queue?.length ?? 0) > 0;
    if (busy) {
      seenBusy = true;
      idleSince = 0;
    } else {
      idleSince ||= Date.now();
      const quiet = Date.now() - idleSince;
      if ((seenBusy && quiet > 600) || (!seenBusy && Date.now() - t0 > 4000 && quiet > 600)) return t;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`turn did not settle within ${timeoutMs} ms`);
    await sleep(200);
  }
}

async function waitUntil(fn, label, timeoutMs = 15_000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(150);
  }
}

// ---- Web UI helpers (real DOM clicks, typing and uploads) ----

async function ensureComposerOpen(page) {
  const hasBox = await page.eval(() => !!document.querySelector('.composer textarea, .reply-box textarea, textarea[data-composer], .chat-col textarea'));
  if (hasBox) return;
  await page.eval(() => {
    const btn = document.querySelector('.reply-stub-field, .dock-write');
    if (btn) btn.click();
  });
  await waitUntil(() => page.eval(() => !!document.querySelector('.chat-col textarea:not(.card-ask-field)')), 'reply composer textarea');
}

async function setTextarea(page, selector, value) {
  const ok = await page.eval(
    (sel, val) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      el.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) setter.call(el, val);
      else el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    },
    selector,
    value,
  );
  if (!ok) throw new Error(`could not fill textarea ${selector}`);
}

async function uiSendMessage(page, text, attachPaths = []) {
  await ensureComposerOpen(page);
  if (attachPaths.length) {
    await page.setFiles('.chat-col input[type="file"]', attachPaths);
    await waitUntil(
      () =>
        page.eval(
          (n) => {
            const tiles = [...document.querySelectorAll('.attach-row .attach-tile, .attach-row .attach')];
            if (tiles.length < n) return false;
            return tiles.every((el) => !el.classList.contains('busy') && !el.classList.contains('bad') && !(el.querySelector('.attach-meta')?.textContent ?? '').includes('Uploading'));
          },
          attachPaths.length,
        ),
      'uploaded attachment chip',
    );
  }
  await setTextarea(page, '.chat-col textarea:not(.card-ask-field)', text);
  await waitUntil(
    () =>
      page.eval(() => {
        const b = document.querySelector('button[aria-label="Send"]');
        return !!b && !b.disabled;
      }),
    'enabled Send button',
  );
  await page.eval(() => document.querySelector('button[aria-label="Send"]').click());
}

async function uiPickOption(page, label) {
  await waitUntil(() => page.eval(() => !!document.querySelector('.dock-card.ask .dock-opt')), 'open question card options');
  const clicked = await page.eval((want) => {
    const btns = [...document.querySelectorAll('.dock-card.ask .dock-opt')];
    const target = btns.find((b) => (b.querySelector('.opt-label')?.textContent ?? '').trim().toLowerCase().startsWith(want.toLowerCase()));
    if (!target) return null;
    target.click();
    return target.querySelector('.opt-label')?.textContent?.trim() ?? want;
  }, label);
  if (!clicked) throw new Error(`option button "${label}" not found in .dock-card.ask`);
}

async function uiPickMulti(page, labels, shotFile) {
  await waitUntil(() => page.eval(() => !!document.querySelector('.dock-card.ask .opt-pick')), 'multi-select checkboxes');
  for (const label of labels) {
    const ok = await page.eval((want) => {
      const boxes = [...document.querySelectorAll('.dock-card.ask .opt-pick')];
      const box = boxes.find((b) => (b.getAttribute('aria-label') ?? '').toLowerCase().includes(want.toLowerCase()));
      if (!box) return false;
      box.click();
      return true;
    }, label);
    if (!ok) throw new Error(`checkbox for "${label}" not found`);
  }
  await waitUntil(() => page.eval(() => !!document.querySelector('.dock-card.ask .picks-bar button:not([disabled])')), 'multi-select Send bar');
  if (shotFile) await page.screenshot(shotFile);
  await page.eval(() => document.querySelector('.dock-card.ask .picks-bar button:not([disabled])').click());
}

async function uiExplain(page, index, text) {
  await waitUntil(() => page.eval(() => !!document.querySelector('.dock-card.ask .opt-explain')), 'option ? button');
  const ok = await page.eval((idx) => {
    const btns = [...document.querySelectorAll('.dock-card.ask .opt-explain')];
    const b = btns[idx];
    if (!b) return false;
    b.click();
    return true;
  }, index);
  if (!ok) throw new Error(`explain button #${index} not found`);
  // The question is typed in the chat's reply box (cardtarget.ts): the chip shows above it, ↵ sends it to the card.
  await waitUntil(() => page.eval(() => !!document.querySelector('.msg-quote.card-target')), 'reply box pointed at the option');
  await setTextarea(page, '.composer textarea', text);
  await sleep(100);
  await page.eval(() => document.querySelector('.composer textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
}

async function uiClickNext(page, index) {
  await waitUntil(() => page.eval(() => !!document.querySelector('.dock-card.done .dock-steps .dock-opt')), 'done card next steps');
  const ok = await page.eval((idx) => {
    const btns = [...document.querySelectorAll('.dock-card.done .dock-steps .dock-opt')];
    const b = btns[idx];
    if (!b) return false;
    b.click();
    return true;
  }, index);
  if (!ok) throw new Error(`done next step #${index} not found`);
}

async function setInputValue(page, selector, value) {
  const ok = await page.eval(
    (sel, val) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      el.focus();
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, val);
      else el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    },
    selector,
    value,
  );
  if (!ok) throw new Error(`could not fill input ${selector}`);
}

async function uiFillFields(page, values, shotFile) {
  // A form's fields can be typed into directly (the first one is focused when the card comes in, the mic sits on its
  // right) and the chat's reply box writes to the same value: the first field is typed in the field itself, the others
  // in the reply box, which points at one field at a time. Enter stores the value and moves on; after the last field a
  // card without options sends by itself.
  await waitUntil(() => page.eval(() => !!document.querySelector('.dock-card.ask .card-fields')), 'card form fields');
  await waitUntil(() => page.eval(() => document.querySelectorAll('.dock-card.ask .card-field-row .card-field-input').length > 0 && document.querySelectorAll('.dock-card.ask .card-field-row .voice-mic').length > 0), 'form fields with input and mic');
  for (let i = 0; i < values.length; i++) {
    if (i === 0) {
      // The first empty field takes the focus only when nobody types elsewhere (an earlier scenario may have left the
      // reply box focused), so the test clicks into the field like a person would.
      await page.eval(() => document.querySelector('.dock-card.ask .card-field-row > .dock-opt')?.click());
      await waitUntil(() => page.eval(() => document.activeElement?.classList.contains('card-field-input')), 'first field focused');
      await setInputValue(page, '.dock-card.ask .card-field-row .card-field-input', values[i]);
      if (shotFile && values.length === 1) await page.screenshot(shotFile);
      await page.eval(() => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
      continue;
    }
    await page.eval((idx) => document.querySelectorAll('.dock-card.ask .card-field-row > .dock-opt')[idx]?.click(), i);
    await waitUntil(() => page.eval((idx) => !!document.querySelector('.dock-card.ask .card-field-row.on') && [...document.querySelectorAll('.dock-card.ask .card-field-row')].indexOf(document.querySelector('.dock-card.ask .card-field-row.on')) === idx, i), `reply box on field ${i + 1}`);
    await setInputValue(page, '.composer textarea', values[i]);
    if (shotFile && i === values.length - 1) await page.screenshot(shotFile);
    await page.eval(() => document.querySelector('.composer textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  }
}

async function uiRunCommand(page, index, taskId, askId, shotFile) {
  await waitUntil(() => page.eval((idx) => document.querySelectorAll('.dock-card.ask .dock-opt-wrap.cmd').length > idx, index), 'card command row');
  if (shotFile) await page.screenshot(shotFile);
  const ok = await page.eval((idx) => {
    // A command is a row like an option: the row runs it (the copy button sits beside it).
    const runBtn = document.querySelectorAll('.dock-card.ask .dock-opt-wrap.cmd > .dock-opt')[idx];
    if (!runBtn || runBtn.disabled) return false;
    runBtn.click();
    return true;
  }, index);
  if (!ok) throw new Error(`card command Run button #${index} not found`);
  await waitUntil(async () => {
    const evs = await events(taskId);
    return evs.some((ev) => ev.kind === 'command' && ev.askId === askId && ev.index === index);
  }, `command #${index} completion`, 30_000);
}

async function uiStackPick(page, picks, flush, taskId, shotFile) {
  await waitUntil(() => page.eval(() => !!document.querySelector('.dock-card.stack-card .dock-opt')), 'decision stack card options');
  if (shotFile) await page.screenshot(shotFile);
  for (const item of picks) {
    await waitUntil(
      () =>
        page.eval((cid) => {
          const idEl = document.querySelector('.dock-card.stack-card [data-card]');
          if (!idEl) return false;
          return (idEl.getAttribute('data-card') ?? '').toLowerCase() === cid.toLowerCase();
        }, item.card),
      `stack card ${item.card}`,
    );
    const clicked = await page.eval((want) => {
      const btns = [...document.querySelectorAll('.dock-card.stack-card .dock-opt')];
      const target = btns.find((b) => (b.querySelector('.opt-label')?.textContent ?? '').trim().toLowerCase().startsWith(want.toLowerCase()));
      if (!target || target.disabled) return null;
      target.click();
      return target.querySelector('.opt-label')?.textContent?.trim() ?? want;
    }, item.option);
    if (!clicked) throw new Error(`option "${item.option}" not found on stack card ${item.card}`);
    await sleep(150);
  }
  if (flush) {
    await waitUntil(async () => {
      const clicked = await page.eval(() => {
        const btns = [...document.querySelectorAll('.dock-card.stack-card .stack-count button')];
        const sendNow = btns.find((b) => /send now/i.test(b.textContent ?? ''));
        if (!sendNow || sendNow.disabled) return false;
        sendNow.click();
        return true;
      });
      if (clicked) return true;
      const evs = await events(taskId);
      return evs.some((ev) => ev.kind === 'user' && String(ev.text ?? '').includes('[Decision stack'));
    }, 'decision stack Send now / flush', 10_000);
    await waitUntil(async () => {
      const evs = await events(taskId);
      return evs.some((ev) => ev.kind === 'user' && String(ev.text ?? '').includes('[Decision stack'));
    }, 'flushed decision stack message on server', 10_000);
  }
}

async function main() {
  const started = Date.now();
  const home = path.join(data, 'home');
  const work = path.join(data, 'work');
  const fixturesDir = path.join(data, 'fixtures');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(fixturesDir, { recursive: true });
  for (const [name, buf] of Object.entries(fixtureFiles())) {
    fs.writeFileSync(path.join(fixturesDir, name), buf);
    if (name === 'canary.png') fs.writeFileSync(path.join(work, name), buf);
  }

  const fakeA = await startFakeEngine('fake-a');
  const fakeB = await startFakeEngine('fake-b');
  const { child, url } = await startInstance(home);
  base = url;
  const { browser, close: closeBrowser } = await launch();
  const page = await newPage(browser, { width: 1280, height: 900, scale: 1, dark: false });
  const results = [];
  const engineId = 'web-ui:fake-loop';
  const record = (scenario, state, why = '') => {
    results.push({ engine: engineId, scenario, state, why });
    log(`${scenario}: ${state}${why ? ` (${why})` : ''}`);
  };

  let taskId = null;
  let currentProvider = 'ollama';
  try {
    await api('POST', '/api/settings', { name: 'Canary', onboarded: true, memory: 'off', lang: 'en' });
    await api('POST', '/api/providers', { kind: 'ollama', baseUrl: fakeA.url, models: [fakeA.model] });
    await api('POST', '/api/providers', { kind: 'lmstudio', baseUrl: fakeB.url, models: [fakeB.model] });

    for (const s of scenarios) {
      const vars = { run, engine: currentProvider };
      let seen = taskId ? new Set((await events(taskId)).map((x) => x.id)) : new Set();
      let failed = null;
      let skippedNote = null;
      try {
        for (const step of s.steps) {
          const kind = stepKind(step);
          if (kind === 'expect') {
            const all = await events(taskId);
            const since = all.filter((x) => !seen.has(x.id));
            // web/Chat.tsx intentionally passes note="" to OpenCards so a pick never steals reply-box text.
            const expect = skippedNote && step.expect.says
              ? { ...step.expect, says: step.expect.says.filter((w) => w !== skippedNote) }
              : step.expect;
            skippedNote = null;
            const p = expectProblems(expect, since, all);
            if (step.expect.onNext) {
              const t = await api('GET', `/api/tasks/${taskId}`);
              if (t.provider !== currentProvider) p.push(`the chat runs on ${t.provider}, not ${currentProvider}`);
            }
            if (p.length) throw new Error(p.join('; '));
            if (step.expect.ask) {
              await waitUntil(() => page.eval(() => !!document.querySelector('.dock-card.ask')), `rendered ask card (${s.id})`);
              if (!['ask-multi', 'ask-fields', 'ask-commands'].includes(s.id)) await page.screenshot(path.join(shotsDir, `${s.id}.png`));
            }
            if (step.expect.stack) {
              await waitUntil(() => page.eval(() => !!document.querySelector('.dock-card.stack-card')), `rendered decision stack (${s.id})`);
            }
            if (step.expect.answered) {
              await waitUntil(
                () =>
                  page.eval(
                    (words) => {
                      const card = document.querySelector('.dock-card.ask');
                      if (!card) return false;
                      const txt = [...card.querySelectorAll('.card-qa-a:not(.waiting)')].map((el) => el.textContent ?? '').join('\n').toLowerCase();
                      return words.every((w) => txt.includes(w.toLowerCase()));
                    },
                    step.expect.answered,
                  ),
                'rendered card_answer inside open ask card',
              );
              await page.screenshot(path.join(shotsDir, `${s.id}-answered.png`));
            }
            if (step.expect.done) {
              await waitUntil(() => page.eval(() => !!document.querySelector('.dock-card.done')), `rendered done card (${s.id})`);
              if (step.expect.done?.media) {
                const imgOk = await waitUntil(
                  () =>
                    page.eval(() => {
                      const img = document.querySelector('.dock-card.done .media-thumb img');
                      return !!img && img.complete && img.naturalWidth > 0;
                    }),
                  'loaded media image on done card',
                );
                if (!imgOk) p.push('media image did not load in DOM');
                for (const m of lastDone(all)?.media ?? []) {
                  const res = await fetch(`${base}/media?path=${encodeURIComponent(m)}`, { headers: { 'x-taskdesk': '1' } });
                  if (!res.ok) p.push(`its media ${path.basename(m)} does not load: ${res.status}`);
                }
              }
              if (['text', 'done-next', 'media-out', 'handover'].includes(s.id)) {
                await page.screenshot(path.join(shotsDir, `${s.id}.png`));
              }
            }
            if (p.length) throw new Error(p.join('; '));
            seen = new Set(all.map((x) => x.id));
            continue;
          }

          if (kind === 'switch') {
            currentProvider = currentProvider === 'ollama' ? 'lmstudio' : 'ollama';
            const nextModel = currentProvider === 'ollama' ? fakeA.model : fakeB.model;
            await api('POST', `/api/tasks/${taskId}/model`, { provider: currentProvider, model: nextModel });
            await sleep(300);
            continue;
          }

          if (kind === 'send') {
            const text = fill(step.send, vars);
            const attachPaths = (step.attach ?? []).map((f) => path.join(fixturesDir, f));
            if (!taskId) {
              const t = await api('POST', '/api/tasks', { prompt: text, cwd: work, provider: currentProvider, model: fakeA.model });
              taskId = t.id;
              await page.goto(`${base}/#/t/${taskId}`, { wait: 800 });
            } else {
              await uiSendMessage(page, text, attachPaths);
            }
          } else if (kind === 'pick') {
            skippedNote = step.note ?? null;
            await uiPickOption(page, step.pick);
          } else if (kind === 'picks') {
            await uiPickMulti(page, step.picks, path.join(shotsDir, `${s.id}.png`));
          } else if (kind === 'answer') {
            await uiSendMessage(page, step.answer);
          } else if (kind === 'fill') {
            await uiFillFields(page, step.fill, path.join(shotsDir, `${s.id}.png`));
          } else if (kind === 'run') {
            const ask = openAsk(await events(taskId));
            if (!ask) throw new Error('no open ask card for command');
            await uiRunCommand(page, step.run, taskId, ask.id, path.join(shotsDir, `${s.id}.png`));
          } else if (kind === 'stackPick') {
            await uiStackPick(page, step.stackPick, !!step.flush, taskId, path.join(shotsDir, `${s.id}.png`));
          } else if (kind === 'explain') {
            await uiExplain(page, step.explain, step.text);
          } else if (kind === 'next') {
            await uiClickNext(page, step.next);
          }
          await settle(taskId);
        }
        record(s.id, 'pass');
      } catch (err) {
        failed = err;
        await page.screenshot(path.join(shotsDir, `FAIL-${s.id}.png`)).catch(() => {});
        record(s.id, 'fail', failed.message);
      }
    }

    if (taskId) {
      const all = await events(taskId);
      fs.writeFileSync(path.join(out, 'events.json'), JSON.stringify(all, null, 1));
      const c = contractProblems(all);
      record('contract', c.length ? 'fail' : 'pass', c.slice(0, 5).join(' | '));
    }
    const rawFile = path.join(out, 'raw-streams', 'loop.ndjson');
    const rawEvents = fs.existsSync(rawFile) ? parseNdjson(fs.readFileSync(rawFile, 'utf8')) : [];
    const loopFixtureDir = path.join(ROOT, 'server/engines/fixtures/loop');
    const fixtureEvents = fs.readdirSync(loopFixtureDir).filter((f) => f.endsWith('.ndjson')).flatMap((f) => parseNdjson(fs.readFileSync(path.join(loopFixtureDir, f), 'utf8')));
    const diff = streamDiff('loop', rawEvents, fixtureEvents);
    record('raw-stream', rawEvents.length > 0 && diff.unknown.length === 0 ? 'pass' : 'fail', rawEvents.length === 0 ? 'no raw loop events recorded' : diff.unknown.length ? `unknown: ${diff.unknown.join(', ')}` : '');
    record('page-errors', page.errors.length ? 'fail' : 'pass', page.errors.slice(0, 5).join(' | '));
  } finally {
    await closeBrowser().catch(() => {});
    if (taskId) await api('POST', `/api/tasks/${taskId}/stop`, {}).catch(() => {});
    child.kill('SIGTERM');
    await Promise.all([fakeA.close(), fakeB.close()]).catch(() => {});
    await sleep(500);
    fs.rmSync(data, { recursive: true, force: true });
  }

  // Another chat's live update draws only its own row and nothing of the open chat (scripts/render-count.mjs, its own
  // test instance; desktop-smooth.md "Task list and sidebar rows").
  if (!only || only.split(',').includes('render-count')) {
    const rc = await new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(ROOT, 'scripts/render-count.mjs'), '--assert'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let outText = '';
      p.stdout.on('data', (d) => (outText += d));
      p.stderr.on('data', (d) => (outText += d));
      const t = setTimeout(() => p.kill('SIGKILL'), 300_000);
      p.on('exit', (code) => (clearTimeout(t), resolve({ code, outText })));
    });
    fs.writeFileSync(path.join(out, 'render-count.log'), rc.outText);
    const last = rc.outText.trim().split('\n').at(-1) ?? '';
    record('render-count', rc.code === 0 ? 'pass' : 'fail', rc.code === 0 ? last.slice(0, 300) : rc.outText.trim().split('\n').slice(-4).join(' | ').slice(0, 500));
  }

  // A fresh install's first page (the welcome tour's practice demo and its coach) loads without a render error or a
  // mark-read loop (scripts/first-page.mjs, its own test instance on an empty data folder; #5732).
  if (!only || only.split(',').includes('first-page')) {
    const fp = await new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(ROOT, 'scripts/first-page.mjs')], { stdio: ['ignore', 'pipe', 'pipe'] });
      let outText = '';
      p.stdout.on('data', (d) => (outText += d));
      p.stderr.on('data', (d) => (outText += d));
      const t = setTimeout(() => p.kill('SIGKILL'), 180_000);
      p.on('exit', (code) => (clearTimeout(t), resolve({ code, outText })));
    });
    fs.writeFileSync(path.join(out, 'first-page.log'), fp.outText);
    const last = fp.outText.trim().split('\n').at(-1) ?? '';
    record('first-page', fp.code === 0 ? 'pass' : 'fail', fp.code === 0 ? last.slice(0, 300) : fp.outText.trim().split('\n').slice(-4).join(' | ').slice(0, 500));
  }

  const ended = Date.now();
  const allScenarios = [
    ...scenarios,
    { id: 'render-count', title: "Another chat's live update draws one row and nothing of the open chat" },
    { id: 'first-page', title: "A fresh install's first page (practice demo and coach) loads without a render error" },
    { id: 'contract', title: 'Chat rows fit the ChatItem contract' },
    { id: 'raw-stream', title: 'Recorded raw stream matches loop fixtures' },
    { id: 'page-errors', title: 'Zero uncaught browser errors' },
  ];
  const v = verdict(results);
  const md = report({
    run,
    commit: 'pr',
    engines: [{ id: engineId }],
    scenarios: allScenarios,
    results,
    started,
    ended,
  });
  fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify({ run, started, ended, verdict: v, results }, null, 1));
  fs.writeFileSync(path.join(out, 'report.md'), md);
  console.log(`\n${md}`);
  process.exit(v.ok ? 0 : 1);
}

main().catch((e) => {
  console.error(`chat-e2e could not run: ${e.stack || e.message}`);
  process.exit(2);
});
