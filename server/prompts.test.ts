// These are small helpers of prompts.ts: the step-list note, the browser/proxy note, "where to work", and the messenger words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// This is the same temp data folder before the import setup as in explain.test.ts.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-prompts-'));
const data = path.join(dir, 'data');
fs.mkdirSync(data, { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;

const { agentAppend, engineWords, browserNetNote, whereToWork, openStepsNote, messengerWords, systemFixPrompt, notDoneWhilePrOpen, MAX_STEPS } = await import('./prompts.ts');

test('messengerWords: none falls back to a plain phrase, one name stands alone', () => {
  assert.equal(messengerWords([]), 'their messenger');
  assert.equal(messengerWords(['WhatsApp']), 'WhatsApp');
});

test('messengerWords: two or more names are joined with commas and "or"', () => {
  assert.equal(messengerWords(['WhatsApp', 'Telegram']), 'WhatsApp or Telegram');
  assert.equal(messengerWords(['A', 'B', 'C']), 'A, B or C');
  assert.equal(messengerWords(['WhatsApp', 'Telegram', 'Slack']), 'WhatsApp, Telegram or Slack');
});

test('openStepsNote: the step in progress is marked, a pending one is not', () => {
  const note = openStepsNote([
    { id: '1', content: 'Write tests', status: 'in_progress' },
    { id: '2', content: 'Open the PR', status: 'pending' },
  ]);
  assert.match(note, /^Your step list still has open steps: /);
  assert.match(note, /#1 Write tests \(in progress\); #2 Open the PR\. Keep it true/);
  assert.equal(note.split('(in progress)').length - 1, 1, 'only the running step is marked');
});

test('openStepsNote: a list longer than the limit asks to pool the steps', () => {
  const open = [{ id: '1', content: 'One', status: 'pending' }];
  assert.match(openStepsNote(open, MAX_STEPS + 2), new RegExp(`has ${MAX_STEPS + 2} steps, more than ${MAX_STEPS}`));
  assert.match(openStepsNote(open), /New work in this message gets its own step/);
});

test('browserNetNote: no proxy setting, no note', () => {
  assert.equal(browserNetNote('Ann', {}), '');
  assert.equal(browserNetNote('Ann', { TASKDESK_BROWSER_PROXY: '   ' }), '', 'a blank setting counts as none');
});

test('browserNetNote: with a proxy setting the note names the exit and who sets up a missing one', () => {
  const env = { TASKDESK_BROWSER_PROXY: 'http://127.0.0.1:8080', TASKDESK_DATA: data };
  const note = browserNetNote('Ann', env);
  assert.match(note, /The server browser goes out through a VPN exit;/);
  assert.match(note, /Ann or an admin moves it there or sets up a missing country/);
  assert.doesNotMatch(note, /exits now/, 'no named exits: no list');
  assert.doesNotMatch(note, /Careful mode/, 'no careful exit: no careful paragraph');
  const named = browserNetNote('Ann', { ...env, TASKDESK_BROWSER_PROXY_NAME: ' the VPN exit in Germany ' });
  assert.match(named, /goes out through the VPN exit in Germany;/);
});

test('browserNetNote: named exits are listed without the careful one', () => {
  const env = {
    TASKDESK_BROWSER_PROXY: 'http://127.0.0.1:8080',
    TASKDESK_BROWSER_EXITS: 'careful=http://127.0.0.1:25346;us=socks5://127.0.0.1:25344',
    TASKDESK_DATA: data,
  };
  assert.match(browserNetNote('Ann', env), /\(exits now: us\): Ann or an admin moves it there/);
});

test('browserNetNote: careful mode lists its sites, or none', () => {
  const base = {
    TASKDESK_BROWSER_PROXY: 'http://127.0.0.1:8080',
    TASKDESK_BROWSER_EXITS: 'careful=http://127.0.0.1:25346',
    TASKDESK_DATA: data,
  };
  assert.match(browserNetNote('Ann', base), /Careful mode .*now: none\./);
  const routed = { ...base, TASKDESK_BROWSER_PROXY_ROUTES: 'http://127.0.0.1:25346=openai.com,ipinfo.io' };
  assert.match(browserNetNote('Ann', routed), /Careful mode .*now: openai\.com, ipinfo\.io\./);
});

test('whereToWork: no paired computer, no line', () => {
  assert.equal(whereToWork('Ann'), '');
  assert.equal(whereToWork('Ann', {}), '');
  assert.equal(whereToWork('Ann', { computer: null }), '');
});

test('whereToWork: a Mac gets the browser connection and Cua Driver steps', () => {
  const w = whereToWork('Ann', { computer: 'mac' });
  assert.match(w, /Where to work, in this order: 1\) on this server/);
  assert.match(w, /on Ann's Mac\. 3\) There, work in the browser through the browser connection \(`browser_mac`/);
  assert.match(w, /4\) Only when the browser connection does not work.*`cua_mac`/);
  assert.match(w, /hits a captcha, anti-bot check, or anything else that fails there.*browser_mac.*before asking Ann/);
});

test('whereToWork: captchaOnComputer false omits the computer browser fallback', () => {
  const w = whereToWork('Ann', { computer: 'mac', captchaOnComputer: false });
  assert.doesNotMatch(w, /hits a captcha, anti-bot check, or anything else that fails there/);
  const pcOn = whereToWork('Ann', { computer: 'windows', cua: 'cua_pc', captchaOnComputer: true });
  assert.match(pcOn, /hits a captcha, anti-bot check, or anything else that fails there.*cua_pc.*before asking Ann/);
  const pcOff = whereToWork('Ann', { computer: 'windows', cua: 'cua_pc', captchaOnComputer: false });
  assert.doesNotMatch(pcOff, /hits a captcha, anti-bot check, or anything else that fails there/);
});

test('whereToWork: a PC or a Linux computer stops after the computer, with no Mac tools', () => {
  const names = { windows: 'PC', linux: 'Linux computer' } as const;
  for (const computer of ['windows', 'linux'] as const) {
    const w = whereToWork('Ann', { computer });
    assert.match(w, /Where to work, in this order: 1\) on this server/);
    assert.ok(w.includes(`on Ann's ${names[computer]} (\`run_on_mac\`).`), computer);
    assert.doesNotMatch(w, /3\)/);
    assert.doesNotMatch(w, /browser_mac|cua_mac/);
  }
});
test('#1334: agentAppend tells the agent that chat text is only for the person, never internal notes or tool narration', () => {
  const text = agentAppend('Ann');
  assert.match(text, /Chat text is only for Ann: every text block you write outside a tool call shows straight in Ann's chat/);
  assert.match(text, /Never write notes to yourself, internal instructions, or tool-call narration/);
  assert.match(text, /Monitor/);
});

test('agentAppend: to-dos are for human-only work with a due date, reminders are for agent follow-ups', () => {
  const t = agentAppend('Ann');
  assert.match(t, /To-do or reminder: split by who does it, not when\./);
  assert.match(t, /reminder.*something \*\*you\*\* \(the agent\) can do or check once the time is right/i);
  assert.match(t, /to-do.*something \*\*only Ann\*\* can do, whether now or later/i);
  assert.match(t, /use its `due` date for \*when\* — today \(`YYYY-MM-DD`\) if actionable right now, or that future date\/time/i);
});

test('systemFixPrompt: the cleanup tips and the ps options fit the system, a server gets the ones of Linux', () => {
  const server = process.env.TASKDESK_MODE === 'server'; // CI runs the tests in both modes
  const macOnly = /Library\/Caches|brew|Xcode|xcrun|Colima|command -r/;
  const linuxOnly = /~\/\.cache|ps -eo [^`]*--sort=-%cpu/;
  const mac = systemFixPrompt('Ada', ['disk 97% full'], true);
  assert.match(mac, macOnly);
  assert.doesNotMatch(mac, linuxOnly);
  // A server and the Linux desktop app's service: macOS's folders and tools are not there, and their ps refuses `-r`.
  const linux = systemFixPrompt('Ada', ['disk 97% full'], false);
  assert.match(linux, /~\/\.cache/);
  assert.match(linux, /ps -eo [^`]*--sort=-%cpu/);
  assert.doesNotMatch(linux, macOnly);
  for (const text of [mac, linux]) {
    assert.match(text, server ? /^This server \(.+\) is near its limit: disk 97% full\./ : /^This computer is near its limit: disk 97% full\./);
    assert.match(text, server ? /Do not quit the Dreamshift service/ : /Do not quit Ada's own apps/);
  }
  assert.equal(systemFixPrompt('Ada', ['disk 97% full']), !server && process.platform === 'darwin' ? mac : linux);
});

test('agentAppend: a pull request that waits for someone else\'s review ends in report_done, no check-back card', () => {
  const t = agentAppend('Ann');
  assert.match(t, /report_done and stop: no card asking whether to check back on it later/);
  assert.doesNotMatch(t, /Use a "remind" option when waiting on someone else's review\./);
});

test('notDoneWhilePrOpen: a PR that only waits for review gets report_done again, no remind card', () => {
  const t = notDoneWhilePrOpen('Ann', ['https://github.com/acme/app/pull/7']);
  assert.match(t, /only waits for the maintainers' or someone else's review and no decision or deadline of Ann depends on it, call report_done again/);
  assert.doesNotMatch(t, /a "remind" option when it waits on someone else's review/);
});

test('agentAppend: no chat text before a card that the card repeats; the card is the final answer', () => {
  const t = agentAppend('Ann');
  assert.match(t, /the card is the final answer and comes last/);
  assert.match(t, /Before a card, write no chat text that the card repeats: chat text only for what the card does not hold \(often nothing\)/);
  assert.match(t, /no chat text above it that says the same/);
  assert.doesNotMatch(t, /first the chat text plain/);
  // Every engine reads the same rule.
  for (const e of ['codex', 'antigravity', 'acp'] as const) assert.match(agentAppend('Ann', {}, engineWords(e, 'update_plan')), /write no chat text that the card repeats/);
});

test('agentAppend: a card answered with a message is not put up again unchanged', () => {
  const t = agentAppend('Ann');
  assert.match(t, /answers a card with something else than a pick/);
  assert.match(t, /never the same card a second time unchanged/);
  // A follow-up question is not a go: the agent never runs the recommended option on its own.
  assert.doesNotMatch(t, /go on with the work on the option you recommended/);
});
