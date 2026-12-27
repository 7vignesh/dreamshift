// The Slack adapter against a fake Slack (Web API + a Socket Mode WebSocket): connecting the app, linking a user with a
// one-time code, strangers ignored, buttons that carry their card, Disconnect; plus the mrkdwn and the text rules.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { until } from './testuntil.ts';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-sl-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
// Bot tokens are vault secrets (docs/secrets.md): a vault's token file goes here, never to the server's /srv path.
process.env.TASKDESK_SECRETS_DIR = path.join(dir, 'secrets');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';

const BOT = 'xoxb-1111-2222-testtesttesttesttest'; // private-scan: allow fake test token
// Fake test tokens, built from parts so secret scanners do not take them for real ones.
const APP = ['xapp', '1', 'A0TEST', '3333', 'testtesttesttesttesttest'].join('-');
const calls: { method: string; body: Record<string, string> }[] = [];
let sock: WebSocket | null = null;
const api = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    const method = (req.url ?? '').replace(/^\//, '');
    const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    const body = Object.fromEntries(new URLSearchParams(raw)) as Record<string, string>;
    calls.push({ method, body });
    const send = (j: unknown) => res.end(JSON.stringify(j));
    if (method === 'gone') return void res.writeHead(404).end();
    if (method === 'upload-refused') return void res.writeHead(500).end();
    if (method === 'files.getUploadURLExternal') return send({ ok: true, upload_url: `http://127.0.0.1:${port}/upload-refused`, file_id: 'F0UP' });
    if (method === 'apps.connections.open') return send(token === APP ? { ok: true, url: `ws://127.0.0.1:${port}/socket` } : { ok: false, error: 'invalid_auth' });
    if (token !== BOT) return send({ ok: false, error: 'invalid_auth' });
    if (method === 'auth.test') return send({ ok: true, user: 'taskdesk', user_id: 'UBOT00001', team: 'Test Team', team_id: 'T000TEST', bot_id: 'B0001' });
    if (method === 'bots.info') return send({ ok: true, bot: { app_id: 'A0TEST' } });
    if (method === 'users.info') return send({ ok: true, user: { real_name: 'Ada Lovelace' } });
    if (method === 'conversations.open') return send({ ok: true, channel: { id: 'D0002' } });
    if (method === 'conversations.history') {
      return send(historyHandler ? historyHandler(body) : { ok: true, messages: [], has_more: false });
    }
    return send({ ok: true });
  });
});
let historyHandler: ((body: Record<string, string>) => unknown) | null = null;
const wss = new WebSocketServer({ server: api });
wss.on('connection', (ws) => {
  sock = ws;
  ws.send(JSON.stringify({ type: 'hello' }));
});
await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
const port = (api.address() as { port: number }).port;
process.env.TASKDESK_SLACK_API = `http://127.0.0.1:${port}`;

const sl = await import('./slack.ts');

after(() => {
  sl.slackUnlink(null);
  wss.close();
  api.close();
});

let n = 0;
const dm = (user: string, text: string) => sock!.send(JSON.stringify({ type: 'events_api', envelope_id: `e${++n}`, payload: { event: { type: 'message', channel: 'D0001', channel_type: 'im', user, text, ts: `1.${n}` } } }));
const posted = () => calls.filter((c) => c.method === 'chat.postMessage');

test('wrong tokens are refused in plain words before anything is saved', async () => {
  await assert.rejects(sl.setTokens(null, 'xoxp-123', APP), /xoxb-/);
  await assert.rejects(sl.setTokens(null, 'xoxb-1111-2222-wrongwrongwrongwrong', APP), /refused the bot token/); // private-scan: allow fake test token
  await assert.rejects(sl.setTokens(null, BOT, ['xapp', '1', 'A0TEST', '3333', 'wrongwrongwrongwrong'].join('-')), /app-level token/);
  assert.equal(sl.slackStatus(null).bot, null);
});

