// Server Security's service side (securityguard.ts, the /api/server-security/* routes in routes/update.ts): settings
// with the same rules as root's, broker requests root can read, and when the bot is woken.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-guard-'));
const data = path.join(dir, 'data');
const state = path.join(dir, 'state');
fs.mkdirSync(path.join(data, 'events'), { recursive: true });
fs.mkdirSync(state, { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_BROWSER = 'off';
process.env.TASKDESK_RETRO = 'off';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
process.env.TASKDESK_SECURITY_STATUS = path.join(state, 'status.json');
process.env.TASKDESK_SECURITY_STATE = state;
const UNIT = path.join(dir, 'broker.path');
process.env.TASKDESK_SECURITY_BROKER_UNIT = UNIT;
const person = (id: string, admin: boolean) => ({ id, name: id, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin, git: { name: id, email: `${id}@example.com` }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' });
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('ann', true), person('bob', false)] }));

const g = await import('./securityguard.ts');
const store = await import('./store.ts');
const { callApi } = await import('./tools.ts');
// The root side's own rules, to check both sides agree (plain JS modules, no types).
const rootSettings = (await import(new URL('../scripts/server/securitysettings.mjs', import.meta.url).href)) as { normalize: (raw: unknown, now: number) => unknown };
const broker = (await import(new URL('../scripts/server/broker.mjs', import.meta.url).href)) as { parseRequest: (text: string, file: string) => unknown };
const ctx = (p: string) => ({ person: p, actor: { kind: 'person' as const, person: p } });
const NOW = 1_800_000_000_000;

test('settings: the service and root read every value the same way', () => {
  const cases: unknown[] = [
    null,
    'x',
    { mode: 'full', delayDays: 7, rebootWindow: '23:00-01:00', emergency: false, pausedUntil: NOW + 3_600_000 },
    { mode: 'root', delayDays: 2, rebootWindow: '25:00-01:00', emergency: 'no', pausedUntil: NOW + 30 * 86_400_000 },
    { mode: 'basic', rebootWindow: '04:00-04:00', pausedUntil: NOW - 1, chosenAt: 5, chosenBy: 'ann' },
    { mode: 'off', chosenBy: 'a b' },
  ];
  for (const c of cases) assert.deepEqual(g.normalizeSettings(c, NOW), rootSettings.normalize(c, NOW), JSON.stringify(c));
});

test('settingsPatch checks each field; a pause ends by itself', () => {
  assert.deepEqual(g.settingsPatch({ mode: 'full', delayDays: 3 }, NOW), { mode: 'full', delayDays: 3 });
  assert.match(g.settingsPatch({ mode: 'all' }) as string, /mode/);
  assert.match(g.settingsPatch({ delayDays: 5 }) as string, /delayDays/);
  assert.match(g.settingsPatch({ rebootWindow: '4-6' }) as string, /rebootWindow/);
  assert.match(g.settingsPatch({ pauseHours: 500 }) as string, /pauseHours/);
  assert.deepEqual(g.settingsPatch({ pauseHours: 2 }, NOW), { pausedUntil: NOW + 7_200_000 });
  assert.deepEqual(g.settingsPatch({ pauseHours: 0 }, NOW), { pausedUntil: 0 });
});

test('a request the service writes is one root accepts; odd arguments are refused before', () => {
  const r = g.actionRequest({ action: 'upgrade', args: { pkg: 'openssl' }, reason: 'CVE fixed upstream' });
  assert.equal(typeof r, 'object');
  const id = g.requestAction(r as Exclude<typeof r, string>, 'bot', 'ann');
  const file = path.join(data, 'security', 'requests', `${id}.json`);
  const parsed = broker.parseRequest(fs.readFileSync(file, 'utf8'), file) as Record<string, unknown>;
  assert.equal(parsed.action, 'upgrade');
  assert.equal(parsed.by, 'bot');
  assert.equal(parsed.person, 'td-ann', 'the Linux user');
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '640');
  fs.rmSync(file);
  assert.match(g.actionRequest({ action: 'shell', reason: 'xyz' }) as string, /action must be/);
  assert.match(g.actionRequest({ action: 'rescan' }) as string, /why/);
  assert.match(g.actionRequest({ action: 'upgrade', args: { pkg: { a: 1 } }, reason: 'xyz' }) as string, /short text/);
  assert.match(g.actionRequest({ action: 'upgrade', args: { 'a;b': 1 }, reason: 'xyz' }) as string, /bad argument/);
});

