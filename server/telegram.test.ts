// The Telegram adapter against a fake Bot API: connecting a bot, linking an account with a one-time code, the
// allowlist, Disconnect; plus the text rules of the shared chat core (channels.ts) that Telegram leans on.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { until } from './testuntil.ts';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-tg-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
// Bot tokens are vault secrets (docs/secrets.md): a vault's token file goes here, never to the server's /srv path.
process.env.TASKDESK_SECRETS_DIR = path.join(dir, 'secrets');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';

// The fake Bot API: one bot, updates queued by the test, every call recorded.
const TOKEN = '123456789:AAtesttokentesttokentesttokentest01';
const calls: { method: string; body: Record<string, unknown> }[] = [];
let queue: unknown[] = [];
let nextId = 1;
const api = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? '');
    const send = (j: unknown) => res.end(JSON.stringify(j));
    if (!m || m[1] !== TOKEN) return (res.statusCode = 401), send({ ok: false, description: 'Unauthorized' });
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    calls.push({ method: m[2], body });
    if (m[2] === 'getMe') return send({ ok: true, result: { id: 42, username: 'test_bot' } });
    if (m[2] === 'getUpdates') {
      const ups = queue;
      queue = [];
      // Long polling, shortened: answer at once when something waits, else after a moment.
      return setTimeout(() => send({ ok: true, result: ups }), ups.length ? 0 : 100);
    }
    return send({ ok: true, result: true });
  });
});
await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
process.env.TASKDESK_TELEGRAM_API = `http://127.0.0.1:${(api.address() as { port: number }).port}`;

const tg = await import('./telegram.ts');
const ch = await import('./channels.ts');

after(() => {
  tg.telegramUnlink(null);
  api.close();
});

const msg = (from: number, text: string) => ({ update_id: nextId++, message: { message_id: nextId, chat: { id: from, type: 'private' }, from: { id: from, first_name: 'Ada', username: 'ada' }, text } });

test('a bad token is refused before anything is saved', async () => {
  await assert.rejects(tg.setToken(null, '123:abc'), /BotFather/);
  await assert.rejects(tg.setToken(null, '999999999:AAwrongwrongwrongwrongwrongwrongwrong'), /Unauthorized/);
  assert.equal(tg.telegramStatus(null).bot, null);
});

test('connect, link with a code, then only the linked account is let in', async () => {
  const st = await tg.setToken(null, TOKEN);
  assert.equal(st.state, 'connected');
  assert.equal(st.bot, 'test_bot');
  assert.equal(st.linked, false, 'a bot nobody may write to is not linked yet');
  // The command menu: once for everyone, then once in each of the app's other languages for a Telegram app in it.
  const menus = calls.filter((c) => c.method === 'setMyCommands').map((c) => [c.body.language_code ?? '', (c.body.commands as { description: string }[]).map((m) => m.description)]);
  assert.deepEqual(menus, [
    ['', ['Start a fresh chat', 'Stop what the agent does', 'What I can do']],
    ['de', ['Einen neuen Chat starten', 'Stoppen, was der Agent tut', 'Was ich kann']],
    ['es', ['Iniciar un chat nuevo', 'Detener lo que hace el agente', 'Lo que puedo hacer']],
    ['fr', ['Démarrer une nouvelle discussion', 'Arrêter ce que fait l’agent', 'Ce que je sais faire']],
  ]);

  // A stranger, and a stranger with a wrong code: ignored, nothing sent.
  queue.push(msg(7, 'hello'), msg(7, 'TD-00000000'));
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(tg.telegramStatus(null).allow, []);
  assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 0);

  const link = tg.telegramLink(null);
  assert.match(link.code!, /^TD-[0-9A-F]{8}$/);
  assert.equal(link.link, `https://t.me/test_bot?start=${link.code}`);
  // Tapping Start on the link sends "/start <code>".
  queue.push(msg(1001, `/start ${link.code}`));
  await until('telegram user allowed', () => tg.telegramStatus(null).allow.length === 1, 3000);
  const now = tg.telegramStatus(null);
  assert.deepEqual(now.allow, ['1001']);
  assert.equal(now.names['1001'], 'Ada (@ada)');
  assert.equal(now.linked, true);
  await until('linked reply sent', () => calls.some((c) => c.method === 'sendMessage' && /Linked/.test(String(c.body.text))), 3000);

  // The code is used up: another account cannot take it again.
  queue.push(msg(2002, `/start ${link.code}`));
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(tg.telegramStatus(null).allow, ['1001']);
});

