// The code snapshot of a non-Claude task (gitsnap.ts) runs git over the whole checkout before a turn and for a rewind:
// seconds in a big checkout. The service must go on meanwhile. Here git's clean filter waits until the test, which
// runs only while the service is free, lets it go; with a sync call it never could and the filter gives up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { until } from './testuntil.ts';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'td-rewind-snap-')));
const data = path.join(dir, 'data');
const work = path.join(dir, 'work');
for (const d of [data, work]) fs.mkdirSync(d);
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_ACCOUNT_USAGE = 'off';
delete process.env.TASKDESK_MODE;
fs.writeFileSync(path.join(data, 'providers.json'), JSON.stringify([{ id: 'kiro', kind: 'acp', agent: 'kiro', name: 'Kiro', models: [''] }]));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const store = await import('./store.ts');
const { parseSnapshot, snapshotScript } = await import('./gitsnap.ts');
const { rewindPreview } = await import('./runner.ts');

const git = (...args: string[]) => execFileSync('git', args, { cwd: work, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();

test('a rewind of a non-Claude task leaves the service free while git reads the checkout', async () => {
  const [started, go, result] = ['started', 'go', 'result'].map((f) => path.join(dir, f));
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(work, '.gitattributes'), 'slow.txt filter=slow\n');
  fs.writeFileSync(path.join(work, 'slow.txt'), 'before\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  const task = store.createTask({ prompt: 'fix it', cwd: work, model: '', provider: 'kiro' });
  const ev = store.addEvent(task.id, { kind: 'user', text: 'fix it', by: 'person', mode: 'continue' });
  store.patchEvent(task.id, ev.id, { snapshot: parseSnapshot(execFileSync('bash', ['-c', snapshotScript(work, task.id)], { encoding: 'utf8' }))! });
  fs.writeFileSync(path.join(work, 'slow.txt'), 'after\n');
  // From now on git's clean filter waits (up to 5 s) for the go file.
  git('config', 'filter.slow.clean', `touch ${JSON.stringify(started)}; i=0; while [ ! -e ${JSON.stringify(go)} ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done; [ -e ${JSON.stringify(go)} ] && echo released >> ${JSON.stringify(result)} || echo gave-up >> ${JSON.stringify(result)}; cat`);

  const preview = rewindPreview(task.id, ev.id);
  await until('git runs the filter', () => fs.existsSync(started), 10_000);
  fs.writeFileSync(go, '');
  assert.deepEqual((await preview).files.filesChanged, ['slow.txt']);
  assert.match(fs.readFileSync(result, 'utf8'), /^(released\n)+$/, 'the service answered while git ran');
});
