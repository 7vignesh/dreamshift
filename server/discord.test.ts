// The Discord adapter against a fake Discord (REST API + a Gateway WebSocket): connecting the bot, linking a user with
// a one-time code, strangers and servers ignored, buttons that carry their card, slash commands, Disconnect; plus the
// text rules.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { until } from './testuntil.ts';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-dc-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
// Bot tokens are vault secrets (docs/secrets.md): a vault's token file goes here, never to the server's /srv path.
process.env.TASKDESK_SECRETS_DIR = path.join(dir, 'secrets');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';

// A fake test token, built from parts so secret scanners do not take it for a real one.
const TOKEN = ['MTAwMDAwMDAwMDAwMDAwMDAw', 'GtEsTx', 'testtesttesttesttesttesttesttesttesttest'].join('.');
const BOT_ID = '100000000000000001';
const ADA = '200000000000000001';
const ZED = '300000000000000001';
const DM = '400000000000000001';
const calls: { method: string; route: string; body: unknown }[] = [];
const frames: { op: number; d?: unknown }[] = [];
let sock: WebSocket | null = null;
let seq = 0;
/** The direct message as Discord keeps it, oldest first. */
const history: { id: string; [k: string]: unknown }[] = [];
const api = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    const route = (req.url ?? '').replace(/^\/api/, '');
    const auth = String(req.headers.authorization ?? '');
    let body: unknown = raw;
    try {
      body = JSON.parse(raw);
    } catch {
      // multipart or empty
    }
    calls.push({ method: req.method!, route, body });
    const send = (status: number, j?: unknown) => {
      res.statusCode = status;
      res.end(j === undefined ? '' : JSON.stringify(j));
    };
    if (req.url === '/gone') return send(404);
    if (auth !== `Bot ${TOKEN}`) return send(401, { message: '401: Unauthorized', code: 0 });
    if (route === '/users/@me') return send(200, { id: BOT_ID, username: 'taskdesk', bot: true });
    if (route === '/applications/@me') return send(200, { id: '500000000000000001' });
    if (req.method === 'PUT' && /\/commands$/.test(route)) return send(200, []);
    if (/\/callback$/.test(route)) return send(204);
    if (route === '/users/@me/channels') return send(200, { id: DM });
    // Discord gives the messages right after the id, at most 100, newest first.
    const after = new RegExp(`^/channels/${DM}/messages\\?after=(\\d+)&limit=100$`).exec(route)?.[1];
    if (after) return send(200, history.filter((m) => BigInt(m.id) > BigInt(after)).slice(0, 100).reverse());
    return send(200, { id: '600000000000000001' });
  });
});
const wss = new WebSocketServer({ server: api });
wss.on('connection', (ws) => {
  sock = ws;
  ws.on('message', (m) => {
    const f = JSON.parse(String(m)) as { op: number; d?: { token?: string } };
    frames.push(f);
    if (f.op === 1) ws.send(JSON.stringify({ op: 11 }));
    if (f.op === 2) {
      if (f.d?.token !== TOKEN) return ws.close(4004);
      ws.send(JSON.stringify({ op: 0, s: ++seq, t: 'READY', d: { session_id: 's1', resume_gateway_url: `ws://127.0.0.1:${port}`, user: { id: BOT_ID, username: 'taskdesk', bot: true } } }));
    }
  });
  ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }));
});
await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
const port = (api.address() as { port: number }).port;
process.env.TASKDESK_DISCORD_API = `http://127.0.0.1:${port}/api`;
process.env.TASKDESK_DISCORD_GATEWAY = `ws://127.0.0.1:${port}`;

const dc = await import('./discord.ts');

after(() => {
  dc.discordUnlink(null);
  wss.close();
  api.close();
});