const finding = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: 'host', target: 'ubuntu', pkg: id, installed: '1', fixed: ['2'], severity: 'HIGH', cves: ['CVE-1'], cveCount: 1, kev: [], exposed: true, why: 'listens on 443/tcp', level: 'act', ...extra });
const scanOf = (at: number, findings: unknown[], ports: unknown[] = [], errors: string[] = []) => g.parseScan({ at, ok: !errors.length, errors, counts: {}, host: {}, ports, findings });

test('newsOf: only new act findings, newly open ports, new errors, and a stale scan once', () => {
  const s1 = scanOf(NOW, [finding('a'), finding('w', { level: 'watch' })], [{ proto: 'tcp', port: 443, exposure: 'open' }, { proto: 'tcp', port: 5432, exposure: 'blocked' }]);
  const one = g.newsOf(s1, null, NOW);
  assert.deepEqual(one.news?.act.map((f) => f.id), ['a']);
  assert.deepEqual(one.news?.ports, [], 'the first look does not list ports that were always open');
  assert.equal(g.newsOf(s1, one.seen, NOW).news, null, 'nothing new');
  const promoted = scanOf(NOW + 1, [finding('a', { kev: ['CVE-9'] })]);
  assert.deepEqual(g.newsOf(promoted, one.seen, NOW + 1).news?.act.map((f) => f.id), ['a'], 'an existing finding newly listed in KEV wakes the bot');
  const s2 = scanOf(NOW + 1, [finding('a'), finding('b', { kev: ['CVE-9'] })], [{ proto: 'tcp', port: 443, exposure: 'open' }, { proto: 'tcp', port: 8080, exposure: 'open' }], ['trivy failed']);
  const two = g.newsOf(s2, one.seen, NOW + 1);
  assert.deepEqual(two.news?.act.map((f) => f.id), ['b']);
  assert.deepEqual(two.news?.ports, ['tcp/8080']);
  assert.deepEqual(two.news?.errors, ['trivy failed']);
  assert.match(g.wakeText(two.news!), /KNOWN EXPLOITED HIGH b 1/);
  assert.match(g.wakeText(two.news!), /tcp\/8080/);
  const late = NOW + 4 * 3_600_000;
  const stale = g.newsOf(s2, two.seen, late);
  assert.equal(stale.news?.stale, true);
  assert.equal(g.newsOf(s2, stale.seen, late + 600_000).news, null, 'once per stale stretch');
});

test('an image finding keeps every name the image runs under, for the apps and the bot', () => {
  const s = scanOf(NOW, [finding('i', { kind: 'image', target: 'nginx:1 (debian 12)', image: 'nginx:1', images: ['nginx:1', 'web:prod'] })]);
  assert.deepEqual(s?.findings[0].images, ['nginx:1', 'web:prod']);
  assert.match(g.wakeText(g.newsOf(s, null, NOW).news!), /in image nginx:1, web:prod/);
});

test('newsOf wakes the bot once if no scan has run since enabling it', () => {
  const late = NOW + 4 * 3_600_000;
  assert.equal(g.newsOf(null, null, NOW, NOW).news, null, 'give the first scan time to run');
  const missing = g.newsOf(null, null, late, NOW);
  assert.equal(missing.news?.stale, true);
  assert.equal(g.newsOf(null, missing.seen, late + 1, NOW).news, null);
  const recovered = g.newsOf(scanOf(late + 2, [], [{ proto: 'tcp', port: 22, exposure: 'open' }]), missing.seen, late + 2, NOW);
  assert.equal(recovered.seen.staleSent, undefined);
  assert.equal(recovered.news, null, 'first real scan establishes port baseline after a missing-scan alert');
  assert.equal(g.newsOf(null, recovered.seen, late + 3, NOW).news, null, 'briefly missing report after a fresh scan');
});

