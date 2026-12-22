// Server first, then the person's computer (placement.ts): when the server counts as busy, when the computer has
// room, which tasks stay on the server, and the decision per setting.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { macTasksOf } from './settings.ts';
import { NO_WORK, busyReason, cpuOver, serverMemLimit, decide, holdsRepositories, macCpu, macRoom, parseFolder, readPsi, readStat, serverNeed, usedBrowser, waitText, workOf, type Folder } from './placement.ts';

const load = (o: Partial<Parameters<typeof busyReason>[0]> = {}) => ({ cpus: 8, cpuPct5: 30, memAvailableMb: 12_000, memTotalMb: 32_768, psiFull60: 0, ...o });

test('busy: under 20 % of memory free, high memory pressure, or CPU over 80 % for 5 minutes', () => {
  assert.equal(busyReason(load()), null);
  assert.match(busyReason(load({ memAvailableMb: 5000 }))!, /only 4\.9 GB of memory free/, '5 GB free of 32 GB');
  assert.match(busyReason(load({ psiFull60: 12 }))!, /memory pressure/);
  assert.match(busyReason(load({ cpuPct5: 91 }))!, /91 % busy over the last 5 minutes/);
  assert.equal(busyReason(load({ cpuPct5: null, psiFull60: null })), null, 'no samples yet: not busy');
});

test('busy memory scales with the server: 4 GB, 16 GB and 64 GB', () => {
  // 4 GB: 20 % would be 0.8 GB, so the 1 GB floor counts.
  assert.equal(serverMemLimit(4096), 1024);
  assert.equal(busyReason(load({ memTotalMb: 4096, memAvailableMb: 2500 })), null, '2.4 GB free of 4 GB has room');
  assert.match(busyReason(load({ memTotalMb: 4096, memAvailableMb: 900 }))!, /only 0\.9 GB of memory free/);
  // 16 GB: busy under 3.2 GB free.
  assert.equal(serverMemLimit(16_384), 3276.8);
  assert.equal(busyReason(load({ memTotalMb: 16_384, memAvailableMb: 4000 })), null, '3.9 GB free of 16 GB has room');
  assert.match(busyReason(load({ memTotalMb: 16_384, memAvailableMb: 3000 }))!, /only 2\.9 GB of memory free/);
  // 64 GB: busy under 12.8 GB free.
  assert.equal(serverMemLimit(65_536), 13_107.2);
  assert.equal(busyReason(load({ memTotalMb: 65_536, memAvailableMb: 14_000 })), null, '13.7 GB free of 64 GB has room');
  assert.match(busyReason(load({ memTotalMb: 65_536, memAvailableMb: 10_000 }))!, /only 9\.8 GB of memory free/);
  // Memory pressure still counts when enough is free.
  assert.match(busyReason(load({ memTotalMb: 65_536, memAvailableMb: 40_000, psiFull60: 15 }))!, /memory pressure/);
});

test('CPU over 5 minutes from /proc/stat samples; null before 4 minutes of samples', () => {
  const a = readStat('cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 1 2 3')!;
  assert.deepEqual(a, { idle: 800, total: 1000 });
  const s = (at: number, idle: number, total: number) => ({ at, idle, total });
  assert.equal(cpuOver([s(0, 0, 0), s(60_000, 50, 100)]), null);
  assert.equal(cpuOver([s(0, 0, 0), s(150_000, 10, 100), s(300_000, 20, 200)]), 90);
  // Older than 5 minutes is left out.
  assert.equal(cpuOver([s(0, 0, 0), s(60_000, 0, 100), s(360_000, 100, 200)]), 0);
});

test('memory pressure: PSI full avg60', () => {
  assert.equal(readPsi('some avg10=1.00 avg60=2.50 avg300=1.00 total=1\nfull avg10=0.50 avg60=11.20 avg300=3.00 total=2'), 11.2);
  assert.equal(readPsi(''), null);
});

test('room on the computer: online, 8 GB free (total unknown), fewer than 3 tasks', () => {
  const m = { paired: true, online: true, canSpawn: true, memAvailableMb: 20_000, tasks: 0 };
  assert.equal(macRoom(m), null);
  assert.match(macRoom({ ...m, online: false })!, /offline/);
  assert.match(macRoom({ ...m, memAvailableMb: 4096 })!, /only 4\.0 GB/);
  assert.match(macRoom({ ...m, tasks: 3 })!, /3 of 3 chats already work/);
  assert.match(macRoom({ ...m, canSpawn: false })!, /cannot run chats/);
  assert.match(macRoom({ ...m, paired: false })!, /no computer/);
  assert.match(macRoom({ ...m, online: false, canSpawn: false })!, /offline/);
  assert.equal(macRoom({ ...m, memAvailableMb: undefined }), null, 'no stats yet: counts as room');
});