test('a file over 20 MB is said so, and its caption still counts', async () => {
  const big = msg(1001, '');
  Object.assign(big.message, { text: undefined, caption: '/new', document: { file_id: 'f', file_name: 'big.bin', file_size: 30_000_000 } });
  queue.push(big);
  const sent = (re: RegExp) => calls.some((c) => c.method === 'sendMessage' && re.test(String(c.body.text)));
  await until('both replies sent', () => sent(/up to 20 MB/) && sent(/fresh chat/), 3000);
});

test('an account taken off the list gets nothing more, even when it wrote last', async () => {
  tg.setTelegramAllow(null, ['1001', '3003']);
  queue.push(msg(3003, '/help'));
  const toSecond = () => calls.filter((c) => c.method === 'sendMessage' && String(c.body.chat_id) === '3003').length;
  await until('the second account got the help', () => toSecond() > 0, 3000);
  tg.setTelegramAllow(null, ['1001']);
  const before = toSecond();
  await ch.say(null, 'Morning briefing', []);
  assert.equal(toSecond(), before, 'nothing goes to the removed account');
  // The person writes again: the chat answers there.
  queue.push(msg(1001, '/help'));
  await until('the person got the help', () => calls.some((c) => c.method === 'sendMessage' && String(c.body.chat_id) === '1001' && /new/i.test(String(c.body.text))), 3000);
});

test('the allowlist takes numeric ids only', () => {
  assert.throws(() => tg.setTelegramAllow(null, ['@ada']), /numbers/);
  assert.deepEqual(tg.setTelegramAllow(null, ['1001', '3003', '3003']).allow, ['1001', '3003']);
});

test('Disconnect forgets the token and who may write', () => {
  const st = tg.telegramUnlink(null);
  assert.equal(st.bot, null);
  assert.deepEqual(st.allow, []);
  assert.equal(st.linked, false);
  assert.throws(() => tg.telegramLink(null), /token first/);
});

test('a second person on the same server cannot connect the same Telegram bot', async () => {
  await tg.setToken('alice', TOKEN);
  await assert.rejects(tg.setToken('bob', TOKEN), /connected this Telegram bot already/);
  assert.equal(tg.telegramStatus('bob').bot, null);
  tg.telegramUnlink('alice');
});

test('Disconnect drops open link codes: an old code lets nobody in on the next bot', async () => {
  assert.equal((await tg.setToken(null, TOKEN)).state, 'connected');
  const old = tg.telegramLink(null);
  tg.telegramUnlink(null);
  assert.equal((await tg.setToken(null, TOKEN)).state, 'connected');
  // An account let in by hand asks for help right after it: updates are handled in order, so once that answer is
  // sent, the old code was tried before it. (A new code would replace the old one, so no second code here.)
  tg.setTelegramAllow(null, ['3003']);
  const helps = () => calls.filter((c) => c.method === 'sendMessage' && /Write or speak to me/.test(String(c.body.text))).length;
  const before = helps();
  queue.push(msg(1001, `/start ${old.code}`), msg(3003, '/help'));
  await until('the help after the old code is answered', () => helps() > before, 3000);
  assert.deepEqual(tg.telegramStatus(null).allow, ['3003']);
  tg.telegramUnlink(null);
});

test('Telegram HTML: formatting kept, everything else escaped', () => {
  assert.equal(tg.toTelegram('**bold** and `a<b>` & [site](https://example.com)'), '<b>bold</b> and <code>a&lt;b&gt;</code> &amp; <a href="https://example.com">site</a>');
  assert.equal(tg.toTelegram('```js\nif (a < b) {}\n```'), '<pre>if (a &lt; b) {}</pre>');
  assert.equal(tg.toTelegram('## **Summary**'), '<b>Summary</b>');
  assert.equal(tg.toTelegram('## __Summary__ details'), '<b>Summary details</b>');
});

