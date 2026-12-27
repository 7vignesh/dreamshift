import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A tasks.json from before the one Undo record, set before store.ts loads it.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-undomigrate-'));
process.env.TASKDESK_DATA = dir;
const task = (id: string, extra: object) => ({ id, title: id, prompt: 'p', cwd: '/tmp', model: 'm', status: 'archived', busy: false, pending: null, sessionId: null, autoTurns: 0, costUsd: 0, createdAt: 1, updatedAt: 1, queue: [], lastMode: 'continue', ...extra });
const job = { id: 'j1', cron: '0 9 * * *', prompt: 'check', nextRunAt: 5 };
fs.writeFileSync(
  path.join(dir, 'tasks.json'),
  JSON.stringify([
    task('bot1', { endedJobs: [job], endedRemindThen: { reply: 'again', by: 'ann', at: 9 } }),
    task('side1', { sideOf: 'bot1', archivedSideReminder: { at: 7, then: { reply: 'look' } } }),
    task('none1', { endedJobs: null, endedRemindThen: null }),
    task('new1', {}),
  ]),
);

const store = await import('./store.ts');
const { migrateUndoFields } = await import('./migrate.ts');

test('old Undo fields move into undo once and are written at once', () => {
  assert.equal(migrateUndoFields(), 3);
  assert.deepEqual(store.getTask('bot1')!.undo, { jobs: [job], remind: { reply: 'again', by: 'ann', at: 9 } });
  assert.deepEqual(store.getTask('side1')!.undo, { sideReminder: { at: 7, then: { reply: 'look' } } });
  assert.equal(store.getTask('none1')!.undo, undefined);
  assert.equal('endedJobs' in store.getTask('none1')!, false);
  const disk = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8')) as Record<string, unknown>[];
  assert.ok(disk.every((t) => !('endedJobs' in t) && !('endedRemindThen' in t) && !('archivedSideReminder' in t)));
  assert.deepEqual(disk.find((t) => t.id === 'bot1')!.undo, { jobs: [job], remind: { reply: 'again', by: 'ann', at: 9 } });
  // A second start finds nothing left to move.
  assert.equal(migrateUndoFields(), 0);
});

test('undoWith: changes one part, an undefined part goes, nothing left is undefined', () => {
  assert.deepEqual(store.undoWith({}, { sideReminder: { at: 1 } }), { sideReminder: { at: 1 } });
  assert.deepEqual(store.undoWith({ undo: { jobs: [job], sideReminder: { at: 1 } } }, { jobs: undefined }), { sideReminder: { at: 1 } });
  assert.equal(store.undoWith({ undo: { jobs: [job] } }, { jobs: undefined }), undefined);
});
