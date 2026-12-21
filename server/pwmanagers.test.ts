// Password managers besides 1Password (pwmanagers.ts): tokens, Bitwarden's parsers and its `bw` run (a fake `bw` that
// checks no secret is in argv), KeePassXC's XML reader and a real .kdbx through keepassxc-cli when it is installed,
// and the website-logins flow on a Bitwarden vault (free and on request) through the manager layer.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createECDH, createHash } from 'node:crypto';

process.env.TASKDESK_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'td-pwm-'));
process.env.TASKDESK_SECRETS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'td-pwm-secrets-'));
const pwm = await import('./pwmanagers.ts');
const bw = await import('./bitwarden.ts');
const kpx = await import('./keepassxc.ts');
const sl = await import('./sitelogins.ts');
const pw = await import('./pwstore.ts');
const sealed = await import('./sealed.ts');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-pwm-run-'));
after(() => {
  for (const d of [tmp, process.env.TASKDESK_DATA!, process.env.TASKDESK_SECRETS_DIR!]) fs.rmSync(d, { recursive: true, force: true });
});

const PASSWORD = ['fake', 'master', 'pass', '4'].join('-');
const SECRET = ['fake', 'client', 'secret', 'value'].join('-');
const CLIENT = 'user.0b0e9a8c-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const bwToken = (over: Record<string, string> = {}) => pwm.encodeToken('bitwarden', { server: 'https://vault.example.com', clientId: CLIENT, clientSecret: SECRET, password: PASSWORD, ...over });

test('tokens: each manager knows its own, and nothing else passes', () => {
  assert.equal(pwm.managerOfToken(`ops_${'A'.repeat(60)}`), 'onepassword');
  assert.equal(pwm.managerOfToken(bwToken()), 'bitwarden');
  const k = pwm.encodeToken('keepassxc', { file: '/srv/k/agents.kdbx', password: PASSWORD });
  assert.equal(pwm.managerOfToken(k), 'keepassxc');
  assert.deepEqual(pwm.decodeToken(k, 'keepassxc'), { file: '/srv/k/agents.kdbx', password: PASSWORD });
  assert.equal(pwm.decodeToken(k, 'bitwarden'), null);
  for (const bad of ['', 'ops_short', 'bw_!!!', `bw_${Buffer.from('[1,2]').toString('base64url')}AAAAAAAAAAAAAAAA`, `xx_${'A'.repeat(40)}`, `bw_ ${'A'.repeat(40)}`]) assert.equal(pwm.managerOfToken(bad), null, bad);
  assert.equal(pwm.labelOf(undefined), '1Password');
  assert.equal(pwm.managerIdOf({}), 'onepassword');
  // Bitwarden ids are UUIDs, KeePassXC's 32 hex digits, 1Password's 26 letters: all pass the shared id check.
  for (const id of ['0b0e9a8c-1c2d-4e5f-8a9b-0c1d2e3f4a5b', 'a'.repeat(32), 'abcdefghijklmnopqrstuvwxyz']) assert.ok(pwm.ITEM_ID.test(id), id);
  assert.ok(!pwm.ITEM_ID.test('../etc/passwd'));
});

test('Bitwarden: the credential is checked (https server, API key shape, master password)', () => {
  assert.equal(bw.credOf(bwToken()).server, 'https://vault.example.com');
  assert.throws(() => bw.credOf(bwToken({ server: 'http://vault.example.com' })), /https/);
  assert.throws(() => bw.credOf(bwToken({ clientId: 'nope' })), /client_id/);
  assert.throws(() => bw.credOf(bwToken({ password: '' })), /master password/);
  assert.equal(bw.credOf(pwm.encodeToken('bitwarden', { clientId: CLIENT, clientSecret: SECRET, password: PASSWORD })).server, bw.DEFAULT_SERVER);
});