test('the routes: settings by the person only, the bot made once, agents act as the bot, person-only steps become a card', async () => {
  assert.equal((await callApi(ctx('bob'), 'POST', '/api/server-security/settings', { mode: 'full' })).status, 403);
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'm', owner: 'ann' });
  const agent = { person: 'ann', actor: { kind: 'agent' as const, taskId: t.id, person: 'ann' }, via: t.id };
  const asked0 = await callApi(agent, 'POST', '/api/server-security/settings', { mode: 'full' });
  assert.equal(asked0.status, 202, 'an agent only puts the card with the three choices up');
  assert.equal(g.readGuardSettings().mode, 'off');
  const modeCard = store.getEvents(t.id).find((e) => e.kind === 'ask' && e.proposal?.kind === 'security-mode');
  assert.ok(modeCard && modeCard.kind === 'ask' && modeCard.options.length === 4 && /No guarantee/.test(modeCard.context ?? ''));
  assert.equal((await callApi(agent, 'POST', `/api/tasks/${t.id}/reply`, { text: 'guard-basic', askId: modeCard!.id })).status, 403, 'not the agent');
  assert.equal((await callApi(ctx('ann'), 'POST', `/api/tasks/${t.id}/reply`, { text: 'guard-basic', askId: modeCard!.id })).status, 200);
  assert.equal(g.readGuardSettings().mode, 'basic', 'the click chose');
  assert.equal(g.botTaskId(), null, 'no bot for the base layer');
  const on = await callApi(ctx('ann'), 'POST', '/api/server-security/settings', { mode: 'full', delayDays: 7 });
  assert.equal(on.status, 200);
  const guard = (on.body as { guard: { settings: { mode: string; delayDays: number; chosenBy: string }; bot: { taskId: string } | null } }).guard;
  assert.equal(guard.settings.mode, 'full');
  assert.equal(guard.settings.delayDays, 7);
  assert.equal(guard.settings.chosenBy, 'ann');
  const botId = guard.bot?.taskId;
  assert.ok(botId);
  const bot = store.getTask(botId!)!;
  assert.equal(bot.bot?.name, 'Server Security');
  assert.equal(bot.owner, 'ann');
  await callApi(ctx('ann'), 'POST', '/api/server-security/settings', { mode: 'full' });
  assert.equal(g.botTaskId(), botId, 'one bot');
  assert.equal((await callApi(agent, 'POST', '/api/server-security/action', { action: 'rescan', reason: 'check' })).status, 409, 'not installed yet');
  fs.writeFileSync(UNIT, '');
  const asked = await callApi(agent, 'POST', '/api/server-security/action', { action: 'rescan', reason: 'check again' });
  assert.equal(asked.status, 202);
  const id = (asked.body as { id: string }).id;
  const req = JSON.parse(fs.readFileSync(path.join(data, 'security', 'requests', `${id}.json`), 'utf8'));
  assert.equal(req.by, 'bot');
  assert.deepEqual((await callApi(agent, 'GET', `/api/server-security/action/${id}`)).body, { id, pending: true });
  fs.mkdirSync(path.join(state, 'results'), { recursive: true });
  fs.writeFileSync(path.join(state, 'results', `${id}.json`), JSON.stringify({ id, at: NOW, ok: true, action: 'rescan', message: 'scan started' }));
  assert.equal(((await callApi(agent, 'GET', `/api/server-security/action/${id}`)).body as { ok: boolean }).ok, true);
  const open = await callApi(agent, 'POST', '/api/server-security/action', { action: 'open-port', args: { port: 8080, proto: 'tcp' }, reason: 'the person wants it back' });
  assert.equal(open.status, 202);
  assert.equal((open.body as { asked: boolean }).asked, true);
  const card = store.getEvents(t.id).find((e) => e.kind === 'ask' && e.proposal?.kind === 'security-action');
  assert.ok(card, 'a card, no request');
  const mine = await callApi(ctx('ann'), 'POST', '/api/server-security/action', { action: 'open-port', args: { port: 8080, proto: 'tcp' }, reason: 'I want it back' });
  const mineReq = JSON.parse(fs.readFileSync(path.join(data, 'security', 'requests', `${(mine.body as { id: string }).id}.json`), 'utf8'));
  assert.equal(mineReq.by, 'person');
});

test('guardTick wakes the bot once per news, never while off or paused', async () => {
  const sent: string[] = [];
  const wake = async (_id: string, text: string) => void sent.push(text);
  fs.writeFileSync(path.join(state, 'scan.json'), JSON.stringify({ at: Date.now(), ok: true, errors: [], counts: {}, host: {}, ports: [], findings: [finding('x')] }));
  fs.rmSync(path.join(data, 'security', 'bot-seen.json'), { force: true });
  await callApi(ctx('ann'), 'POST', '/api/server-security/settings', { pauseHours: 1 });
  assert.equal(await g.guardTick(wake), false, 'paused');
  await callApi(ctx('ann'), 'POST', '/api/server-security/settings', { pauseHours: 0 });
  assert.equal(await g.guardTick(wake), true);
  assert.equal(await g.guardTick(wake), false);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /HIGH x 1 in ubuntu/);
  await callApi(ctx('ann'), 'POST', '/api/server-security/settings', { mode: 'basic' });
  fs.rmSync(path.join(data, 'security', 'bot-seen.json'), { force: true });
  assert.equal(await g.guardTick(wake), false, 'base layer only: no bot');
});

