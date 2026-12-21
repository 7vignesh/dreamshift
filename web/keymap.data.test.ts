import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KEYMAP, KEY_GROUPS, STACK_INSTRUCTIONS_KEY, type KeyAction } from './keymap.data.ts';
import { DE } from './i18n/de.ts';
import { changeable, normKeys, parseSeq } from './keymap.ts';

// Why each pair below may share a default key (see the test "no two actions share a key where both work").
const PAGE = "a page, dialog or Settings section takes its own plain keys before App's global handler (capture phase), and App's plain keys are off while Settings has the keys";

/** Actions that share a default key although both can be active at once: every pair of them must be listed here,
 *  grouped by the key, with the reason the app still knows which one is meant. */
const ALLOWED_SHARED: { keys: string; ids: string[]; why: string }[] = [
  { keys: 'C', ids: ['tasks.new', 'project.new-task', 'todos.new', 'inbox.compose', 'inbox.snippet-new', 'taskdesk.computer-closing', 'settings.vault-computer', 'settings.key-check', 'settings.network-desktop'], why: `${PAGE}; on the Project page App's own C starts the task in the project` },
  { keys: '/', ids: ['tasks.search', 'todos.search', 'inbox.search', 'connectors.search', 'connectors.search-own', 'taskdesk.settings-search', 'settings.wizard-search', 'settings.key-filter'], why: `${PAGE}; Settings' / only goes to its search when the page has none of its own` },
  { keys: 'J', ids: ['tasks.next', 'todos.next', 'inbox.next', 'scheduled.next', 'project.next', 'settings.provider-next'], why: PAGE },
  { keys: '↓', ids: ['tasks.next', 'todos.next', 'inbox.next', 'scheduled.next', 'project.next', 'settings.provider-next'], why: PAGE },
  { keys: 'K', ids: ['tasks.previous', 'todos.previous', 'inbox.previous', 'scheduled.previous', 'project.previous', 'settings.provider-previous'], why: PAGE },
  { keys: '↑', ids: ['tasks.previous', 'todos.previous', 'inbox.previous', 'scheduled.previous', 'project.previous', 'settings.provider-previous'], why: PAGE },
  { keys: '↵', ids: ['reply.open', 'reply.send', 'inbox.open', 'inbox.reply-all', 'inbox.snippet-edit', 'project.open', 'scheduled.open', 'todos.open', 'task.section-fold', 'settings.wizard-next', 'new.start', 'new.focus'], why: `${PAGE}; in the reply box ↵ sends, outside it opens the box; on New task ↵ in the text starts, outside the text goes back into it` },
  { keys: 'O', ids: ['taskdesk.mine', 'todos.ordering'], why: PAGE },
  { keys: 'R', ids: ['reply.open', 'inbox.reply', 'connectors.reload', 'scheduled.run', 'todos.reverse', 'settings.wizard-check', 'settings.vault-rename', 'settings.key-replace', 'new.focus'], why: `${PAGE}; App's R goes into New task's text field while New task is open, else opens the reply box` },
  { keys: 'F', ids: ['task.files', 'inbox.forward', 'connectors.folders', 'todos.who', 'settings.key-filter'], why: PAGE },
  { keys: 'S', ids: ['task.start-now', 'inbox.star', 'scheduled.edit', 'project.settings', 'todos.status', 'cards.stack-done'], why: `${PAGE}; a decision stack on screen takes S first (capture)` },
  { keys: 'L', ids: ['task.links', 'inbox.labels', 'connectors.level'], why: PAGE },
  { keys: 'A', ids: ['reply.quote', 'inbox.ask', 'todos.agent', 'taskdesk.computer-auto', 'settings.provider-add'], why: PAGE },
  { keys: 'E', ids: ['task.archive', 'inbox.archive'], why: PAGE },
  { keys: 'H', ids: ['task.remind', 'inbox.later'], why: PAGE },
  { keys: 'N', ids: ['task.side-chat', 'inbox.snippet-new', 'settings.vault-new', 'settings.key-new', 'settings.provider-add-account', 'connectors.rename'], why: PAGE },
  { keys: 'Z', ids: ['task.undo', 'inbox.undo-send', 'cards.stack-undo'], why: "one handler: App's Z undoes the newest undoable step, whatever it was" },
  { keys: 'T', ids: ['task.terminal', 'inbox.today', 'settings.usage-this-month', 'settings.wizard-terminal'], why: PAGE },
  { keys: 'P', ids: ['task.pick-element', 'scheduled.pause', 'todos.priority', 'settings.network-phone'], why: PAGE },
  { keys: 'M', ids: ['task.export', 'todos.mine', 'settings.load-machine', 'settings.usage-month', 'settings.wizard-more'], why: PAGE },
  { keys: 'X', ids: ['task.stop', 'todos.done'], why: PAGE },
  { keys: 'I', ids: ['task.pin', 'taskdesk.computer-import', 'settings.vault-import'], why: PAGE },
  { keys: '+', ids: ['task.launcher', 'task.image-zoom-in', 'taskdesk.computer-more'], why: PAGE },
  { keys: '-', ids: ['task.close-tab', 'task.image-zoom-out', 'taskdesk.computer-fewer'], why: PAGE },
  { keys: 'D', ids: ['task.changes', 'todos.display', 'settings.usage-days', 'settings.load-days', 'settings.wizard-docs'], why: PAGE },
  { keys: 'V', ids: ['task.local-browser', 'todos.view', 'settings.key-reveal'], why: PAGE },
  { keys: '⇧R', ids: ['task.rewind', 'inbox.reply-all'], why: 'an open conversation takes ⇧R first (capture)' },
  { keys: '⇧H', ids: ['taskdesk.whatsapp', 'inbox.remind'], why: 'an open conversation or New mail takes ⇧H first (capture)' },
  { keys: '⇧O', ids: ['taskdesk.only-mine', 'inbox.open-source'], why: 'the Inbox takes ⇧O first while a conversation with a link is selected' },
  { keys: '⇧V', ids: ['task.local-browser-full', 'taskdesk.browser-dock'], why: 'the full-screen server browser takes ⇧V first (capture)' },
  { keys: '⇧⌘M', ids: ['task.model', 'new.model'], why: "New task's own handler takes it while New task is open" },
  { keys: '⇧⌘E', ids: ['task.effort', 'new.repeat'], why: "New task's own handler takes it while New task is open" },
  { keys: '⌘L', ids: ['reply.quote-selection', 'taskdesk.browser-address'], why: 'the server browser takes ⌘L first with the focus in it; the reply quote only acts on a text selection in the chat' },
  { keys: '⌘F', ids: ['task.find', 'taskdesk.settings-search'], why: "Settings takes ⌘F first (capture)" },
  { keys: '⌘[', ids: ['task.back', 'taskdesk.browser-back'], why: 'the server browser takes ⌘[ first with the focus in it' },
  { keys: '⌘]', ids: ['task.forward', 'taskdesk.browser-forward'], why: 'the server browser takes ⌘] first with the focus in it' },
];