const U = (n: number) => `0b0e9a8c-1c2d-4e5f-8a9b-${String(n).padStart(12, '0')}`;
const FOLDERS = { folders: [{ id: U(900), name: 'Agents' }, { id: U(901), name: 'Private' }], collections: [{ id: U(910), name: 'Ops' }], organizations: [{ id: U(920), name: 'Acme' }] };
const ITEMS = [
  { id: U(1), type: 1, name: 'GitHub', folderId: U(900), login: { username: 'bot@example.com', password: PASSWORD, totp: 'JBSWY3DPEHPK3PXP', uris: [{ uri: 'https://github.com/login' }] } },
  { id: U(2), type: 1, name: 'Bank', folderId: U(901), login: { username: 'me', password: PASSWORD, uris: [{ uri: 'https://bank.example.com' }] } },
  { id: U(3), type: 1, name: 'Old', folderId: U(900), deletedDate: '2026-01-01T00:00:00Z', login: { uris: [{ uri: 'https://old.example.com' }] } },
  { id: U(4), type: 1, name: 'No website', folderId: U(900), login: { username: 'x' } },
  { id: U(5), type: 1, name: 'Grafana', collectionIds: [U(910)], organizationId: U(920), login: { username: 'ops', password: PASSWORD, uris: [{ uri: 'grafana.example.com' }] } },
  { id: U(6), type: 3, name: 'Company Visa', folderId: U(900), revisionDate: '2026-11-01T10:00:00Z', card: { cardholderName: 'Alex Doe', number: '4111 1111 1111 1111', expMonth: '7', expYear: '29', code: '123' } },
  { id: U(7), type: 2, name: 'A note', folderId: U(900) },
];

test('Bitwarden: only live logins with a website in the scope; folders, collections and organizations by name', () => {
  const j = JSON.stringify(ITEMS);
  assert.deepEqual(bw.parseItems(j, 'Agents', FOLDERS).map((m) => m.title), ['GitHub']);
  assert.deepEqual(bw.parseItems(j, 'agents', FOLDERS).map((m) => m.title), ['GitHub']);
  assert.deepEqual(bw.parseItems(j, 'Ops', FOLDERS).map((m) => m.title), ['Grafana']);
  assert.deepEqual(bw.parseItems(j, 'Acme', FOLDERS).map((m) => m.title), ['Grafana']);
  assert.deepEqual(bw.parseItems(j, '*', FOLDERS).map((m) => m.title).sort(), ['Bank', 'GitHub', 'Grafana']);
  assert.deepEqual(bw.parseItems(j, 'Agents', FOLDERS)[0], { id: U(1), title: 'GitHub', hosts: ['github.com'], user: 'bot@example.com' });
  // An item outside the scope gives nothing, also when asked for by id.
  assert.deepEqual(bw.parseItem(JSON.stringify(ITEMS[1]), 'Agents', FOLDERS), { meta: null, secrets: {} });
  assert.deepEqual(bw.parseItem(JSON.stringify(ITEMS[0]), 'Agents', FOLDERS).secrets, { username: 'bot@example.com', password: PASSWORD, otp: 'JBSWY3DPEHPK3PXP' });
  assert.deepEqual(bw.parseItem('not json', 'Agents', FOLDERS), { meta: null, secrets: {} });
});

test('Bitwarden: cards give title, last 4 and expiry; the number and code only as secrets', () => {
  const cards = bw.parseCards(JSON.stringify(ITEMS), 'Agents', FOLDERS);
  assert.deepEqual(cards, [{ id: U(6), title: 'Company Visa', last4: '1111', exp: '07/2029' }]);
  const { secrets } = bw.parseCardItem(ITEMS[5], 'Agents', FOLDERS);
  assert.deepEqual(secrets, { number: '4111111111111111', name: 'Alex Doe', expMonth: '07', expYear: '2029', cvc: '123', changedAt: '2026-11-01T10:00:00.000Z' });
  assert.deepEqual(bw.parseCardItem(ITEMS[5], 'Private', FOLDERS), { meta: null, secrets: null });
});

