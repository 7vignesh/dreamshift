import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONNECT_GUIDES, GUIDE_RULES, connectGuide } from './pwguides.ts';
import { SETUP_ITEMS } from './setupitems.ts';

test('every connectable manager has a full guide', () => {
  assert.deepEqual(CONNECT_GUIDES.map((g) => g.manager).sort(), ['bitwarden', 'keepassxc', 'onepassword']);
  for (const g of CONNECT_GUIDES) {
    assert.ok(g.needs.length && g.steps.length >= 4 && g.pitfalls.length >= 3, g.manager);
    for (const l of g.links) assert.match(l.url, /^https:\/\//);
  }
  assert.ok(GUIDE_RULES.some((r) => /never ask for a password/i.test(r)));
});

test('1Password: vault first, then the logins, then the service account', () => {
  const s = connectGuide('onepassword')!.steps;
  const at = (re: RegExp) => s.findIndex((x) => re.test(x));
  const vault = at(/new vault/i), move = at(/Move or copy the logins/i), sa = at(/make the service account/i), paste = at(/In Dreamshift/);
  assert.ok(vault >= 0 && vault < move && move < sa && sa < paste);
  assert.ok(connectGuide('onepassword')!.pitfalls.some((p) => /Private vault/.test(p)));
});

test('the setup item points the agent to the guides', () => {
  const item = SETUP_ITEMS.find((i) => i.id === 'logins')!;
  assert.match(item.agent.how, /connectGuides/);
});
