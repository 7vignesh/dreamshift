import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { automationSummary, errorSummary } from './originsummary.ts';

const { cases, errorCases } = JSON.parse(readFileSync(new URL('./originsummary.cases.json', import.meta.url), 'utf8')) as {
  cases: { text: string; summary: string }[];
  errorCases: { text: string; summary: string }[];
};

test('automationSummary: every case of originsummary.cases.json (the phone apps run the same)', () => {
  assert.ok(cases.length >= 7);
  for (const c of cases) assert.equal(automationSummary(c.text), c.summary, JSON.stringify(c.text));
});

test('errorSummary: every errorCase of originsummary.cases.json (the phone apps run the same)', () => {
  assert.ok(errorCases.length >= 7);
  for (const c of errorCases) assert.equal(errorSummary(c.text), c.summary, JSON.stringify(c.text));
});

test('jobNameFromPrompt and tidyJobTitle: every jobNameCase and jobTitleCase (the phone apps run the same)', async () => {
  const { jobNameFromPrompt, tidyJobTitle } = await import('./originsummary.ts');
  const all = JSON.parse(readFileSync(new URL('./originsummary.cases.json', import.meta.url), 'utf8')) as {
    jobNameCases: { prompt: string; name: string }[];
    jobTitleCases: { title: string; tidy: string }[];
  };
  assert.ok(all.jobNameCases.length >= 5 && all.jobTitleCases.length >= 4);
  for (const c of all.jobNameCases) assert.equal(jobNameFromPrompt(c.prompt), c.name, JSON.stringify(c.prompt));
  for (const c of all.jobTitleCases) assert.equal(tidyJobTitle(c.title), c.tidy, JSON.stringify(c.title));
});

test('jobLabel: the stored title, tidied, else the prompt\'s first sentence', async () => {
  const { jobLabel } = await import('./originsummary.ts');
  assert.equal(jobLabel({ title: 'Rent watch for Alex (Example Street 5', prompt: 'ignored' }), 'Rent watch for Alex');
  assert.equal(jobLabel({ title: '  ', prompt: 'Check the build. Then report.' }), 'Check the build');
  assert.equal(jobLabel({ prompt: 'Summarize the inbox: new mail since yesterday' }), 'Summarize the inbox');
  assert.equal(jobLabel({}), '');
  assert.ok(jobLabel({ prompt: 'word '.repeat(30) }, 20).length <= 20);
});