const parseable = (a: KeyAction) => a.keys.filter((k) => parseSeq(k));
/** Both can be active at once: one works everywhere, or both in the same place; never server and not-server. */
const overlap = (a: KeyAction, b: KeyAction) =>
  (!a.where || !b.where || a.where === b.where) && !((a.when === 'server' && b.when === 'not-server') || (a.when === 'not-server' && b.when === 'server'));

test('keymap data: ids are unique and well formed', () => {
  const seen = new Set<string>();
  for (const a of KEYMAP) {
    assert.match(a.id, /^[a-z][a-z0-9-]*\.[a-z0-9-]+$/, a.id);
    assert.ok(!seen.has(a.id), `duplicate id ${a.id}`);
    seen.add(a.id);
  }
});

test('keymap data: every group is listed, every listed group has actions', () => {
  for (const a of KEYMAP) assert.ok(KEY_GROUPS.includes(a.group), `${a.id}: group ${a.group}`);
  for (const g of KEY_GROUPS) assert.ok(KEYMAP.some((a) => a.group === g), `group ${g} is empty`);
  assert.equal(new Set(KEY_GROUPS).size, KEY_GROUPS.length);
});

test('keymap data: a changeable action has only real keys; one without any has a fixed text', () => {
  for (const a of KEYMAP) {
    if (a.fixed) {
      assert.ok(a.fixed.trim(), a.id);
      continue;
    }
    assert.ok(a.keys.length, `${a.id}: no keys and no fixed text`);
    for (const k of a.keys) assert.ok(parseSeq(k), `${a.id}: "${k}" is no key`);
    assert.ok(changeable(a), a.id);
    // Written once, in the notation's own form (modifiers ⌃ ⌥ ⇧ ⌘), so a text search finds it.
    for (const k of a.keys) assert.equal(normKeys(k), k, `${a.id}: write "${k}" as "${normKeys(k)}"`);
    assert.equal(new Set(a.keys.map(normKeys)).size, a.keys.length, `${a.id}: a key twice`);
  }
});