test("room on the computer: the person's own task limit (macTasks) and no limit", () => {
  const m = { paired: true, online: true, canSpawn: true, memAvailableMb: 20_000, tasks: 3 };
  assert.equal(macRoom({ ...m, maxTasks: 6 }), null, '3 of 6: room');
  assert.match(macRoom({ ...m, tasks: 6, maxTasks: 6 })!, /6 of 6 chats already work/);
  assert.equal(macRoom({ ...m, tasks: 1, maxTasks: 1 }), "1 of 1 chat already works on your computer");
  assert.equal(macRoom({ ...m, tasks: 24, maxTasks: 25 }), null, 'higher limit: 24 of 25 is room');
  assert.match(macRoom({ ...m, tasks: 25, maxTasks: 25 })!, /25 of 25 chats already work/);
  // No task-count limit (null): any number of tasks has room, while CPU and memory guardrails still apply.
  assert.equal(macRoom({ ...m, tasks: 50, maxTasks: null }), null, 'unlimited: 50 tasks still has room');
  assert.match(macRoom({ ...m, tasks: 50, maxTasks: null, cpuPct: 90 })!, /CPU is 90 % busy/);
  assert.match(macRoom({ ...m, tasks: 50, maxTasks: null, memTotalMb: 32_768, memAvailableMb: 4_000 })!, /uses 88 % of its memory/);
  assert.match(macRoom({ ...m, tasks: 50, maxTasks: null, memAvailableMb: 4_096 })!, /only 4\.0 GB of memory free/);
  // CPU and memory still win over a high limit.
  assert.match(macRoom({ ...m, maxTasks: 25, cpuPct: 90 })!, /CPU is 90 % busy/);
});

test('macTasksOf: a whole number from 1 to 999, null for no limit, else 3', () => {
  assert.equal(macTasksOf(undefined), 3);
  assert.equal(macTasksOf(null), null);
  assert.equal(macTasksOf(1), 1);
  assert.equal(macTasksOf(10), 10);
  assert.equal(macTasksOf(25), 25);
  assert.equal(macTasksOf(999), 999);
  assert.equal(macTasksOf(0), 3);
  assert.equal(macTasksOf(1000), 3);
  assert.equal(macTasksOf(2.5), 3);
  assert.equal(macTasksOf('5'), 3);
});

test('room on the computer: up to 80 % CPU and 80 % memory in use, so the person can still use it', () => {
  const m = { paired: true, online: true, canSpawn: true, memTotalMb: 36_864, memAvailableMb: 18_000, cpuPct: 40, tasks: 1 };
  assert.equal(macRoom(m), null);
  assert.match(macRoom({ ...m, cpuPct: 85 })!, /CPU is 85 % busy/);
  assert.equal(macRoom({ ...m, cpuPct: 79 }), null);
  assert.match(macRoom({ ...m, memAvailableMb: 7000 })!, /uses 81 % of its memory/);
  assert.equal(macRoom({ ...m, memAvailableMb: 7600 }), null, '7.4 GB free of 36 GB is under 80 % in use');
  // Linux: the load average per core; Windows says load 0, which counts as unknown.
  assert.equal(macCpu({ load: 9, cpus: 10 }), 90);
  assert.equal(macCpu({ load: 0, cpus: 8 }), null);
  assert.equal(macCpu({ cpuPct: 12, load: 30, cpus: 8 }), 12, 'its own CPU number wins');
  assert.match(macRoom({ ...m, cpuPct: undefined, load: 8, cpus: 8 })!, /CPU is 100 % busy/);
});

const clean: Folder = { git: true, origin: true, changed: 0, ahead: 0, upstream: true };
const task = (o: Record<string, unknown> = {}) => ({ prompt: 'Fix the flaky test in server/foo.ts', sessionId: null, ...o }) as Parameters<typeof serverNeed>[0];

