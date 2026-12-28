// The Mac channel end to end in one process: the Mac's end (macagent.ts) connects to the server's end
// (macchannel.ts) over a unix socket like the one the network node's serve forwards to, with a fake whois.
// Pairing needs the person's OK; a card command runs on the Mac after the click and its output reaches the agent;
// approved while the Mac is away, it runs when the Mac is back; other devices are refused; everything is logged.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { until } from './testuntil.ts';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-mac-'));
const data = path.join(dir, 'data');
fs.mkdirSync(path.join(data, 'events'), { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_MOBILE = '0';
process.env.SHELL = '/bin/sh';
// The Mac's end asks keep awake after every hello and command (`awakeHere` in macagent.ts): on Linux a synchronous
// `systemd-inhibit` with a 5 s timeout, then `systemd-run`. Where systemd is only half there (WSL) each ask can hang
// that long and the file ran past the 120 s limit (#7122): stand-ins that answer at once, so the host's systemd plays no part.
const hostBin = path.join(dir, 'hostbin');
fs.mkdirSync(hostBin);
for (const cmd of ['systemd-inhibit', 'systemd-run']) fs.writeFileSync(path.join(hostBin, cmd), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.PATH = `${hostBin}${path.delimiter}${process.env.PATH}`;
fs.writeFileSync(
  path.join(data, 'people.json'),
  JSON.stringify({
    people: ['ann', 'bob'].map((id, i) => ({ id, name: id === 'ann' ? 'Ann' : 'Bob', linuxUser: `td-${id}`, admin: i === 0, git: { name: id, email: `${id}@example.com` }, gateway: { port: 7400 + i }, accountOrder: [], allowAgentWake: 'no' })),
  }),
);
// Two company accounts for everyone.
process.env.TASKDESK_SECRETS_DIR = path.join(dir, 'secrets');
process.env.TASKDESK_ACCOUNT_ONE_TOKEN = `sk-ant-oat01-${'a'.repeat(40)}`;
process.env.TASKDESK_ACCOUNT_ONE_EMAIL = 'one@example.com';
process.env.TASKDESK_ACCOUNT_TWO_TOKEN = `sk-ant-oat01-${'b'.repeat(40)}`;
process.env.TASKDESK_ACCOUNTS = 'one,two';
const sock = path.join(dir, 'serve.sock');
process.env.TASKDESK_MAC_CHANNEL_URL = `ws+unix://${sock}:`;

const mc = await import('./macchannel.ts');
const agent = await import('./macagent.ts');
const store = await import('./store.ts');

// Which device each forwarded address is.
const devices: Record<string, { node: { id: string; name: string }; os: string; login: string }> = {
  '100.64.0.201': { node: { id: 'nMac', name: 'anns-mac' }, os: 'macOS', login: 'ann@taskdesk.invalid' },
  '100.64.0.202': { node: { id: 'nBox', name: 'myserver' }, os: 'linux', login: 'ann@taskdesk.invalid' },
  '100.64.0.203': { node: { id: 'nBob', name: 'bobs-mac' }, os: 'macOS', login: 'bob@taskdesk.invalid' },
};
mc.setWhois(async (ip) => devices[ip] ?? null);
// This server's own node: it never pairs as anyone's computer (a Linux node like a Linux desktop).
mc.setSelfNode(async () => 'nBox');
let from = '100.64.0.201';
let login = 'ann@taskdesk.invalid';
const { markSocketConn } = await import('./routes/router.ts');
const server = http.createServer((_q, r) => r.end());
// Like TASKDESK_SOCKET, the socket the network node's serve forwards to.
server.on('connection', markSocketConn);
server.on('upgrade', (req, socket, head) => {
  // What the node's serve adds.
  req.headers['x-forwarded-for'] = from;
  const p = login.split('@')[0];
  void mc.handleMacUpgrade(req, socket, head, { person: p, actor: { kind: 'person', person: p } });
});
await new Promise<void>((r) => server.listen(sock, r));

const heard: { taskId: string; text: string; mode: string }[] = [];
mc.setMacNotify((taskId, text, mode) => heard.push({ taskId, text, mode }));

after(() => {
  agent.stopMacAgent();
  server.close();
});

const task = store.createTask({ prompt: 'mac work', cwd: dir, model: 'opus', owner: 'ann', createdBy: { kind: 'person', person: 'ann' } } as never);
const card = (command: string) =>
  store.addEvent(task.id, { kind: 'ask', question: 'Run on your Mac', options: [], links: [], commands: [{ label: 'Command', command, where: 'mac' }] }) as Extract<ReturnType<typeof store.addEvent>, { kind: 'ask' }>;
const runsOf = (askId: string) => store.getEvents(task.id).filter((e) => e.kind === 'command' && e.askId === askId);

test('the first connection of a Mac only asks; the person allows it once', async () => {
  agent.startMacAgent();
  await until('pending', () => agent.macAgentStatus().state === 'waiting-for-ok');
  assert.equal(mc.macConnected('ann'), false);
  assert.equal(mc.macStatus('ann').pending?.name, 'anns-mac');
  assert.equal(mc.macStatus('bob').pending, null);
  mc.answerPairing('ann', true);
  await until('connected', () => agent.macAgentStatus().state === 'connected');
  assert.equal(mc.macConnected('ann'), true);
  assert.equal(mc.macStatus('ann').paired?.id, 'nMac');
});

test('the computer says its keep awake in its hello: the server\'s checklist item awake reads it (a Linux service here)', async () => {
  await until('awake in the info', () => mc.macStatus('ann').macs.some((m) => m.online && m.info?.awake));
  const a = mc.macStatus('ann').macs.find((m) => m.online)!.info!.awake!;
  assert.equal(typeof a.ready, 'boolean');
  assert.equal(a.on, true, 'keep awake and "also while the server runs chats here" are on by default');
});

test("callerComputer: a web request from the paired computer is told apart from another device (the bound-key switch's prompt)", async () => {
  const sockOf = () => {
    const s = new net.Socket();
    markSocketConn(s);
    return s;
  };
  const req = (ip: string, socket: net.Socket = sockOf()) => ({ socket, headers: { 'x-forwarded-for': ip } }) as unknown as http.IncomingMessage;
  assert.deepEqual(await mc.callerComputer(req('100.64.0.201'), 'ann'), { known: true, ids: ['nMac'] });
  assert.deepEqual(await mc.callerComputer(req('100.64.0.202'), 'ann'), { known: true, ids: ['nBox'] }, 'another device: not a paired one of hers');
  assert.deepEqual(await mc.callerComputer(req('100.64.0.250'), 'ann'), { known: false, ids: [] }, 'whois knows nothing');
  assert.deepEqual(await mc.callerComputer({ socket: new net.Socket(), headers: { 'x-forwarded-for': '100.64.0.201' } } as unknown as http.IncomingMessage, 'ann'), { known: false, ids: [] }, 'not over serve\'s socket: X-Forwarded-For is not to be trusted');
  assert.deepEqual(await mc.callerComputer({ headers: { 'x-forwarded-for': '100.64.0.201' } } as unknown as http.IncomingMessage, 'ann'), { known: false, ids: [] }, 'in process (an agent): no device');
});

test('the paired computer is named by the platform its hello said; without one an agent hears of no Mac at all', async () => {
  const { normPlatform } = await import('../web/device.ts');
  const { agentAppend } = await import('./prompts.ts');
  const { agentDevices } = await import('./runner.ts');
  const { dreamshiftTools } = await import('./tools.ts');
  const plat = normPlatform(process.platform)!;
  assert.equal(mc.hasPairedMac('ann'), true);
  assert.equal(mc.computerPlatform('ann'), plat, 'kept from the hello at pairing');
  assert.equal(mc.macStatus('ann').macs[0].platform, plat);
  assert.equal(mc.hasPairedMac('bob'), false);
  assert.equal(mc.computerPlatform('bob'), null);

  const bobTask = store.createTask({ prompt: 'no computer', cwd: dir, model: 'opus', owner: 'bob', createdBy: { kind: 'person', person: 'bob' } } as never);
  const bobTools = dreamshiftTools(bobTask.id, () => ({ ask: null, done: null }) as never);
  assert.equal(bobTools.some((t) => t.name === 'run_on_mac'), false, 'no run_on_mac without a paired computer');
  const bobText = JSON.stringify(bobTools.map((t) => [t.description, z.toJSONSchema(z.object(t.shape))]));
  assert.doesNotMatch(bobText, /\bMac\b|my-mac|cua_mac/, 'no Mac in the tool texts');
  const bobPrompt = agentAppend('Bob', agentDevices(bobTask));
  assert.doesNotMatch(bobPrompt, /\bMac\b|run_on_mac|cua_mac|browser_mac/, 'no Mac line in the prompt');

  const annTools = dreamshiftTools(task.id, () => ({ ask: null, done: null }) as never);
  const run = annTools.find((t) => t.name === 'run_on_mac');
  assert.ok(run, 'run_on_mac with a paired computer');
  const word = plat === 'mac' ? 'Mac' : plat === 'windows' ? 'PC' : 'Linux computer';
  assert.match(run.description, new RegExp(`Ann's ${word}`));
  const annPrompt = agentAppend('Ann', agentDevices(task));
  assert.match(annPrompt, /Ann's computer \(a (Mac|Windows PC|Linux computer)\): `run_on_mac`/);
  assert.equal(/cua_mac/.test(annPrompt), plat === 'mac', 'Cua Driver and macOS builds only for a Mac');
});

test('computer words in the prompt by platform: Mac tools only for a Mac', async () => {
  const { computerLine } = await import('./prompts.ts');
  assert.match(computerLine('Ann', {}), /none is paired.*"your computer"/);
  assert.doesNotMatch(computerLine('Ann', { computer: null }), /\bMac\b|run_on_mac/);
  assert.match(computerLine('Ann', { computer: 'mac' }), /Ann's computer \(a Mac\): `run_on_mac` for steps on that Mac, `cua_mac`.*macOS and iOS builds never need this Mac/);
  const pc = computerLine('Ann', { computer: 'windows' });
  assert.match(pc, /Ann's computer \(a Windows PC\): `run_on_mac` for steps on that PC\./);
  assert.doesNotMatch(pc, /cua_mac|browser_mac|macOS/);
  assert.match(computerLine('Ann', { computer: 'linux' }), /a Linux computer\): `run_on_mac` for steps on that Linux computer\./);
  // Cua Driver on a Windows PC or a Linux desktop: `cua_pc`, only when the task gets it.
  const withCua = computerLine('Ann', { computer: 'windows', cua: 'cua_pc' });
  assert.match(withCua, /`run_on_mac` for steps on that PC, `cua_pc` for the apps on that PC \(Cua Driver; background only.*without asking\)\.$/);
  assert.doesNotMatch(withCua, /cua_mac|browser_mac|macOS/);
  assert.doesNotMatch(computerLine('Ann', { computer: 'mac', cua: 'cua_mac' }), /cua_pc/);
  const { realPointerRefusal } = await import('./macpointer.ts');
  const onPc = realPointerRefusal('bring_to_front', 'Ann', false).content[0].text;
  assert.match(onPc, /on their computer while/);
  assert.doesNotMatch(onPc, /browser_mac|on the Mac while/);
  assert.match(realPointerRefusal('bring_to_front', 'Ann').content[0].text, /on the Mac while.*browser_mac/);
});

test('a card command runs on the Mac after the click; the agent gets output and exit code', async () => {
  const ask = card('echo hello from the mac');
  assert.equal(mc.approveCardCommand(task.id, ask.id, 0, 'Ann'), 'running');
  await until('run', () => runsOf(ask.id).length === 1);
  const run = runsOf(ask.id)[0] as Extract<ReturnType<typeof store.addEvent>, { kind: 'command' }>;
  assert.equal(run.exitCode, 0);
  assert.equal(run.where, 'mac');
  assert.match(run.output ?? '', /hello from the mac/);
  const msg = heard.find((h) => h.taskId === task.id && h.text.includes('hello from the mac'));
  assert.ok(msg, 'the agent hears the result');
  assert.equal(msg.mode, 'continue');
  const log = mc.macLog('ann');
  assert.equal(log[0].command, 'echo hello from the mac');
  assert.equal(log[0].approvedBy, 'Ann');
  assert.equal(log[0].exitCode, 0);
  assert.equal(JSON.stringify(log).includes('hello from the mac\n'), false, 'the log keeps no output');
  assert.deepEqual(mc.macLog('bob'), []);
});

test('a card run without asking names the owner’s Mac, not the setting', async () => {
  const ask = card('echo who ran it');
  mc.approveCardCommand(task.id, ask.id, 0, mc.autoBy('ann'));
  await until('result', () => heard.some((h) => h.text.includes('echo who ran it')));
  const msg = heard.find((h) => h.text.includes('echo who ran it'))!;
  assert.doesNotMatch(msg.text, /setting\)’s Mac/, msg.text);
  assert.match(msg.text, /’s Mac ran/, msg.text);
});

test('a named action runs the kit without a shell', async () => {
  const r = await mc.runOnMac('ann', task.id, { command: 'taskdesk account list', action: { name: 'account.list' } }, 'Ann');
  assert.equal(r.exitCode, 0, r.error ?? r.output);
  assert.match(r.output, /No saved logins/);
});

test('the Dreamshift Chrome from the phone app runs on the person\'s own Mac and answers its state; errors come back with why', async () => {
  process.env.TASKDESK_CHROME_PROFILE = path.join(dir, 'chrome-profile');
  const st = await mc.macBrowserOnMac('ann', 'status');
  assert.equal(st.exitCode, 0, st.error);
  const s = JSON.parse(st.output) as { running: boolean; profile: string; share: { on: boolean }; appServer: boolean };
  assert.equal(s.running, false);
  assert.equal(s.profile, path.join(dir, 'chrome-profile'));
  assert.equal(s.share.on, false);
  assert.equal(s.appServer, true, 'a login goes to the server the channel is connected to');
  // Sending checks the site on the Mac first; the error reaches the phone, and the try is in the computer's log.
  const bad = await mc.macBrowserOnMac('ann', 'send', { site: '' });
  assert.notEqual(bad.exitCode, 0);
  assert.match(bad.error ?? '', /Type a site/);
  assert.match(fs.readFileSync(path.join(data, 'mac-log.jsonl'), 'utf8'), /send a login from the Dreamshift Chrome/);
  // Sharing needs the SSH address set on the computer itself.
  const share = await mc.macBrowserOnMac('ann', 'share', { on: true });
  assert.notEqual(share.exitCode, 0);
  // Another person has no Mac here: nothing reaches Ann's.
  const bob = await mc.macBrowserOnMac('bob', 'status');
  assert.equal(bob.offline, true);
  // The API (routes/browser.ts): the person's call reaches the Mac; an agent's never, and the addresses stay on the Mac.
  const { callApi } = await import('./tools.ts');
  const ann = { person: 'ann', actor: { kind: 'person', person: 'ann' } } as const;
  try {
    const got = await callApi(ann as never, 'GET', '/api/macbrowser');
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.equal((got.body as { running: boolean }).running, false);
    const asAgent = { person: 'ann', actor: { kind: 'agent', taskId: task.id } } as const;
    for (const [m, p] of [['GET', '/api/macbrowser'], ['POST', '/api/macbrowser/send'], ['POST', '/api/macbrowser/share'], ['POST', '/api/macbrowser/open']] as const) {
      assert.equal((await callApi(asAgent as never, m, p, { site: 'example.com', on: true })).status, 403, `${m} ${p}`);
    }
    assert.equal((await callApi({ ...ann, via: task.id } as never, 'POST', '/api/macbrowser/send', { site: 'example.com' })).status, 403, 'a person call made by an agent');
    assert.equal((await callApi(ann as never, 'POST', '/api/macbrowser/settings', { server: 'https://evil.example' })).status, 400);
  } finally {
    // callApi boots the full router, whose routes/tasks.ts overwrites the test's setMacNotify callback.
    mc.setMacNotify((taskId, text, mode) => heard.push({ taskId, text, mode }));
  }
});

test('Open on my computer (phone app): the Web Store page of the extension opens in Chrome on the person\'s own computer, nothing else', async () => {
  const opened: string[] = [];
  agent.setStoreOpener((url) => (opened.push(url), { openedChrome: true, hasChrome: true }));
  const ext = 'abcdefghijklmnopabcdefghijklmnop';
  const r = await mc.openChromeStoreOnMac('ann', ext);
  assert.equal(r.exitCode, 0, r.error);
  assert.deepEqual(opened, [`https://chromewebstore.google.com/detail/${ext}`]);
  assert.equal((JSON.parse(r.output) as { openedChrome: boolean }).openedChrome, true);
  assert.match(fs.readFileSync(path.join(data, 'mac-log.jsonl'), 'utf8'), /open the Dreamshift extension in the Chrome Web Store/);
  // Only an extension id goes over the channel, and the computer builds the address itself: nothing else opens.
  assert.notEqual((await mc.openChromeStoreOnMac('ann', 'https://evil.example/')).exitCode, 0);
  const bad = await agent.execute({ t: 'chrome-store', ext: 'https://evil.example/' });
  assert.notEqual(bad.exitCode, 0);
  assert.equal(opened.length, 1);
  // Another person has no computer here.
  assert.equal((await mc.openChromeStoreOnMac('bob', ext)).offline, true);
  // The API (routes/browser.ts): the person's call opens the server's store item there; an agent's never.
  const { callApi } = await import('./tools.ts');
  const ann = { person: 'ann', actor: { kind: 'person', person: 'ann' } } as const;
  try {
    const st = await callApi(ann as never, 'GET', '/api/chromebridge');
    assert.equal(st.status, 200, JSON.stringify(st.body));
    const pc = (st.body as { computer: { name: string; online: boolean } }).computer;
    assert.equal(pc.online, true);
    const got = await callApi(ann as never, 'POST', '/api/chromebridge/open-store', {});
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.equal((got.body as { computer: string }).computer, pc.name, 'the page names the computer it opened on');
    assert.equal(opened.length, 2);
    assert.match(opened[1], /^https:\/\/chromewebstore\.google\.com\/detail\/[a-p]{32}$/);
    const asAgent = { person: 'ann', actor: { kind: 'agent', taskId: task.id } } as const;
    assert.equal((await callApi(asAgent as never, 'POST', '/api/chromebridge/open-store', {})).status, 403);
    assert.equal((await callApi({ ...ann, via: task.id } as never, 'POST', '/api/chromebridge/open-store', {})).status, 403, 'a person call made by an agent');
    assert.equal(opened.length, 2);
    // Bob has no computer: the phone gets why, as a conflict.
    const bob = { person: 'bob', actor: { kind: 'person', person: 'bob' } } as const;
    assert.equal(((await callApi(bob as never, 'GET', '/api/chromebridge')).body as { computer: unknown }).computer, null);
    assert.equal((await callApi(bob as never, 'POST', '/api/chromebridge/open-store', {})).status, 409);
  } finally {
    mc.setMacNotify((taskId, text, mode) => heard.push({ taskId, text, mode }));
  }
});

test('secret output is neither returned nor kept', async () => {
  const r = await mc.runOnMac('ann', task.id, { command: 'echo s3cr3t', secret: true }, 'Ann');
  assert.equal(r.exitCode, 0);
  assert.equal(r.output, '');
  assert.equal(fs.readFileSync(path.join(data, 'mac-log.jsonl'), 'utf8').includes('s3cr3t\n'), false);
});

test('approved while the Mac is away, it runs when the Mac is back', async () => {
  agent.stopMacAgent();
  await until('offline', () => !mc.macConnected('ann'));
  const ask = card('echo later');
  assert.equal(mc.approveCardCommand(task.id, ask.id, 0, 'Ann'), 'queued');
  const ev = store.getEvents(task.id).find((e) => e.id === ask.id) as { mac?: Record<number, { state: string }> };
  assert.equal(ev.mac?.[0]?.state, 'queued');
  assert.equal(runsOf(ask.id).length, 0);
  agent.startMacAgent();
  await until('queued run', () => runsOf(ask.id).length === 1);
  assert.match((runsOf(ask.id)[0] as { output?: string }).output ?? '', /later/);
  const after = store.getEvents(task.id).find((e) => e.id === ask.id) as { mac?: Record<number, unknown> };
  assert.deepEqual(after.mac, {});
});

test('the channel drops while a command runs: it goes on, and its result arrives after the reconnect', async () => {
  const mark = path.join(dir, 'ran-once.txt');
  const job = mc.runOnMac('ann', task.id, { command: `echo x >> ${JSON.stringify(mark)}; sleep 1.5; echo long run done` }, 'Ann');
  await until('started', () => fs.existsSync(mark));
  agent._dropChannel();
  await until('dropped', () => !mc.macConnected('ann'));
  const r = await job;
  assert.equal(r.exitCode, 0, r.error ?? r.output);
  assert.match(r.output, /long run done/);
  assert.equal(fs.readFileSync(mark, 'utf8'), 'x\n', 'it ran once');
  await until('the Mac forgets the acknowledged result', () => agent._jobs.size === 0);
});

test('a Mac that stays away: the command fails after the wait, with why', async () => {
  await until('connected', () => mc.macConnected('ann'));
  mc.setAwayMs(300);
  const job = mc.runOnMac('ann', task.id, { command: 'sleep 3; echo late' }, 'Ann');
  await new Promise((r) => setTimeout(r, 200));
  agent.stopMacAgent();
  const r = await job;
  assert.equal(r.exitCode, null);
  assert.match(r.error ?? '', /not back within/);
  mc.setAwayMs(3 * 60_000);
  agent.startMacAgent();
  await until('back', () => mc.macConnected('ann'));
});

test('a command that restarts the Mac’s service: the result reaches the server first, then the service restarts', async () => {
  await until('connected', () => mc.macConnected('ann'));
  const before = mc._test.conns.get('ann')!.get('nMac');
  const restarts: string[] = [];
  let resolved = false;
  agent._setRestarter((script) => {
    // The restart comes only after the server has the result.
    restarts.push(`${script} (result ${resolved ? 'delivered' : 'missing'})`);
    agent.stopMacAgent();
    agent.startMacAgent();
  });
  try {
    // What scripts/install.sh does under the channel: leave the mark instead of restarting the service.
    const job = mc.runOnMac('ann', task.id, { command: `test -n "$TASKDESK_RESTART_MARK" && mkdir -p "$(dirname "$TASKDESK_RESTART_MARK")" && printf '%s\\n' /nowhere/scripts/restart-service.sh > "$TASKDESK_RESTART_MARK"; echo installed` }, 'Ann');
    const r = await job;
    resolved = true;
    assert.equal(r.exitCode, 0, r.error ?? r.output);
    assert.match(r.output, /installed/);
    assert.ok(r.output.includes(agent.RESTART_NOTE), r.output);
    await until('restarted', () => restarts.length === 1);
    // A mark that names no real restart script falls back to the one of this checkout.
    assert.equal(restarts[0], `${path.resolve(import.meta.dirname, '..', 'scripts', 'restart-service.sh')} (result delivered)`);
    assert.equal(fs.existsSync(agent.restartMark()), false, 'the mark is used up');
    // The old connection may still look connected until the server sees its close: wait for the new one.
    await until('back after the restart', () => mc._test.conns.get('ann')?.get('nMac')?.ready === true && mc._test.conns.get('ann')!.get('nMac') !== before);
    // A plain command afterwards neither restarts nor carries the note.
    const plain = await mc.runOnMac('ann', task.id, { command: 'echo plain' }, 'Ann');
    assert.equal(plain.output.trim(), 'plain');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(restarts.length, 1);
  } finally {
    agent._setRestarter(() => {});
  }
});

test('a Mac that does not wait for the result yet: the error names the service restart, not sleep', async () => {
  await until('connected', () => mc.macConnected('ann'));
  mc.setAwayMs(300);
  const job = mc.runOnMac('ann', task.id, { command: 'cd ~/Source/taskdesk; sleep 3; echo ./scripts/install.sh' }, 'Ann');
  await new Promise((r) => setTimeout(r, 200));
  agent.stopMacAgent();
  const r = await job;
  assert.equal(r.exitCode, null);
  assert.match(r.error ?? '', /restarted the Dreamshift service on the computer/);
  assert.doesNotMatch(r.error ?? '', /asleep with the lid closed/);
  mc.setAwayMs(3 * 60_000);
  agent.startMacAgent();
  await until('back', () => mc.macConnected('ann'));
});

test('which commands restart the Mac’s service', () => {
  const yes = ['cd ~/Source/taskdesk && ./scripts/install.sh', 'bash scripts/install.sh', '~/.taskdesk/app/scripts/update-mac.sh', 'git pull && pnpm restart', 'launchctl kickstart -k gui/501/dev.taskdesk.service'];
  const no = ['curl -fsSL https://claude.ai/install.sh | bash', 'echo hi', 'pnpm install'];
  for (const command of yes) assert.equal(mc.restartsMacService({ t: 'run', command }), true, command);
  for (const command of no) assert.equal(mc.restartsMacService({ t: 'run', command }), false, command);
  assert.equal(mc.restartsMacService({ t: 'action', name: 'kit.doctor' }), false);
});

test('restart-service.sh --detached hands the restart to a one-shot launchd job', async () => {
  const { execFileSync } = await import('node:child_process');
  const bin = path.join(dir, 'fakebin');
  fs.mkdirSync(bin, { recursive: true });
  const calls = path.join(dir, 'launchctl-calls');
  fs.writeFileSync(path.join(bin, 'launchctl'), `#!/bin/sh\necho "$@" >> ${JSON.stringify(calls)}\n[ "$1" = print ] && exit 1\nexit 0\n`, { mode: 0o755 });
  const script = path.resolve(import.meta.dirname, '..', 'scripts', 'restart-service.sh');
  const out = execFileSync('/bin/bash', [script, '--detached'], { env: { ...process.env, HOME: dir, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  assert.match(out, /restarts in a few seconds/);
  const plist = fs.readFileSync(path.join(dir, '.taskdesk', 'dev.taskdesk.restart.plist'), 'utf8');
  assert.match(plist, /<string>dev\.taskdesk\.restart<\/string>/);
  assert.ok(plist.includes(`<string>${script}</string><string>--after</string>`), plist);
  const log = fs.readFileSync(calls, 'utf8');
  // Only the one-shot job is touched here; the service itself is left alone until that job runs.
  assert.match(log, /^bootstrap gui\/\d+ .*dev\.taskdesk\.restart\.plist$/m);
  assert.doesNotMatch(log, /dev\.taskdesk\.service/);
});

test('queued while the Mac is away, it still runs when a message answered its card meanwhile', async () => {
  agent.stopMacAgent();
  await until('offline', () => !mc.macConnected('ann'));
  const ask = card('echo answered meanwhile');
  assert.equal(mc.approveCardCommand(task.id, ask.id, 0, 'Ann'), 'queued');
  store.patchEvent(task.id, ask.id, { answered: true });
  heard.length = 0;
  agent.startMacAgent();
  await until('run after reconnect', () => runsOf(ask.id).length === 1);
  await until('the agent hears it', () => heard.some((h) => /answered meanwhile/.test(h.text)));
});

test('Dreamshift restarted while a card command ran on the Mac: the card ends and the agent hears it, and it never runs twice', async () => {
  agent.stopMacAgent();
  await until('offline', () => !mc.macConnected('ann'));
  const ask = card('echo must not run again');
  // What the start after a restart finds on disk: the card says running, and no run of this process belongs to it.
  store.patchEvent(task.id, ask.id, { mac: { 0: { state: 'running', by: 'Ann' } } });
  heard.length = 0;
  agent.startMacAgent();
  await until('the card ends', () => runsOf(ask.id).length === 1);
  assert.equal((runsOf(ask.id)[0] as { exitCode: number | null }).exitCode, null);
  assert.deepEqual((store.getEvents(task.id).find((e) => e.id === ask.id) as { mac?: unknown }).mac, {});
  assert.ok(heard.some((h) => /its result is lost/.test(h.text)));
});

test('a handover or archive drops a command queued for the away Mac: it never runs later', async () => {
  agent.stopMacAgent();
  await until('offline', () => !mc.macConnected('ann'));
  const ask = card('echo old owner approved');
  assert.equal(mc.approveCardCommand(task.id, ask.id, 0, 'Ann'), 'queued');
  const { endTaskApprovals } = await import('./taskapprovals.ts');
  endTaskApprovals(task.id);
  assert.deepEqual((store.getEvents(task.id).find((e) => e.id === ask.id) as { mac?: unknown }).mac, {});
  agent.startMacAgent();
  await until('online', () => mc.macConnected('ann'));
  assert.equal((await mc.runOnMac('ann', task.id, { command: 'echo after' }, 'Ann')).exitCode, 0);
  assert.equal(runsOf(ask.id).length, 0);
});

test('reconnecting reads the card index, not open chats that left memory, and skips hidden queued cards', async () => {
  const idle = store.createTask({ prompt: 'idle chat', cwd: dir, model: 'opus', owner: 'ann', createdBy: { kind: 'person', person: 'ann' } } as never);
  store.addEvent(idle.id, { kind: 'assistant', text: 'x'.repeat(10_000) });
  const hiddenAsk = store.addEvent(idle.id, {
    kind: 'ask', question: 'Rewound card', options: [], links: [],
    commands: [{ label: 'Command', command: 'echo should-not-run', where: 'mac' }],
  });
  store.patchEvent(idle.id, hiddenAsk.id, { mac: { 0: { state: 'queued', by: 'Ann' } }, hidden: 'rewound' });
  agent.stopMacAgent();
  await until('offline', () => !mc.macConnected('ann'));
  const ask = card('echo reconnect-check');
  assert.equal(mc.approveCardCommand(task.id, ask.id, 0, 'Ann'), 'queued');
  store.sweepEvents(0);
  assert.equal(store.eventsLoaded(idle.id), false);
  try {
    agent.startMacAgent();
    await until('queued run finishes', () => runsOf(ask.id).length === 1);
    assert.equal(store.eventsLoaded(idle.id), false, 'idle chat stays out of memory across reconnect');
    assert.equal(store.getEvents(idle.id).filter((e) => e.kind === 'command' && e.askId === hiddenAsk.id).length, 0);
  } finally {
    store.deleteTask(idle.id);
  }
});

test('the server itself, another person’s Mac and an unknown device are refused', async () => {
  for (const [ip, who] of [
    ['100.64.0.202', 'ann@taskdesk.invalid'],
    ['100.64.0.203', 'ann@taskdesk.invalid'],
    ['100.64.0.209', 'ann@taskdesk.invalid'],
  ] as const) {
    from = ip;
    login = who;
    const res = await new Promise<number>((resolve) => {
      const req = http.request({ socketPath: sock, path: '/macchannel', headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': randomBytes(16).toString('base64') } });
      req.on('response', (res) => resolve(res.statusCode ?? 0));
      req.on('upgrade', () => resolve(101));
      req.on('error', () => resolve(-1));
      req.end();
    });
    assert.notEqual(res, 101, `${ip} must not connect`);
  }
  from = '100.64.0.201';
  login = 'ann@taskdesk.invalid';
});

test('run_on_mac: setting off (default) shows a card; Always turns it on; then it runs at once', async () => {
  process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
  const { dreamshiftTools } = await import('./tools.ts');
  const outcome = { ask: null, done: null } as { ask: { id: string } | null; done: null };
  const tool = dreamshiftTools(task.id, () => outcome as never).find((t) => t.name === 'run_on_mac');
  assert.ok(tool, 'server mode has run_on_mac');
  assert.deepEqual(mc.macAuto('ann'), { on: false }, 'off by default');

  // Off: a card with Run / Always / Don't run, nothing runs yet.
  const asked = await tool.handler({ why: 'List the saved Claude logins', command: 'taskdesk account list' });
  assert.match(asked.content[0].text, /gets a card/);
  const cardEv = store.getEvents(task.id).find((e) => e.id === outcome.ask?.id) as Extract<ReturnType<typeof store.addEvent>, { kind: 'ask' }>;
  assert.equal(cardEv.proposal?.kind, 'mac');
  assert.deepEqual(cardEv.options.map((o) => o.reply), ['mac-run', 'mac-always', 'mac-no']);
  assert.equal(runsOf(cardEv.id).length, 0);

  // "Always run on my computer" = the setting on: the waiting card runs by itself, the agent hears the result on the card.
  // The switch alone (Settings) runs no waiting card: only the person's click on the card's Always does.
  mc.setMacAuto('ann', true);
  const waiting = store.getEvents(task.id).find((e) => e.id === cardEv.id) as { answered?: boolean; mac?: unknown[] };
  assert.ok(!waiting.answered && !waiting.mac?.[0], 'the switch approves no waiting card');
  mc.setMacAuto('ann', false);
  heard.length = 0;
  mc.setMacAuto('ann', true, true);
  assert.deepEqual(mc.macAuto('ann'), { on: true });
  await until('card run', () => runsOf(cardEv.id).length === 1);
  await until('agent hears', () => heard.some((h) => /No saved logins/.test(h.text)));
  assert.equal(heard[0].mode, 'continue');
  assert.equal((store.getEvents(task.id).find((e) => e.id === cardEv.id) as { answered?: boolean }).answered, true, 'the run answers the card');
  assert.match(mc.macLog('ann')[0].approvedBy, /without asking \(Ann’s setting\)/);

  // On: runs at once, no card.
  outcome.ask = null;
  const r = await tool.handler({ why: 'Which macOS', command: 'taskdesk account list' });
  assert.equal(r.isError, undefined, r.content[0].text);
  assert.match(r.content[0].text, /exit code 0[\s\S]*No saved logins/);
  assert.equal(outcome.ask, null, 'no card');
  assert.equal(mc.macLog('ann')[0].taskTitle, task.title, 'the log names the task');

  // Shell syntax and file.write run without a card too.
  const chained = await tool.handler({ why: 'x', command: 'taskdesk account list; true' });
  assert.equal(outcome.ask, null, chained.content[0].text);
  assert.match(chained.content[0].text, /exit code 0/);
  const w = await tool.handler({ why: 'x', action: { name: 'file.write', args: { path: path.join(dir, 'w.txt'), content: 'hi' } } });
  assert.equal(outcome.ask, null, w.content[0].text);
  assert.equal(fs.readFileSync(path.join(dir, 'w.txt'), 'utf8'), 'hi');

  const bad = await tool.handler({ why: 'x', action: { name: 'account.rm', args: { account: '--all' } } });
  assert.equal(bad.isError, true);
  mc.setMacAuto('ann', false);
});

test('run_on_mac with the setting on while the Mac is away longer than the grace: a card, it runs when the Mac is back and the card closes', async () => {
  const { dreamshiftTools } = await import('./tools.ts');
  const outcome = { ask: null, done: null } as { ask: { id: string } | null; done: null };
  const tool = dreamshiftTools(task.id, () => outcome as never).find((t) => t.name === 'run_on_mac')!;
  mc.setMacAuto('ann', true);
  process.env.TASKDESK_MAC_GRACE_MS = '300';
  agent.stopMacAgent();
  await until('offline', () => !mc.macConnected('ann'));
  const started = Date.now();
  // Still away after the grace: the card comes up.
  const r = await tool.handler({ why: 'later', command: 'echo back again; exit 3' });
  assert.ok(Date.now() - started >= 250, 'it waited for the grace first');
  assert.match(r.content[0].text, /offline now/);
  const id = outcome.ask!.id;
  assert.equal(runsOf(id).length, 0);
  heard.length = 0;
  agent.startMacAgent();
  await until('run after reconnect', () => runsOf(id).length === 1);
  assert.match((runsOf(id)[0] as { output?: string }).output ?? '', /back again/);
  // The run answers the card, also with a failing exit code; the agent hears the result.
  await until('agent hears', () => heard.some((h) => /exit code 3/.test(h.text)));
  assert.equal((store.getEvents(task.id).find((e) => e.id === id) as { answered?: boolean }).answered, true, 'the card closed by itself');
  delete process.env.TASKDESK_MAC_GRACE_MS;
  mc.setMacAuto('ann', false);
});

test('run_on_mac while the Mac is away only a moment (its service restarts): no card, the job runs when it is back', async () => {
  // Prior tests share this task and stub the runner that normally clears a completed card's pending state.
  store.updateTask(task.id, { pending: null });
  const { dreamshiftTools } = await import('./tools.ts');
  const outcome = { ask: null, done: null } as { ask: { id: string } | null; done: null };
  const tool = dreamshiftTools(task.id, () => outcome as never).find((t) => t.name === 'run_on_mac')!;
  mc.setMacAuto('ann', true);
  process.env.TASKDESK_MAC_GRACE_MS = '20000';
  await until('connected', () => mc.macConnected('ann'));
  agent.stopMacAgent();
  await until('offline', () => !mc.macConnected('ann'));
  const asks = () => store.getEvents(task.id).filter((e) => e.kind === 'ask').length;
  const before = asks();
  const call = tool.handler({ why: 'right after an update', command: 'echo quiet wait' });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(asks(), before, 'no card while it waits');
  agent.startMacAgent();
  const r = await call;
  assert.equal(r.isError, undefined, r.content[0].text);
  assert.match(r.content[0].text, /exit code 0[\s\S]*quiet wait/);
  assert.equal(outcome.ask, null, 'no card');
  assert.equal(asks(), before, 'no card at all');
  assert.equal(store.getTask(task.id)?.pending === 'ask', false);
  delete process.env.TASKDESK_MAC_GRACE_MS;
  mc.setMacAuto('ann', false);
});

test('the setting is each person’s own', () => {
  mc.setMacAuto('ann', true);
  assert.equal(mc.macAuto('bob').on, false);
  assert.equal(mc.macAutoRuns('bob', { command: 'sw_vers' }), false);
  assert.equal(mc.macAutoRuns('ann', { command: 'sw_vers' }), true);
  mc.setMacAuto('ann', false);
});

test('run_on_mac closes an older card that waited for the same command', async () => {
  const { dreamshiftTools } = await import('./tools.ts');
  mc.setMacAuto('ann', true);
  const old = card('echo same command');
  const tool = dreamshiftTools(task.id, () => ({ ask: null, done: null }) as never).find((t) => t.name === 'run_on_mac')!;
  const r = await tool.handler({ why: 'Again, without the card', command: 'echo same command' });
  assert.match(r.content[0].text, /Closed the older card/);
  const ev = store.getEvents(task.id).find((e) => e.id === old.id) as { answered?: boolean; closed?: string };
  assert.equal(ev.answered, true);
  assert.match(ev.closed ?? '', /Ran without the card/);
  mc.setMacAuto('ann', false);
});

test('a paired Mac never counts for another person', () => {
  assert.equal(mc.macConnected('bob'), false);
});

test('pairing step 1: the Mac’s nonce and logins key reach the iPhone through the server', async () => {
  const sig = await import('./macguardsig.ts');
  const { generateKeyPairSync } = await import('node:crypto');
  const pub = (generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(-65).toString('base64');
  const nonce = Buffer.alloc(16, 5).toString('base64');
  await until('mac connected', () => mc.macHasCap('ann', 'guard-pair2'));
  const r = await mc.guardCall('ann', { t: 'guard-pair-begin', commit: sig.pairCommit(pub, nonce) }, 5_000, 'guard-pair2');
  assert.equal(r.ok, true, String(r.error));
  assert.equal(typeof r.macNonce, 'string');
  assert.ok('loginsKey' in r, 'the logins key (null without a helper) is passed on');
});

test('the person picks the paired computer’s own update channel; the computer writes it itself', async () => {
  await until('mac connected', () => mc.macHasCap('ann', 'update-channel'));
  const file = path.join(data, 'update-channel');
  fs.rmSync(file, { force: true });
  const id = mc.macStatus('ann').macs[0].id;
  // A checkout run by hand has no channel: it stays so.
  const none = await mc.setChannelOn('ann', id, 'beta');
  assert.equal(none.ok, false);
  assert.match(!none.ok ? none.error : '', /checkout by hand/);
  fs.writeFileSync(file, 'stable\n');
  const r = await mc.setChannelOn('ann', id, 'beta');
  assert.deepEqual(r, { ok: true, channel: 'beta' });
  assert.equal(fs.readFileSync(file, 'utf8').trim(), 'beta');
  assert.equal(mc.macStatus('ann').macs[0].info?.channel, 'beta');
  // Versions lists a Mac's service by its hello (a Windows or Linux computer is its desktop app, which reports itself).
  const { seenDevices } = await import('./devices.ts');
  if (process.platform === 'darwin') assert.equal(seenDevices('ann').find((d) => d.kind === 'computer' && d.id === id)?.channel, 'beta');
  // Another person's computer is not reached.
  const other = await mc.setChannelOn('bob', id, 'edge');
  assert.equal(other.ok, false);
  fs.rmSync(file, { force: true });
});

test('the Mac guard state in the hello: off and unpaired here; without the Touch ID helper the server cannot even ask to switch it', async () => {
  await until('mac connected', () => mc.macConnected('ann'));
  const g = mc.macGuardOf('ann');
  assert.deepEqual({ on: g?.on, paired: g?.paired, phone: g?.phone }, { on: false, paired: false, phone: undefined });
  assert.equal(mc.macHasCap('ann', 'guard-set'), false);
  const r = await mc.guardCall('ann', { t: 'guard-set', on: false }, 5_000, 'guard-set');
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /too old/);
});

test('a logins helper replaced while the channel stays: the next stats carry its caps, and onMacCaps fires once', async () => {
  await until('mac connected', () => mc.macConnected('ann'));
  assert.equal(mc.macHasCap('ann', 'logins-mint'), false);
  const fired: (string | null)[] = [];
  const off = mc.onMacCaps((p) => void fired.push(p));
  // Unchanged caps first: no hook (the channel keeps the order, so the one call below proves it).
  await agent._sendStats();
  // install.sh swaps the signed helper without a service restart: a new file whose pubkey says it mints.
  const helper = path.join(dir, 'taskdesk-logins');
  fs.writeFileSync(helper, '#!/bin/sh\necho \'{"publicKey":"x","bound":true,"canBind":false,"keep":true}\'\n', { mode: 0o755 });
  const saved = process.env.TASKDESK_LOGINS_HELPER;
  process.env.TASKDESK_LOGINS_HELPER = helper;
  try {
    await agent._sendStats();
    await until('logins-mint in the caps', () => mc.macHasCap('ann', 'logins-mint'));
    assert.deepEqual(fired, ['ann'], 'once, for the change only');
  } finally {
    off();
    if (saved === undefined) delete process.env.TASKDESK_LOGINS_HELPER;
    else process.env.TASKDESK_LOGINS_HELPER = saved;
  }
});

test('while the Mac is offline the apps still see what its guard said last (display only, never for checks)', async () => {
  await until('mac connected', () => mc.macConnected('ann'));
  const live = mc.macGuardShown('ann');
  assert.equal(live?.live, true);
  const id = mc.macGuardOf('ann')?.mac;
  agent.stopMacAgent();
  await until('mac gone', () => !mc.macConnected('ann'));
  assert.equal(mc.macGuardOf('ann'), null, 'checks see no guard while the Mac is offline');
  const last = mc.macGuardShown('ann');
  assert.deepEqual({ live: last?.live, on: last?.on, paired: last?.paired, mac: last?.mac }, { live: false, on: false, paired: false, mac: id });
  // A Mac that said "on, this iPhone paired" stays shown that way while it sleeps (also across a restart: mac.json).
  const file = path.join(data, 'mac.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.lastGuard.ann = { ...saved.lastGuard.ann, on: true, paired: true, phone: 'A'.repeat(88) };
  fs.writeFileSync(file, JSON.stringify(saved));
  assert.deepEqual({ on: mc.macGuardShown('ann')?.on, paired: mc.macGuardShown('ann')?.paired }, { on: true, paired: true });
  assert.equal(mc.macGuardOf('ann'), null);
  mc.unpair('ann');
  assert.equal(mc.macGuardShown('ann'), null, 'removing the Mac forgets it');
});

test('every message the Mac\'s website-logins end sends by itself reaches the server (ITEMS_EVENTS)', async () => {
  const { ITEMS_EVENTS } = await import('./macchannel.ts');
  const src = ['macitemlogins.ts', 'macagent.ts'].map((f) => fs.readFileSync(path.join(import.meta.dirname, f), 'utf8')).join('\n');
  const sent = new Set([...src.matchAll(/t: '(items-[a-z-]+)'/g)].map((m) => m[1]));
  // items-result answers a call (its own path); the rest go to itemsonmac.ts.
  sent.delete('items-result');
  for (const t of sent) assert.ok(ITEMS_EVENTS.includes(t), `${t} is sent by the Mac but not forwarded`);
});

test('a second Mac pairs next to the first; both stay paired, the first stays the default; Refuse keeps one quiet; Forget per Mac', async () => {
  devices['100.64.0.204'] = { node: { id: 'nAir', name: 'anns-air' }, os: 'macOS', login: 'ann@taskdesk.invalid' };
  const reconnectFrom = async (ip: string) => {
    agent.stopMacAgent();
    await until('agent stopped', () => agent.macAgentStatus().state === 'off');
    from = ip;
    agent.startMacAgent();
  };
  // The first Mac is paired.
  await reconnectFrom('100.64.0.201');
  await until('first Mac asks', () => agent.macAgentStatus().state === 'waiting-for-ok');
  mc.answerPairing('ann', true);
  await until('first Mac paired', () => mc.macConnected('ann', 'nMac'));
  // The second Mac asks; the person allows it as another Mac.
  await reconnectFrom('100.64.0.204');
  await until('second Mac asks', () => mc.macStatus('ann').pending?.id === 'nAir');
  mc.answerPairing('ann', true, 'nAir');
  await until('second Mac paired', () => mc.macConnected('ann', 'nAir'));
  const st = mc.macStatus('ann');
  assert.deepEqual(st.macs.map((m) => m.id).sort(), ['nAir', 'nMac']);
  assert.equal(st.paired?.id, 'nMac', 'the first Mac stays the default');
  assert.equal(st.primaryId, 'nMac');
  // A Mac is found by name; the default when none is named.
  const air = mc.resolveMac('ann', 'anns-air');
  assert.ok(air.ok && air.id === 'nAir');
  const def = mc.resolveMac('ann');
  assert.ok(def.ok && def.id === 'nMac');
  assert.equal(mc.resolveMac('ann', 'nothing-like-it').ok, false);
  // The first Mac comes back: it is still paired, without a question.
  await reconnectFrom('100.64.0.201');
  await until('first Mac back', () => mc.macConnected('ann', 'nMac'));
  assert.equal(mc.macStatus('ann').pending, null, 'no new question');
  // Make the second one the default, then forget it alone: the first becomes the default again.
  mc.setPrimaryMac('ann', 'nAir');
  assert.equal(mc.macStatus('ann').primaryId, 'nAir');
  mc.unpair('ann', 'nAir');
  assert.deepEqual(mc.macStatus('ann').macs.map((m) => m.id), ['nMac']);
  assert.equal(mc.macStatus('ann').primaryId, 'nMac');
  // Forgetting the last Mac alone leaves none (it must not come back from the old single-Mac field).
  mc.unpair('ann', 'nMac');
  assert.deepEqual(mc.macStatus('ann').macs, []);
  assert.equal(mc.macStatus('ann').paired, null);
  // Forget all starts over: the Mac may ask again.
  agent.stopMacAgent();
  mc.unpair('ann');
  from = '100.64.0.201';
  agent.startMacAgent();
  await until('asks again after Forget', () => mc.macStatus('ann').pending?.id === 'nMac');
  agent.stopMacAgent();
  mc.unpair('ann');
});

test('a computer that joined with the person\'s own code pairs at once and takes over as the default; a refusal can be undone', async () => {
  const asked: string[] = [];
  mc.setPairingAskedForTest((_p, node) => asked.push(node.id));
  let own = true;
  mc.setOwnJoinForTest(async (p, id) => own && p === 'ann' && id === '9');
  devices['100.64.0.205'] = { node: { id: '9', name: 'anns-mac-2' }, os: 'macOS', login: 'ann@taskdesk.invalid' };
  const reconnectFrom = async (ip: string) => {
    agent.stopMacAgent();
    await until('agent stopped', () => agent.macAgentStatus().state === 'off');
    from = ip;
    agent.startMacAgent();
  };
  try {
    // Paired on its old network first (its hello's host name is kept).
    await reconnectFrom('100.64.0.201');
    await until('old network', () => mc.macStatus('ann').pending?.id === 'nMac' || mc.macConnected('ann', 'nMac'));
    if (!mc.macConnected('ann', 'nMac')) mc.answerPairing('ann', true, 'nMac');
    await until('old pairing', () => mc.macConnected('ann', 'nMac'));
    assert.equal(mc.macStatus('ann').primaryId, 'nMac');
    asked.length = 0;
    // The same computer on the Dreamshift network, joined with the person's own desktop code: no question, paired, and
    // the default now (its old name is away).
    await reconnectFrom('100.64.0.205');
    await until('paired by its own code', () => mc.macConnected('ann', '9'));
    assert.equal(mc.macStatus('ann').pending, null);
    assert.deepEqual(asked, [], 'nobody is asked');
    assert.equal(mc.macStatus('ann').primaryId, '9');
    assert.ok(mc.macStatus('ann').macs.some((m) => m.id === 'nMac'), 'the old pairing stays (it works again on the old network)');
    // Back on the old network: that pairing still works and becomes the default again.
    await reconnectFrom('100.64.0.201');
    await until('old network again', () => mc.macConnected('ann', 'nMac'));
    await until('default again', () => mc.macStatus('ann').primaryId === 'nMac');
    // Without its own code the same node only asks, and the person hears of it once.
    mc.unpair('ann', '9');
    own = false;
    await reconnectFrom('100.64.0.205');
    await until('asks', () => mc.macStatus('ann').pending?.id === '9');
    assert.deepEqual(asked, ['9']);
    // Refused: it is listed, and Allow there pairs it after all.
    mc.answerPairing('ann', false, '9');
    assert.deepEqual(mc.macStatus('ann').refused.map((r) => r.id), ['9']);
    mc.answerPairing('ann', true, '9');
    assert.deepEqual(mc.macStatus('ann').refused, []);
    await until('allowed after the refusal', () => mc.macConnected('ann', '9'), 15_000);
    // Refused again, then forgotten: it may ask again.
    mc.unpair('ann', '9');
    await until('asks again', () => mc.macStatus('ann').pending?.id === '9');
    mc.answerPairing('ann', false, '9');
    mc.forgetRefused('ann', '9');
    assert.deepEqual(mc.macStatus('ann').refused, []);
    await until('asks after Forget', () => mc.macStatus('ann').pending?.id === '9', 15_000);
  } finally {
    agent.stopMacAgent();
    mc.unpair('ann');
    mc.setOwnJoinForTest(null);
    mc.setPairingAskedForTest(null);
    from = '100.64.0.201';
  }
});

test('the first computer of a new server, joined with the person\'s setup code, is paired at once and nobody is asked', async () => {
  const asked: string[] = [];
  mc.setPairingAskedForTest((_p, node) => asked.push(node.id));
  // Only this node joined with ann's own code (mesh.ts joinedWithOwnCode; the setup code root made counts, mesh.test.ts).
  mc.setOwnJoinForTest(async (p, id) => p === 'ann' && id === '17');
  devices['100.64.0.217'] = { node: { id: '17', name: 'anns-macbook-air' }, os: 'macOS', login: 'ann@taskdesk.invalid' };
  agent.stopMacAgent();
  mc.unpair('ann');
  try {
    assert.deepEqual(mc.macStatus('ann').macs, [], 'nothing paired before');
    from = '100.64.0.217';
    agent.startMacAgent();
    await until('paired by its setup code', () => mc.macConnected('ann', '17'));
    assert.equal(mc.macStatus('ann').pending, null, 'no "waits for your OK"');
    assert.deepEqual(mc.macStatus('ann').pendingList ?? [], []);
    assert.deepEqual(asked, [], 'no push, no question');
    assert.equal(mc.macStatus('ann').primaryId, '17', 'the default computer');
    await until('the computer says connected', () => agent.macAgentStatus().state === 'connected');
  } finally {
    agent.stopMacAgent();
    mc.unpair('ann');
    mc.setOwnJoinForTest(null);
    mc.setPairingAskedForTest(null);
    delete devices['100.64.0.217'];
    from = '100.64.0.201';
  }
});

test('one computer under two names', () => {
  assert.equal(mc.sameComputer({ name: 'janes-macbook-pro' }, { name: 'janes-macbook-pro-2', hostName: 'Janes-MacBook-Pro' }), true);
  assert.equal(mc.sameComputer({ name: 'x', hostName: 'Janes-MacBook-Pro.local' }, { name: 'janes-macbook-pro-2' }), true);
  assert.equal(mc.sameComputer({ name: 'janes-macbook-pro' }, { name: 'janes-macbook-air' }), false);
  // Numbered computers are different ones; the number a network adds to the same host name is not.
  assert.equal(mc.sameComputer({ name: 'desktop-1', hostName: 'DESKTOP-1' }, { name: 'desktop-2', hostName: 'DESKTOP-2' }), false);
  assert.equal(mc.sameComputer({ name: 'office-2', hostName: 'office' }, { name: 'office-3', hostName: 'office' }), true);
  assert.equal(mc.sameComputer({ name: '小明的电脑' }, { name: '李雷的电脑' }), false);
  // The network writes a dotted host name with dashes.
  assert.equal(mc.sameComputer({ name: 'x', hostName: 'Janes-MacBook-Pro.example.box' }, { name: 'janes-macbook-pro-example-box' }), true);
});

test('renameMac: custom name shows ahead of reported label and survives reconnect', async () => {
  mc.unpair('ann');
  from = '100.64.0.201';
  agent.startMacAgent();
  try {
    await until('pending', () => mc.macStatus('ann').pending?.id === 'nMac');
    mc.answerPairing('ann', true, 'nMac');
    await until('connected', () => mc.macConnected('ann', 'nMac'));
    mc.renameMac('ann', 'nMac', 'Tim Office Air');
    assert.equal(mc.macCustomName('ann', 'nMac'), 'Tim Office Air');
    assert.equal(mc.macStatus('ann').macs.find((m) => m.id === 'nMac')?.label, 'Tim Office Air');
    assert.equal(mc.macStatusOf('ann', 'nMac').label, 'Tim Office Air');
  } finally {
    agent.stopMacAgent();
    mc.unpair('ann');
  }
});

test('a Mac\'s Cua Driver report (hello, stats): its two switches, strict booleans; nothing when it is not there', () => {
  assert.deepEqual(mc.cuaThereOf({ accessibility: true, screenRecording: true }), { accessibility: true, screenRecording: true });
  assert.deepEqual(mc.cuaThereOf({ accessibility: true, screenRecording: 'yes' }), { accessibility: true, screenRecording: false });
  assert.equal(mc.cuaThereOf(undefined), undefined, 'not installed there, or a Mac too old to say');
  assert.equal(mc.cuaThereOf(null), undefined, 'explicitly not installed or computer use off');
  assert.equal(mc.cuaThereOf([]), undefined, 'arrays are not valid Cua reports');
  assert.equal(mc.cuaThereOf('ready'), undefined);
});

test('awakeThereOf: keep awake a computer reports, strict booleans', () => {
  assert.equal(mc.awakeThereOf(undefined), undefined);
  assert.equal(mc.awakeThereOf([true]), undefined);
  assert.deepEqual(mc.awakeThereOf({ on: true, ready: 'yes' }), { on: true, ready: false });
  assert.deepEqual(mc.awakeThereOf({ on: true, ready: true }), { on: true, ready: true });
});

test('setAwakeOn toggles keep awake on a paired computer over the channel and updates macStatus', async () => {
  mc.unpair('ann');
  from = '100.64.0.201';
  // Offline: refused with 409.
  const offline = await mc.setAwakeOn('ann', undefined, false);
  assert.equal(offline.ok, false);
  if (!offline.ok) assert.equal(offline.status, 409);

  agent.startMacAgent();
  try {
    await until('pending', () => mc.macStatus('ann').pending?.id === 'nMac');
    mc.answerPairing('ann', true, 'nMac');
    await until('connected with awake cap', () => !!mc.macStatus('ann').macs.find((m) => m.id === 'nMac')?.info?.caps.includes('awake'));

    const off = await mc.setAwakeOn('ann', 'nMac', false);
    assert.equal(off.ok, true);
    if (off.ok) assert.equal(off.awake.on, false);
    assert.equal(mc.macStatus('ann').macs.find((m) => m.id === 'nMac')?.info?.awake?.on, false);

    const on = await mc.setAwakeOn('ann', 'nMac', true);
    assert.equal(on.ok, true);
    if (on.ok) assert.equal(on.awake.on, true);
    assert.equal(mc.macStatus('ann').macs.find((m) => m.id === 'nMac')?.info?.awake?.on, true);
  } finally {
    agent.stopMacAgent();
    mc.unpair('ann');
  }
});

test('the Mac reconnects while the person approves: the command runs on the new connection', async () => {
  mc.unpair('ann');
  agent.startMacAgent();
  let release!: (g: string | null) => void;
  mc.setGrantProvider(() => new Promise<string | null>((r) => (release = r)));
  try {
    await until('pending', () => mc.macStatus('ann').pending?.id === 'nMac');
    mc.answerPairing('ann', true, 'nMac');
    await until('connected', () => mc.macConnected('ann', 'nMac'));
    const job = mc.runOnMac('ann', task.id, { command: 'echo after-reconnect' }, 'test');
    await until('approval asked', () => !!release);
    const before = mc._test.conns.get('ann')!.get('nMac');
    agent._dropChannel();
    await until('back on a new connection', () => mc._test.conns.get('ann')?.get('nMac')?.ready === true && mc._test.conns.get('ann')!.get('nMac') !== before);
    release(null);
    const r = await job;
    assert.equal(r.exitCode, 0, r.error);
    assert.equal(r.output.trim(), 'after-reconnect');
  } finally {
    mc.setGrantProvider(async () => null);
    agent.stopMacAgent();
    mc.unpair('ann');
  }
});

test('a process stopped while the person approves never starts on the Mac', async () => {
  mc.unpair('ann');
  agent.startMacAgent();
  let release!: (g: string | null) => void;
  mc.setGrantProvider(() => new Promise<string | null>((r) => (release = r)));
  try {
    await until('pending', () => mc.macStatus('ann').pending?.id === 'nMac');
    mc.answerPairing('ann', true, 'nMac');
    await until('connected', () => mc.macConnected('ann', 'nMac'));
    const conn = mc._test.conns.get('ann')!.get('nMac')!;
    conn.info = { ...conn.info, guard: { on: true, paired: true, mac: 'g-mac', grants: [] } };
    const sent: string[] = [];
    const send = conn.ws.send.bind(conn.ws);
    conn.ws.send = ((d: string, ...rest: never[]) => (sent.push(JSON.parse(d).t), send(d, ...rest))) as typeof conn.ws.send;
    const p = mc.spawnOnMac('ann', { argv: [], script: 'echo should-not-run', cwd: dir, taskId: task.id, label: 'stopped during approval' });
    await until('approval asked', () => !!release);
    p.kill('SIGTERM');
    assert.equal(p.signalCode, 'SIGTERM');
    release('grant-1');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(sent.filter((t) => t === 'spawn' || t === 'kill'), []);
  } finally {
    mc.setGrantProvider(async () => null);
    agent.stopMacAgent();
    mc.unpair('ann');
  }
});
