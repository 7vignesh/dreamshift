const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { safeName, freePath, attach } = require('./downloads.cjs');

test('download name collisions past 999 still find an unused path', () => {
  const dir = path.resolve('downloads');
  const free = path.join(dir, 'chat (1001).md');
  assert.equal(freePath(dir, 'chat.md', (candidate) => candidate !== free), free);
});

test('a download name stays a plain file name', () => {
  assert.equal(safeName('taskdesk-oss-manager.md'), 'taskdesk-oss-manager.md');
  assert.equal(safeName('../../etc/passwd'), 'passwd');
  assert.equal(safeName('C:\\Users\\x\\evil.exe'), 'evil.exe');
  assert.equal(safeName('.bashrc'), 'bashrc');
  assert.equal(safeName('a\u0000b?.txt'), 'a_b_.txt');
  assert.equal(safeName(''), 'download');
  assert.equal(safeName('..'), 'download');
});

test('a long name is cut before its extension, to what the file system takes, never through a letter', () => {
  const long = safeName(`${'a'.repeat(250)}.pdf`);
  assert.equal(long, `${'a'.repeat(196)}.pdf`);
  // 3 bytes a letter: 200 letters would be 600 bytes, more than a folder entry may have (255).
  const cjk = safeName(`${'报告'.repeat(90)}.pdf`);
  assert.ok(cjk.endsWith('报告.pdf') || cjk.endsWith('报.pdf'), cjk);
  assert.ok(Buffer.byteLength(cjk) <= 200, String(Buffer.byteLength(cjk)));
  const emoji = safeName(`${'x'.repeat(195)}😀😀.txt`);
  assert.equal(emoji, `${'x'.repeat(195)}.txt`);
  // No extension: the name's start, as before.
  assert.equal(safeName('b'.repeat(300)), 'b'.repeat(200));
  assert.equal(safeName(`${'c'.repeat(250)}.tar.gz`), `${'c'.repeat(193)}.tar.gz`);
});

test('a name already in the folder gets a number', () => {
  const taken = new Set([path.join('/d', 'chat.md'), path.join('/d', 'chat (2).md')]);
  assert.equal(freePath('/d', 'chat.md', (p) => taken.has(p)), path.join('/d', 'chat (3).md'));
  assert.equal(freePath('/d', 'notes', () => false), path.join('/d', 'notes'));
  // A packed tar has two extensions, and the number goes before both: "logs.tar (2).gz" unpacks to a file no app opens.
  for (const ext of ['tar.gz', 'tar.bz2', 'tar.xz', 'tar.zst', 'TAR.GZ']) {
    const first = path.join('/d', `logs.${ext}`);
    assert.equal(freePath('/d', `logs.${ext}`, (p) => p === first), path.join('/d', `logs (2).${ext}`));
  }
  const dotted = path.join('/d', 'app-1.2.gz');
  assert.equal(freePath('/d', 'app-1.2.gz', (p) => p === dotted), path.join('/d', 'app-1.2 (2).gz'));
});

function fakeItem(name) {
  const item = new EventEmitter();
  item.getFilename = () => name;
  item.setSavePath = (p) => (item.saved = p);
  return item;
}

test('two sessions downloading the same name at once do not write into one file', () => {
  const first = new EventEmitter();
  const second = new EventEmitter();
  const dir = '/home/x/Downloads';
  const opts = { dir: () => dir, tell: () => {}, exists: () => false };
  attach(first, opts);
  attach(second, opts);
  const a = fakeItem('notes.md');
  const b = fakeItem('notes.md');
  first.emit('will-download', {}, a, 'share');
  second.emit('will-download', {}, b, 'main');
  assert.equal(a.saved, path.join(dir, 'notes.md'));
  assert.equal(b.saved, path.join(dir, 'notes (2).md'));
  a.emit('done', {}, 'completed');
  b.emit('done', {}, 'completed');
});

test('every download is saved into the folder without a dialog, and the page is told', () => {
  const ses = new EventEmitter();
  const told = [];
  attach(ses, { dir: () => '/home/x/Downloads', tell: (c, info) => told.push([c, info]), exists: () => false });
  const a = fakeItem('chat.md');
  const b = fakeItem('chat.md');
  ses.emit('will-download', {}, a, 'page');
  // A second one of the same name while the first still runs does not write into the same file.
  ses.emit('will-download', {}, b, 'page');
  assert.equal(a.saved, path.join('/home/x/Downloads', 'chat.md'));
  assert.equal(b.saved, path.join('/home/x/Downloads', 'chat (2).md'));
  a.emit('done', {}, 'completed');
  assert.deepEqual(told, [['page', { state: 'completed', name: 'chat.md', folder: 'Downloads' }]]);
  b.emit('done', {}, 'completed');
});