test('Telegram HTML: a link whose address has brackets links the whole address', () => {
  assert.equal(tg.toTelegram('[Foo](https://en.wikipedia.org/wiki/Foo_(bar))'), '<a href="https://en.wikipedia.org/wiki/Foo_(bar)">Foo</a>');
  assert.equal(tg.toTelegram('see [docs](https://example.com/a_(b)_c) (old)'), 'see <a href="https://example.com/a_(b)_c">docs</a> (old)');
  assert.equal(tg.toTelegram('([site](https://example.com))'), '(<a href="https://example.com">site</a>)');
  assert.equal(tg.toTelegram('![Mercury](https://en.wikipedia.org/wiki/Mercury_(planet).png)'), 'https://en.wikipedia.org/wiki/Mercury_(planet).png');
  assert.equal(tg.toTelegram('[docs](HTTPS://example.com)'), '<a href="HTTPS://example.com">docs</a>');
  assert.equal(tg.toTelegram('[docs](Https://example.com)'), '<a href="Https://example.com">docs</a>');
});

test('Telegram HTML: no mark rule runs inside an address, a link\'s or a bare one', () => {
  assert.equal(tg.toTelegram('Fixed in [__init__.py](https://example.com/pkg/__init__.py), **done**'), 'Fixed in <a href="https://example.com/pkg/__init__.py"><b>init</b>.py</a>, <b>done</b>');
  assert.equal(tg.toTelegram('Open https://example.com/pkg/__init__.py now'), 'Open https://example.com/pkg/__init__.py now');
  assert.equal(tg.toTelegram('See https://example.com/~~a~~/*b*/c.'), 'See https://example.com/~~a~~/*b*/c.');
  assert.equal(tg.toTelegram('**https://example.com/a_b_c**'), '<b>https://example.com/a_b_c</b>');
  assert.equal(tg.toTelegram('(see https://example.com/x_(y)_z)'), '(see https://example.com/x_(y)_z)');
});

test('Telegram HTML: a Markdown autolink (<https://…>, <ada@example.com>) is its address, not text in angle brackets', () => {
  assert.equal(tg.toTelegram('Docs: <https://example.com/setup?a=1&b=2>, mail <ada@example.com>, Promise<void> stays'), 'Docs: https://example.com/setup?a=1&amp;b=2, mail ada@example.com, Promise&lt;void&gt; stays');
  assert.equal(tg.toTelegram('<https://example.com/pkg/__init__.py>'), 'https://example.com/pkg/__init__.py');
});

test('Telegram HTML: a star with a space next to it stays a star (a glob, a product); *word* is still bold', () => {
  assert.equal(tg.toTelegram('Add *.log and *.tmp, wait 5 * 60 * 1000 ms, *done*'), 'Add *.log and *.tmp, wait 5 * 60 * 1000 ms, <b>done</b>');
  assert.equal(tg.toTelegram('Use _ a _ and _ b _ as blanks, _word_'), 'Use _ a _ and _ b _ as blanks, <i>word</i>');
});

