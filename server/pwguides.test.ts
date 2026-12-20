import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CONNECT_GUIDES, GUIDE_RULES, connectGuide, guideTexts } from './pwguides.ts';
import { SETUP_ITEMS } from './setupitems.ts';
import { DE_LOGINS } from '../web/i18n/de/logins.ts';
import { ES_LOGINS } from '../web/i18n/es/logins.ts';
import { FR_LOGINS } from '../web/i18n/fr/logins.ts';

test('every connectable manager has a full guide', () => {
  assert.deepEqual(CONNECT_GUIDES.map((g) => g.manager).sort(), ['bitwarden', 'keepassxc', 'onepassword']);
  for (const g of CONNECT_GUIDES) {
    assert.ok(g.needs.length && g.steps.length >= 4 && g.pitfalls.length >= 3 && g.agent.length, g.manager);
    for (const l of g.links) assert.match(l.url, /^https:\/\//);
  }
  assert.ok(GUIDE_RULES.some((r) => /never ask for a password/i.test(r)));
});

test('1Password: vault first, then the logins, then the service account, then the token here', () => {
  const s = connectGuide('onepassword')!.steps;
  const at = (re: RegExp) => s.findIndex((x) => re.test(x));
  const vault = at(/Make a new vault/), move = at(/Move the logins/), sa = at(/make the service account/), paste = at(/^Here:/);
  assert.ok(vault === 0 && vault < move && move < sa && sa < paste, String([vault, move, sa, paste]));
  assert.ok(connectGuide('onepassword')!.pitfalls.some((p) => /Private vault/.test(p)));
});

test('the setup item points the agent to the guides', () => {
  const item = SETUP_ITEMS.find((i) => i.id === 'logins')!;
  assert.match(item.agent.how, /connectGuides/);
});

// The apps show the guides in the Connect form, each translating the English text with its own dictionary.
test('every text of the guides is translated on the web, the iPhone and Android', () => {
  const read = (f: string) => JSON.parse(fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')) as Record<string, string>;
  const dicts: [string, Record<string, string>][] = [
    ['web de', DE_LOGINS], ['web es', ES_LOGINS], ['web fr', FR_LOGINS],
    ...(['de', 'es', 'fr'] as const).flatMap((l): [string, Record<string, string>][] => [
      [`ios ${l}`, read(`ios/Dreamshift/i18n/i18n-${l}-protected.json`)],
      [`android ${l}`, read(`android/app/src/main/assets/i18n/${l}-protected.json`)],
    ]),
  ];
  for (const [name, d] of dicts) for (const t of guideTexts()) assert.ok(d[t], `${name}: ${t}`);
});

test('the phone demos show the same guides as the server (web/demo.json connectGuides)', () => {
  const demo = JSON.parse(fs.readFileSync(new URL('../web/demo.json', import.meta.url), 'utf8'));
  const want = CONNECT_GUIDES.map((g) => ({ manager: g.manager, needs: g.needs, steps: g.steps, pitfalls: g.pitfalls, links: g.links }));
  assert.deepEqual(demo.connectGuides.managers, want, 'web/demo.json connectGuides is out of date: copy CONNECT_GUIDES there without the labels');
});
