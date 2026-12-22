// The connector popularity data (server/connectorpopularity.ts): the domain ranks it keeps on disk keep their ranks,
// so a restart scores a domain as the list does (a gap in the ranks stays a gap).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-pop-'));
const { PopularityData } = await import('./connectorpopularity.ts');

test('the saved domain ranks keep the ranks of the list', async () => {
  // A list with a gap (rank 2 is missing) and enough entries for the sanity check of a real answer.
  const lines = ['GlobalRank,Domain', '1,first.example', ...Array.from({ length: 1000 }, (_, i) => `${i + 3},d${i + 3}.example`)];
  const csv = `${lines.join('\n')}\n`;
  const p = new PopularityData({ dir, network: true, fetch: async () => new Response(csv, { status: 200 }) });
  await p.refresh();
  assert.equal(p.rank('d3.example'), 3);
  // A restart reads the file on disk: still 3, not its position in the file (2).
  const again = new PopularityData({ dir });
  await again.load();
  assert.equal(again.rank('d3.example'), 3);
});

test('TASKDESK_DOMAIN_RANKS_URL=off leaves reach out even when a ranks list was saved', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-pop-off-'));
  const csv = `${['GlobalRank,Domain', '1,first.example', ...Array.from({ length: 1000 }, (_, i) => `${i + 3},d${i + 3}.example`)].join('\n')}\n`;
  await new PopularityData({ dir, network: true, fetch: async () => new Response(csv, { status: 200 }) }).refresh();
  const old = process.env.TASKDESK_DOMAIN_RANKS_URL;
  process.env.TASKDESK_DOMAIN_RANKS_URL = 'off';
  try {
    const off = new PopularityData({ dir });
    await off.load();
    assert.equal(off.rank('first.example'), null);
    assert.equal(off.hasRanks(), false);
  } finally {
    if (old === undefined) delete process.env.TASKDESK_DOMAIN_RANKS_URL;
    else process.env.TASKDESK_DOMAIN_RANKS_URL = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