test('Telegram HTML: ***bold italic*** is both, with its tags in order', () => {
  assert.equal(tg.toTelegram('***Important:*** back up first'), '<b><i>Important:</i></b> back up first');
  assert.equal(tg.toTelegram('a ***b c*** and **d**'), 'a <b><i>b c</i></b> and <b>d</b>');
  assert.equal(tg.toTelegram('## ***Summary***'), '<b>Summary</b>');
  assert.equal(tg.toTelegram('one\n\n***\n\ntwo'), 'one\n\n***\n\ntwo');
  assert.equal(tg.toTelegram('___Important:___ back up first'), '<b><i>Important:</i></b> back up first');
  assert.equal(tg.toTelegram('## ___Summary___'), '<b>Summary</b>');
  assert.equal(tg.toTelegram('Please read __*carefully*__ first'), 'Please read <b><i>carefully</i></b> first');
  assert.equal(tg.toTelegram('[__*it*__](https://a.b)'), '<a href="https://a.b"><b><i>it</i></b></a>');
  assert.equal(tg.toTelegram('Please read *__carefully__* first'), 'Please read <b><i>carefully</i></b> first');
  assert.equal(tg.toTelegram('## *__Summary__*'), '<b>Summary</b>');
  assert.equal(tg.toTelegram('[*__it__*](https://a.b)'), '<a href="https://a.b"><b><i>it</i></b></a>');
  assert.equal(tg.toTelegram('Filter on author__name__icontains and a __ b __ c, __now__'), 'Filter on author__name__icontains and a __ b __ c, <b>now</b>');
  assert.equal(tg.toTelegram('## Use author__name__icontains'), '<b>Use author__name__icontains</b>');
});

test('Telegram HTML: a Markdown escape shows its character, never a backslash or a mark', () => {
  assert.equal(tg.toTelegram('Use \\*literal\\* stars, 5 \\* 3 and \\_\\_init\\_\\_.py'), 'Use *literal* stars, 5 * 3 and __init__.py');
  assert.equal(tg.toTelegram('1\\. not a list, \\# not a heading, a \\<tag\\>'), '1. not a list, # not a heading, a &lt;tag&gt;');
  assert.equal(tg.toTelegram('**bold \\* star**'), '<b>bold * star</b>');
  // In a link's or an image's address too: the address holds the character, never a set-aside mark.
  assert.equal(tg.toTelegram('See [docs](https://example.com/a\\_b) now'), 'See <a href="https://example.com/a_b">docs</a> now');
  assert.equal(tg.toTelegram('![img](https://example.com/a\\_b.png)'), 'https://example.com/a_b.png');
  assert.equal(tg.toTelegram('[x](https://example.com/a\\"b)'), '<a href="https://example.com/a&quot;b">x</a>');
  // Code keeps its backslashes, and one before a letter is no escape (a Windows path).
  assert.equal(tg.toTelegram('Run `a\\*b` in C:\\Users\\Jane'), 'Run <code>a\\*b</code> in C:\\Users\\Jane');
  // An escaped backtick is that character, never the start of a code span next to a real one.
  assert.equal(tg.toTelegram('Use \\`inline\\` and `code`'), 'Use `inline` and <code>code</code>');
});

test('Telegram HTML: _word_ is italic inside a heading, a bold and a link label too, never across a tag', () => {
  assert.equal(tg.toTelegram('## _word_'), '<b><i>word</i></b>');
  assert.equal(tg.toTelegram('**bold _word_**'), '<b>bold <i>word</i></b>');
  assert.equal(tg.toTelegram('[_word_](https://example.com)'), '<a href="https://example.com"><i>word</i></a>');
  assert.equal(tg.toTelegram('**_a ~~b_ c~~**'), '<b>_a <s>b_ c</s></b>');
});

test('Telegram HTML: links and bare URLs inside headings keep their addresses', () => {
  assert.equal(tg.toTelegram('## See https://example.com/pkg/__init__.py'), '<b>See https://example.com/pkg/__init__.py</b>');
  assert.equal(tg.toTelegram('## See [module](https://example.com/pkg/__init__.py)'), '<b>See <a href="https://example.com/pkg/__init__.py">module</a></b>');
  assert.equal(tg.toTelegram('## <https://example.com/pkg/__init__.py>'), '<b>https://example.com/pkg/__init__.py</b>');
  assert.equal(tg.toTelegram('## **[Docs](https://example.com)**'), '<b><a href="https://example.com">Docs</a></b>');
});