test('connect, link with a code, then only the linked user is let in', async () => {
  const st = await sl.setTokens(null, BOT, APP);
  assert.equal(st.state, 'connected');
  assert.equal(st.bot, 'taskdesk');
  assert.equal(st.team, 'Test Team');
  assert.equal(st.linked, false, 'an app nobody may write to is not linked yet');
  assert.equal(sl.slackChannel.live(null), false, 'not live without a linked user');

  // A stranger, and a stranger with a wrong code: ignored, nothing sent.
  dm('UZED00001', 'hello');
  dm('UZED00001', 'TD-00000000');
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(sl.slackStatus(null).allow, []);
  assert.equal(posted().length, 0);

  const link = sl.slackLink(null);
  assert.match(link.code!, /^TD-[0-9A-F]{8}$/);
  assert.equal(link.link, 'https://slack.com/app_redirect?app=A0TEST&team=T000TEST');
  dm('UADA00001', link.code!);
  await until('slack user allowed', () => sl.slackStatus(null).allow.length === 1, 3000);
  await until('linked reply posted', () => posted().some((c) => /Linked/.test(c.body.text)), 3000);
  await until('slack user name loaded', () => sl.slackStatus(null).names.UADA00001 === 'Ada Lovelace', 3000);
  assert.equal(sl.slackStatus(null).linked, true);
  assert.equal(sl.slackChannel.live(null), true);

  // The code is used up.
  dm('UZED00002', link.code!);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(sl.slackStatus(null).allow, ['UADA00001']);
});

test('buttons carry their card; Slack gets form fields, blocks as JSON', async () => {
  calls.length = 0;
  await sl.slackChannel.send(null, { parts: ['Tea or coffee?'], media: [], choices: [{ label: 'Tea' }, { label: 'Coffee' }], card: 'abc123' } as never);
  const c = posted().at(-1)!;
  assert.equal(c.body.channel, 'D0001');
  const blocks = JSON.parse(c.body.blocks) as { type: string; elements?: { value: string; text: { text: string } }[] }[];
  assert.deepEqual(
    blocks[1].elements!.map((e) => [e.value, e.text.text]),
    [
      ['abc123:1', '1. Tea'],
      ['abc123:2', '2. Coffee'],
    ],
  );
});

test("a part that escaping takes past Slack's 3000 is cut again in Markdown: whole escapes and links, the buttons on the last", async () => {
  calls.length = 0;
  const { say } = await import('./channels.ts');
  // 2800 characters of Markdown whose & and < turn into &amp; and &lt;: far over 3000 once formatted.
  const md = Array.from({ length: 200 }, (_, i) => `a & b < c [site${i}](https://example.com/${i})`).join(' ').slice(0, 2800).replace(/ \S*$/, '');
  await say(null, md, [], { choices: [{ label: 'Tea' }], via: sl.slackChannel, log: false, strict: true });
  const sent = posted().map((c) => c.body as { text: string; blocks?: string });
  assert.ok(sent.length > 1, 'cut into more than one message');
  for (const b of sent) {
    assert.ok(b.text.length <= 3000, `inside Slack's 3000: ${b.text.length}`);
    assert.doesNotMatch(b.text, /&(?!amp;|lt;|gt;)/, 'no escape cut in half');
    assert.equal(b.text.split('<').length, b.text.split('>').length, 'no link cut in half');
  }
  const links = sent.flatMap((b) => [...b.text.matchAll(/<https:\/\/example\.com\/(\d+)\|site\1>/g)].map((m) => Number(m[1])));
  assert.deepEqual(links, [...links.keys()], 'every link once, in order');
  assert.deepEqual(sent.map((b) => !!b.blocks), [...sent.slice(1).map(() => false), true]);
  const blocks = JSON.parse(sent.at(-1)!.blocks!) as { type: string; text?: { text: string } }[];
  assert.deepEqual(blocks.map((b) => b.type), ['section', 'actions']);
});

test('a slash command from another direct message answers in the direct message with the app', async () => {
  calls.length = 0;
  sock!.send(JSON.stringify({ type: 'slash_commands', envelope_id: 'sc1', payload: { user_id: 'UADA00001', channel_id: 'D0000009', text: 'help' } }));
  await until('new task reply posted', () => posted().some((c) => /new/.test(c.body.text ?? '')), 3000);
  assert.ok(posted().every((c) => c.body.channel === 'D0002'), 'never into the colleague chat');
});

test('/dreamshift (the new name) and /taskdesk are both in the manifest and do the same', async () => {
  const cmds = sl.SLACK_MANIFEST.features.slash_commands.map((c) => c.command);
  assert.deepEqual(cmds, ['/dreamshift', '/taskdesk']);
  assert.match(decodeURIComponent(sl.manifestLink()), /"\/dreamshift".*"\/taskdesk"/);
  for (const command of cmds) {
    calls.length = 0;
    sock!.send(JSON.stringify({ type: 'slash_commands', envelope_id: `sc-${command}`, payload: { command, user_id: 'UADA00001', channel_id: 'D0000009', text: 'help' } }));
    await until(`${command} help answered`, () => posted().some((c) => /new/.test(c.body.text ?? '')), 3000);
    assert.ok(posted().every((c) => c.body.channel === 'D0002'), command);
  }
});