let n = 0;
const event = (t: string, d: unknown) => sock!.send(JSON.stringify({ op: 0, s: ++seq, t, d }));
const dm = (user: string, content: string, extra: Record<string, unknown> = {}) =>
  event('MESSAGE_CREATE', { id: `7000000000000000${++n}`, channel_id: DM, author: { id: user, username: user === ADA ? 'ada' : 'zed', global_name: user === ADA ? 'Ada Lovelace' : null }, content, type: 0, ...extra });
const posted = () => calls.filter((c) => c.method === 'POST' && c.route === `/channels/${DM}/messages`);

test('wrong tokens are refused in plain words before anything is saved', async () => {
  await assert.rejects(dc.setToken(null, 'not-a-token'), /Bot › Reset Token/);
  await assert.rejects(dc.setToken(null, 'MTAwMDAwMDAwMDAwMDAwMDAw.GtEsTx.wrongwrongwrongwrongwrongwrongwrong'), /refused the token/); // private-scan: allow fake test token
  assert.equal(dc.discordStatus(null).bot, null);
});

test('connect, register commands, link with a code, then only the linked user is let in', async () => {
  const st = await dc.setToken(null, TOKEN);
  assert.equal(st.state, 'connected');
  assert.equal(st.bot, 'taskdesk');
  assert.match(st.invite ?? '', /client_id=500000000000000001&scope=bot\+applications\.commands/);
  const identify = frames.find((f) => f.op === 2) as { d: { intents: number } };
  assert.equal(identify.d.intents, (1 << 12) | (1 << 9) | (1 << 0), 'direct messages, servers and their messages without content');
  const cmds = calls.find((c) => c.method === 'PUT')!.body as { name: string; contexts: number[]; description_localizations: Record<string, string> }[];
  assert.deepEqual(
    cmds.map((c) => [c.name, c.contexts, c.description_localizations]),
    [
      ['new', [1], { de: 'Einen neuen Chat starten', 'es-ES': 'Iniciar un chat nuevo', 'es-419': 'Iniciar un chat nuevo', fr: 'Démarrer une nouvelle discussion' }],
      ['stop', [1], { de: 'Stoppen, was der Agent gerade tut', 'es-ES': 'Detener lo que está haciendo el agente', 'es-419': 'Detener lo que está haciendo el agente', fr: 'Arrêter ce que l’agent est en train de faire' }],
      ['help', [1], { de: 'Was du hier schreiben kannst', 'es-ES': 'Qué puedes escribir aquí', 'es-419': 'Qué puedes escribir aquí', fr: 'Ce que vous pouvez écrire ici' }],
    ],
  );
  assert.equal(dc.discordChannel.live(null), false, 'not live without a linked user');

  // A stranger, a wrong code, a server message and another bot: ignored, nothing sent.
  dm(ZED, 'hello');
  dm(ZED, 'TD-00000000');
  const { code } = dc.discordLink(null);
  dm(ADA, code!, { guild_id: '800000000000000001' });
  dm(ADA, code!, { author: { id: '900000000000000001', bot: true } });
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(dc.discordStatus(null).allow, []);
  assert.equal(posted().length, 0);

  const link = dc.discordLink(null);
  assert.match(link.code!, /^TD-[0-9A-F]{8}$/);
  assert.equal(link.link, `https://discord.com/users/${BOT_ID}`);
  dm(ADA, link.code!);
  await until('discord user allowed', () => dc.discordStatus(null).allow.length === 1, 3000);
  await until('linked reply posted', () => posted().some((c) => /Linked/.test((c.body as { content: string }).content)), 3000);
  assert.equal(dc.discordStatus(null).names[ADA], 'Ada Lovelace');
  assert.equal(dc.discordChannel.live(null), true);

  // The code is used up.
  dm(ZED, link.code!);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(dc.discordStatus(null).allow, [ADA]);
});