test('Telegram HTML: ** with a space inside or between slashes stays; **word** is still bold', () => {
  assert.equal(tg.toTelegram('a ** 2 + b ** 2, src/**/*.ts and test/**/*.ts, **done**'), 'a ** 2 + b ** 2, src/**/*.ts and test/**/*.ts, <b>done</b>');
  assert.equal(tg.toTelegram('**/*.md and **bold**, **yes**/**no**'), '**/*.md and <b>bold</b>, <b>yes</b>/<b>no</b>');
  assert.equal(tg.toTelegram('**/*.ts and src/**/*.ts, see **docs/**/*.md** now'), '**/*.ts and src/**/*.ts, see <b>docs/**/*.md</b> now');
});

test('Telegram HTML: a command keeps its first word, on a card and in a one-line ``` span', () => {
  for (const command of ['sudo systemctl restart nginx', 'reboot', 'cd app\nnpm test']) {
    const card = ch.cardAsk({ id: 'a', at: 1, kind: 'ask', question: 'Run it?', options: [], links: [], commands: [{ label: 'Run', command }] } as never);
    assert.ok(tg.toTelegram(card).includes(`<pre>${command}</pre>`), command);
  }
  assert.equal(tg.toTelegram('```npm run build```'), '<pre>npm run build</pre>');
  assert.equal(tg.toTelegram('```c++\nint x;\n```'), '<pre>int x;</pre>');
});

test('Telegram HTML: a message carrying the mark of a part set aside keeps its own text', () => {
  assert.equal(tg.toTelegram('\u00000\u0000 and `secret`'), '0 and <code>secret</code>');
  assert.equal(tg.toTelegram('x\u00009\u0000y'), 'x9y');
});

