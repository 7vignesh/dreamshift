// The setup checklist's rules: which items show where, how a state is decided, and what the setup agent gets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SETUP_ITEMS, applyAction, isDesktopAgent, isMailConnector, itemsFor, localCuaState, loginsState, messengerState, openItems, phoneState, resolve, resolveOne, serverCuaState, type Stored } from './setupitems.ts';

const empty: Stored = { skipped: {}, done: {} };

test('the messenger item: any messenger linked with someone allowed counts, not only WhatsApp', () => {
  const off = { available: true, linked: false, allowed: 0, connected: false };
  const all = (over: Record<string, Partial<typeof off>>) =>
    ['WhatsApp', 'Telegram', 'Slack', 'Discord', 'Email'].map((label) => ({ label, ...off, ...(over[label] ?? {}) }));
  // A fresh setup: nothing linked.
  assert.deepEqual(messengerState(all({})), { ok: false });
  // Telegram alone, with the person allowed: done, WhatsApp never linked.
  assert.deepEqual(messengerState(all({ Telegram: { linked: true, allowed: 1, connected: true } })), { ok: true, detail: 'Telegram' });
  // Linked but nobody may write yet: not done (no one can reach an agent).
  assert.deepEqual(messengerState(all({ WhatsApp: { linked: true, allowed: 0, connected: true } })), { ok: false });
  // Two ready, one offline right now.
  assert.deepEqual(messengerState(all({ WhatsApp: { linked: true, allowed: 2, connected: false }, Email: { linked: true, allowed: 1, connected: true } })), { ok: true, detail: 'WhatsApp (offline now), Email' });
  // Every messenger off on this server: not applicable; one still on keeps the item.
  assert.equal(messengerState(all({}).map((m) => ({ ...m, available: false }))).na, 'Turned off on this server');
  assert.deepEqual(messengerState(all({}).map((m) => ({ ...m, available: m.label === 'Slack' }))), { ok: false });
});

test('the messenger item keeps the id whatsapp, so a saved Later or No stays after the upgrade', () => {
  const item = SETUP_ITEMS.find((i) => i.id === 'whatsapp')!;
  assert.equal(item.title, 'Messenger apps');
  assert.equal(item.manual.open, 'chats');
  for (const m of ['WhatsApp', 'Telegram', 'Slack', 'Discord', 'Email']) assert.ok(item.agent.how.includes(m), m);
  assert.equal(resolveOne('whatsapp', { ok: false }, applyAction(empty, 'whatsapp', 'skip', 'person', undefined, 3)).state, 'skipped');
  assert.equal(resolveOne('whatsapp', { ok: false }, applyAction(empty, 'whatsapp', 'decline', 'person', undefined, 3)).state, 'declined');
});

test('the phone item: only with the Dreamshift network (the phone app needs a Dreamshift server)', () => {
  assert.deepEqual(phoneState({ mesh: false, phones: [], seen: false }), { ok: false, na: 'The phone app needs a Dreamshift server' });
  assert.deepEqual(phoneState({ mesh: true, phones: [], seen: false }), { ok: false });
  assert.deepEqual(phoneState({ mesh: true, phones: ['Pixel'], seen: false }), { ok: true, detail: 'Pixel' });
  assert.deepEqual(phoneState({ mesh: true, phones: [], seen: true }), { ok: true, detail: 'Phone paired' });
  assert.deepEqual(phoneState({ mesh: true, phones: ['', ''], seen: false }), { ok: true, detail: '2 phones' });
  assert.equal(resolveOne('iphone', phoneState({ mesh: true, phones: [], seen: false }), empty).state, 'todo');
});

test('the phone item has no steps: its button opens Settings › Environments › Add phone, which walks through it (App Store, then the code)', () => {
  for (const where of ['mac', 'server'] as const) {
    const phone = itemsFor(where).find((i) => i.id === 'iphone')!;
    assert.equal(phone.manual.open, 'add-phone');
    assert.deepEqual(phone.manual.steps, []);
    assert.match(phone.agent.how, /App Store/);
    assert.doesNotMatch(phone.agent.you, /TestFlight|Xcode/);
  }
  assert.ok(!/tailscale|tailnet/i.test(JSON.stringify(SETUP_ITEMS)), 'no item names Tailscale');
});