test('wantsUpdateOffer: a server from before Server Security is asked once, only while nobody chose (#5178)', () => {
  const off = g.normalizeSettings({});
  const base = { installed: true, settings: off, offered: false, setupDone: true, declined: false };
  assert.equal(g.wantsUpdateOffer(base), true, 'updated from 0.5: the old hardening is done, nobody chose a mode');
  assert.equal(g.wantsUpdateOffer({ ...base, offered: true }), false, 'once');
  assert.equal(g.wantsUpdateOffer({ ...base, installed: false }), false, 'the root side is not there yet');
  assert.equal(g.wantsUpdateOffer({ ...base, setupDone: false }), false, 'a server still in its setup: the setup asks');
  assert.equal(g.wantsUpdateOffer({ ...base, declined: true }), false, 'an admin said they take care of it');
  assert.equal(g.wantsUpdateOffer({ ...base, settings: g.normalizeSettings({ mode: 'off', chosenAt: NOW }) }), false, 'chose off');
  assert.equal(g.wantsUpdateOffer({ ...base, settings: g.normalizeSettings({ mode: 'basic', chosenAt: NOW }) }), false, 'already on');
});

test('offerToUpdatedServer: the card goes into the admin\'s setup chat once, else into a chat of its own (#5178)', async () => {
  fs.writeFileSync(UNIT, '');
  const setupItems = path.join(data, 'people', 'ann', 'setup-items.json');
  fs.mkdirSync(path.dirname(setupItems), { recursive: true });
  const setup = store.createTask({ prompt: 'setup', cwd: dir, model: 'm', owner: 'ann' });
  store.updateTask(setup.id, { status: 'input' });
  fs.writeFileSync(setupItems, JSON.stringify({ skipped: {}, done: { security: { by: 'agent', at: 1 } }, task: setup.id }));
  const sec = path.join(dir, 'offer-1');
  store.updateTask(setup.id, { busy: true });
  assert.equal(await g.offerToUpdatedServer(sec), null, 'its agent is at work: next tick');
  assert.equal(fs.existsSync(path.join(sec, 'offered.json')), false);
  store.updateTask(setup.id, { busy: false });
  assert.equal(await g.offerToUpdatedServer(sec), setup.id);
  const cards = store.getEvents(setup.id).filter((e) => e.kind === 'ask' && e.proposal?.kind === 'security-mode');
  assert.equal(cards.length, 1);
  assert.equal(store.getTask(setup.id)?.status, 'input', 'in Needs you');
  assert.equal(await g.offerToUpdatedServer(sec), null, 'never twice');
  const card = cards[0]!;
  assert.equal((await callApi(ctx('ann'), 'POST', `/api/tasks/${setup.id}/reply`, { text: 'guard-no', askId: card.id })).status, 200, 'Not now ends it');
  assert.equal(await g.offerToUpdatedServer(sec), null);

  // The setup chat is gone: a chat of its own, owned by the admin.
  store.updateTask(setup.id, { status: 'archived' });
  const sec2 = path.join(dir, 'offer-2');
  const id = await g.offerToUpdatedServer(sec2);
  assert.ok(id && id !== setup.id);
  assert.equal(store.getTask(id!)?.title, g.OFFER_TITLE);
  assert.equal(store.getTask(id!)?.owner, 'ann');
  const evs = store.getEvents(id!);
  assert.ok(evs.some((e) => e.kind === 'ask' && e.proposal?.kind === 'security-mode'));
  const intro = evs.findIndex((e) => e.kind === 'assistant' && e.text === g.OFFER_INTRO);
  assert.ok(intro >= 0 && intro < evs.findIndex((e) => e.kind === 'ask'), 'a line above the card says why it is there');

  // Declined in the setup, or a mode already chosen: nothing.
  fs.writeFileSync(setupItems, JSON.stringify({ skipped: {}, done: { security: { by: 'agent', at: 1 } }, declined: { security: 1 } }));
  assert.equal(await g.offerToUpdatedServer(path.join(dir, 'offer-3')), null);
  fs.writeFileSync(setupItems, JSON.stringify({ skipped: {}, done: { security: { by: 'agent', at: 1 } } }));
  const sec4 = path.join(dir, 'offer-4');
  fs.mkdirSync(sec4, { recursive: true });
  fs.writeFileSync(path.join(sec4, 'settings.json'), JSON.stringify({ mode: 'basic', chosenAt: Date.now() }));
  assert.equal(await g.offerToUpdatedServer(sec4), null);
});