// A fake `bw`: answers like the real CLI and records each call; it fails when a secret shows up in its arguments.
function fakeBw(): { bin: string; log: string } {
  const bin = path.join(tmp, 'bw');
  const log = path.join(tmp, 'bw.log');
  const data = path.join(tmp, 'bw-data.json');
  fs.writeFileSync(data, JSON.stringify({ items: ITEMS, ...FOLDERS }));
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('fs');
const a = process.argv.slice(2);
const secrets = [${JSON.stringify(PASSWORD)}, ${JSON.stringify(SECRET)}];
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ a, home: process.env.HOME, session: process.env.BW_SESSION || null, env: Object.keys(process.env).sort() }) + '\\n');
if (a.some((x) => secrets.some((s) => x.includes(s)))) { console.error('secret in argv'); process.exit(9); }
if (!a.includes('--nointeraction')) { console.error('interactive'); process.exit(8); }
const d = JSON.parse(fs.readFileSync(${JSON.stringify(data)}, 'utf8'));
const cmd = a.filter((x) => x !== '--nointeraction');
if (cmd[0] === 'config') process.exit(0);
if (cmd[0] === 'login') { if (process.env.BW_CLIENTID !== ${JSON.stringify(CLIENT)} || process.env.BW_CLIENTSECRET !== ${JSON.stringify(SECRET)}) { console.error('bad api key'); process.exit(1); } process.exit(0); }
if (cmd[0] === 'unlock') { if (process.env.TD_BW_PASSWORD !== ${JSON.stringify(PASSWORD)}) { console.error('Invalid master password.'); process.exit(1); } process.stdout.write('c2Vzc2lvbmtleWZvcnRoZXRlc3Q='); process.exit(0); }
if (process.env.BW_SESSION !== 'c2Vzc2lvbmtleWZvcnRoZXRlc3Q=') { console.error('locked'); process.exit(1); }
if (cmd[0] === 'list') { process.stdout.write(JSON.stringify(d[cmd[1]])); process.exit(0); }
if (cmd[0] === 'get' && cmd[1] === 'item') { const it = d.items.find((x) => x.id === cmd[2]); if (!it) { console.error('Not found.'); process.exit(1); } process.stdout.write(JSON.stringify(it)); process.exit(0); }
console.error('unknown ' + cmd.join(' ')); process.exit(2);
`,
    { mode: 0o755 },
  );
  return { bin, log };
}

test('Bitwarden: a read signs in, unlocks and wipes its folder; secrets only in the environment, never in argv', async () => {
  const { bin, log } = fakeBw();
  process.env.TASKDESK_BW_BIN = bin;
  try {
    const list = await bw.bitwarden.listItems(bwToken(), 'Agents');
    assert.deepEqual(list.map((m) => m.title), ['GitHub']);
    const got = await bw.bitwarden.getItem(bwToken(), 'Agents', U(1));
    assert.equal(got.secrets.password, PASSWORD);
    assert.deepEqual(await bw.bitwarden.getItem(bwToken(), 'Agents', U(2)), { meta: null, secrets: {} });
    const card = await bw.bitwarden.getCard(bwToken(), 'Agents', U(6));
    assert.equal(card.meta?.last4, '1111');
    await assert.rejects(bw.bitwarden.listItems(bwToken(), 'Nope'), /no folder, collection or organization named "Nope"/);
    await assert.rejects(bw.bitwarden.listItems(bwToken({ password: 'wrong-password' }), 'Agents'), /Invalid master password/);
    await assert.rejects(bw.bitwarden.getItem(bwToken(), 'Agents', '../x'), /Bad item id/);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { a: string[]; home: string; env: string[] });
    assert.ok(calls.length > 6);
    // Each read used its own private folder, and none of them is left.
    const homes = [...new Set(calls.map((c) => c.home))];
    assert.ok(homes.length >= 6);
    for (const h of homes) assert.ok(!fs.existsSync(h), `${h} left behind`);
    // Only the variables bw needs, nothing of the service's own environment.
    for (const c of calls) for (const k of c.env) assert.ok(['PATH', 'HOME', 'BITWARDENCLI_APPDATA_DIR', 'BW_NOINTERACTION', 'BW_CLIENTID', 'BW_CLIENTSECRET', 'TD_BW_PASSWORD', 'BW_SESSION', 'NODE_EXTRA_CA_CERTS'].includes(k) || /^(LC_|LANG|PWD|SHLVL|_)/.test(k), k);
  } finally {
    delete process.env.TASKDESK_BW_BIN;
  }
});

test('Bitwarden: a vault is copied in with one sign-in, because servers refuse the 11th in a minute', async () => {
  const { bin, log } = fakeBw();
  fs.rmSync(log, { force: true });
  process.env.TASKDESK_BW_BIN = bin;
  try {
    sl.putVault('copy', { name: '*', account: 'vault.example.com', tier: 'free', manager: 'bitwarden', token: bwToken() });
    const to = pw.createVault('copy', { name: 'Copied', level: 'free' });
    assert.deepEqual(await pw.copyConnected('copy', sl.vaultsOf('copy')[0].slug, to.slug, false), { added: 3, updated: 0, failed: 0 });
    const github = pw.itemsOf('copy', to.slug).find((i) => i.title === 'GitHub')!;
    assert.deepEqual(pw.revealItem('copy', to.slug, github.id), { username: 'bot@example.com', password: PASSWORD, otp: 'JBSWY3DPEHPK3PXP' });
    assert.equal(fs.readFileSync(log, 'utf8').match(/"login"/g)?.length, 1);
  } finally {
    delete process.env.TASKDESK_BW_BIN;
  }
});

test('copy: a vault renamed in 1Password is read by its new name through getItems too (byName)', async () => {
  const op = path.join(tmp, 'op');
  fs.writeFileSync(op, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify([{ name: 'New' }]));\n`, { mode: 0o755 });
  const reads: string[] = [];
  const fake: import('./pwmanagers.ts').Manager = {
    id: 'onepassword',
    label: '1Password',
    listItems: async () => [],
    getItem: async () => ({ meta: null, secrets: {} }),
    getItems: async (_t, scope) => {
      reads.push(scope);
      if (scope !== 'New') throw new Error(`"${scope}" isn't a vault`);
      return [{ meta: { id: U(1), title: 'GitHub', hosts: ['github.com'] }, secrets: { username: 'bot@example.com', password: PASSWORD } }];
    },
    listCards: async () => [],
    getCard: async () => ({ meta: null, secrets: null }),
  };
  pwm._setManager('onepassword', fake);
  process.env.TASKDESK_OP_BIN = op;
  try {
    const src = sl.putVault('renamed', { name: 'Old', account: 'my.1password.com', tier: 'free', token: `ops_${'A'.repeat(60)}` });
    const to = pw.createVault('renamed', { name: 'Copied', level: 'free' });
    assert.deepEqual(await pw.copyConnected('renamed', src.slug, to.slug, false), { added: 1, updated: 0, failed: 0 });
    assert.deepEqual(reads, ['Old', 'New']);
    assert.equal(sl.vaultsOf('renamed').find((x) => x.slug === src.slug)?.name, 'New');
  } finally {
    pwm._setManager('onepassword', null);
    delete process.env.TASKDESK_OP_BIN;
  }
});