test('a file that does not load is said so, and the message still counts', async () => {
  // Over the limit, refused, and a connection that breaks.
  for (const f of [{ size: 150_000_000, url_private_download: 'http://127.0.0.1:1/big' }, { url_private_download: `http://127.0.0.1:${port}/gone` }, { url_private_download: 'http://127.0.0.1:1/broken' }]) {
    calls.length = 0;
    const event = { type: 'message', subtype: 'file_share', channel: 'D0001', channel_type: 'im', user: 'UADA00001', text: 'new', ts: `${Date.now() / 1000 + ++n}`, files: [{ id: 'F1', name: 'shot.png', ...f }] };
    sock!.send(JSON.stringify({ type: 'events_api', envelope_id: `e${n}`, payload: { event } }));
    const sent = (re: RegExp) => posted().some((c) => re.test(c.body.text));
    await until('both replies sent', () => sent(/could not load a file/) && sent(/fresh chat/), 3000);
  }
});

test('a file Slack refuses to take is not completed as sent, and the sender hears it', async () => {
  const { say } = await import('./channels.ts');
  const shot = path.join(dir, 'ui-walkthroughs', 'shot.png');
  fs.mkdirSync(path.dirname(shot), { recursive: true });
  fs.writeFileSync(shot, Buffer.from('89504e470d0a1a0a', 'hex'));
  calls.length = 0;
  await assert.rejects(say(null, 'the screenshot', [shot], { strict: true, via: sl.slackChannel }), /Slack did not take shot\.png: HTTP 500/);
  assert.ok(calls.some((c) => c.method === 'upload-refused'), 'the bytes were sent');
  assert.ok(!calls.some((c) => c.method === 'files.completeUploadExternal'), 'a refused file is not completed');
});

test('a user taken off the list gets nothing more, even when they wrote last', async () => {
  const { say } = await import('./channels.ts');
  sl.setSlackAllow(null, ['UADA00001', 'UBEN00001']);
  const dmFrom = (user: string, channel: string, text: string) => sock!.send(JSON.stringify({ type: 'events_api', envelope_id: `e${++n}`, payload: { event: { type: 'message', channel, channel_type: 'im', user, text, ts: `${Date.now() / 1000 + n}` } } }));
  calls.length = 0;
  dmFrom('UBEN00001', 'D0003', 'help');
  await until('the second user got the help', () => posted().some((c) => c.body.channel === 'D0003'), 3000);
  sl.setSlackAllow(null, ['UADA00001']);
  calls.length = 0;
  await say(null, 'Morning briefing', []);
  assert.ok(!posted().some((c) => c.body.channel === 'D0003'), 'nothing goes to the removed user');
  // The person writes again: the chat answers there.
  dmFrom('UADA00001', 'D0001', 'help');
  await until('the person got the help', () => posted().some((c) => c.body.channel === 'D0001'), 3000);
});

test('the allowlist takes member ids only', () => {
  assert.throws(() => sl.setSlackAllow(null, ['@ada']), /U012AB3CD/);
  assert.deepEqual(sl.setSlackAllow(null, ['uada00001', 'UADA00001']).allow, ['UADA00001']);
});

test('Disconnect forgets the tokens, who may write and open link codes', async () => {
  const { code } = sl.slackLink(null);
  const st = sl.slackUnlink(null);
  assert.equal(st.bot, null);
  assert.deepEqual(st.allow, []);
  assert.throws(() => sl.slackLink(null), /tokens first/);
  // Connected again: the old code links nobody.
  await sl.setTokens(null, BOT, APP);
  await until('slack socket open', () => !!sock && sock.readyState === 1, 3000);
  dm('UZED00001', code!);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(sl.slackStatus(null).allow, []);
  sl.slackUnlink(null);
});