test('what stays on the server', () => {
  assert.equal(serverNeed(task(), clean, true), null);
  assert.match(serverNeed(task({ bot: { name: 'x' } }), clean, true)!, /Bot/);
  assert.match(serverNeed(task({ workflow: { jobs: [{}] } }), clean, true)!, /scheduled chat/);
  assert.match(serverNeed(task({ channel: 'whatsapp' }), clean, true)!, /chat/);
  assert.match(serverNeed(task({ incognito: true }), clean, true)!, /incognito/);
  assert.match(serverNeed(task(), clean, false)!, /model/);
  // Its agent is not installed on the computer (agentready.ts): it stays, and the reason names the computer.
  assert.equal(serverNeed(task(), clean, true, '', undefined, 'Claude Code is not installed on anns-laptop: install it there.'), 'Claude Code is not installed on anns-laptop: install it there');
  assert.equal(decide('prefer', null, null, serverNeed(task(), clean, true, '', undefined, 'Claude Code is not installed on x: install it there.')).where, 'server');
  assert.equal(decide('busy', 'the server is busy', null, serverNeed(task(), clean, true, '', undefined, 'Claude Code is not installed on x: install it there.')).where, 'server', 'never waits for a computer that lacks it');
  assert.match(serverNeed(task({ prompt: 'Sign in to the Stripe dashboard and export invoices' }), clean, true)!, /server browser/);
  assert.match(serverNeed(task(), clean, true, 'check it in the browser')!, /server browser/, 'the new message counts too');
  assert.match(serverNeed(task(), { ...clean, origin: false }, true)!, /origin/);
  assert.match(serverNeed(task(), { ...clean, git: false }, true)!, /origin/);
  // A new task gets its own clone on the computer: changes others left in the server's folder do not hold it.
  assert.equal(serverNeed(task(), { ...clean, changed: 4 }, true), null);
  // A session's work must be pushed to go along.
  assert.match(serverNeed(task({ sessionId: 's' }), { ...clean, changed: 1 }, true)!, /not pushed/);
  assert.match(serverNeed(task({ sessionId: 's' }), { ...clean, ahead: 2 }, true)!, /not pushed/);
  assert.match(serverNeed(task({ sessionId: 's' }), { ...clean, upstream: false }, true)!, /not pushed/);
  assert.equal(serverNeed(task({ sessionId: 's' }), clean, true), null);
});

test('decide: Off, When the server is busy, Prefer my computer; the wait and its end', () => {
  const busy = 'the server is busy';
  const full = 'your computer is offline';
  assert.equal(decide('off', busy, null, null).where, 'server');
  assert.equal(decide('busy', null, null, null).where, 'server');
  assert.deepEqual(decide('busy', busy, null, null), { where: 'mac', reason: busy });
  assert.equal(decide('busy', busy, full, null, 0).where, 'wait');
  assert.match(decide('busy', busy, full, null, 0).reason, /busy, and your computer is offline/);
  assert.equal(decide('busy', busy, full, null, 31 * 60_000, 30 * 60_000).where, 'server');
  assert.equal(decide('busy', busy, null, 'a Bot stays on the server').where, 'server', 'a task that needs the server never waits');
  assert.equal(decide('prefer', null, null, null).where, 'mac');
  assert.equal(decide('prefer', null, full, null).where, 'server');
  assert.equal(decide('prefer', busy, full, null).where, 'wait');
});

test('folder state from git status --porcelain=v2 --branch', () => {
  assert.deepEqual(parseFolder(null, null), { git: false, origin: false, changed: 0, ahead: 0, upstream: false });
  assert.deepEqual(parseFolder('# branch.oid abc\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +2 -0\n1 .M N... a\n? b\n', 'https://example.com/r.git\n'), { git: true, origin: true, changed: 2, ahead: 2, upstream: true });
  assert.deepEqual(parseFolder('# branch.head feat\n', ''), { git: true, origin: false, changed: 0, ahead: 0, upstream: false });
});

test('the wait note names the reason, the latest start and Start now', () => {
  assert.match(waitText('the server is busy, and your computer is offline', 30 * 60_000), /^Waiting for room: the server is busy, and your computer is offline\. .*after 30 min.*Start now/);
});

test('browser words: English and German, the first prompt and the new message', () => {
  for (const words of ['Fix the order of the list', 'the dashboard shows 0', 'use the server browser', 'log in to the portal', 'log into the portal', 'sign into your account', 'logging in to the portal', 'logged into the portal', 'signing in to the portal', 'signed into the portal', 'enter the SMS code', 'use login_otp',
    'Bitte im Portal anmelden', 'Die Anmeldung schlägt fehl', 'Einloggen und Rechnung holen', 'Kannst du das bestellen?', 'Die Bestellung prüfen',
    'Flug buchen', 'Buchung stornieren', 'Tickets kaufen', 'Im Browser öffnen', 'Auf der Webseite nachsehen', 'Passwort ändern', 'Captcha lösen'])
    assert.match(serverNeed(task({ prompt: words }), clean, true)!, /server browser/, words);
  // Word edges that know umlauts and other letters: no match inside a longer word.
  for (const words of ['Fix the ordering of imports', 'Buchungssystem refactoren', 'übersicht der Kaufentscheidung', 'Passwörter im Code entfernen', 'Logins zählen'])
    assert.equal(serverNeed(task({ prompt: words }), clean, true), null, words);
  // A session: the first prompt still counts.
  assert.match(serverNeed(task({ sessionId: 's', prompt: 'Sign in to Stripe' }), clean, true, 'now fix the test')!, /server browser/);
  // A session that drove the server browser stays.
  assert.match(serverNeed(task({ sessionId: 's' }), clean, true, 'go on', { ...NO_WORK, browser: true })!, /works in the server browser/);
});

