// The move from the person's computer to their new server at the join (joinhandover.ts, routes/joinhandover.ts) and
// the name that follows at once (Bug B: the server's tour proposed "Admin", the person typed their name, the corner
// still said "Admin"). Server mode with people.json, as mesh-first.sh sets it up: the first person is "Admin".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-joinhandover-'));
const data = path.join(dir, 'data');
fs.mkdirSync(path.join(data, 'events'), { recursive: true });
// A Claude token exported in the shell that runs the tests would count as the server's Claude login.
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_BROWSER = 'off';
process.env.TASKDESK_RETRO = 'off';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
process.env.TASKDESK_PEOPLE_HOME = path.join(dir, 'home');
process.env.TASKDESK_SECURITY_STATUS = path.join(dir, 'no-security.json');
process.env.TASKDESK_SIGNIN_WAIT_MS = '300';
process.env.TASKDESK_SECRETS_DIR = path.join(dir, 'secrets');
process.env.TASKDESK_SETUP_TMP = fs.mkdtempSync(path.join(dir, 'shm-'));
const person = (id: string, name: string, admin: boolean) => ({ id, name, logins: [`${id}@taskdesk.invalid`], linuxUser: `td-${id}`, admin, git: { name, email: `${id}@example.com` }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' });
const PEOPLE = path.join(data, 'people.json');
fs.writeFileSync(PEOPLE, JSON.stringify({ people: [person('admin', 'Admin', true), person('kim', 'Kim', false)] }));
fs.chmodSync(PEOPLE, 0o640);

const store = await import('./store.ts');
const { callApi } = await import('./tools.ts');
const { getSettings, saveSettings } = await import('./settings.ts');
const { loadTour } = await import('./onboarding.ts');
const { loadStored } = await import('./setupitems.ts');
const j = await import('./joinhandover.ts');
const signin = await import('./movedsignin.ts');
// Anthropic's profile, without the network: setup-tokens may not read it (403), one fake token names another account.
const OTHER = `sk-ant-oat01-${'o'.repeat(40)}`;
(await import('./accounts.ts'))._setProfileFetch((async (_u: unknown, init?: { headers?: Record<string, string> }) =>
  init?.headers?.Authorization === `Bearer ${OTHER}` ? new Response(JSON.stringify({ account: { email: 'someone-else@example.com' } })) : new Response('{}', { status: 403 })) as never);
// The sign-ins after the move, without `claude` or a terminal as a Linux user: Claude's flow cannot start here, GitHub
// shows its code and waits.
const ghExits: ((code: number) => void)[] = [];
signin._setSignInDeps({
  claude: async () => {
    throw new Error('no claude here');
  },
  github: (o) => {
    ghExits.push(o.onExit);
    return { output: () => 'Open https://github.com/login/device\r\nYour one-time code: ABCD-1234\r\n' };
  },
});
const ctx = (p: string) => ({ person: p, actor: { kind: 'person' as const, person: p } });
const agent = (p: string, taskId: string) => ({ person: p, actor: { kind: 'agent' as const, taskId, person: p } });
const nameIn = (id: string) => JSON.parse(fs.readFileSync(PEOPLE, 'utf8')).people.find((p: { id: string }) => p.id === id);

test('Bug B: a new name goes into people.json, /api/me follows at once', async () => {
  const before = await callApi(ctx('admin'), 'GET', '/api/me');
  assert.equal((before.body as { name: string }).name, 'Admin');
  // The first start no longer asks for the name (the setup agent does, through Settings › name).
  const r = await callApi(ctx('admin'), 'POST', '/api/settings', { name: 'Sina' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(nameIn('admin').name, 'Sina');
  assert.equal(nameIn('admin').git.name, 'Sina', 'a git name that was the old name follows');
  assert.equal(fs.statSync(PEOPLE).mode & 0o777, 0o640, 'the file keeps its mode');
  assert.equal(((await callApi(ctx('admin'), 'GET', '/api/me')).body as { name: string }).name, 'Sina');
  assert.equal(getSettings('admin').name, 'Sina');
  assert.equal(nameIn('kim').name, 'Kim', 'other people stay');
});

test('Bug B: Settings › name works for a person who is not an admin too; a bad name is refused', async () => {
  const r = await callApi(ctx('kim'), 'POST', '/api/settings', { name: 'Kimberly' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(nameIn('kim').name, 'Kimberly');
  assert.equal(((await callApi(ctx('kim'), 'GET', '/api/me')).body as { name: string }).name, 'Kimberly');
  assert.equal((await callApi(ctx('kim'), 'POST', '/api/settings', { name: 'two\nlines' })).status, 400);
  // Not another person's name (in any case or with invisible characters), not one that reads like Dreamshift, not by an agent.
  assert.equal((await callApi(ctx('kim'), 'POST', '/api/settings', { name: 'SI\u200bNA' })).status, 400);
  assert.equal((await callApi(ctx('kim'), 'POST', '/api/settings', { name: 'Admin' })).status, 400);
  assert.equal((await callApi(agent('kim', 'x1'), 'POST', '/api/settings', { name: 'Kim Agent' })).status, 403);
  // The tour has no name step any more: refused either way (403 for an agent, 404 for the step).
  assert.ok([403, 404].includes((await callApi(agent('kim', 'x1'), 'POST', '/api/onboarding', { step: 'hello', action: 'done', value: 'Kim Agent' })).status));
  assert.equal(nameIn('kim').name, 'Kimberly');
});

const bundle = (over: Record<string, unknown> = {}) => ({
  v: 1,
  id: 'move-0000001',
  from: 'sinas-laptop',
  name: 'Sina',
  settings: { language: 'de', routeMode: 'quality', keepAwake: true },
  tour: { marks: { hello: { state: 'done', by: 'person', at: 1, value: 'Sina' }, model: { state: 'done', by: 'person', at: 2 } }, finishedAt: 3, finishedBy: 'person' },
  onboardedAt: 3,
  items: { done: { model: { by: 'person', at: 2 }, place: { by: 'agent', at: 4 } }, skipped: { whatsapp: 5 }, declined: {} },
  task: {
    title: 'Set up Dreamshift',
    events: [
      { kind: 'user', text: 'I want agents for my web shop.' },
      { kind: 'tool', name: 'Bash', input: { command: 'ls /Users/sina' } },
      { kind: 'assistant', text: 'Let us set up your own server.' },
      { kind: 'ask', question: 'Create your server?', options: [{ label: 'Create my server' }] },
    ],
  },
  logins: { claude: 'sina@example.com', github: 'sina-gh' },
  kit: null,
  git: null,
  ...over,
});

test('the server takes the move: tour done, settings and checklist marks, the setup session goes on with its chat', async () => {
  fs.writeFileSync(PEOPLE, JSON.stringify({ people: [person('admin', 'Admin', true), person('kim', 'Kimberly', false)] }));
  (await import('./people.ts')).reloadPeople();
  assert.equal(getSettings('admin').onboardedAt, null, 'a fresh server: its tour has not run');
  const r = await callApi(ctx('admin'), 'POST', '/api/join-handover', { bundle: bundle() });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const res = r.body as { task: string; moved: string[]; signIn: { id: string }[]; failed: string[] };
  assert.ok(res.task);
  assert.deepEqual(res.signIn.map((s) => s.id), ['claude', 'github']);
  assert.deepEqual(res.failed, []);
  // The name, the settings that move (keep awake does not), the tour.
  assert.equal(nameIn('admin').name, 'Sina');
  const s = getSettings('admin') as unknown as Record<string, unknown>;
  assert.equal(s.language, 'de');
  assert.equal(s.routeMode, 'quality');
  assert.notEqual(s.onboardedAt, null, 'the tour counts as done: it does not start again');
  const tour = loadTour('admin');
  assert.ok(tour.finishedAt);
  assert.equal(tour.marks.model?.note, 'on your computer');
  assert.equal(tour.marks.hello?.note, 'on your computer', 'every mark of the computer says where it was made');
  assert.equal(tour.task, res.task);
  // The checklist: the computer's marks, not the place item (that is the server itself).
  const st = loadStored('admin');
  assert.ok(st.done.model);
  assert.equal(st.done.place, undefined);
  assert.equal(st.skipped.whatsapp, 5);
  assert.equal(st.task, res.task);
  // The setup session: the chat so far (no tool calls), then the note that says where it is, as the first line.
  const t = store.getTask(res.task)!;
  assert.equal(t.owner, 'admin');
  const evs = store.getEvents(res.task);
  const users = evs.filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text);
  assert.equal(users[0], 'I want agents for my web shop.');
  assert.ok(evs.some((e) => e.kind === 'assistant' && e.text === 'Let us set up your own server.'));
  assert.ok(evs.some((e) => e.kind === 'ask' && e.answered));
  assert.ok(!JSON.stringify(evs).includes('/Users/sina'), 'tool calls of the computer stay there');
  const note = users.find((u) => u.startsWith('Moved from sinas-laptop'));
  assert.ok(note, 'the moved session says where it is');
  assert.match(note!, /never start it again/);
  assert.match(note!, /Claude \(sina@example\.com\)/);
  assert.match(note!, /taskdesk github login/);
  // The same bundle again: the first answer, nothing twice.
  const again = await callApi(ctx('admin'), 'POST', '/api/join-handover', { bundle: bundle() });
  assert.deepEqual(again.body, r.body);
  assert.equal(store.listTasks().filter((x) => x.title === t.title).length, 1);
  assert.deepEqual((await callApi(ctx('admin'), 'GET', '/api/join-handover')).body && ((await callApi(ctx('admin'), 'GET', '/api/join-handover')).body as { result: unknown }).result, r.body);
});

test('only the person\'s own app moves a setup: agents get 403, a broken bundle 400, the bundle route is the computer\'s', async () => {
  assert.equal((await callApi(agent('admin', 'x1'), 'POST', '/api/join-handover', { bundle: bundle({ id: 'move-0000002' }) })).status, 403);
  assert.equal((await callApi(ctx('admin'), 'POST', '/api/join-handover', { bundle: { v: 9 } })).status, 400);
  assert.equal((await callApi(ctx('admin'), 'POST', '/api/join-handover', { bundle: bundle({ id: 'x' }) })).status, 400);
  assert.equal((await callApi(ctx('admin'), 'GET', '/api/join-handover/bundle')).status, 404);
});

test('a server set up before keeps its own name and tour; the chat still moves', async () => {
  const r = await callApi(ctx('kim'), 'POST', '/api/onboarding', { action: 'finish', then: 'none' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const before = getSettings('kim').onboardedAt;
  assert.notEqual(before, null);
  const m = await callApi(ctx('kim'), 'POST', '/api/join-handover', { bundle: bundle({ id: 'move-kim-0001', name: 'Someone' }) });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.equal(nameIn('kim').name, 'Kimberly');
  assert.equal(getSettings('kim').onboardedAt, before);
  assert.ok((m.body as { task: string }).task);
});

test('a join from the first screen, before the computer\'s tour ran: the server\'s own tour starts', async () => {
  fs.writeFileSync(PEOPLE, JSON.stringify({ people: [person('admin', 'Admin', true), person('kim', 'Kimberly', false), person('lea', 'Lea', false)] }));
  (await import('./people.ts')).reloadPeople();
  assert.equal(getSettings('lea').onboardedAt, null);
  const early = bundle({ id: 'move-lea-0001', name: 'Lea', tour: { marks: {} }, onboardedAt: null, task: null, logins: { claude: null, github: null } });
  const r = await callApi(ctx('lea'), 'POST', '/api/join-handover', { bundle: early });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(getSettings('lea').onboardedAt, null, 'the tour did not run anywhere: it starts on the server');
  assert.equal(loadTour('lea').finishedAt, undefined);
  assert.ok((r.body as { moved: string[] }).moved.includes('the setup checklist'));
  assert.ok(!(r.body as { moved: string[] }).moved.some((m) => m.includes('welcome tour')));
});

test('pure: the tour finishes only when it finished on a side', () => {
  assert.equal(j.mergedTour({ marks: {} }, { marks: {} }).finishedAt, undefined);
  assert.equal(j.mergedTour({ marks: {} }, { marks: {}, finishedAt: 5, finishedBy: 'agent' }).finishedAt, 5);
  assert.equal(j.mergedTour({ marks: {}, finishedAt: 7 }, null).finishedAt, 7);
  assert.equal(j.tourDoneThere({ tour: { marks: {} }, onboardedAt: null }), false);
  assert.equal(j.tourDoneThere({ tour: { marks: {} }, onboardedAt: 3 }), true);
  assert.equal(j.tourDoneThere({ tour: { marks: {}, finishedAt: 3 }, onboardedAt: null }), true);
});

test('a completed computer tour carries preferences into Cloud and the hosted tour still starts', async (t) => {
  const old = process.env.TASKDESK_CLOUD_URL;
  process.env.TASKDESK_CLOUD_URL = 'https://cloud.example.com';
  t.after(() => { if (old === undefined) delete process.env.TASKDESK_CLOUD_URL; else process.env.TASKDESK_CLOUD_URL = old; });
  const moved = bundle({ id: 'move-lea-cloud', name: 'Lea', settings: { features: { developer: true } }, task: null });
  const r = await callApi(ctx('lea'), 'POST', '/api/join-handover', { bundle: moved });
  assert.equal(r.status, 200);
  assert.equal(getSettings('lea').features.developer, true);
  assert.equal(getSettings('lea').onboardedAt, null);
  const view = (await callApi(ctx('lea'), 'GET', '/api/onboarding')).body as { cloudWelcome?: true; current: string };
  assert.equal(view.cloudWelcome, true);
  assert.equal(view.current, 'hello');
});

test('pure: a cut message never ends on half an emoji', () => {
  // A long message cut right after the first half of an emoji: the moved chat goes to the new server's agent, and a
  // lone half is not text (strict model APIs refuse it).
  const long = `${'a'.repeat(19_999)}😀 and more`;
  const ev = j.movedEvents([{ kind: 'user', text: long }, { kind: 'ask', question: `${'q'.repeat(1_999)}😀?`, options: [] }] as never);
  const user = (ev[0] as { text: string }).text;
  assert.ok(user.isWellFormed(), 'no lone surrogate at the cut');
  assert.equal(user, `${'a'.repeat(19_999)}…`);
  assert.ok((ev[1] as { question: string }).question.isWellFormed());
});

test('pure: events, settings, items, the note', () => {
  const many = [{ kind: 'user', text: 'goal' }, ...Array.from({ length: 500 }, (_, i) => ({ kind: 'assistant', text: `a${i}` }))] as never;
  const ev = j.movedEvents(many);
  assert.equal(ev.length, 400);
  assert.deepEqual(ev[0], { kind: 'user', text: 'goal' });
  assert.equal((ev.at(-1) as { text: string }).text, 'a499');
  assert.deepEqual(j.movedSettings({ language: 'en', keepAwake: true, defaultModel: 'x' }), { language: 'en' });
  const b = j.checkBundle(bundle());
  assert.ok(typeof b !== 'string');
  assert.equal(j.kitImport(b as never), null);
  const note = j.movedNote({ name: 'Sina Example', from: 'laptop', result: { moved: ['your name (Sina)'], signIn: [{ id: 'claude', account: null }], failed: [] }, claudeReady: true, githubReady: false, security: true });
  assert.match(note.split('\n')[0], /^Moved from laptop to this server/);
  assert.doesNotMatch(note, /⇧A › Add account/, 'Claude is ready here: no sign-in line');
  assert.match(note, /POST \/api\/server-security/);
  // #1282: the first person of a new server is "Admin" until they say their name: the note never calls them that.
  const admin = j.movedNote({ name: 'Admin', from: 'laptop', result: { moved: [], signIn: [], failed: [] }, claudeReady: true, githubReady: false, security: false });
  assert.doesNotMatch(admin, /Admin/);
  assert.match(admin, /the person set up Dreamshift on laptop/);
});

test('connectors, memory and CLAUDE.md go through the kit as the person; its report becomes the lines', async () => {
  const { setKitRunner } = await import('./computerimport.ts');
  const seen: { person: string | null; args: string[]; stdin: string }[] = [];
  setKitRunner(async (p, args, stdin) => {
    seen.push({ person: p, args, stdin });
    return { parts: { connectors: { state: 'done', detail: '2 connectors, 1 key' }, memory: { state: 'failed', detail: 'too big' } } };
  });
  try {
    const kit = { v: 1, connectors: { list: [{ name: 'linear' }], keys: { LINEAR_KEY: 'sk-secret-value' } }, memory: { files: [] } };
    const r = await callApi(ctx('admin'), 'POST', '/api/join-handover', { bundle: bundle({ id: 'move-kit-00001', task: null, kit, git: { name: 'Sina E', email: 's@example.com' } }) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].person, 'admin');
    assert.deepEqual(seen[0].args, ['_import-from-computer']);
    const input = JSON.parse(seen[0].stdin);
    assert.equal(input.connectors.keys.LINEAR_KEY, 'sk-secret-value', 'the keys reach the kit (the key store), nothing else');
    assert.deepEqual(input.git, { name: 'Sina E', email: 's@example.com' });
    const body = r.body as { task: string | null; moved: string[]; failed: string[] };
    assert.equal(body.task, null);
    assert.ok(body.moved.includes('connectors and their keys (2 connectors, 1 key)'));
    assert.deepEqual(body.failed, ['memory: too big']);
    // Never stored or answered: the result file and the answer hold no key.
    assert.ok(!JSON.stringify(body).includes('sk-secret-value'));
    assert.ok(!fs.readFileSync(path.join(data, 'people', 'admin', 'join-handover.json'), 'utf8').includes('sk-secret-value'));
  } finally {
    setKitRunner(null);
  }
});

test('pure: Dreamshift\'s own cards (a bug report offer) stay on the computer', () => {
  const ev = j.movedEvents([{ kind: 'user', text: 'hi' }, { kind: 'ask', question: 'Report this error to the Dreamshift team?', options: [], proposal: { kind: 'bug', report: 'br_1' } }, { kind: 'ask', question: 'Create your server?', options: [] }] as never);
  assert.deepEqual(ev.map((e) => e.kind), ['user', 'ask']);
});

const TOKEN = `sk-ant-oat01-${'a'.repeat(40)}`;

test('the sign-ins: a setup-token account of the computer moves (no click); GitHub gets one card with its code', async () => {
  const r = await callApi(ctx('kim'), 'POST', '/api/join-handover', {
    bundle: bundle({ id: 'move-tokens-01', claudeTokens: [{ email: 'Kim@Example.com', plan: 'Max', token: TOKEN }, { email: 'bad@example.com', token: 'not-a-claude-token-at-all-xx' }, { email: 'claimed@example.com', token: OTHER }], logins: { claude: 'kim@example.com', github: 'kim-gh' } }),
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const res = r.body as { task: string; moved: string[]; failed: string[] };
  assert.ok(res.moved.includes('your Claude account kim@example.com (no sign-in needed)'));
  assert.deepEqual(res.failed, ['Claude account bad@example.com: not a Claude token', 'Claude account claimed@example.com: its token belongs to another account']);
  const reg = JSON.parse(fs.readFileSync(path.join(data, 'accounts.json'), 'utf8'));
  const acc = reg.accounts.find((a: { email: string }) => a.email === 'kim@example.com');
  assert.equal(acc.owner, 'kim', 'the person\'s own account');
  // Their private subscription: no teammate's task may use it (or get its token in their session).
  assert.deepEqual(acc.sharedWith, [], 'shared with nobody');
  assert.equal(acc.plan, 'Max');
  // Never in the answer, the result file or the chat.
  assert.ok(!JSON.stringify(r.body).includes(TOKEN));
  assert.ok(!fs.readFileSync(path.join(data, 'people', 'kim', 'join-handover.json'), 'utf8').includes(TOKEN));
  assert.ok(!JSON.stringify(store.getEvents(res.task)).includes(TOKEN));
  // The same account again: known, not twice.
  const again = await callApi(ctx('kim'), 'POST', '/api/join-handover', { bundle: bundle({ id: 'move-tokens-02', task: null, claudeTokens: [{ email: 'kim@example.com', token: TOKEN }] }) });
  assert.ok(!(again.body as { moved: string[] }).moved.some((m) => m.includes('Claude account')));
  // GitHub: the card comes into the moved session within a moment (the move answered already).
  let card: { question: string; context?: string; links: { url: string }[]; signIn?: { github?: { code: string; state: string }; claude?: unknown }; answered?: boolean } | undefined;
  for (let i = 0; i < 40 && !card; i++) {
    await new Promise((ok) => setTimeout(ok, 50));
    card = store.getEvents(res.task).find((e) => e.kind === 'ask' && (e as { signIn?: unknown }).signIn) as never;
  }
  assert.ok(card, 'one sign-in card');
  assert.equal(card!.question, 'Connect GitHub on your server');
  assert.equal(card!.signIn?.github?.code, 'ABCD-1234');
  assert.equal(card!.signIn?.claude, undefined, 'Claude is ready here: not on the card');
  assert.ok(card!.links.some((l) => l.url === 'https://github.com/login/device'));
  assert.match(card!.context ?? '', /ABCD-1234/);
  const note = store.getEvents(res.task).find((e) => e.kind === 'user' && /^Moved from/.test((e as { text: string }).text)) as { text: string };
  assert.match(note.text, /Never repeat it/);
  // Authorized on github.com: the login command ends, the card is answered.
  ghExits.at(-1)!(0);
  const after = store.getEvents(res.task).find((e) => e.id === (card as unknown as { id: string }).id) as { answered?: boolean };
  assert.equal(after.answered, true);
});

test('the Claude code typed into the sign-in card goes to the sign-in, never to the agent', async () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus', owner: 'kim' } as never);
  const ask = store.addEvent(t.id, { ...signin.signInCard({ from: 'laptop', claude: { url: 'https://claude.ai/oauth/x', email: 'kim@example.com' }, github: null }), } as never);
  store.patchEvent(t.id, ask.id, { signIn: { claude: { flow: 'no-such-flow', email: 'kim@example.com', state: 'open' } } } as never);
  const code = `abcdefghij0123456789ABCDEFGHIJ#state-xyz`;
  const users = () => store.getEvents(t.id).filter((e) => e.kind === 'user').length;
  const before = users();
  const r = await callApi(ctx('kim'), 'POST', `/api/tasks/${t.id}/reply`, { text: code, askId: ask.id });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.match(String((r.body as { error: string }).error), /No such sign-in/);
  assert.equal(users(), before, 'the code is no message of the chat');
  assert.ok(!JSON.stringify(store.getEvents(t.id)).includes(code));
  // Not for the card: a short message without the card's id, and any agent.
  assert.equal(signin.claudeCodeReply(ctx('kim'), t.id, undefined, 'ok, done'), null);
  assert.equal(signin.claudeCodeReply(agent('kim', t.id), t.id, ask.id, code), null);
});

test('pure: the sign-in card and GitHub\'s code', () => {
  assert.equal(signin.githubCodeOf('\x1b[1m! First copy your one-time code: 9F3A-77QK\x1b[0m'), '9F3A-77QK');
  assert.equal(signin.githubCodeOf('nothing yet'), null);
  const both = signin.signInCard({ from: 'laptop', claude: { url: 'https://claude.ai/x', email: 'a@example.com' }, github: { code: 'AAAA-BBBB' } });
  assert.equal(both.question, 'Connect Claude and GitHub on your server');
  assert.deepEqual(both.links.map((l) => l.label), ['Sign in to Claude', 'Connect GitHub']);
  assert.ok(both.input, 'a field for Claude\'s code');
  assert.match(both.context ?? '', /1\. \*\*Claude\*\*[\s\S]*2\. \*\*GitHub\*\*[\s\S]*`AAAA-BBBB`/);
  const gh = signin.signInCard({ from: 'laptop', github: { code: 'AAAA-BBBB' } });
  assert.equal(gh.input, undefined);
  const b = j.checkBundle(bundle({ claudeTokens: [{ email: 'x@example.com', token: 'has space in it and is long' }, { email: 'nope', token: TOKEN }, ...Array.from({ length: 9 }, (_, i) => ({ email: `p${i}@example.com`, token: TOKEN }))] }));
  assert.ok(typeof b !== 'string');
  assert.equal((b as { claudeTokens: unknown[] }).claudeTokens.length, 3, 'at most 5 looked at, bad ones dropped');
  assert.deepEqual(j.checkBundle(bundle({ claudeTokens: 'x' })) && (j.checkBundle(bundle({ claudeTokens: 'x' })) as { claudeTokens: unknown[] }).claudeTokens, []);
});

// A stand-in for `claude setup-token` (as in tokenstore.test.ts): a link, then the token for the right code.
function fakeClaude(): string {
  const bin = path.join(dir, 'fake-claude');
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
if (process.argv[2] !== 'setup-token') process.exit(9);
process.stdout.write('Use the url below\\r\\nhttps://claude.ai/oauth/authorize?client_id=x&state=s\\r\\nPaste code here if prompted > ');
process.stdin.setRawMode?.(true);
let buf = '';
process.stdin.on('data', (d) => {
  const s = String(d);
  if (s !== '\\r') { buf += s; return; }
  if (buf.trim() === 'good#code-123') { process.stdout.write('\\r\\nToken: ${TOKEN.replace('a'.repeat(40), 'b'.repeat(40))}\\r\\n'); setTimeout(() => process.exit(0), 50); }
  buf = '';
});
`,
    { mode: 0o755 },
  );
  return bin;
}

test('the Claude sign-in after the move: one card, the pasted code goes to the flow, the account is owned by the person and shared with nobody', async () => {
  // Restrict kim's earlier moved account so admin has no usable Claude account yet for this sign-in card test.
  await callApi(ctx('admin'), 'POST', '/api/accounts/kim-example-com/sharing', { sharedWith: [] });
  const before = process.env.TASKDESK_CLAUDE;
  process.env.TASKDESK_CLAUDE = fakeClaude();
  signin._setSignInDeps({ github: (o) => (ghExits.push(o.onExit), { output: () => 'Your one-time code: WXYZ-9876' }) });
  try {
    const r = await callApi(ctx('admin'), 'POST', '/api/join-handover', { bundle: bundle({ id: 'move-claude-01', logins: { claude: 'own@example.com', github: 'sina-gh' } }) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const task = (r.body as { task: string }).task;
    type Card = { id: string; question: string; links: { label: string; url: string }[]; input?: unknown; signIn?: { claude?: { state: string }; github?: { state: string } }; answered?: boolean; closed?: string };
    const cardOf = () => store.getEvents(task).find((e) => e.kind === 'ask' && (e as Card).signIn) as Card | undefined;
    for (let i = 0; i < 100 && !cardOf(); i++) await new Promise((ok) => setTimeout(ok, 50));
    const card = cardOf()!;
    assert.equal(card.question, 'Connect Claude and GitHub on your server');
    assert.ok(card.links.some((l) => l.url === 'https://claude.ai/oauth/authorize?client_id=x&state=s'));
    assert.ok(card.input);
    const sent = await callApi(ctx('admin'), 'POST', `/api/tasks/${task}/reply`, { text: 'good#code-123', askId: card.id });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    for (let i = 0; i < 100 && cardOf()?.signIn?.claude?.state === 'open'; i++) await new Promise((ok) => setTimeout(ok, 50));
    assert.equal(cardOf()!.signIn?.claude?.state, 'done');
    const acc = JSON.parse(fs.readFileSync(path.join(data, 'accounts.json'), 'utf8')).accounts.find((a: { email: string }) => a.email === 'own@example.com');
    assert.equal(acc.owner, 'admin', 'the person\'s own subscription');
    assert.deepEqual(acc.sharedWith, [], 'shared with nobody');
    assert.ok(!JSON.stringify(store.getEvents(task)).includes('good#code-123'), 'the code is in no chat event');
    assert.equal(cardOf()!.answered, undefined, 'GitHub still open');
    ghExits.at(-1)!(0);
    assert.equal(cardOf()!.answered, true);
  } finally {
    process.env.TASKDESK_CLAUDE = before;
    signin._setSignInDeps({ claude: async () => { throw new Error('no claude here'); }, github: (o) => (ghExits.push(o.onExit), { output: () => 'Your one-time code: ABCD-1234' }) });
  }
});

test('a broken bundle is a 400, the same move twice at once is applied once, error text carries no value', async () => {
  const odd = await callApi(ctx('kim'), 'POST', '/api/join-handover', { bundle: bundle({ id: 'move-odd-0001', task: { title: 'x', events: [null, 5, { kind: 'user' }] } }) });
  assert.ok(odd.status === 200 || odd.status === 400, `not a 500: ${odd.status} ${JSON.stringify(odd.body)}`);
  const b = bundle({ id: 'move-twice-01' });
  const [a1, a2] = await Promise.all([callApi(ctx('kim'), 'POST', '/api/join-handover', { bundle: b }), callApi(ctx('kim'), 'POST', '/api/join-handover', { bundle: b })]);
  assert.equal(a1.status, 200, JSON.stringify(a1.body));
  assert.deepEqual(a1.body, a2.body);
  assert.equal(store.listTasks().filter((t) => t.id === (a1.body as { task: string }).task).length, 1);
  const { safeDetail } = await import('./routes/joinhandover.ts');
  assert.equal(safeDetail('too big'), 'too big');
  assert.equal(safeDetail('2 connectors, 1 key'), '2 connectors, 1 key');
  // Fake keys made at run time, so the secret scan does not read them as real ones.
  const lin = ['lin', 'api'].join('_');
  for (const leak of [`bad key LINEAR_KEY=${lin}_abcdef123456`, 'refused "sk-secret-value"', `token: ${['sk', 'ant', 'oat01'].join('-')}-abcdefghijklmnop1234`, `oops ${lin}_9f8e7d6c5b4a39281`]) {
    const out = safeDetail(leak);
    assert.ok(!/abcdef123456|sk-secret-value|abcdefghijklmnop1234|9f8e7d6c5b4a39281/.test(out), `${leak} → ${out}`);
  }
  assert.ok(safeDetail('x'.repeat(500)).length <= 160);
});

test('fresh server person completing join handover with a finished tour sets brandRevealed to true (#5180)', async () => {
  saveSettings({ onboardedAt: null, brandRevealed: false }, 'kim');
  const r = await callApi(ctx('kim'), 'POST', '/api/join-handover', { bundle: bundle({ id: 'move-brand-reveal-01', onboardedAt: Date.now() }) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(getSettings('kim').onboardedAt !== null);
  assert.equal(getSettings('kim').brandRevealed, true);
});

test('a server not hardened yet: only an admin is asked to harden it', async (t) => {
  const status = process.env.TASKDESK_SECURITY_STATUS!;
  fs.writeFileSync(status, JSON.stringify({ state: 'done', action: 'check', hardened: false }));
  t.after(() => fs.rmSync(status));
  for (const [who, state, asked] of [['kim', 'na', false], ['admin', 'todo', true]] as const) {
    const { items } = (await callApi(ctx(who), 'GET', '/api/setup-items')).body as { items: { id: string; state: string }[] };
    assert.equal(items.find((i) => i.id === 'security')?.state, state, who);
    const r = await callApi(ctx(who), 'POST', '/api/join-handover', { bundle: bundle({ id: `move-security-${who}` }) });
    const events = store.getEvents((r.body as { task: string }).task);
    assert.equal(/api\/server-security/.test(JSON.stringify(events)), asked, who);
  }
});