const kxml = (b: string) => `<?xml version="1.0" encoding="utf-8" standalone="yes"?><KeePassFile><Meta><RecycleBinEnabled>True</RecycleBinEnabled><RecycleBinUUID>${b}</RecycleBinUUID></Meta><Root>`;
const uuid = (hex: string) => Buffer.from(hex, 'hex').toString('base64');
const entry = (hex: string, f: Record<string, string>) => `<Entry><UUID>${uuid(hex)}</UUID>${Object.entries(f).map(([k, v]) => `<String><Key>${k}</Key><Value>${v}</Value></String>`).join('')}<History><Entry><UUID>${uuid(hex)}</UUID><String><Key>Password</Key><Value>old</Value></String></Entry></History></Entry>`;

test('KeePassXC: entries with their group path; recycle bin and history are never used', () => {
  const bin = 'f'.repeat(32);
  const xml = `${kxml(uuid(bin))}<Group><UUID>${uuid('0'.repeat(32))}</UUID><Name>Root</Name>
    ${entry('1'.repeat(32), { Title: 'Top', URL: 'https://top.example.com', UserName: 'u', Password: 'p' })}
    <Group><UUID>${uuid('2'.repeat(32))}</UUID><Name>Agents</Name>
      ${entry('3'.repeat(32), { Title: 'GitHub &amp; co', URL: 'https://github.com/login', UserName: 'bot', Password: PASSWORD, otp: 'otpauth://totp/x?secret=JBSWY3DPEHPK3PXP' })}
      <Group><UUID>${uuid('4'.repeat(32))}</UUID><Name>Deep</Name>${entry('5'.repeat(32), { Title: 'Deep one', URL: 'deep.example.com', Password: 'd', 'TOTP Seed': 'JBSW Y3DP', 'TOTP Settings': '30;8' })}</Group>
    </Group>
    <Group><UUID>${uuid(bin)}</UUID><Name>Recycle Bin</Name>${entry('6'.repeat(32), { Title: 'Deleted', URL: 'https://gone.example.com', Password: 'x' })}</Group>
  </Group></Root></KeePassFile>`;
  const all = kpx.entriesOf(xml);
  assert.deepEqual(all.map((e) => e.fields.Title), ['Top', 'GitHub & co', 'Deep one']);
  assert.deepEqual(kpx.listOf(all, 'Agents').map((m) => m.title), ['GitHub & co', 'Deep one']);
  assert.deepEqual(kpx.listOf(all, 'agents/deep').map((m) => m.title), ['Deep one']);
  assert.deepEqual(kpx.listOf(all, '*').length, 3);
  assert.deepEqual(kpx.listOf(all, 'Agent'), []);
  const it = kpx.itemOf(all, 'Agents', '3'.repeat(32));
  assert.deepEqual(it.secrets, { username: 'bot', password: PASSWORD, otp: 'otpauth://totp/x?secret=JBSWY3DPEHPK3PXP' });
  assert.deepEqual(kpx.itemOf(all, 'Agents', '1'.repeat(32)), { meta: null, secrets: {} });
  assert.equal(kpx.itemOf(all, 'Agents', '5'.repeat(32)).secrets.otp, 'otpauth://totp/KeePass?secret=JBSWY3DP&period=30&digits=8');
  assert.throws(() => kpx.parseXml('<a><b></a>'), /well-formed/);
  assert.equal(kpx.parseXml('<a>&constructor;&toString;&amp;</a>').kids[0].text, '&constructor;&toString;&');
  assert.equal(kpx.parseXml('<a>&#xD800;&#55296;ok</a>').kids[0].text, 'ok');
  assert.throws(() => kpx.credOf(pwm.encodeToken('keepassxc', { file: 'relative.kdbx', password: 'x' })), /absolute/);
  assert.throws(() => kpx.credOf(pwm.encodeToken('keepassxc', { file: '/a/../b.kdbx', password: 'x' })), /absolute/);
});

