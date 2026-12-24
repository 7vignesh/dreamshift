import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-repair-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
const store = await import('./store.ts');

test('a queued repair does not resume a job the person paused by hand, also after an automatic pause', async () => {
  const { countFailure, startRepairs } = await import('./runner.ts');
  const { loadCare } = await import('./care.ts');
  const { FAIL_PAUSE } = await import('./schedgate.ts');
  const { callApi } = await import('./tools.ts');
  const { LOCAL_CTX } = await import('./ctx.ts');
  for (const failures of [1, FAIL_PAUSE]) {
    const t = store.createTask({ prompt: 'watch', cwd: dir, model: 'sonnet' });
    const job = { id: 'watch', cron: '0 * * * *', prompt: 'check', nextRunAt: Date.now() + 3_600_000 };
    store.updateTask(t.id, { pending: null, busy: false, workflow: { jobs: [job] } });
    for (let i = 0; i < failures; i++) countFailure(t.id, job.id, 'Failed: unavailable');
    const state = () => loadCare(null).failures.find((f) => f.task === t.id && f.repair)?.repair?.state;
    assert.equal(state(), 'queued');
    assert.equal((await callApi(LOCAL_CTX, 'POST', '/api/tasks/' + t.id + '/pause-job', { jobId: job.id })).status, 200);
    const sent: string[] = [];
    startRepairs(Date.now(), async (id) => { sent.push(id); });
    assert.deepEqual(sent, []);
    assert.equal(state(), 'dropped');
    store.deleteTask(t.id);
  }
});

test('a queued repair does not start after the person ended the schedule or the Bot', async () => {
  const { countFailure, startRepairs } = await import('./runner.ts');
  const { loadCare, saveCare } = await import('./care.ts');
  const { callApi } = await import('./tools.ts');
  const { LOCAL_CTX } = await import('./ctx.ts');
  const ways: Record<string, (id: string) => Promise<unknown>> = {
    'the schedule was ended': (id) => callApi(LOCAL_CTX, 'POST', `/api/tasks/${id}/unschedule`, {}),
    'the schedule was ended with the chat': (id) => callApi(LOCAL_CTX, 'POST', `/api/tasks/${id}/archive`, { endJobs: true }),
    '': async () => {},
  };
  for (const [why, end] of Object.entries(ways)) {
    saveCare(null, { failures: [], repairs: {} });
    const t = store.createTask({ prompt: 'watch', cwd: dir, model: 'sonnet' });
    store.updateTask(t.id, { pending: null, busy: false, workflow: { jobs: [{ id: 'watch', cron: '0 * * * *', prompt: 'check', nextRunAt: Date.now() + 3_600_000 }] } });
    countFailure(t.id, 'watch', 'Failed: unavailable');
    await end(t.id);
    const sent: string[] = [];
    startRepairs(Date.now(), async (id) => { sent.push(id); });
    const repair = loadCare(null).failures.find((f) => f.task === t.id && f.repair)?.repair;
    assert.deepEqual([sent.length, repair?.state], why ? [0, 'dropped'] : [1, 'started'], why || 'nothing ended: the repair starts');
    if (why) assert.ok(why.startsWith(repair!.why!), repair!.why);
    store.deleteTask(t.id);
  }
});