test('chunks: a code block cut in two stays a code block in both parts', () => {
  const nums = Array.from({ length: 1300 }, (_, i) => i + 1).join(' ');
  const parts = ch.chunks(`Here:\n\`\`\`sh\n${nums}\n\`\`\`\nDone.`, 3800);
  assert.equal(parts.length, 2);
  assert.ok(parts[0].endsWith('\n```'));
  assert.ok(parts[1].startsWith('```sh\n'));
  // Nothing lost: the numbers in order, once each.
  assert.equal(parts.join('\n').replace(/```(sh)?/g, '').match(/\d+/g)!.length, 1300);
});

// The code lines of all parts, in order, without the fence lines the cut adds.
const codeLinesOf = (parts: string[]) => parts.flatMap((p) => p.split('\n')).filter((l) => !/^```\w*$/.test(l));

test('chunks: a code block cut in two keeps the indent of its first line in the next part', () => {
  // 150 indented lines (about 2,000 characters): a limit of 1000 cuts inside the block, on a line start.
  const code = ['def f():', ...Array.from({ length: 150 }, (_, i) => `    x${i + 1} = ${i + 1}`)];
  const parts = ch.chunks('```python\n' + code.join('\n') + '\n```', 1000);
  assert.ok(parts.length > 1);
  for (const p of parts.slice(1)) assert.match(p, /^```python\n {4}x\d+ = \d+\n/, JSON.stringify(p.slice(0, 40)));
  // Nothing lost or changed: the code lines of all parts, in order, are the original lines.
  assert.deepEqual(codeLinesOf(parts), code);
});

test('chunks: a YAML block keeps its nesting across a cut', () => {
  const code = Array.from({ length: 40 }, (_, i) => [`  - name: item${i}`, `    value: ${i}`, '    tags:', `      - t${i}`]).flat();
  const parts = ch.chunks('```yaml\n' + code.join('\n') + '\n```', 400);
  assert.ok(parts.length > 2);
  assert.deepEqual(codeLinesOf(parts), code);
});

test('chunks: a cut inside one long code line (at a space) starts the next part without that space', () => {
  const parts = ch.chunks('```sh\n' + 'word '.repeat(400) + '\n```', 500);
  assert.ok(parts.length > 2);
  for (const p of parts.slice(1)) assert.match(p, /^```sh\nword/, JSON.stringify(p.slice(0, 20)));
});

test('chunks: a code block under a list item (its fence indented), cut in two, is a code block in every part', () => {
  const code = Array.from({ length: 60 }, (_, i) => `   echo "step ${i}: ${'x'.repeat(30)}"`);
  const parts = ch.chunks(`1. Run this:\n   \`\`\`bash\n${code.join('\n')}\n   \`\`\`\n2. Then open the app.`, 1000);
  assert.ok(parts.length > 1);
  for (const p of parts) assert.ok(tg.toTelegram(p).includes('<pre>') && !tg.toTelegram(p).includes('```'), JSON.stringify(p.slice(0, 40)));
});

test('chunks: text outside a code block is cut as before, no part starts or ends with a space or a line break', () => {
  const prose = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} ` + 'word '.repeat(30)).join('\n\n');
  const parts = ch.chunks(prose, 500);
  assert.ok(parts.length > 3);
  for (const p of parts) assert.equal(p, p.trim());
});

test('chunks: at any limit the parts end, are never a bare fence and (with room for a line) keep every code line', () => {
  const code = ['def f(x):', '    if x:', '        return [', ...Array.from({ length: 12 }, (_, i) => `            ${i},`), '        ]', '    return None'];
  const texts = [
    '```python\n' + code.join('\n') + '\n```',
    'Intro text here.\n\n```python\n' + code.join('\n') + '\n```\n\nDone.',
    '```python\n' + code.join('\n') + '\n    ', // cut off inside the block: no closing fence, ends in an indent-only line
  ];
  const known = new Set(code);
  for (const text of texts) {
    // From 20 up: below that the opening fence line alone is over half of the limit (real limits start at 1,900).
    for (let max = 20; max <= 220; max++) {
      const parts = ch.chunks(text, max);
      assert.ok(parts.length > 0, `max ${max}`);
      for (const p of parts) assert.ok(p.trim() && !/^```\w*$/.test(p), `max ${max}: ${JSON.stringify(p)}`);
      // A line of at most 25 characters always has a line end in the last half of 60 or more: no cut inside a line.
      if (max >= 60) assert.deepEqual(codeLinesOf(parts).filter((l) => known.has(l)), code, `max ${max}`);
    }
  }
});

test('chunks: a long unspaced code fence info string terminates without looping', () => {
  const a = ch.chunks('```' + 'a'.repeat(3500) + '\nhello', 3500);
  assert.equal(a.length, 2);
  assert.ok(a[0].endsWith('\n```'));
  assert.ok(a[1].startsWith('```\n'));
  assert.ok(a[1].includes('hello'));

  const b = ch.chunks('```' + 'a'.repeat(2000) + '\n' + 'b'.repeat(2000), 3500);
  assert.equal(b.length, 2);
  assert.ok(b[0].endsWith('\n```'));
  assert.ok(b[1].startsWith('```\n' + 'b'.repeat(10)));
});

test('chunks: a cut with no space or line end near it never splits an emoji in two', () => {
  // Japanese has no spaces: the cut falls at the limit, here right inside the 😀.
  const text = 'あ'.repeat(3799) + '😀' + 'い'.repeat(100);
  const parts = ch.chunks(text, 3800);
  assert.equal(parts.length, 2);
  assert.ok(parts.every((p) => !/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(p)));
  assert.equal(parts.join(''), text);
});

test('chunks: a one-line ```code``` span at the start of a line is not treated as an open code block', () => {
  const text = '```sudo systemctl restart nginx```\n\n' + 'word '.repeat(50).trim() + '\n\nNext paragraph.';
  const parts = ch.chunks(text, 200);
  assert.ok(parts.length >= 2);
  assert.ok(!parts[0].endsWith('\n```'));
  assert.ok(!parts[1].startsWith('```'));
});

test('a question with markdown of its own is not wrapped in bold', () => {
  const ask = (question: string) => ch.cardAsk({ id: 'a', at: 1, kind: 'ask', question, options: [{ label: 'Yes' }] } as Parameters<typeof ch.cardAsk>[0], true);
  assert.match(ask('Go on?'), /^❓ \*\*Go on\?\*\*/);
  assert.match(ask('Use **this** one?'), /^❓ Use \*\*this\*\* one\?/);
  assert.match(ask('Go on?'), /Tap a choice/);
});