test('mrkdwn out, plain text in', () => {
  assert.equal(sl.toSlack('**bold**, *it*, ~~gone~~ & `a<b>` [site](https://example.com)'), '*bold*, _it_, ~gone~ &amp; `a&lt;b&gt;` <https://example.com|site>');
  assert.equal(sl.toSlack('```js\nif (a < b) {}\n```'), '```if (a &lt; b) {}```');
  assert.equal(sl.fromSlack('see <https://example.com|the site> &amp; <https://example.org> <@U012AB3CD|ada> &lt;3'), 'see the site (https://example.com) & https://example.org @ada <3');
  assert.equal(sl.fromSlack('mail <mailto:alice@example.com> or <mailto:bob@example.com|Bob>'), 'mail alice@example.com or Bob');
  assert.equal(sl.fromSlack('call <tel:+15550100|555-0100> or <tel:+15550100>'), 'call 555-0100 or +15550100');
  assert.equal(sl.fromSlack('cc <!subteam^S01234|@backend> and <!subteam^S05678|frontend>'), 'cc @backend and @frontend');
  assert.equal(sl.fromSlack('<!here|here> <!channel|channel> <!everyone|everyone> due <!date^1392734382^{date_short}|Feb 18th, 2014>'), '@here @channel @everyone due Feb 18th, 2014');
  assert.equal(sl.reactionName('👍'), '+1');
  assert.equal(sl.reactionName('🦄'), null);
});

test('mrkdwn: a link whose address has brackets links the whole address', () => {
  assert.equal(sl.toSlack('[Foo](https://en.wikipedia.org/wiki/Foo_(bar))'), '<https://en.wikipedia.org/wiki/Foo_(bar)|Foo>');
  assert.equal(sl.toSlack('see [docs](https://example.com/a_(b)_c) (old)'), 'see <https://example.com/a_(b)_c|docs> (old)');
  assert.equal(sl.toSlack('([site](https://example.com))'), '(<https://example.com|site>)');
  assert.equal(sl.toSlack('![Mercury](https://upload.wikimedia.org/wiki/Mercury_(planet).png)'), 'https://upload.wikimedia.org/wiki/Mercury_(planet).png');
  assert.equal(sl.toSlack('[docs](HTTPS://example.com)'), '<HTTPS://example.com|docs>');
  assert.equal(sl.toSlack('[docs](Https://example.com)'), '<Https://example.com|docs>');
});

test('mrkdwn: no mark rule runs inside an address, a link\'s or a bare one', () => {
  assert.equal(sl.toSlack('Fixed in [__init__.py](https://example.com/pkg/__init__.py), **done**'), 'Fixed in <https://example.com/pkg/__init__.py|*init*.py>, *done*');
  assert.equal(sl.toSlack('Open https://example.com/pkg/__init__.py now'), 'Open https://example.com/pkg/__init__.py now');
  assert.equal(sl.toSlack('**https://example.com/a_b_c**'), '*https://example.com/a_b_c*');
});

test('mrkdwn: a Markdown autolink (<https://…>, <ada@example.com>) is its address, not text in angle brackets', () => {
  assert.equal(sl.toSlack('Docs: <https://example.com/setup?a=1&b=2>, mail <ada@example.com>, Promise<void> stays'), 'Docs: https://example.com/setup?a=1&amp;b=2, mail ada@example.com, Promise&lt;void&gt; stays');
  assert.equal(sl.toSlack('<https://example.com/pkg/__init__.py>'), 'https://example.com/pkg/__init__.py');
});

test('mrkdwn: a star with a space next to it stays a star (a glob, a product); *word* is still italic', () => {
  assert.equal(sl.toSlack('Add *.log and *.tmp, wait 5 * 60 * 1000 ms, *done*'), 'Add *.log and *.tmp, wait 5 * 60 * 1000 ms, _done_');
});

test('mrkdwn: ***bold italic*** is both, no stray stars', () => {
  assert.equal(sl.toSlack('***Important:*** back up first, **now**'), '*_Important:_* back up first, *now*');
  assert.equal(sl.toSlack('## ***Summary***'), '*Summary*');
  assert.equal(sl.toSlack('___Important:___ back up first, __now__'), '*_Important:_* back up first, *now*');
  assert.equal(sl.toSlack('Please read __*carefully*__ first, __now__'), 'Please read *_carefully_* first, *now*');
  assert.equal(sl.toSlack('Please read *__carefully__* first, __now__'), 'Please read *_carefully_* first, *now*');
  assert.equal(sl.toSlack('Filter on author__name__icontains and a __ b __ c, __now__'), 'Filter on author__name__icontains and a __ b __ c, *now*');
});