test('browser words: logging into and signing into count as browser work too', () => {
  for (const words of ['Fix logging into Stripe', 'Debug signing into the portal'])
    assert.match(serverNeed(task({ prompt: words }), clean, true)!, /server browser/, words);
});

test('a folder that holds repositories (like ~/Source) may go; its touched checkouts must be pushed', () => {
  const holder: Folder = { git: false, origin: false, changed: 0, ahead: 0, upstream: false };
  const work = { ...NO_WORK, holdsRepos: true };
  // Not a repository and holds none: stays, as before.
  assert.match(serverNeed(task(), holder, true)!, /not a git repository/);
  // A new task: goes.
  assert.equal(serverNeed(task(), holder, true, '', work), null);
  // A session: only when every checkout it touched is pushed.
  const s = task({ sessionId: 's' });
  const pushed = { dir: '/h/Source/app-x', files: 3, folder: clean };
  assert.equal(serverNeed(s, holder, true, '', { ...work, checkouts: [pushed] }), null);
  assert.match(serverNeed(s, holder, true, '', { ...work, checkouts: [pushed, { ...pushed, dir: '/h/Source/app-y', folder: { ...clean, ahead: 1 } }] })!, /work in \/h\/Source\/app-y is not pushed/);
  assert.match(serverNeed(s, holder, true, '', { ...work, checkouts: [{ ...pushed, folder: { ...clean, changed: 2 } }] })!, /not pushed/);
  assert.match(serverNeed(s, holder, true, '', { ...work, checkouts: [{ ...pushed, folder: { ...clean, upstream: false } }] })!, /not pushed/);
  // Files edited outside git stay with the server; a folder outside git it only read does not hold it.
  assert.match(serverNeed(s, holder, true, '', { ...work, checkouts: [{ dir: '/h/Source', files: 1, folder: holder }] })!, /outside git/);
  assert.equal(serverNeed(s, holder, true, '', { ...work, checkouts: [{ dir: '/h/Source', files: 0, folder: holder }] }), null);
  // A removed worktree is no reason to stay.
  assert.equal(serverNeed(s, holder, true, '', { ...work, checkouts: [{ ...pushed, folder: null }] }), null);
  // A git folder's session: a worktree it added elsewhere counts too.
  assert.match(serverNeed(s, clean, true, '', { ...NO_WORK, checkouts: [{ ...pushed, folder: { ...clean, ahead: 2 } }] })!, /not pushed/);
});

test('usedBrowser: browser tools since the last move', () => {
  const tool = (name: string) => ({ kind: 'tool', name });
  assert.equal(usedBrowser([tool('Bash'), tool('Edit')]), false);
  assert.equal(usedBrowser([tool('mcp__browser__navigate_page')]), true);
  assert.equal(usedBrowser([tool('mcp__taskdesk__login_fill')]), true);
  assert.equal(usedBrowser([tool('mcp__browser__click'), { kind: 'activity', act: 'place', text: 'Moved to Laptop: the server is busy' }, tool('Bash')]), false);
});

test('workOf: a folder that holds repositories, the checkouts a session touched', async () => {
  const run = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'td-work-'));
  const origin = path.join(root, 'origin.git');
  run(root, 'init', '-q', '--bare', origin);
  const src = path.join(root, 'Source');
  const app = path.join(src, 'app');
  fs.mkdirSync(src);
  run(src, 'clone', '-q', origin, app);
  run(app, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'one');
  run(app, 'push', '-q', '-u', 'origin', 'HEAD');
  assert.equal(holdsRepositories(src), true);
  assert.equal(holdsRepositories(app), false);
  const holder = { git: false, origin: false, changed: 0, ahead: 0, upstream: false };
  const fresh = await workOf(null, { cwd: src, sessionId: null }, holder, []);
  assert.deepEqual(fresh, { checkouts: [], browser: false, holdsRepos: true });
  // The session edited a file in the app: its checkout is read; pushed and clean until the edit stays uncommitted.
  const edit = { kind: 'tool', name: 'Edit', file: path.join(app, 'a.txt') };
  fs.writeFileSync(path.join(app, 'a.txt'), 'x');
  const w = await workOf(null, { cwd: src, sessionId: 's' }, holder, [edit]);
  const c = w.checkouts.find((x) => x.dir === app)!;
  assert.equal(c.files, 1);
  assert.equal(c.folder?.changed, 1);
  assert.match(serverNeed(task({ sessionId: 's' }), holder, true, '', w)!, /not pushed/);
  fs.rmSync(root, { recursive: true, force: true });
});