test('keymap data: labels are set; templates name only their params', () => {
  for (const a of KEYMAP) {
    assert.ok(a.label.trim(), a.id);
    const holes = [...a.label.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    assert.deepEqual(holes, Object.keys(a.params ?? {}).sort(), a.id);
  }
});

test('keymap data: Question or instructions has a shortcut of its own across the app', () => {
  const owners = KEYMAP.filter((a) => parseable(a).some((k) => normKeys(k)?.split(' ')[0] === STACK_INSTRUCTIONS_KEY));
  assert.deepEqual(owners.map((a) => a.id), ['cards.stack-ask']);
});

test('keymap data: no two actions share a key where both work (unless ALLOWED_SHARED says why)', () => {
  const ids = new Set(KEYMAP.map((a) => a.id));
  for (const e of ALLOWED_SHARED) {
    assert.ok(normKeys(e.keys), `ALLOWED_SHARED: "${e.keys}" is no key`);
    for (const id of e.ids) assert.ok(ids.has(id), `ALLOWED_SHARED ${e.keys}: unknown id ${id}`);
    assert.ok(e.why.trim(), e.keys);
  }
  const used = new Set<(typeof ALLOWED_SHARED)[number]>();
  const bad: string[] = [];
  for (let i = 0; i < KEYMAP.length; i++)
    for (let j = i + 1; j < KEYMAP.length; j++) {
      const a = KEYMAP[i];
      const b = KEYMAP[j];
      if (!changeable(a) || !changeable(b) || !overlap(a, b)) continue;
      const theirs = new Set(parseable(b).map(normKeys));
      for (const k of parseable(a).map(normKeys)) {
        if (!theirs.has(k)) continue;
        const ok = ALLOWED_SHARED.find((e) => normKeys(e.keys) === k && e.ids.includes(a.id) && e.ids.includes(b.id));
        if (ok) used.add(ok);
        else bad.push(`${k}: ${a.id} and ${b.id}`);
      }
    }
  assert.deepEqual(bad, []);
  // Nothing stale: every entry still covers a real pair.
  for (const e of ALLOWED_SHARED) assert.ok(used.has(e), `ALLOWED_SHARED ${e.keys} covers no pair any more`);
});

test('keymap data: every group, label and note has German (they are translated where shown)', () => {
  const texts = new Set<string>(KEY_GROUPS);
  for (const a of KEYMAP) {
    texts.add(a.label);
    if (a.note) texts.add(a.note);
  }
  assert.deepEqual([...texts].filter((s) => !(s in DE)), []);
});