test('buttons carry their card, five to a row; no mentions ever ping', async () => {
  calls.length = 0;
  const choices = Array.from({ length: 7 }, (_, i) => ({ label: `Option ${i + 1}` }));
  await dc.discordChannel.send(null, { parts: ['Pick one'], media: [], choices, card: 'abc123' } as never);
  const body = posted().at(-1)!.body as { content: string; components: { components: { custom_id: string; label: string }[] }[]; allowed_mentions: { parse: string[] } };
  assert.equal(body.content, 'Pick one');
  assert.deepEqual(body.allowed_mentions.parse, []);
  assert.deepEqual(
    body.components.map((r) => r.components.length),
    [5, 2],
  );
  assert.deepEqual(body.components[0].components[0], { type: 2, style: 2, custom_id: 'abc123:1', label: '1. Option 1' });
});

test('button labels keep emoji whole at the 80-character limit', async () => {
  calls.length = 0;
  await dc.discordChannel.send(null, { parts: ['Pick one'], media: [], choices: [{ label: `${'a'.repeat(76)}😀` }], card: 'abc123' } as never);
  const body = posted().at(-1)!.body as { components: { components: { label: string }[] }[] };
  assert.equal(body.components[0].components[0].label, `1. ${'a'.repeat(76)}`);
});

test('a server message to the bot (a mention, or in a small private server) gets one DM pointer; others get nothing', async () => {
  calls.length = 0;
  const G = { guild_id: '800000000000000001', channel_id: '810000000000000001' };
  dm(ZED, '', { ...G, mentions: [{ id: BOT_ID }] });
  dm(ADA, '', G);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(calls.length, 0, 'nothing for a stranger, nothing for a message in a busy server that is not to the bot');
  dm(ADA, '', { ...G, mentions: [{ id: BOT_ID }] });
  dm(ADA, '', { ...G, mentions: [{ id: BOT_ID }] });
  await until('discord message posted', () => posted().length === 1, 3000);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(calls.find((c) => c.route === '/users/@me/channels')!.body, { recipient_id: ADA });
  assert.equal(posted().length, 1, 'one hint, not one per message');
  assert.match((posted()[0].body as { content: string }).content, /only here, in this direct message/);
});

test('a button press takes the buttons off; strangers and servers get a private no', async () => {
  calls.length = 0;
  event('INTERACTION_CREATE', { id: '110000000000000001', token: 'itok', type: 3, channel_id: DM, user: { id: ADA }, data: { custom_id: 'abc123:2' }, message: { id: '1' } });
  await until('interaction callback', () => calls.some((c) => /\/interactions\/110000000000000001\/itok\/callback$/.test(c.route)), 3000);
  assert.deepEqual(calls.find((c) => /callback$/.test(c.route))!.body, { type: 7, data: { components: [] } });

  calls.length = 0;
  event('INTERACTION_CREATE', { id: '110000000000000002', token: 'itok2', type: 2, channel_id: DM, user: { id: ZED }, data: { name: 'new' } });
  event('INTERACTION_CREATE', { id: '110000000000000003', token: 'itok3', type: 2, guild_id: '800000000000000001', channel_id: '1', member: { user: { id: ADA } }, data: { name: 'new' } });
  await until('second interaction callback', () => calls.filter((c) => /callback$/.test(c.route)).length === 2, 3000);
  assert.deepEqual(calls.find((c) => /itok2\/callback$/.test(c.route))!.body, { type: 4, data: { content: 'This bot answers only its owner, in a direct message.', flags: 64 } });
  assert.deepEqual(calls.find((c) => /itok3\/callback$/.test(c.route))!.body, { type: 4, data: { content: 'I answer only in a direct message: I opened one for you.', flags: 64 } });
});

test('a slash command from the owner shows as their line and runs', async () => {
  calls.length = 0;
  event('INTERACTION_CREATE', { id: '110000000000000004', token: 'itok4', type: 2, channel_id: DM, user: { id: ADA }, data: { name: 'help' } });
  await until('itok4 callback', () => calls.some((c) => /itok4\/callback$/.test(c.route)), 3000);
  assert.deepEqual(calls.find((c) => /itok4\/callback$/.test(c.route))!.body, { type: 4, data: { content: '/help' } });
  await until('new task reply posted', () => posted().some((c) => /new/.test((c.body as { content: string }).content)), 3000);
});