test('the passwords item names the password manager really connected', () => {
  assert.deepEqual(loginsState([]), { ok: false });
  assert.equal(loginsState([{ manager: 'taskdesk' }]).detail, 'Dreamshift vault set up');
  assert.equal(loginsState([{ manager: 'taskdesk' }, { manager: 'taskdesk' }]).detail, 'Dreamshift vaults set up');
  assert.equal(loginsState([{}]).detail, '1Password connected');
  assert.equal(loginsState([{ manager: 'bitwarden' }]).detail, 'Bitwarden connected');
  assert.equal(loginsState([{ manager: 'keepassxc' }]).detail, 'KeePassXC connected');
  assert.equal(loginsState([{ manager: 'taskdesk' }, {}]).detail, 'Several password managers connected');
});

test('items only show where they can exist', () => {
  const mac = itemsFor('mac', undefined, 'darwin').map((i) => i.id);
  const server = itemsFor('server').map((i) => i.id);
  assert.ok(mac.includes('cua') && mac.includes('chrome') && mac.includes('dictation') && !mac.includes('mac') && !mac.includes('logins'));
  assert.ok(server.includes('mac') && server.includes('logins') && server.includes('import') && !mac.includes('import') && server.includes('cua') && !server.includes('chrome') && server.includes('dictation'));
  for (const id of ['model', 'github', 'place', 'desktop', 'folders', 'connectors', 'mail', 'iphone', 'whatsapp', 'notify']) assert.ok(mac.includes(id as never) && server.includes(id as never), id);
});

test('the import: only on a server, after the place step and before connectors, opened by an app call', () => {
  const ids = itemsFor('server').map((i) => i.id);
  assert.ok(ids.indexOf('import') > ids.indexOf('place') && ids.indexOf('import') < ids.indexOf('connectors'));
  assert.ok(!itemsFor('mac').some((i) => i.id === 'import'));
  assert.match(SETUP_ITEMS.find((i) => i.id === 'import')!.agent.how, /openImportComputer/);
});

test('a passing check wins; a mark says who did it; a skip only when nothing is done', () => {
  assert.deepEqual(resolveOne('model', { ok: true, detail: 'a@b' }, empty), { id: 'model', state: 'done', by: 'detected', detail: 'a@b' });
  const marked = applyAction(empty, 'model', 'done', 'agent', 'checked', 5);
  assert.equal(resolveOne('model', { ok: true }, marked).by, 'agent');
  assert.deepEqual(resolveOne('model', { ok: false }, marked), { id: 'model', state: 'done', by: 'agent', detail: 'checked', at: 5 });
  const skipped = applyAction(empty, 'whatsapp', 'skip', 'person', undefined, 7);
  assert.equal(resolveOne('whatsapp', { ok: false }, skipped).state, 'skipped');
  assert.equal(resolveOne('whatsapp', { ok: true }, skipped).state, 'done');
  assert.equal(resolveOne('whatsapp', { ok: false, na: 'off here' }, skipped).state, 'na');
  assert.equal(resolveOne('whatsapp', { ok: false }, applyAction(skipped, 'whatsapp', 'unskip', 'person')).state, 'todo');
  // Done after a skip clears the skip; undone goes back to the check.
  const both = applyAction(skipped, 'whatsapp', 'done', 'person');
  assert.equal(both.skipped.whatsapp, undefined);
  assert.equal(resolveOne('whatsapp', undefined, applyAction(both, 'whatsapp', 'undone', 'person')).state, 'todo');
});

test('the setup agent gets only open, not skipped items', () => {
  const items = itemsFor('server');
  let s = applyAction(empty, 'whatsapp', 'skip', 'person');
  s = applyAction(s, 'iphone', 'done', 'person');
  const st = resolve(items, { model: { ok: true } }, s);
  const open = openItems(items, st).map((i) => i.id);
  assert.ok(!open.includes('model') && !open.includes('whatsapp') && !open.includes('iphone'));
  assert.ok(open.includes('connectors') && open.includes('mac'));
  assert.equal(SETUP_ITEMS.length, new Set(SETUP_ITEMS.map((i) => i.id)).size);
});

