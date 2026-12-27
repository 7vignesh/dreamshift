// The Markdown building blocks every messenger's converter shares (channels.ts: MD_IMAGE, MD_LINK, setAsideCode): one
// rule, the same result on each messenger.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-mdparts-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.TASKDESK_SECRETS_DIR = path.join(dir, 'secrets');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';

const { toChatText, toPlainText } = await import('./channels.ts');
const { toSlack } = await import('./slack.ts');
const { toTelegram } = await import('./telegram.ts');
const { toDiscord } = await import('./discord.ts');
const { toEmail } = await import('./email.ts');
const converters = { toChatText, toPlainText, toSlack, toTelegram, toDiscord, toEmail };

test('code inside a link\'s or an image\'s address comes back whole on every messenger, no placeholder left', () => {
  const md = 'see [x](https://a.com/`b`) and ![i](https://a.com/`c`.png)';
  for (const [name, to] of Object.entries(converters)) {
    const out = to(md);
    assert.doesNotMatch(out, /\u0000/, name);
    assert.match(out, /https:\/\/a\.com\/(<code>)?`?b/, name);
  }
});

test('a NUL or carriage return the agent wrote is dropped, never read as a part set aside', () => {
  for (const [name, to] of Object.entries(converters)) assert.equal(to('a\u00000\u0000b\r\n`c`'), to('a0b\n`c`'), name);
});

test('an address with one pair of parentheses stays whole in a link and an image on every messenger', () => {
  const md = '[Foo](https://en.wikipedia.org/wiki/Foo_(bar)) ![Mercury](https://upload.wikimedia.org/Mercury_(planet).png)';
  for (const [name, to] of Object.entries(converters)) {
    const out = to(md);
    assert.match(out, /Foo_\(bar\)/, name);
    assert.match(out, /Mercury_\(planet\)\.png/, name);
  }
});

test('a tag split by another one is dropped whole in the chat text, never left behind as a tag', () => {
  assert.equal(toChatText('<<b>b>bold<</b>/b> and <<i>i>x<</i>/i>'), 'bold and x');
  assert.equal(toChatText('Promise<void> and `<<b>b>`'), 'Promise<void> and `<<b>b>`');
});