test('a file that does not load is said so, and the message still counts', async () => {
  // Over the limit, refused, and a connection that breaks.
  for (const a of [{ size: 150_000_000, url: 'http://127.0.0.1:1/big' }, { url: `http://127.0.0.1:${port}/gone` }, { url: 'http://127.0.0.1:1/broken' }]) {
    calls.length = 0;
    dm(ADA, 'new', { attachments: [{ id: '1', filename: 'shot.png', ...a }] });
    const sent = (re: RegExp) => posted().some((c) => re.test((c.body as { content: string }).content));
    await until('both replies sent', () => sent(/could not load a file/) && sent(/fresh chat/), 3000);
  }
});

test('direct messages sent while Dreamshift was away run on the next session, in order and once', async () => {
  calls.length = 0;
  sock!.terminate();
  const HOUR = 3_600_000;
  const missed = (from: string, content: string, age: number) => {
    const m = { id: String(800000000000000000n + BigInt(history.length)), channel_id: DM, author: { id: from, bot: from === BOT_ID }, content, type: 0, timestamp: new Date(Date.now() - age).toISOString() };
    history.push(m);
    return m;
  };
  missed(ADA, 'help', 25 * HOUR);
  for (let i = 0; i < 100; i++) missed(BOT_ID, 'a report', 2 * HOUR);
  missed(ADA, 'stop', HOUR);
  const last = missed(ADA, 'new', 0);
  await dc.setToken(null, TOKEN);
  // The last one also comes live, while Dreamshift fetches the missed ones.
  event('MESSAGE_CREATE', last);
  const texts = () => posted().map((c) => (c.body as { content: string }).content);
  await until('the last message answered', () => texts().some((t) => /fresh chat/.test(t)), 10_000);
  dm(ADA, 'help', { id: '900000000000000000' });
  await until('the next live message answered', () => texts().some((t) => /Numbers answer/.test(t)), 3000);
  assert.deepEqual(texts().slice(0, -1), ['Dreamshift was away. Your messages from more than 24 hours ago did not run: send them again if you still need them.', 'Stopped.', 'OK, the next message starts a fresh chat.']);
});

test('a user taken off the list gets nothing more, even when they wrote last', async () => {
  const { say } = await import('./channels.ts');
  const DM2 = '400000000000000002';
  const to = (channel: string) => calls.filter((c) => c.method === 'POST' && c.route === `/channels/${channel}/messages`);
  dc.setDiscordAllow(null, [ADA, ZED]);
  calls.length = 0;
  event('MESSAGE_CREATE', { id: '950000000000000001', channel_id: DM2, author: { id: ZED, username: 'zed' }, content: 'help', type: 0 });
  await until('the second user got the help', () => to(DM2).length > 0, 3000);
  dc.setDiscordAllow(null, [ADA]);
  calls.length = 0;
  await say(null, 'Morning briefing', []);
  assert.equal(to(DM2).length, 0, 'nothing goes to the removed user');
  // The person writes again: the chat answers there.
  dm(ADA, 'help', { id: '950000000000000002' });
  await until('the person got the help', () => to(DM).length > 0, 3000);
});

test('the allowlist takes user ids only', () => {
  assert.throws(() => dc.setDiscordAllow(null, ['@ada']), /17 to 20 digits/);
  assert.deepEqual(dc.setDiscordAllow(null, [ADA, ` ${ADA} `]).allow, [ADA]);
});

test('Disconnect forgets the token, who may write and open link codes', async () => {
  const { code } = dc.discordLink(null);
  const st = dc.discordUnlink(null);
  assert.equal(st.bot, null);
  assert.deepEqual(st.allow, []);
  assert.throws(() => dc.discordLink(null), /token first/);
  await dc.setToken(null, TOKEN);
  await until('gateway socket open', () => !!sock && sock.readyState === 1, 3000);
  dm(ZED, code!);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(dc.discordStatus(null).allow, []);
  dc.discordUnlink(null);
});

