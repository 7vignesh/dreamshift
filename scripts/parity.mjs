// One register of approved exceptions. All other differences are bugs. CI compares the actual
// manifests to the base of the change, so shrinking the backlog needs no baseline update.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

const apps = ['web', 'ios', 'android'];
const register = 'design/parity-exceptions.json';
const read = path => readFileSync(path, 'utf8');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const sorted = a => [...a].sort();

export function inventory(file = read) {
  const json = path => JSON.parse(file(path));
  const entries = new Map();
  function add(id, entry, platforms = apps) {
    const { on = platforms, why, approved } = entry;
    if (entries.has(id)) throw Error('Duplicate parity id ' + id);
    if (!Array.isArray(on) || !on.length || new Set(on).size !== on.length || on.some(p => !platforms.includes(p)))
      throw Error('Invalid platforms for ' + id);
    const missing = platforms.filter(p => !on.includes(p));
    if (missing.length && !why?.trim()) throw Error('Missing reason for ' + id);
    entries.set(id, { on: sorted(on), missing, why, approved, what: entry.what, route: entry.route, find: entry.find, unchecked: entry.unchecked });
  }
  for (const name of ['interface', 'settings']) {
    for (const action of json('web/' + name + '.actions.json').actions) add(name + '.' + action.id, action);
  }

  const tree = json('web/settings.cases.json');
  for (const section of [tree.profile, ...tree.sections]) add('section.' + section.id, section);
  for (const [page, blocks] of Object.entries(tree.pages)) {
    for (const block of blocks) {
      const id = 'page.' + page + '/' + block.title;
      // Children inherit their parent's availability. Count only differences declared on the child.
      if (block.on) add(id, block);
      for (const row of block.rows) if (row.on && !isDeepStrictEqual(sorted(row.on), sorted(block.on ?? apps))) add(id + '/' + row.label, { ...row, why: row.why ?? block.why });
    }
  }
  for (const [key, why] of Object.entries(json('web/setupflow.cases.json').why))
    add('setup.' + key, { on: ['invite:scan', 'where:demo'].includes(key) ? ['ios', 'android'] : ['web'], why });

  // Keep the desktop bridge test independent. Fail closed if its declaration changes shape.
  const only = file('electron/preload.cjs').match(/const ONLY_ON = \{([\s\S]*?)\n\};/);
  if (!only) throw Error('Cannot read desktop platform restrictions');
  for (const line of only[1].split('\n')) {
    if (!line.trim() || line.trim().startsWith('//')) continue;
    const match = line.match(/^\s*(\w+):\s*\[([^\]]+)\],?\s*$/);
    if (!match) throw Error('Unknown ONLY_ON entry ' + line);
    const on = match[2].split(',').map(p => p.trim().replace(/['"]/g, ''));
    add('desktop.' + match[1], { on, why: 'Desktop bridge restriction in electron/preload.cjs' }, ['darwin', 'linux', 'win32']);
  }
  return entries;
}

// A settings label is part of its id. Renaming the label of a gap (same page and block, same
// apps, same reason) keeps the gap it had: one new id paired with exactly one vanished id.
export function renames(entries, base) {
  const parent = id => id.slice(0, id.lastIndexOf('/'));
  const same = (a, b) => isDeepStrictEqual(a.on, b.on) && a.why === b.why && !!a.unchecked === !!b.unchecked && a.find === b.find;
  const gone = [...base.keys()].filter(id => id.includes('/') && !entries.has(id));
  const map = new Map();
  for (const [id, e] of entries) {
    if (!id.includes('/') || base.has(id)) continue;
    const match = gone.filter(old => parent(old) === parent(id) && same(base.get(old), e));
    const rivals = [...entries].filter(([other, o]) => other !== id && !base.has(other) && other.includes('/') && parent(other) === parent(id) && same(o, e));
    if (match.length === 1 && !rivals.length) map.set(id, match[0]);
  }
  return map;
}

export function check(entries, exceptions, base = new Map(), previous = {}) {
  const errors = [], open = [];
  const renamed = renames(entries, base);
  for (const [id, e] of entries) {
    const approval = exceptions[id];
    const before = base.get(id) ?? base.get(renamed.get(id));
    if (base.size && e.unchecked && (!before?.unchecked || before.find && !e.find))
      errors.push(id + ' needs a code check for each client.');
    if (!e.missing.length) {
      if (approval || e.approved) errors.push(id + ' has parity. Retire its exception.');
      continue;
    }
    if (approval) {
      if (e.approved === false || e.why === 'later' || (e.approved !== true && /^(interface|settings)\./.test(id)))
        errors.push(id + ' is not approved in the manifest');
      if (!isDeepStrictEqual(e.on, sorted(approval.on)) || e.why !== approval.why)
        errors.push(id + ' changed scope or reason. Get a fresh decision.');
      if (!approval.reviewWhen?.trim() || !Array.isArray(approval.watch) || !approval.watch.length ||
          approval.watch.some(word => typeof word !== 'string' || !word.trim()))
        errors.push(id + ' needs a review condition and mechanism names');
      continue;
    }
    if (e.approved) errors.push(id + ' has no matching approval in ' + register);
    open.push(id + ' (' + e.missing.join(', ') + ')');
    if (base.size && (previous[id] || (renamed.has(id) && previous[renamed.get(id)]) || e.missing.some(p => !before?.missing.includes(p))))
      errors.push(id + ' introduces or widens a gap. Ship the missing clients together or obtain individual approval.');
  }
  for (const id of Object.keys(exceptions)) if (!entries.has(id)) errors.push('Retire obsolete exception ' + id);
  return { errors, open };
}

// Consider additions and deletions. A disappearing mechanism is a particularly good time to review.
export function reviews(exceptions, diff) {
  const lines = diff.split('\n').filter(l => /^[+-]/.test(l) && !/^(\+\+\+|---) /.test(l)).join('\n').toLowerCase();
  return Object.entries(exceptions).filter(([, e]) => e.watch?.some(word => lines.includes(word.toLowerCase()))).map(([id]) => id);
}

// A review holds the latest finding only (replaced, never appended to): the earlier ones are in git log.
export const REVIEW_MAX = 400;

// Look at the previous watch list too. A PR cannot silence its own review by deleting a keyword.
// A change of approval scope needs a new, item-specific decision. Technical rechecks keep the
// existing decision and explain why it still applies. Removing an obsolete exception needs neither.
export function reviewChanges(previous, exceptions, diff, entries, base, trusted = true) {
  const due = new Set(reviews(previous, diff));
  const errors = [];
  for (const [id, e] of Object.entries(exceptions)) {
    const old = previous[id];
    if ((e.review?.length ?? 0) > REVIEW_MAX)
      errors.push(id + ' review is longer than ' + REVIEW_MAX + ' characters. Replace it with the latest finding; git log keeps the earlier ones.');
    if (!e.decision?.trim() || !e.why?.trim()) errors.push(id + ' lacks an individual decision reference');
    if (!old || old.decision !== e.decision || old.why !== e.why || !isDeepStrictEqual(sorted(old.on), sorted(e.on))) {
      if (!trusted) errors.push(id + ' needs the maintainer to record this decision');
      if (old && old.decision === e.decision) errors.push(id + ' changed scope without a fresh decision');
      continue;
    }
    if (!isDeepStrictEqual(old.watch, e.watch) || old.reviewWhen !== e.reviewWhen ||
        !isDeepStrictEqual(entries.get(id), base.get(id))) due.add(id);
    if (due.has(id) && (!e.review?.trim() || e.review.trim() === old.review?.trim()))
      errors.push(id + ' needs review. Remove the exception if obsolete, otherwise replace its review with the new finding.');
  }
  return { errors, due: [...due].filter(id => exceptions[id]) };
}

// Changing a control without declaring an action warrants a check even if every existing
// manifest entry still matches. Layout-only changes and repairs can explain the existing action.
export function controlChanges(diff) {
  const files = new Set();
  let path;
  for (const line of diff.split('\n')) {
    if (line.startsWith('--- a/') || line.startsWith('+++ b/')) path = line.slice(6);
    if (!path || !/^[+-]/.test(line) || /^(\+\+\+|---) /.test(line) || /^[+-]\s*(\/\/|\*)/.test(line)) continue;
    if (/^(web\/.*\.tsx|ios\/Dreamshift\/.*\.swift|android\/app\/src\/main\/.*\.kt|electron\/.*\.(html|cjs))$/.test(path) &&
        /<(?:button|Button|MenuItem|DropdownMenuItem|IconButton)\b|\b(?:Button|Menu|Toggle|IconButton|DropdownMenuItem|TextButton|FilledTonalButton)\s*[(\{]|\b(?:onClick|onSubmit|onPress)\s*[:=]|\.onTapGesture\b|\.clickable\b/.test(line)) files.add(path);
  }
  return [...files];
}

function main() {
  const base = process.argv[2];
  const exceptions = JSON.parse(read(register));
  const entries = inventory();
  let old, previous = {}, diff = '';
  if (base) {
    if (!/^[\da-f]{40}$/.test(base)) throw Error('Expected the full base commit id');
    const before = file => git('show', base + ':' + file);
    old = inventory(before);
    if (git('ls-tree', '--name-only', base, register).trim()) previous = JSON.parse(before(register));
    diff = git('diff', '--no-ext-diff', '--unified=0', base, '--', 'web', 'ios', 'android/app/src/main',
      'electron', 'native', 'server', 'kit/lib', ':(exclude)**/*.test.*', ':(exclude)**/i18n/**',
      ':(exclude)ios/DreamshiftTests/**', ':(exclude)**/*.json');
  }
  const { errors, open } = check(entries, exceptions, old, previous);
  const review = reviewChanges(previous, exceptions, diff, entries, old, process.env.PARITY_MAINTAINER !== 'false');
  errors.push(...review.errors);
  const controls = controlChanges(diff);
  if (controls.length && process.env.GITHUB_EVENT_NAME === 'pull_request' && isDeepStrictEqual(old, entries)) {
    const messages = git('log', '--no-merges', '--format=%B', base + '..HEAD');
    if (!/^Parity-check: \S.{15,}$/im.test(messages))
      errors.push('Changed controls in ' + controls.join(', ') +
        '. Register new actions on all clients. For existing actions give the id or screen and reason in a Parity-check: commit trailer.');
  }
  const report = ['## Platform parity', '', Object.keys(exceptions).length + ' approved exceptions, ' + open.length + ' unresolved differences.', ''];
  for (const [id, e] of Object.entries(exceptions)) {
    const label = review.due.includes(id) ? '**Review**' : old && !previous[id] ? '**Check approval**' : 'Approved';
    report.push('- ' + label + ' `' + id + '` — ' + e.why + ' Revisit when ' + e.reviewWhen + (e.review ? ' Last review: ' + e.review : ''));
  }
  report.push('', '<details><summary>Open problems and missing platforms</summary>', '', ...open.map(s => '- ' + s), '', '</details>');
  console.log(report.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report.join('\n') + '\n');
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