const hasKpx = spawnSync('keepassxc-cli', ['--version']).status === 0;
test('KeePassXC: a real database through keepassxc-cli (skipped without it)', { skip: !hasKpx && 'keepassxc-cli is not installed' }, async () => {
  const db = path.join(tmp, 'agents.kdbx');
  const pw = ['kdbx', 'test', 'pass', '8'].join('-');
  const cli = (args: string[], input: string) => execFileSync('keepassxc-cli', args, { input, env: { PATH: '/usr/bin:/bin', HOME: tmp, QT_QPA_PLATFORM: 'offscreen' }, stdio: ['pipe', 'pipe', 'pipe'] });
  cli(['db-create', '-q', '-p', db], `${pw}\n${pw}\n`);
  cli(['mkdir', '-q', db, 'Agents'], `${pw}\n`);
  cli(['mkdir', '-q', db, 'Private'], `${pw}\n`);
  cli(['add', '-q', '-u', 'bot@example.com', '--url', 'https://github.com/login', '-p', db, 'Agents/GitHub'], `${pw}\n${PASSWORD}\n`);
  cli(['add', '-q', '-u', 'me', '--url', 'https://bank.example.com', '-p', db, 'Private/Bank'], `${pw}\n${PASSWORD}\n`);
  const token = pwm.encodeToken('keepassxc', { file: db, password: pw });
  const list = await kpx.keepassxc.listItems(token, 'Agents');
  assert.deepEqual(list.map((m) => [m.title, m.hosts, m.user]), [['GitHub', ['github.com'], 'bot@example.com']]);
  const got = await kpx.keepassxc.getItem(token, 'Agents', list[0].id);
  assert.deepEqual(got.secrets, { username: 'bot@example.com', password: PASSWORD });
  // Bank is in another group: not in the Agents scope, also by id.
  const bank = (await kpx.keepassxc.listItems(token, '*')).find((m) => m.title === 'Bank')!;
  assert.deepEqual(await kpx.keepassxc.getItem(token, 'Agents', bank.id), { meta: null, secrets: {} });
  await assert.rejects(kpx.keepassxc.listItems(pwm.encodeToken('keepassxc', { file: db, password: 'wrong' }), 'Agents'), /KeePassXC:/);
  await assert.rejects(kpx.keepassxc.listItems(token, 'Nope'), /no entries in a group "Nope"/);
});

