// A data file that does not read is kept as <file>.broken-<time>; the next save starts a new one beside it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'td-setaside-'));
process.env.TASKDESK_DATA = data;
process.on('exit', () => fs.rmSync(data, { recursive: true, force: true }));

// Before the imports: the vault reads its file once and keeps it.
const cut = {
  'settings.json': '{"name":"Ana","onboardedAt":123,"accountOrder":["work"',
  'providers.json': '{"not":"a list"}',
  'vault.json': '{"accounts":{"alice":[{"id":"x"',
};
for (const [name, text] of Object.entries(cut)) fs.writeFileSync(path.join(data, name), text);

const settings = await import('./settings.ts');
const providers = await import('./providers.ts');
const vault = await import('./vault.ts');

function kept(name: string): string {
  const aside = fs.readdirSync(data).filter((f) => f.startsWith(`${name}.broken-`));
  assert.equal(aside.length, 1, `${name} kept once`);
  return fs.readFileSync(path.join(data, aside[0]), 'utf8');
}

test('a save keeps a settings.json that does not read', () => {
  settings.saveSettings({ onlyMine: true }, null);
  assert.equal(kept('settings.json'), cut['settings.json']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).onlyMine, true);
});

test('a providers.json that is no list is kept, not saved over', () => {
  providers.removeProvider('openrouter');
  assert.equal(kept('providers.json'), cut['providers.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, 'providers.json'), 'utf8')), []);
});

test('a vault.json that does not read is kept, not saved over', () => {
  vault._addAccount('alice', 'google', 'me@acme.example');
  assert.equal(kept('vault.json'), cut['vault.json']);
  assert.equal(vault.findAccount('alice', 'me@acme.example')?.connector, 'google-acme');
});

test('a missing file is a first start, nothing is kept aside', () => {
  fs.rmSync(path.join(data, 'providers.json'));
  providers.removeProvider('openrouter');
  assert.equal(fs.readdirSync(data).filter((f) => f.startsWith('providers.json.broken-')).length, 1);
});

test('setAside leaves a file that is not there alone', async () => {
  const { setAside } = await import('./setaside.ts');
  const gone = path.join(data, 'never-written.json');
  let err: unknown;
  try {
    fs.readFileSync(gone, 'utf8');
  } catch (e) {
    err = e;
  }
  assert.equal(setAside(gone, err), null);
  assert.equal(fs.readdirSync(data).filter((f) => f.startsWith('never-written.json')).length, 0);
});