test('markdown out, readable text in', () => {
  assert.equal(dc.toDiscord('#### Deep\n**bold**'), '**Deep**\n**bold**');
  assert.equal(dc.toDiscord('Write `![alt](https://example.com/a.png)` in Markdown'), 'Write `![alt](https://example.com/a.png)` in Markdown');
  assert.equal(dc.toDiscord('![Mercury](https://upload.wikimedia.org/wiki/Mercury_(planet).png)'), 'https://upload.wikimedia.org/wiki/Mercury_(planet).png');
  assert.equal(dc.toDiscord('#### **Summary**'), '**Summary**');
  // A message carrying the mark of a part set aside keeps its own text.
  assert.equal(dc.toDiscord('\u00000\u0000 and `secret`'), '0 and `secret`');
  assert.equal(dc.toDiscord('x\u00009\u0000y'), 'x9y');
  assert.equal(dc.fromDiscord(`hi <@${ADA}> and <@!${ZED}>`, { [ADA]: 'Ada Lovelace' }), `hi @Ada Lovelace and @${ZED}`);
  assert.equal(dc.fromDiscord('at <t:0:F>'), 'at 1970-01-01T00:00:00.000Z');
  assert.equal(dc.fromDiscord('bad <t:99999999999999:F>'), 'bad <t:99999999999999:F>');
  assert.ok(dc.isBotToken(TOKEN));
  assert.ok(!dc.isBotToken('xoxb-1'));
});

test('markdown out: a table goes as a code block without marks, its columns lined up', () => {
  assert.equal(
    dc.toDiscord('Result:\n\n| Check | State |\n|---|:---:|\n| `pnpm test` | **green** |\n| [CI](https://example.com/1) | ~~red~~ a \\| b |\n\n**Done**'),
    [
      'Result:',
      '',
      '```',
      '| Check                      | State     |',
      '| -------------------------- | --------- |',
      '| pnpm test                  | green     |',
      '| CI (https://example.com/1) | red a | b |',
      '```',
      '',
      '**Done**',
    ].join('\n'),
  );
  // Stars and underscores that belong to code stay; a row with too few cells is no problem.
  assert.equal(dc.toDiscord('| File | Note |\n|---|---|\n| `src/**/*.ts` |\n| `__init__` | a |'), '```\n| File        | Note |\n| ----------- | ---- |\n| src/**/*.ts |\n| __init__    | a    |\n```');
});

test('heartbeat interval starts after initial jitter so high jitter does not double-beat and drop', async () => {
  const realRandom = Math.random;
  Math.random = () => 0.95;
  try {
    await dc.setToken(null, TOKEN);
    await until('gateway socket open', () => !!sock && sock.readyState === 1, 3000);
    const beatTimes: number[] = [];
    const origListeners = sock!.listeners('message');
    sock!.removeAllListeners('message');
    sock!.on('message', (m) => {
      const f = JSON.parse(String(m)) as { op: number };
      if (f.op === 1) {
        beatTimes.push(Date.now());
        setTimeout(() => {
          if (sock && sock.readyState === 1) sock.send(JSON.stringify({ op: 11 }));
        }, 25);
        return;
      }
      for (const fn of origListeners) (fn as (d: unknown) => void)(m);
    });
    sock!.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 80 } }));
    await until('two heartbeats sent', () => beatTimes.length >= 2, 1000);
    assert.ok(beatTimes[1] - beatTimes[0] >= 55, `expected >= 55ms between beats, got ${beatTimes[1] - beatTimes[0]}ms`);
    assert.equal(sock!.readyState, 1);
  } finally {
    Math.random = realRandom;
    dc.discordUnlink(null);
  }
});
