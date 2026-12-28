// Folder "auto": reading the model's answer, new folder names, the projects root, the facts for the model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { aboutFolder, defaultFolderOf, facts, freePath, homeRelative, makeRepo, mergeFolderCandidates, projectsRoot, promptFolders, readChoice, recentFolders, rules, slug, subfolders, within, type Candidate } from './folderpick.ts';

const root = '/home/p/Source';
const cands: Candidate[] = [
  { path: '/home/p/Source/app-private', recent: true, about: 'AI front desk' },
  { path: '/home/p/Source/taskdesk', recent: false },
];
const none = () => false;

test('an existing folder from the list', () => {
  assert.deepEqual(readChoice('{"folder": "/home/p/Source/taskdesk", "reason": "the task is about Dreamshift."}', cands, root, none), {
    cwd: '/home/p/Source/taskdesk',
    reason: 'the task is about Dreamshift',
  });
});

test('the root folder, also with a trailing slash and text around the JSON', () => {
  assert.equal(readChoice('Sure: {"folder": "/home/p/Source/", "reason": "no project"}', cands, root, none)?.cwd, root);
});

test('a path that is not in the list gives null', () => {
  assert.equal(readChoice('{"folder": "/etc", "reason": "x"}', cands, root, none), null);
  assert.equal(readChoice('no json', cands, root, none), null);
  assert.equal(readChoice('{}', cands, root, none), null);
});

test('a new folder: a clean name in the root, next free number when it exists', () => {
  assert.deepEqual(readChoice('{"new": "Tax Report 2026", "reason": "new project"}', cands, root, none), {
    cwd: '/home/p/Source/tax-report-2026',
    reason: 'new project',
    create: true,
  });
  const taken = new Set(['/home/p/Source/tax-report-2026']);
  assert.equal(readChoice('{"new": "tax-report-2026"}', cands, root, (p) => taken.has(p))?.cwd, '/home/p/Source/tax-report-2026-2');
  assert.equal(readChoice('{"new": "../../etc"}', cands, root, none)?.cwd, '/home/p/Source/etc');
  assert.equal(readChoice('{"new": "!!!"}', cands, root, none), null);
});

test('slug and freePath', () => {
  assert.equal(slug('Größe Über Ärger'), 'grosse-uber-arger');
  assert.equal(slug('Kış Bahçesi'), 'kis-bahcesi');
  assert.equal(slug('Smørrebrød Łódź'), 'smorrebrod-lodz');
  assert.equal(slug('a'.repeat(60)).length, 40);
  assert.equal(freePath('/r', ''), '/r/new-project');
});

test('projects root: ~/Source when it exists, else home', () => {
  assert.equal(projectsRoot('/home/p', (p) => p === '/home/p/Source'), '/home/p/Source');
  assert.equal(projectsRoot('/home/p', none), '/home/p');
});

test('facts list each folder with what it is about, never titles of earlier tasks', () => {
  const f = facts(cands, root);
  assert.match(f, /Root folder: \/home\/p\/Source/);
  assert.match(f, /- \/home\/p\/Source\/app-private \(about: AI front desk\)$/m);
  assert.match(f, /- \/home\/p\/Source\/taskdesk$/m);
  assert.doesNotMatch(f, /recent tasks|Default folder/);
  assert.match(facts(cands, root, '/home/p/Source/taskdesk'), /Default folder: \/home\/p\/Source\/taskdesk/);
});

test('rules: a folder only when the prompt names its project; no name goes to the default folder, else the root', () => {
  const plain = rules('Alex', root);
  assert.match(plain, /names its project/);
  assert.match(plain, /names no project, pick the root folder \/home\/p\/Source/);
  assert.doesNotMatch(plain, /recent tasks/);
  assert.match(rules('Alex', root, '/home/p/Source/taskdesk'), /names no project, pick Alex's default folder \/home\/p\/Source\/taskdesk/);
});

test('the default folder is a valid answer even when it is not in the list', () => {
  const fb = '/home/p/Source/notes';
  assert.equal(readChoice('{"folder": "/home/p/Source/notes", "reason": "no project named"}', cands, root, none, fb)?.cwd, fb);
  assert.equal(readChoice('{"folder": "/home/p/Source/notes"}', cands, root, none), null);
});

test('defaultFolderOf: ~/ and paths inside home that exist, nothing outside home', () => {
  const home = '/home/p';
  const there = (p: string) => p === '/home/p/Source/taskdesk' || p === '/home/p';
  assert.equal(defaultFolderOf('~/Source/taskdesk', home, there), '/home/p/Source/taskdesk');
  assert.equal(defaultFolderOf('/home/p/Source/taskdesk/', home, there), '/home/p/Source/taskdesk');
  assert.equal(defaultFolderOf('~', home, there), '/home/p');
  assert.equal(defaultFolderOf('~/Source/gone', home, there), null);
  assert.equal(defaultFolderOf('/home/p/../q/Source', home, () => true), null);
  assert.equal(defaultFolderOf('/home/pq/Source', home, () => true), null);
  assert.equal(defaultFolderOf('/etc', home, () => true), null);
  assert.equal(defaultFolderOf(null, home, there), null);
  assert.equal(defaultFolderOf('  ', home, there), null);
});

test('homeRelative keeps a folder in home as ~/…', () => {
  assert.equal(homeRelative('/home/p/Source/taskdesk', '/home/p'), '~/Source/taskdesk');
  assert.equal(homeRelative('/home/p', '/home/p'), '~');
  assert.equal(homeRelative('/srv/x', '/home/p'), '/srv/x');
});

test('aboutFolder reads package.json, else the README', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-about-'));
  fs.writeFileSync(path.join(dir, 'README.md'), '# Title\n\n![badge](x)\nWelcome to your Lovable project\nforeman start -f Procfile.dev\nA tool that does a useful thing for people.\n');
  assert.equal(aboutFolder(dir), 'A tool that does a useful thing for people.');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Cleaner\n\nRemoves **old** `*.tmp` files in my_tool and *.bak too.\n');
  assert.equal(aboutFolder(dir), 'Removes old *.tmp files in my_tool and *.bak too.');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ description: 'From package.json' }));
  assert.equal(aboutFolder(dir), 'From package.json');
  // Cut at 160: a whole emoji, never half of one.
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ description: `${'d'.repeat(159)}📅tail` }));
  assert.equal(aboutFolder(dir), 'd'.repeat(159));
});