test('mrkdwn: ** with a space inside or between slashes stays; **word** is still bold', () => {
  assert.equal(sl.toSlack('a ** 2 + b ** 2, src/**/*.ts and test/**/*.ts, **done**'), 'a ** 2 + b ** 2, src/**/*.ts and test/**/*.ts, *done*');
});

test('mrkdwn: a command keeps its first word, on a card and in a one-line ``` span', async () => {
  const ch = await import('./channels.ts');
  for (const command of ['sudo systemctl restart nginx', 'reboot', 'cd app\nnpm test']) {
    const card = ch.cardAsk({ id: 'a', at: 1, kind: 'ask', question: 'Run it?', options: [], links: [], commands: [{ label: 'Run', command }] } as never);
    assert.ok(sl.toSlack(card).includes('```' + command + '```'), command);
  }
  assert.equal(sl.toSlack('```sudo systemctl restart nginx```'), '```sudo systemctl restart nginx```');
  assert.equal(sl.toSlack('```reboot```'), '```reboot```');
  assert.equal(sl.toSlack('```\ncd app\nnpm test\n```'), '```cd app\nnpm test```');
  assert.equal(sl.toSlack('```c++\nint x;\n```'), '```int x;```');
});

test('hello catches up missed paginated DMs in order, dedupes Socket Mode retries, and ignores disconnect warning', async () => {
  calls.length = 0;
  await sl.setTokens(null, BOT, APP);
  await until('slack socket open', () => !!sock && sock.readyState === 1, 3000);
  const { code } = sl.slackLink(null);
  dm('UADA00001', code!);
  await until('slack user allowed', () => sl.slackStatus(null).allow.length === 1, 3000);
  await until('linked reply posted', () => posted().some((c) => /Linked/.test(c.body.text)), 3000);
  dm('UADA00001', 'help');
  await until('live msg handled', () => posted().length >= 2, 3000);

  // Warning disconnect must not close the live socket.
  const prevSock = sock;
  const opens = () => calls.filter((c) => c.method === 'apps.connections.open').length;
  const opensBefore = opens();
  sock!.send(JSON.stringify({ type: 'disconnect', reason: 'warning' }));
  // A DM after it on the same socket: once its answer is posted, the warning before it was handled.
  const beforeSentinel = posted().length;
  dm('UADA00001', 'help');
  await until('the DM after the warning is answered', () => posted().length > beforeSentinel, 3000);
  assert.equal(sock, prevSock);
  assert.equal(opens(), opensBefore, 'a warning opens no new connection');
  assert.equal(sock!.readyState, 1);

  // Simulate offline missed commands ("help", then "stop") across two backward-paginated history pages.
  const preCatchUpPosts = posted().length;
  const recent = Math.floor(Date.now() / 1000) - 120;
  historyHandler = (body) => {
    if (!body.cursor) {
      return {
        ok: true,
        messages: [{ type: 'message', user: 'UADA00001', text: 'stop', ts: `${recent}.3` }],
        has_more: true,
        response_metadata: { next_cursor: 'page2' },
      };
    }
    return {
      ok: true,
      messages: [{ type: 'message', user: 'UADA00001', text: 'help', ts: `${recent}.2` }],
      has_more: false,
    };
  };

  // Force a real refresh disconnect so connect() opens a fresh WebSocket and receives hello.
  sock!.send(JSON.stringify({ type: 'disconnect', reason: 'refresh' }));
  await until('conversations.history paged', () => calls.filter((c) => c.method === 'conversations.history').length >= 2, 10000);
  await until('missed messages delivered', () => posted().length >= preCatchUpPosts + 2, 10000);

  // Replaying "stop" via Socket Mode must be deduplicated cleanly.
  sock!.send(JSON.stringify({ type: 'events_api', envelope_id: 'dup1', payload: { event: { type: 'message', channel: 'D0001', channel_type: 'im', user: 'UADA00001', text: 'stop', ts: `${recent}.3` } } }));
  // Events are handled one after the other (inOrder): once a later DM's answer is posted, the replay was handled
  // before it, and posted nothing.
  const helps = () => posted().filter((c) => /Write or speak to me/.test(c.body.text)).length;
  const helpsBefore = helps();
  dm('UADA00001', 'help');
  await until('the DM after the replay is answered', () => helps() > helpsBefore, 3000);

  const histCalls = calls.filter((c) => c.method === 'conversations.history');
  assert.equal(histCalls[0].body.cursor, undefined);
  assert.equal(histCalls[0].body.inclusive, 'false');
  assert.equal(histCalls[0].body.limit, '100');
  assert.ok(histCalls[0].body.oldest);
  assert.equal(histCalls[1].body.cursor, 'page2');
  assert.equal(posted().length, preCatchUpPosts + 3, 'the two missed DMs and the DM after the replay, nothing for the replay');
  historyHandler = null;
  sl.slackUnlink(null);
});