test('applyAction keeps the setup task', () => {
  const s: Stored = { skipped: {}, done: {}, task: 't1' };
  assert.equal(applyAction(s, 'model', 'skip', 'person').task, 't1');
  assert.equal(applyAction(s, 'model', 'done', 'agent').task, 't1');
});

test('the order on a local install: model, GitHub, then the server offer (security is server only), the desktop app before the rest, notifications last', () => {
  assert.deepEqual(SETUP_ITEMS.map((i) => i.id), ['model', 'security', 'github', 'place', 'desktop', 'folders', 'import', 'connectors', 'chrome', 'logins', 'mail', 'cua', 'dictation', 'mac', 'iphone', 'whatsapp', 'notify']);
  assert.ok(SETUP_ITEMS.find((i) => i.id === 'mail')?.optional);
});

test('on a server: model, GitHub, its security, passwords and the phone first, then the rest in the list order', () => {
  assert.deepEqual(itemsFor('server').map((i) => i.id), ['model', 'github', 'security', 'logins', 'iphone', 'place', 'desktop', 'folders', 'import', 'connectors', 'mail', 'dictation', 'mac', 'cua', 'whatsapp', 'notify']);
  assert.deepEqual(itemsFor('mac').slice(0, 4).map((i) => i.id), ['model', 'place', 'github', 'mail'], 'a computer: the order of the setup session');
  assert.ok(SETUP_ITEMS.filter((i) => i.recommended).every((i) => i.optional));
});

test('the model account can be left for later, declined, or completed', () => {
  const empty: Stored = { skipped: {}, done: {} };
  assert.equal(resolveOne('model', undefined, applyAction(empty, 'model', 'skip', 'person')).state, 'skipped');
  assert.equal(resolveOne('model', undefined, applyAction(empty, 'model', 'decline', 'agent')).state, 'declined');
  assert.equal(applyAction(empty, 'model', 'done', 'agent').done.model?.by, 'agent');
  assert.equal(applyAction(empty, 'whatsapp', 'skip', 'person').skipped.whatsapp !== undefined, true);
});