test('aboutFolder never follows a README link out of the folder', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-about-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'td-outside-'));
  fs.writeFileSync(path.join(outside, 'secret'), 'A secret line that must never reach a prompt.\n');
  fs.symlinkSync(path.join(outside, 'secret'), path.join(dir, 'README.md'));
  assert.equal(aboutFolder(dir), undefined);
});

test('makeRepo makes a git repository', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'td-new-')), 'proj');
  assert.equal(await makeRepo(dir), true);
  assert.ok(fs.existsSync(path.join(dir, '.git')));
});

test('within: the fallback when the choice hangs, else the choice', async () => {
  assert.equal(await within(new Promise<string>(() => {}), 20, 'fallback'), 'fallback');
  assert.equal(await within(Promise.resolve('picked'), 1000, 'fallback'), 'picked');
});

test('recent folders: newest first, once each, a gone folder of this machine left out, other places kept', () => {
  const here = new Set(['/home/p/Source/a', '/home/p/Source/b']);
  const tasks = [
    { cwd: '/home/p/Source/a', updatedAt: 1 },
    { cwd: '/home/p/Source/gone-worktree', updatedAt: 5 },
    { cwd: '/home/p/Source/b', updatedAt: 3 },
    { cwd: '/Users/p/Source/mac-only', place: 'my-mac', updatedAt: 4 },
    { cwd: '/home/p/Source/a', updatedAt: 2 },
  ];
  assert.deepEqual(recentFolders(tasks, (p) => here.has(p)), ['/Users/p/Source/mac-only', '/home/p/Source/b', '/home/p/Source/a']);
});

test('subfolders: shallow first, relative, no hidden or build folders, capped', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'td-sub-'));
  for (const d of ['web/components', 'web/node_modules/x', 'server/routes', '.git/objects', 'dist/assets', 'docs']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, 'web/file.ts'), '');
  assert.deepEqual(subfolders(root), ['docs', 'server', 'web', 'server/routes', 'web/components']);
  assert.deepEqual(subfolders(root, 1), ['docs', 'server', 'web']);
  assert.deepEqual(subfolders(root, 4, 2), ['docs', 'server']);
  assert.deepEqual(subfolders(path.join(root, 'missing')), []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('promptFolders extracts existing directories inside home, ignores outside/missing/files', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-home-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'td-out-'));
  const unlisted = path.join(home, 'open-source', 'td-test-zeta');
  const absListed = path.join(home, 'work', 'alpha');
  const filePath = path.join(home, 'notes.txt');
  fs.mkdirSync(unlisted, { recursive: true });
  fs.mkdirSync(absListed, { recursive: true });
  fs.writeFileSync(filePath, 'hi');

  const prompt = `Use ~/open-source/td-test-zeta, ${absListed}. Also ignore ~/missing, ${filePath}, ${outside}, and ${home}. Repeat \`~/open-source/td-test-zeta\`.`;
  assert.deepEqual(promptFolders(prompt, home), [unlisted, absListed]);

  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

test('mergeFolderCandidates prioritizes explicit paths, deduplicates, and readChoice accepts them', () => {
  const discovered = [
    { path: '/home/p/Source/a', recent: true },
    { path: '/home/p/Source/b', recent: false },
  ];
  const merged = mergeFolderCandidates(discovered, ['/home/p/open-source/td-test-zeta', '/home/p/Source/a'], 2);
  assert.deepEqual(merged, [
    { path: '/home/p/open-source/td-test-zeta', recent: false },
    { path: '/home/p/Source/a', recent: true },
  ]);
  const choice = readChoice('{"folder":"/home/p/open-source/td-test-zeta","reason":"named in prompt"}', merged, root, none);
  assert.deepEqual(choice, { cwd: '/home/p/open-source/td-test-zeta', reason: 'named in prompt' });
});

test('a brace in prose after the JSON still reads the choice', () => {
  assert.equal(readChoice('{"folder": "/home/p/Source/taskdesk", "reason": "about Taskdesk"} It is not {app-private}.', cands, root, none)?.cwd, '/home/p/Source/taskdesk');
});

test('a reason that is not text falls back to "best fit"', () => {
  assert.equal(readChoice('{"folder": "/home/p/Source/taskdesk", "reason": {"why": "x"}}', cands, root, none)?.reason, 'best fit');
});

test('readChoice keeps a long reason whole at 120 characters', () => {
  const out = readChoice(JSON.stringify({ folder: '/home/p/Source/taskdesk', reason: `${'r'.repeat(119)}\u{1F600}tail` }), cands, root, none);
  assert.equal(out?.reason, 'r'.repeat(119));
});