test('a missed DM more than 24 hours old does not run; one line says so', async () => {
  calls.length = 0;
  await sl.setTokens(null, BOT, APP);
  await until('slack socket open', () => !!sock && sock.readyState === 1, 3000);
  const { code } = sl.slackLink(null);
  dm('UADA00001', code!);
  await until('linked reply posted', () => posted().some((c) => /Linked/.test(c.body.text)), 3000);

  // "help", written three days ago while Dreamshift was away.
  const old = `${Math.floor(Date.now() / 1000) - 3 * 86_400}.000100`;
  historyHandler = () => ({ ok: true, messages: [{ type: 'message', user: 'UADA00001', text: 'help', ts: old }], has_more: false });
  sock!.send(JSON.stringify({ type: 'disconnect', reason: 'refresh' }));
  await until('the away line', () => posted().some((c) => /more than 24 hours ago did not run/.test(c.body.text)), 10000);
  // Events run in order: once a live DM is answered, the catch-up before it is done.
  const helps = () => posted().filter((c) => /Write or speak to me/.test(c.body.text)).length;
  dm('UADA00001', 'help');
  await until('the live DM is answered', () => helps() >= 1, 3000);
  assert.equal(helps(), 1, 'only the live help ran');
  historyHandler = null;
  sl.slackUnlink(null);
});

test('mrkdwn: bold inside a heading is not doubled', () => {
  assert.equal(sl.toSlack('## **Summary**'), '*Summary*');
  assert.equal(sl.toSlack('### Step 1: **Install** it'), '*Step 1: Install it*');
  assert.equal(sl.toSlack('## Plan'), '*Plan*');
});

test('mrkdwn: links and bare URLs inside headings stay whole without stray control bytes', () => {
  assert.equal(sl.toSlack('## Docs: https://example.com'), '*Docs: https://example.com*');
  assert.equal(sl.toSlack('## See https://example.com/pkg/__init__.py'), '*See https://example.com/pkg/__init__.py*');
  assert.equal(sl.toSlack('## See [module](https://example.com/pkg/__init__.py)'), '*See <https://example.com/pkg/__init__.py|module>*');
  assert.equal(sl.toSlack('## <https://example.com/pkg/__init__.py>'), '*https://example.com/pkg/__init__.py*');
  assert.equal(sl.toSlack('## **[Docs](https://example.com)**'), '*<https://example.com|Docs>*');
});

test('mrkdwn: a message carrying one of the marks of the conversion keeps its own text', () => {
  assert.equal(sl.toSlack('\u00000\u0000 and `secret`'), '0 and `secret`');
  assert.equal(sl.toSlack('x\u00009\u0000y'), 'x9y');
  assert.equal(sl.toSlack('a\u0001b'), 'ab');
});

test('a line that went silent is given up: the next connection opens though the old one never closes', async (t) => {
  await sl.setTokens(null, BOT, APP);
  await until('slack socket open', () => !!sock && sock.readyState === 1, 3000);
  const dead = sock!;
  t.after(() => dead.terminate());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // until() needs the real setTimeout: here only the event loop turns, at most 5 s.
  const turn = async (ok: () => boolean) => {
    for (const end = Date.now() + 5000; !ok() && Date.now() < end; ) await new Promise((r) => setImmediate(r));
    assert.ok(ok());
  };
  // An event starts the 5 minutes on the mocked clock; its answer shows that it arrived.
  const acked = new Promise<void>((r) => dead.once('message', () => r()));
  dm('UZED00001', 'hello');
  await acked;
  // From now on nothing is read there, as on a line a VPN or a sleeping computer dropped: no close handshake.
  dead.pause();
  t.mock.timers.tick(5 * 60_000);
  t.mock.timers.tick(5000);
  await new Promise((r) => setImmediate(r));
  assert.equal(sl.slackStatus(null).state, 'connecting', 'no longer says connected');
  t.mock.timers.tick(2000);
  await turn(() => sock !== dead && sl.slackStatus(null).state === 'connected');
  sl.slackUnlink(null);
});
