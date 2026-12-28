import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HOME_DIRS, scrubSecrets } from './secretmask.ts';
import { stderrTail } from './stderrtail.ts';

test('keys by their prefix and a Bearer value are hidden, other text stays', () => {
  const slack = ['xoxb', '1234-abcd'].join('-');
  const google = `AIza${'x'.repeat(35)}`;
  assert.equal(
    scrubSecrets(`key sk-ant-api03-abc and ${slack} and ${google}, Authorization: Bearer abcdefgh123 for run t_abc12345`),
    'key [hidden] and [hidden] and [hidden], Authorization: Bearer [hidden] for run t_abc12345',
  );
});

test('a stderr tail hides the same keys as a handover transcript', () => {
  const t = stderrTail();
  t.add(`Error: invalid token ${['xoxp', '99-zz'].join('-')}\n`);
  assert.equal(t.text(), 'Error: invalid token [hidden]');
});

test('one mask: passwords in flags, pairs and URLs are hidden in a transcript too, the names stay', () => {
  const pw = ['hunter', '2xyz'].join('');
  assert.equal(scrubSecrets(`mysql -u app -p${pw} db`), 'mysql -u app -p[hidden] db');
  assert.equal(scrubSecrets(`deploy --admin-password ${pw} --max-tokens 4096`), 'deploy --admin-password [hidden] --max-tokens 4096');
  assert.equal(scrubSecrets(`{"password": "${pw}", "user": "ann"}`), '{"password": "[hidden]", "user": "ann"}');
  assert.equal(scrubSecrets(`git clone https://ann:${pw}@git.example.com/r.git`), 'git clone https://ann:[hidden]@git.example.com/r.git');
  assert.equal(scrubSecrets(`gh secret set NPM_TOKEN --body ${pw}`), 'gh secret set NPM_TOKEN --body [hidden]');
});

test('ordinary chat text and commit ids stay as they are', () => {
  const text = 'Merged 81e669d14a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d, tests pass: 12 of 12, see server/runner.ts:120.';
  assert.equal(scrubSecrets(text), text);
});

test('a bug report masks the same keys, with its own label', async () => {
  const { mask } = await import('./bugreport.ts');
  const key = ['ghp', 'Q'.repeat(36)].join('_');
  assert.equal(mask(`push failed with ${key}`, []), 'push failed with [secret]');
});

test('a long text without secrets is masked in linear time', () => {
  const long = `${'a'.repeat(200_000)} ${'b1'.repeat(50_000)} https://example.com/x`;
  const t = performance.now();
  assert.equal(scrubSecrets(long), long);
  assert.ok(performance.now() - t < 500, `took ${Math.round(performance.now() - t)} ms`);
});

test('one home-folder mask: a folder path and a home in a text keep no name', () => {
  assert.equal('/home/alice/proj'.replace(HOME_DIRS, '~'), '~/proj');
  assert.equal('at /Users/bob/x.ts and C:\\Users\\Alice Smith\\app'.replace(HOME_DIRS, '~'), 'at ~/x.ts and ~\\app');
  // Windows folders in any case; Unix ones as written, never inside a web address, never macOS's shared folder.
  assert.equal('C:\\USERS\\bob\\x and d:/users/kim/a'.replace(HOME_DIRS, '~'), '~\\x and ~/a');
  assert.equal('https://api.github.com/users/octocat/repos'.replace(HOME_DIRS, '~'), 'https://api.github.com/users/octocat/repos');
  assert.equal('/Users/Shared/proj and /HOME/x'.replace(HOME_DIRS, '~'), '/Users/Shared/proj and /HOME/x');
  assert.equal('"/home/a/b" (/Users/c/d)'.replace(HOME_DIRS, '~'), '"~/b" (~/d)');
});