test('the desktop app is told by its User-Agent', () => {
  assert.ok(isDesktopAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Taskdesk/0.1.0 Chrome/140 Electron/38 Safari/537.36'));
  assert.ok(!isDesktopAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Safari/537.36'));
  assert.ok(!isDesktopAgent('Taskdesk/1 CFNetwork/1568 Darwin/24.0.0'));
  assert.ok(!isDesktopAgent(undefined));
});

test('mail connectors by their kit names', () => {
  for (const n of ['google', 'google-work', 'gmail', 'ms365', 'ms-365-private', 'outlook', 'microsoft-work']) assert.ok(isMailConnector(n), n);
  for (const n of ['github', 'linear', 'googledrive-x', 'slack', 'notion-private']) assert.ok(!isMailConnector(n), n);
});

test('#1282: a new server\'s placeholder name ("Admin") is no name: the setup agent says "the person", never "Hi Admin"', async () => {
  const { setupAgentPrompt } = await import('./setupPrompt.ts');
  for (const name of ['Admin', 'admin', 'Managed via Tart', 'root', '', undefined]) {
    const p = setupAgentPrompt({ platform: 'server', items: [], name });
    assert.match(p, /^Setup with the person:/, String(name));
    assert.doesNotMatch(p, /Admin's|with Admin|Managed's|root's/, String(name));
  }
  assert.match(setupAgentPrompt({ platform: 'server', items: [], name: 'Sina Example' }), /^Setup with Sina:/);
});

test('setup prompt: the name is saved by the agent on a computer of one person, the person sets it on a shared server', async () => {
  const { setupAgentPrompt } = await import('./setupPrompt.ts');
  assert.match(setupAgentPrompt({ platform: 'server', items: [] }), /save it with `POST \/api\/settings` `\{"name"/);
  const shared = setupAgentPrompt({ platform: 'server', items: [], shared: true });
  assert.doesNotMatch(shared, /\{"name"/);
  assert.match(shared, /set it themselves in Settings › Profile/);
});

test('a stored desktop sighting survives every action', () => {
  const s: Stored = { skipped: {}, done: {}, desktopAt: 9 };
  assert.equal(applyAction(s, 'desktop', 'skip', 'person').desktopAt, 9);
});

test('setup prompt: one item per card, then more accounts', async () => {
  const { setupAgentPrompt } = await import('./setupPrompt.ts');
  const { SETUP_ITEMS } = await import('./setupitems.ts');
  for (const platform of ['mac', 'server'] as const) {
    const p = setupAgentPrompt({ platform, items: SETUP_ITEMS, name: 'Alice Example' });
    assert.match(p, /never several items on one card/);
    assert.doesNotMatch(p, /Which of these should I set up now/);
    assert.match(p, /"action": "decline"/);
    assert.match(p, /No, I don't need it/);
    assert.match(p, /More model accounts\*\* \(not on the checklist\)/);
    assert.match(p, /recommend Claude Code/);
    // Setup first: the question what to work on comes only at the end, as the done card's first tasks.
    assert.doesNotMatch(p, /What would you like help with first/);
    assert.match(p, /Do not ask what Alice wants to work on before the setup is through/);
    assert.ok(p.indexOf('## Step 4: ready, what first?') > p.indexOf('## Step 2: one item'), 'the goal question comes after the items');
    // report_done takes at most 6 next steps: the open items go into one step, not one each.
    assert.match(p, /at most 6 in all/);
    assert.doesNotMatch(p, /one "Set up <item> later" for each item/);
  }
});

test('later and no: marked, and back with unskip', () => {
  const empty: Stored = { skipped: {}, done: {} };
  const no = applyAction(empty, 'whatsapp', 'decline', 'person', undefined, 5);
  assert.equal(resolveOne('whatsapp', undefined, no).state, 'declined');
  const later = applyAction(no, 'whatsapp', 'skip', 'agent', undefined, 6);
  assert.equal(resolveOne('whatsapp', undefined, later).state, 'skipped');
  assert.deepEqual(later.declined, {});
  assert.equal(resolveOne('whatsapp', undefined, applyAction(later, 'whatsapp', 'unskip', 'person')).state, 'todo');
  assert.equal(resolveOne('whatsapp', { ok: true }, no).state, 'done');
  assert.equal(openItems(SETUP_ITEMS, resolve(SETUP_ITEMS, {}, no)).some((i) => i.id === 'whatsapp'), false);
});

test('a local install offers a server of its own (recommended, not required); a server keeps its own words', () => {
  const local = itemsFor('mac').find((i) => i.id === 'place')!;
  assert.equal(local.title, 'Your own server');
  assert.ok(local.optional && local.recommended);
  assert.ok(!('server' in local));
  // The walkthrough: the setup token and docs/deploy.md, what moves over, the join.
  for (const w of ['Make a setup token', 'docs/deploy.md', 'Hetzner', 'Hostinger', 'Connect to <host>?', 'No, keep this computer']) assert.ok(local.agent.how.includes(w), w);
  const server = itemsFor('server').find((i) => i.id === 'place')!;
  assert.equal(server.title, 'Where agents run');
  assert.ok(server.optional && !server.recommended);
  assert.match(server.agent.how, /nothing to do/);
  assert.ok(!('server' in server));
});

test('connecting a computer: the desktop app and a join, never git clone + install.sh; the agent reads GET /api/mac first', async () => {
  const { setupAgentPrompt } = await import('./setupPrompt.ts');
  for (const id of ['mac', 'desktop'] as const) {
    const item = itemsFor('server').find((i) => i.id === id)!;
    const text = [item.about, ...item.manual.steps, item.agent.how, item.agent.you].join('\n');
    // Only the warning against it may name a checkout install.
    const rest = text.replace(/never offer git clone[^)]*\)/gi, '');
    assert.ok(!/git clone|install\.sh|TASKDESK_JOIN/.test(rest), `${id} names no checkout install`);
    for (const file of ['Dreamshift-arm64.dmg', 'Dreamshift-x64.dmg', 'DreamshiftSetup.exe', 'Dreamshift-x86_64.AppImage']) assert.ok(text.includes(file), `${id}: ${file}`);
  }
  const mac = itemsFor('server').find((i) => i.id === 'mac')!;
  assert.match(mac.agent.how, /^First read `GET \/api\/mac`/);
  assert.match(mac.agent.how, /pending/);
  assert.ok(!/trust it/i.test(mac.agent.you), 'no extra OK for a computer that joined');
  const prompt = setupAgentPrompt({ platform: 'server', items: [mac] });
  assert.match(prompt, /read `GET \/api\/mac` before any card about/);
  assert.ok(!setupAgentPrompt({ platform: 'mac', items: [] }).includes('GET /api/mac'), 'a computer of its own has no such rule');
});

test('setup session: own server first on a computer, GitHub only for software development, notifications later', async () => {
  const { sessionItems } = await import('./setupitems.ts');
  const ids = (l: { id: string }[]) => l.map((i) => i.id);
  const mac = itemsFor('mac');
  const everyday = sessionItems(mac, { platform: 'mac', developer: false });
  // Mail and calendar are an option of the connectors card: no step of their own, connectors take their place.
  assert.deepEqual(ids(everyday.ask).slice(0, 6), ['place', 'connectors', 'chrome', 'iphone', 'whatsapp', 'dictation']);
  assert.ok(!ids(everyday.ask).includes('mail') && !ids(everyday.later).includes('mail'));
  // Connectors done already: mail is asked on its own again.
  assert.ok(ids(sessionItems(mac.filter((i) => i.id !== 'connectors'), { platform: 'mac' }).ask).includes('mail'));
  assert.ok(!ids(sessionItems(itemsFor('server'), { platform: 'server' }).ask).includes('mail'));
  assert.deepEqual(ids(everyday.later), ['github', 'notify']);
  const dev = sessionItems(mac, { platform: 'mac', developer: true });
  assert.deepEqual(ids(dev.ask).slice(0, 3), ['place', 'github', 'connectors']);
  assert.deepEqual(ids(dev.later), ['notify']);
  // Not answered yet: GitHub is still asked.
  assert.ok(ids(sessionItems(mac, { platform: 'mac' }).ask).includes('github'));
  // A server keeps its own order (model, GitHub, security, passwords, phone first).
  const server = sessionItems(itemsFor('server'), { platform: 'server', developer: true });
  assert.deepEqual(ids(server.ask).slice(0, 5), ['model', 'github', 'security', 'logins', 'iphone']);
  const { setupAgentPrompt } = await import('./setupPrompt.ts');
  const p = setupAgentPrompt({ platform: 'mac', items: everyday.ask, later: everyday.later, name: 'Alice' });
  // The done card names the later items from the live checklist only, never from a list fixed at the start.
  assert.match(p, /For it, call `GET \/api\/setup-items` right before report_done/);
  // Its click starts the rest at once, so the button never says "later" (it did, and a click started the very items
  // the person had just put off).
  assert.match(p, /then one "Set up the rest" step\. A click on it starts those items at once/);
  assert.doesNotMatch(p, /Set up the rest later/);
  assert.match(p, /like GitHub and Notifications/);
  assert.match(p, /Never name an item from this message or from memory/);
  assert.match(p, /started on this computer only/);
  assert.doesNotMatch(setupAgentPrompt({ platform: 'server', items: server.ask, name: 'Alice' }), /started on this computer only/);
});

test('computer use on this computer: a Windows PC or a Linux desktop needs no macOS switches', () => {
  assert.deepEqual(localCuaState({ installed: true, connector: true, perms: null }), { ok: true, detail: 'Ready' });
  assert.deepEqual(localCuaState({ installed: true, connector: false, perms: null }), { ok: false, detail: 'Connector not added (Settings › Connectors: Cua Driver)' });
  assert.deepEqual(localCuaState({ installed: false, connector: true, perms: null }), { ok: false, detail: 'Cua Driver is not installed' });
  assert.deepEqual(localCuaState({ installed: true, connector: true, perms: { accessibility: true, screenRecording: false } }), { ok: false, detail: 'Allow Screen Recording' }, 'a Mac still needs both');
});

test('computer use on a server: about the person\'s computer, back on the list after a yes in the tour', () => {
  const cua = itemsFor('server').find((i) => i.id === 'cua')!;
  assert.match(cua.title, /your computer/);
  assert.match(cua.agent.how, /run_on_mac/);
  assert.equal(itemsFor('mac').find((i) => i.id === 'cua')!.title, 'Computer use (Cua Driver)');
  assert.deepEqual(serverCuaState({ allowed: false, computer: true, cua: true }), { ok: false, detail: 'Waiting for your yes to computer use' });
  assert.deepEqual(serverCuaState({ allowed: true, computer: false, cua: false }), { ok: false, detail: 'Needs your computer: connect it to this server with the desktop app' });
  assert.deepEqual(serverCuaState({ allowed: true, computer: true, cua: false }), { ok: false, detail: 'Install and allow it on your computer' });
  assert.deepEqual(serverCuaState({ allowed: true, computer: true, cua: true }), { ok: true, detail: 'Ready on your computer' });
  // A Mac reports Cua Driver with its two switches, not as a cap: ready only with both on.
  assert.deepEqual(serverCuaState({ allowed: true, computer: true, cua: false, mac: { accessibility: true, screenRecording: true } }), { ok: true, detail: 'Ready on your computer' });
  assert.deepEqual(serverCuaState({ allowed: true, computer: true, cua: false, mac: { accessibility: true, screenRecording: false } }), { ok: false, detail: 'Allow Accessibility and Screen Recording for Cua Driver on your computer' });
  assert.deepEqual(serverCuaState({ allowed: false, computer: true, cua: false, mac: { accessibility: true, screenRecording: true } }), { ok: false, detail: 'Waiting for your yes to computer use' }, 'no yes, no tick');
  // A yes with Cua Driver not installed yet: an open item the setup agent offers, not gone.
  assert.equal(resolveOne('cua', serverCuaState({ allowed: true, computer: true, cua: false }), empty).state, 'todo');
  // A failed first install on a Windows desktop app: why, and when it tries again by itself.
  const failed = resolveOne('cua', serverCuaState({ allowed: true, computer: true, cua: false, windows: { rateLimit: true, retryAt: 5 } }), empty);
  assert.deepEqual([failed.state, failed.detail, failed.retryAt], ['todo', "GitHub's rate limit stopped the Cua Driver install on your computer.", 5]);
});

test('#1334: setup prompt and security item keep internal notes and tool names out of the chat', async () => {
  const { setupAgentPrompt } = await import('./setupPrompt.ts');
  for (const platform of ['mac', 'server'] as const) {
    const p = setupAgentPrompt({ platform, items: itemsFor(platform), name: 'Sina Example' });
    assert.match(p, /Only text meant for Sina in the chat/);
    assert.match(p, /never write notes to yourself, internal instructions, or tool names/);
    assert.match(p, /Monitor/);
  }
  const sec = itemsFor('server').find((i) => i.id === 'security')!;
  assert.match(sec.agent.how, /Tell the person in one plain line that hardening has started/);
  assert.match(sec.agent.how, /without writing internal notes or tool names to the chat/);
});

test('background setup work: start marks running, detected check promotes to done, prompt teaches overlap (#1234)', async () => {
  const { hasBackgroundWork } = await import('./setupitems.ts');
  const { setupAgentPrompt } = await import('./setupPrompt.ts');

  const started = applyAction(empty, 'security', 'start', 'agent', 'Hardening server in the background', 100);
  assert.deepEqual(resolveOne('security', { ok: false }, started), {
    id: 'security',
    state: 'running',
    detail: 'Hardening server in the background',
    at: 100,
  });
  // Running items stay open for the setup agent until finished.
  const server = itemsFor('server');
  const open = openItems(server, resolve(server, {}, started)).map((i) => i.id);
  assert.ok(open.includes('security'));
  // Once the real check passes, running promotes straight to done.
  assert.equal(resolveOne('security', { ok: true, detail: 'Hardened' }, started).state, 'done');
  // Explicit done / skip / decline / undone clears running.
  assert.equal(applyAction(started, 'security', 'done', 'agent', 'Hardened').running?.security, undefined);
  assert.equal(applyAction(started, 'security', 'skip', 'person').running?.security, undefined);
  assert.equal(applyAction(started, 'security', 'decline', 'person').running?.security, undefined);
  assert.equal(applyAction(started, 'security', 'undone', 'person').running?.security, undefined);
  assert.equal(applyAction(started, 'security', 'unskip', 'person').running?.security, undefined);

  const sec = server.find((i) => i.id === 'security')!;
  assert.equal(hasBackgroundWork(sec), true);
  const prompt = setupAgentPrompt({ platform: 'server', items: [sec], name: 'Alice' });
  assert.match(prompt, /Work in the background while asking simpler questions/);
  assert.match(prompt, /"action": "start"/);
  assert.match(prompt, /- Background:/);
});

test('phone: only what a computer must do is marked companion; the rest works from the phone (TAS-291)', () => {
  const companion = SETUP_ITEMS.filter((i) => i.phone).map((i) => i.id).sort();
  assert.deepEqual(companion, ['chrome', 'cua', 'desktop', 'import', 'mac']);
  for (const id of ['model', 'github', 'security', 'logins', 'iphone', 'folders', 'connectors', 'mail', 'whatsapp', 'notify'] as const) {
    assert.equal(SETUP_ITEMS.find((i) => i.id === id)?.phone, undefined, id);
  }
  // The server's list keeps the reason (itemsFor only swaps in the `server` words).
  assert.ok(itemsFor('server').find((i) => i.id === 'import')?.phone);

});

test('the setup agent writes in the app language until the person writes', async () => {
  const { setupAgentPrompt } = await import('./setupPrompt.ts');
  assert.match(setupAgentPrompt({ platform: 'server', items: SETUP_ITEMS, name: 'Jan Example', language: 'de' }), /write in German, the language of Jan's Dreamshift app/);
  assert.match(setupAgentPrompt({ platform: 'server', items: SETUP_ITEMS, name: 'Jan Example' }), /write in English, the language of Jan's Dreamshift app/);
});

test('every checklist title and text a server shows has German, Spanish and French (the web shows title, about and the manual steps, the phones title, about and `phone`)', async () => {
  // @ts-ignore: plain .mjs script
  const { dictOf } = await import('../scripts/i18n-phone-scan.mjs');
  const web: Record<string, Record<string, string>> = { de: (await import('../web/i18n/de.ts')).DE, es: (await import('../web/i18n/es.ts')).ES, fr: (await import('../web/i18n/fr.ts')).FR };
  const items = itemsFor('server');
  // The web also shows each item's manual path (its button and steps) on both kinds of install; the phones do not.
  const shown = (phone: boolean) => [...new Set([...items.flatMap((i) => [i.title, i.about, phone ? (i.phone ?? '') : '']), ...(phone ? [] : [...items, ...itemsFor('mac')].flatMap((i) => [i.manual.label, ...i.manual.steps]))].filter(Boolean))];
  const missing = ['de', 'es', 'fr'].flatMap((code) =>
    ([['web', web[code], shown(false)], ['ios', dictOf('ios', code), shown(true)], ['android', dictOf('android', code), shown(true)]] as [string, Record<string, string>, string[]][]).flatMap(([app, dict, texts]) => texts.filter((t) => !(t in dict)).map((t) => `${app} ${code}: ${t.slice(0, 60)}`)),
  );
  assert.deepEqual(missing, []);
});