test('website logins on a Bitwarden vault: free and on request go through the manager, 1Password untouched', async () => {
  const P = 'td-alice';
  const reads: string[] = [];
  const fake: import('./pwmanagers.ts').Manager = {
    id: 'bitwarden',
    label: 'Bitwarden',
    listItems: async (t, scope) => (reads.push(`list ${scope} ${t === bwToken() ? 'ok' : 'other'}`), bw.parseItems(JSON.stringify(ITEMS), scope, FOLDERS)),
    getItem: async (t, scope, id) => (reads.push(`get ${scope} ${id}`), bw.parseItem(JSON.stringify(ITEMS.find((i) => i.id === id) ?? {}), scope, FOLDERS)),
    listCards: async (_t, scope) => bw.parseCards(JSON.stringify(ITEMS), scope, FOLDERS),
    getCard: async (_t, scope, id) => bw.parseCardItem(ITEMS.find((i) => i.id === id) ?? {}, scope, FOLDERS),
  };
  pwm._setManager('bitwarden', fake);
  try {
    // Free: the token goes into the service-only store, the vault says its manager.
    const items = await sl.checkFreeToken(bwToken(), 'Agents');
    const v = sl.putVault(P, { name: 'Agents', account: 'vault.example.com', tier: 'free', token: bwToken(), index: JSON.parse(JSON.stringify(items)) });
    assert.equal(v.manager, 'bitwarden');
    assert.deepEqual(v.index?.map((m) => m.id), [U(1)]);
    assert.throws(() => sl.putVault(P, { name: 'Other', account: 'x', tier: 'free', manager: 'keepassxc', token: bwToken() }), /another password manager/);
    assert.throws(() => sl.putVault(P, { name: 'Other', account: 'x', tier: 'free', token: 'bw_nonsense' }), /not a token/);
    const s = await sl.freeSecrets(P, v.slug, U(1));
    assert.equal(s.s.password, PASSWORD);
    await assert.rejects(sl.freeSecrets(P, v.slug, U(2)), /No such item/);
    // On request: sealed to the phone, read only with the token the phone hands back.
    const phone = createECDH('prime256v1');
    phone.generateKeys();
    sl.setPhoneKey(P, phone.getPublicKey('base64'), undefined);
    const tok = bwToken({ password: PASSWORD });
    const r = sl.putVault(P, { name: 'Ops', account: 'vault.example.com', tier: 'request', manager: 'bitwarden', sealed: sealed.seal(phone.getPublicKey('base64'), tok, sealed.aadFor('release', P, 'ops')), tokenHash: createHash('sha256').update(tok).digest('hex'), index: [{ id: U(5), title: 'Grafana', hosts: ['grafana.example.com'] }] });
    assert.equal(r.manager, 'bitwarden');
    assert.deepEqual(r.index, [{ id: U(5), title: 'Grafana', hosts: ['grafana.example.com'] }]);
    const { grant } = sl.requestLogin({ person: P, taskId: 't1', taskTitle: 'Check dashboards', reason: 'Read Grafana', site: 'example.com', host: 'grafana.example.com', vaults: ['ops'], item: { vault: 'ops', id: U(5), title: 'Grafana' } });
    const view = sl.phoneView(P).grants.find((x) => x.id === grant.id)!;
    const box = (view as unknown as { sealed: Record<string, import('./sealed.ts').Sealed> }).sealed.ops;
    const opened = sealed.open(phone.getPrivateKey(), phone.getPublicKey('base64'), box, sealed.aadFor('release', P, 'ops'));
    assert.equal(opened, tok);
    const done = await sl.approveLogin(P, grant.id, { ops: opened }, view.rev);
    assert.equal(done.state, 'active');
    assert.ok(reads.some((x) => x === `get Ops ${U(5)}`));
  } finally {
    pwm._setManager('bitwarden', null);
  }
});
