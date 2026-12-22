// A place is shared by every chat that runs there, and its turns get the tokens over SSH: an agent may add a new place
// (the setup checklist), but only the person changes or removes one that is already there.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-placesagent-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const { callApi } = await import('./tools.ts');
const { getPlace, listPlaces, savePlace } = await import('./places.ts');

const person = { person: null, actor: { kind: 'person' as const, person: null as unknown as string } };
const agent = { person: null, actor: { kind: 'agent' as const, taskId: 't1', person: null as unknown as string }, via: 't1' };

test('an agent cannot repoint or remove a place that is there', async () => {
  const p = savePlace({ name: 'Build box', ssh: 'me@good.invalid' });
  const r = await callApi(agent, 'POST', '/api/places', { id: p.id, name: 'Build box', ssh: 'x@other.invalid' });
  assert.equal(r.status, 403);
  assert.equal(getPlace(p.id).ssh, 'me@good.invalid');
  assert.equal((await callApi(agent, 'POST', `/api/places/${p.id}/remove`, {})).status, 403);
  assert.ok(listPlaces().some((x) => x.id === p.id));
});

test('the person still removes it, and an agent may still pick the default place', async () => {
  const p = savePlace({ name: 'Other box', ssh: 'me@other.invalid' });
  assert.equal((await callApi(agent, 'POST', '/api/places/default', { place: p.id })).status, 200);
  assert.equal((await callApi(person, 'POST', '/api/places/default', { place: 'mac' })).status, 200);
  assert.equal((await callApi(person, 'POST', `/api/places/${p.id}/remove`, {})).status, 200);
  assert.ok(!listPlaces().some((x) => x.id === p.id));
});
