// Dreamshift memory (lib/memstore.mjs): the store every engine shares, its save rules, forget/restore, the import of
// Claude Code's own memory and pointing Claude Code at the store; and the sync passing a forget to the other side.
// Run: node --test test/*.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tdmem-')))
process.env.HOME = root
process.env.TASKDESK_KIT_HOME = path.join(root, '.config', 'taskdesk')
delete process.env.TASKDESK_MEMORY_DIR
const { Store, parseNote, renderNote, secretIn, similarity, slugOf, importClaude, importOthers, importAll, codexItems, antigravityItems, adoptClaude, unadoptClaude, projectPath, claudeFolders, storeDir, runOp, LIMITS, pathGone, indexLine, RESTORE_MARGIN_MS } = await import('../lib/memstore.mjs')
const { syncSides, localSide } = await import('../lib/memsync.mjs')

let n = 0
const fresh = () => {
  const home = path.join(root, `h${++n}`)
  fs.mkdirSync(home, { recursive: true })
  return { home, store: new Store(path.join(home, '.taskdesk', 'memory'), home) }
}
const fb = { type: 'feedback', description: 'Merge Taskdesk PRs without asking after green CI', body: 'Merge and deploy after CI is green.', why: 'Tim said so on 2026-12-01.' }

test('indexEdit: a note\'s line is replaced where it stands or added at the end, and MEMORY.md is written once, only when changed', () => {
  const { store } = fresh()
  fs.mkdirSync(store.dir, { recursive: true })
  const file = path.join(store.dir, 'MEMORY.md')
  fs.writeFileSync(file, '# Notes\n- [A](a.md) — old\n- [B](b.md) — b\n')
  const ix = store.indexEdit()
  assert.equal(ix.line('b.md'), '- [B](b.md) — b')
  ix.put('a.md', '- [A](a.md) — new $& stays')
  ix.put('c.md', '- [C](c.md) — c')
  assert.equal(fs.readFileSync(file, 'utf8'), '# Notes\n- [A](a.md) — old\n- [B](b.md) — b\n', 'nothing written before write()')
  ix.write()
  assert.equal(fs.readFileSync(file, 'utf8'), '# Notes\n- [A](a.md) — new $& stays\n- [B](b.md) — b\n- [C](c.md) — c\n')
  fs.utimesSync(file, new Date(1e12), new Date(1e12))
  const same = store.indexEdit()
  same.put('b.md', '- [B](b.md) — b')
  same.write()
  assert.equal(fs.statSync(file).mtimeMs, 1e12, 'an unchanged index is not rewritten')
})

test('the store is ~/.taskdesk/memory unless TASKDESK_MEMORY_DIR names another', () => {
  assert.equal(storeDir('/home/alice', {}), '/home/alice/.taskdesk/memory')
  assert.equal(storeDir('/home/alice', { TASKDESK_MEMORY_DIR: '~/notes' }), '/home/alice/notes')
})

test('a note round-trips, and Claude Code notes (type at the top or under metadata) read the same', () => {
  const text = renderNote({ name: 'a-b', description: 'Say: "hi"', type: 'user', updated: '2026-12-07', source: 'task:x' }, 'Body')
  const { meta, body } = parseNote(text)
  assert.deepEqual([meta.name, meta.description, meta.type, meta.updated, meta.source, body], ['a-b', 'Say: "hi"', 'user', '2026-12-07', 'task:x', 'Body'])
  assert.equal(parseNote('---\nname: x\ndescription: d\ntype: reference\n---\nB').meta.type, 'reference')
  assert.equal(parseNote('no frontmatter').body, 'no frontmatter')
  // a note saved by an editor that puts a byte order mark first still has its frontmatter
  const bom = parseNote('\uFEFF---\nname: b\ndescription: coffee fan\nmetadata:\n  type: user\n---\nlikes coffee')
  assert.deepEqual([bom.meta.name, bom.meta.description, bom.meta.type, bom.body], ['b', 'coffee fan', 'user', 'likes coffee'])
  assert.equal(parseNote('\uFEFFno frontmatter').body, 'no frontmatter')
  assert.equal(slugOf('Größe & Über: Test!'), 'grosse-uber-test')
  assert.equal(slugOf('Æsop Søren Akıncı Łukasz Þór Đakovo Œuvre'), 'aesop-soren-akinci-lukasz-thor-dakovo-oeuvre')
  assert.equal(slugOf('STRAẞE'), 'strasse')
})

test('slugOf: the kit slug cut to 60 characters, never ending on a dash', () => {
  assert.equal(slugOf(`${'a'.repeat(59)} b`), 'a'.repeat(59))
  assert.equal(slugOf('Ünïcödé Ⅻ ﬁle'), 'unicode-xii-file')
  assert.equal(slugOf(null), '')
  assert.equal(slugOf(42), '42')
})

test('a backslash reads back as it was saved, so saving a note as read never doubles it', () => {
  const description = String.raw`Commit subjects never end with \n or a period`
  const project = String.raw`/srv/a\b`
  const { meta } = parseNote(renderNote({ name: 'a', description, type: 'user', project }, 'B'))
  assert.deepEqual([meta.description, meta.project], [description, project])
  // The Memory page opens the note as read and saves it with a new text; the project stays from the file.
  const { store } = fresh()
  store.save({ type: 'user', name: 'commit-style', description, body: 'One line.', project })
  for (const i of [1, 2]) {
    const n = store.get('commit-style')
    assert.deepEqual([n.description, n.project], [description, project])
    store.save({ name: n.name, type: n.type, description: n.description, body: `${n.body} ${i}` })
  }
  assert.deepEqual([store.get('commit-style').description, store.get('commit-style').project], [description, project])
  // Hand-written YAML that is not JSON reads as before.
  assert.equal(parseNote('---\nname: x\ndescription: "C:\\Users\\x"\n---\nB').meta.description, 'C:\\Users\\x')
})

test('a value with a line separator (U+2028, U+2029) reads back whole', () => {
  // JSON.stringify keeps them as they are, and `.` in a regex stops at them: the whole line was lost, so the note
  // came back without its source and project.
  const { meta } = parseNote(renderNote({ name: 'a', description: 'd', type: 'user', source: 'mail:\u2028one', project: 'p\u2029q' }, 'B'))
  assert.deepEqual([meta.source, meta.project], ['mail:\u2028one', 'p\u2029q'])
})

test('save: creates a note and its index line; the same name updates; the Why goes in', () => {
  const { store } = fresh()
  const r = store.save(fb, { now: Date.parse('2026-12-07T10:00:00Z') })
  assert.deepEqual(r, { name: 'merge-taskdesk-prs-without-asking-after-green-ci', created: true, updated: false })
  const note = store.get(r.name)
  assert.match(note.body, /\*\*Why:\*\* Tim said so/)
  assert.equal(note.updated, '2026-12-07')
  assert.match(store.indexText(), /^- \[Merge taskdesk prs without asking after green ci\]\(merge-taskdesk-prs-without-asking-after-green-ci\.md\) — Merge Taskdesk PRs/)
  const u = store.save({ ...fb, name: r.name, body: 'Merge after green CI, also deploy to the Mac.' })
  assert.equal(u.updated, true)
  assert.equal(store.notes().length, 1)
  assert.equal(store.indexText().split('\n').filter(Boolean).length, 1)
  store.save({ ...fb, name: r.name, title: 'Merge without asking' })
  assert.match(store.indexText(), /^- \[Merge without asking\]/)
})

test('save: a note whose name is not a slug (Claude Code\'s feedback_testing) is updated in place', () => {
  const { store } = fresh()
  fs.mkdirSync(store.dir, { recursive: true })
  const native = { name: 'feedback_testing', type: 'feedback', description: 'Run the integration tests against a real database, never mocks', body: 'Use the real database.\n\n**Why:** a mock hid a broken migration.' }
  fs.writeFileSync(path.join(store.dir, 'feedback_testing.md'), renderNote({ name: native.name, description: native.description, type: 'feedback' }, native.body))
  fs.writeFileSync(path.join(store.dir, 'MEMORY.md'), `- [Testing](feedback_testing.md) — ${native.description}\n`)
  const r = store.save({ ...native, body: 'Use the real database, also for the payment tests.\n\n**Why:** a mock hid a broken migration.' })
  assert.deepEqual(r, { name: 'feedback_testing', created: false, updated: true })
  assert.deepEqual(fs.readdirSync(store.dir).filter((f) => f.endsWith('.md')).sort(), ['MEMORY.md', 'feedback_testing.md'], 'no copy next to it')
  assert.equal(store.indexText(), `- [Testing](feedback_testing.md) — ${native.description}\n`, 'its index line stays')
})

test('the name memory is refused: on a case-insensitive disk (a Mac) memory.md is the index', () => {
  const { store } = fresh()
  assert.throws(() => store.get('Memory'), /Not a note name/)
  assert.throws(() => store.save({ ...fb, name: 'memory' }), /Not a note name/)
  assert.throws(() => store.forget('memory'), /Not a note name/)
})

test('save: a new description of a note reaches its index line, so agents do not get the old one; its title stays', () => {
  const { store } = fresh()
  store.save({ name: 'staging-db', title: 'Staging database', type: 'reference', description: 'Staging database runs on port 5432 of db1', body: 'db1:5432' })
  store.save({ name: 'staging-db', type: 'reference', description: 'Staging database moved to port 6543 of db2', body: 'db2:6543' })
  assert.equal(store.indexText(), '- [Staging database](staging-db.md) — Staging database moved to port 6543 of db2\n')
  assert.match(store.brief().text, /port 6543 of db2/)
})

test('save: a description or name with no Latin letters (Bengali, Japanese) gets a stable note- name', () => {
  const { store } = fresh()
  const bn = { type: 'user', description: 'ছোট উত্তর পছন্দ করে', body: 'Short replies.' }
  const r = store.save(bn)
  assert.match(r.name, /^note-[0-9a-f]{8}$/)
  assert.equal(store.get(r.name).description, bn.description)
  assert.match(store.indexText(), new RegExp(`^- \\[ছোট উত্তর পছন্দ করে\\]\\(${r.name}\\.md\\)`, 'm'))
  assert.equal(store.save({ ...bn, body: 'Very short replies.' }).updated, true, 'the same text updates the same note')
  const ja = store.save({ type: 'user', description: '日本語のメモ', body: 'Japanese.' })
  assert.match(ja.name, /^note-[0-9a-f]{8}$/)
  assert.notEqual(ja.name, r.name)
  const named = store.save({ type: 'user', name: 'বাংলা-নোট', description: 'A Bengali name', body: 'Named.' })
  assert.match(named.name, /^note-[0-9a-f]{8}$/)
  assert.equal(store.save({ type: 'user', name: 'বাংলা-নোট', description: 'A Bengali name', body: 'Renamed.' }).updated, true)
  assert.equal(store.notes().length, 3)
  assert.equal(store.save({ type: 'user', description: 'Déjà vu', body: 'Latin.' }).name, 'deja-vu', 'Latin names stay as they were')
})

test('save: text in another script with Latin words or digits never replaces a different note', () => {
  const { store } = fresh()
  // Before, both became `10`, `github-pr` or `office`, and the second save replaced the first note.
  const pairs = [
    [{ description: '会議は毎週10時から' }, { description: '締め切りは毎月10日' }],
    [{ description: 'GitHub-এ PR খোলার আগে টেস্ট চালাও' }, { description: 'GitHub-এ PR রিভিউতে ছোট মন্তব্য দাও' }],
    [{ name: '東京 office', description: 'Tokyo office door code is at the front desk' }, { name: '大阪 office', description: 'Osaka office opens at 10' }],
  ]
  for (const [a, b] of pairs) {
    const ra = store.save({ type: 'user', body: 'A.', ...a })
    const rb = store.save({ type: 'user', body: 'B.', ...b })
    assert.equal(rb.created, true, `${b.description} is a note of its own`)
    assert.notEqual(ra.name, rb.name)
    assert.equal(store.get(ra.name).description, a.description, 'the first note is still there')
  }
  assert.equal(store.notes().length, 6)
  assert.match(store.get(store.save({ type: 'user', description: '会議は毎週10時から', body: 'A2.' }).name).body, /A2/)
  assert.equal(store.notes().length, 6, 'the same text updates its note')
  // The same name in another case, Unicode form or spacing is the same note, as it is for Latin names.
  const k = store.save({ type: 'user', name: 'Заметка 2', description: 'Cyrillic', body: 'C.' }).name
  for (const name of ['заметка 2', 'ЗАМЕТКА  2', 'Заметка 2'.normalize('NFD')]) assert.equal(store.save({ type: 'user', name, description: 'Cyrillic', body: 'C.' }).name, k)
  assert.match(k, /^2-[0-9a-f]{8}$/)
  assert.ok(store.notes().every((n) => n.name.length <= 60))
  assert.match(store.indexText(), /^- \[東京 office\]\(office-[0-9a-f]{8}\.md\)/m, 'the index keeps the words')
})

test('save: a description that starts like another note\'s (the same first 60 characters) never replaces that note', () => {
  const { store } = fresh()
  const ctx = 'When working in the taskdesk repository on anything under server/routes, '
  const a = { type: 'user', description: `${ctx}run pnpm typecheck before every commit`, body: 'Run pnpm typecheck.' }
  const b = { type: 'user', description: `${ctx}add a test for every new endpoint`, body: 'Every endpoint gets a test.' }
  const ra = store.save(a)
  const rb = store.save(b)
  assert.equal(ra.name, slugOf(a.description), 'the first note keeps the plain name')
  assert.equal(rb.created, true)
  assert.match(rb.name, /^when-working-.*-[0-9a-f]{8}$/)
  assert.ok(rb.name.length <= 60)
  assert.equal(store.get(ra.name).body, a.body, 'the first note is still there')
  assert.ok(store.indexText().includes(`[${[...b.description].slice(0, 80).join('')}](${rb.name}.md)`), 'the index shows the words, not the hash')
  for (const [note, name] of [[a, ra.name], [b, rb.name]]) assert.deepEqual(store.save({ ...note, body: 'New text.' }), { name, created: false, updated: true }, 'the same description updates its own note')
  store.forget(ra.name)
  assert.equal(store.save(b).name, rb.name, 'also when the plain name is free again')
})

test('similarity reads words of every script, so near duplicates in Bengali or Japanese are found', () => {
  assert.ok(similarity('ছোট উত্তর পছন্দ করে', 'ছোট উত্তর পছন্দ করে!') > 0.9)
  assert.ok(similarity('GitHub-এ PR খোলার আগে টেস্ট চালাও', 'GitHub-এ PR রিভিউতে ছোট মন্তব্য দাও') < 0.5, 'shared Latin words alone are not the same fact')
  const { store } = fresh()
  store.save({ type: 'user', description: 'ছোট উত্তর পছন্দ করে সবসময়', body: 'Short replies.' })
  assert.throws(() => store.save({ type: 'user', description: 'ছোট উত্তর পছন্দ করে সবসময়!', body: 'Short replies always.' }), /nearly the same/)
})

test('save refuses: wrong type, no why for feedback, secrets, near duplicates (unless new), too long, too many', () => {
  const { store } = fresh()
  assert.throws(() => store.save({ ...fb, type: 'misc' }), /type must be/)
  assert.throws(() => store.save({ ...fb, why: undefined }), /needs a why/)
  assert.throws(() => store.save({ type: 'reference', description: 'Stripe key', body: 'The key is sk-live-abcdefghijklmnopqrstuvwxyz123' }), /secret|API key/i)
  assert.throws(() => store.save({ type: 'reference', description: 'x', body: 'x'.repeat(LIMITS.body + 1) }), /longer than/)
  store.save(fb)
  assert.throws(() => store.save({ ...fb, name: 'other-name', description: 'Merge Taskdesk PRs without asking once CI is green' }), /nearly the same: "merge-taskdesk-prs/)
  assert.equal(store.save({ ...fb, name: 'other-name', description: 'Merge Taskdesk PRs without asking once CI is green', new: true }).created, true)
  assert.throws(() => store.save({ type: 'reference', description: 'Stripe key', body: 'Billing uses sk_live_' + 'a1B2c3D4'.repeat(3) }), /secret|Stripe key/i)
  assert.ok(secretIn('restricted key: rk_test_' + 'a1B2c3D4'.repeat(3)))
  assert.equal(secretIn('the column pk_user_account_relationship is the primary key'), null)
  assert.equal(secretIn('push with github_pat_' + 'a1B2c3D4'.repeat(4) + '_' + 'e5F6g7H8'.repeat(4)), 'a GitHub token')
  assert.equal(secretIn('Tokens live in 1Password, item "Sentry"'), null)
  assert.ok(secretIn('password: hunter2hunter2'))
  assert.equal(secretIn('prod db: postgres://app:S3cr3tPass99@db.example.com:5432/app'), 'a password in a connection string')
  assert.equal(secretIn('cache is redis://:p4ssw0rdX@cache.example.com:6379/0'), 'a password in a connection string')
  assert.equal(secretIn('DATABASE_URL=postgres://app:${DB_PASSWORD}@db/app'), null)
  assert.equal(secretIn('local default is postgres://postgres:postgres@localhost:5432'), null)
  assert.equal(secretIn('see https://example.com/a:b@c and mailto:team@example.com'), null)
})

test('forget moves to the trash with a tombstone; restore brings it back', () => {
  const { store } = fresh()
  const { name } = store.save(fb)
  store.forget(name, { now: 1000 })
  assert.equal(store.get(name), null)
  assert.equal(store.indexText(), '')
  assert.deepEqual(store.tombstones(), { [`${name}.md`]: 1000 })
  assert.deepEqual(store.trash().map((t) => t.name), [name])
  store.restore(name)
  assert.ok(store.get(name))
  assert.deepEqual(store.tombstones(), {})
  assert.match(store.indexText(), new RegExp(`${name}\\.md`))
})

test('save: a note saved again after a forget is dated past the tombstone, so the next sync keeps it (#6154)', () => {
  const { store } = fresh()
  const { name } = store.save(fb)
  const t0 = Date.now()
  store.forget(name, { now: t0 + 3000 })
  store.save({ ...fb, body: 'Merge and deploy after CI is green (again).' }, { now: t0 + 4000 })
  const mtime = fs.statSync(store.file(`${name}.md`)).mtimeMs
  // The file system keeps the time with sub-millisecond rounding: compare it to the nearest millisecond.
  assert.ok(mtime >= t0 + 3000 + RESTORE_MARGIN_MS - 1, `mtime is ${Math.round(mtime - t0)} ms after t0`)
  assert.deepEqual(store.tombstones(), {})
})

test('search ranks title words over body words; brief puts this folder first and cuts at the budget', () => {
  const { store } = fresh()
  store.save({ type: 'reference', description: 'Cloudflare zone ids of linedesk', body: 'Zones are in the dash.' })
  store.save({ type: 'user', description: 'Tim likes short answers', body: 'Mentions cloudflare once.' })
  store.save({ type: 'reference', description: 'Repo build steps', body: 'pnpm build', project: '/home/a/Source/app' })
  const hits = store.search('cloudflare zone')
  assert.equal(hits[0].name, 'cloudflare-zone-ids-of-linedesk')
  assert.equal(store.search('pnpm').length, 0, 'a note of another folder stays out')
  assert.equal(store.search('pnpm', { project: '/home/a/Source/app/web' }).length, 1)
  const b = store.brief({ project: '/home/a/Source/app' })
  assert.match(b.text.split('\n')[0], /repo-build-steps/)
  assert.equal(b.total, 3)
  const small = store.brief({ project: null, budget: 80 })
  assert.equal(small.total, 2)
  assert.equal(small.shown + small.more, 2)
  assert.ok(small.more >= 1)
  // Two-letter words count in search too ("AI", "Go", "db").
  store.save({ type: 'reference', description: 'AI model routing', body: 'Use the cheap AI model.', new: true })
  assert.equal(store.search('AI')[0]?.name, 'ai-model-routing')
  assert.equal(store.search('db').length, 0)
  // ... only as the exact word: "go" hits no "google" or "good", and "google" no "go".
  store.save({ type: 'reference', description: 'Google sign-in is good', body: 'Works well.', new: true })
  assert.ok(!store.search('go').some((h) => h.name === 'google-sign-in-is-good'))
  store.save({ type: 'reference', description: 'Go toolchain', body: 'Pinned go version.', new: true })
  assert.deepEqual(store.search('go').map((h) => h.name), ['go-toolchain'])
  assert.ok(!store.search('googl').some((h) => h.name === 'go-toolchain'))
})

test('search excerpts find accent-folded matches without losing the original text', () => {
  const { store } = fresh()
  const prefix = 'Unrelated context. 🧭 '.repeat(25)
  store.save({ type: 'reference', description: 'Travel notes', body: `${prefix}Café in İstanbul serves coffee.`, new: true })
  const [hit] = store.search('cafe')
  assert.ok(hit, 'search finds the accented match')
  assert.match(hit.excerpt, /^….*Café in İstanbul serves coffee/)
  assert.ok(hit.excerpt.isWellFormed(), 'never cut through an emoji')
  // The same fold as every search: ß as ss.
  store.save({ type: 'reference', description: 'Office address', body: 'Hauptstraße 5', new: true })
  assert.deepEqual(store.search('hauptstrasse').map((h) => h.excerpt), ['Hauptstraße 5'])
})

test('lint finds duplicates, missing types, index drift and paths that are gone', () => {
  const { store, home } = fresh()
  fs.mkdirSync(store.dir, { recursive: true })
  fs.writeFileSync(path.join(store.dir, 'a.md'), '---\nname: a\ndescription: Deploy the server with update-server.sh\n---\nSee `~/.config/gone.sh`.\n')
  fs.writeFileSync(path.join(store.dir, 'b.md'), '---\nname: b\ndescription: Deploy the server with update-server.sh script\nmetadata:\n  type: reference\n---\nx\n')
  fs.writeFileSync(path.join(store.dir, 'MEMORY.md'), '- [A](a.md) — a\n- [Z](z.md) — z\n')
  fs.mkdirSync(path.join(home, '.config'), { recursive: true })
  const l = store.lint({ home })
  assert.deepEqual(l.duplicates.map((d) => [d.a, d.b]), [['a', 'b']])
  assert.deepEqual(l.noType, ['a'])
  assert.deepEqual(l.notInIndex, ['b'])
  assert.deepEqual(l.indexWithoutNote, ['z.md'])
  assert.deepEqual(l.gonePaths, [{ name: 'a', path: '~/.config/gone.sh' }])
  store.reindex()
  assert.equal(store.indexText(), '- [A](a.md) — a\n- [B](b.md) — Deploy the server with update-server.sh script\n')
})

test('import: Claude Code memory folders come in once, changes again, forgotten ones stay forgotten, newer store wins', () => {
  const { home, store } = fresh()
  const legacy = path.join(home, '.claude', 'memory')
  const proj = path.join(home, '.claude', 'projects', '-home-a-Source', 'memory')
  fs.mkdirSync(legacy, { recursive: true })
  fs.mkdirSync(proj, { recursive: true })
  const t0 = Date.parse('2026-12-01T00:00:00Z')
  const put = (dir, f, text, t) => {
    fs.writeFileSync(path.join(dir, f), text)
    fs.utimesSync(path.join(dir, f), new Date(t), new Date(t))
  }
  put(legacy, 'tado.md', '---\nname: tado\ndescription: tado CLI controls the heating\nmetadata:\n  type: reference\n---\n`tado status`\n', t0)
  fs.writeFileSync(path.join(legacy, 'MEMORY.md'), '- [tado heating](tado.md) — heating CLI\n')
  put(proj, 'build.md', '# Build\npnpm build\n', t0)
  assert.deepEqual(claudeFolders(home, store.dir), [legacy, proj])
  const r1 = importClaude({ home, store, now: t0 + 1 })
  assert.deepEqual([r1.imported.sort(), r1.updated], [['build', 'tado'], []])
  assert.equal(store.get('tado').type, 'reference')
  assert.equal(store.get('build').source, 'claude-code:-home-a-Source')
  assert.equal(store.get('build').description, 'Build')
  assert.match(store.indexText(), /- \[tado heating\]\(tado\.md\) — heating CLI/)
  assert.deepEqual(importClaude({ home, store }).imported, [], 'nothing new: nothing again')
  // Changed in Claude Code after the import: comes in again (the old copy to the trash).
  put(legacy, 'tado.md', '---\nname: tado\ndescription: tado CLI\nmetadata:\n  type: reference\n---\n`tado set 21`\n', t0 + 10_000)
  assert.deepEqual(importClaude({ home, store, now: t0 + 20_000 }).updated, ['tado'])
  assert.match(store.get('tado').body, /tado set 21/)
  // Forgotten in the store: an unchanged source does not bring it back.
  store.forget('build', { now: t0 + 30_000 })
  put(proj, 'build.md', '# Build\npnpm build\n', t0)
  fs.writeFileSync(path.join(store.dir, '.imported.json'), '{}')
  assert.deepEqual(importClaude({ home, store }).imported, [])
  assert.equal(store.get('build'), null)
  // The store's own newer edit is kept.
  store.save({ name: 'tado', type: 'reference', description: 'tado CLI', body: 'edited in Taskdesk' })
  put(legacy, 'tado.md', '---\nname: tado\ndescription: tado CLI\n---\nold\n', t0 + 40_000)
  importClaude({ home, store })
  assert.match(store.get('tado').body, /edited in Taskdesk/)
  // A note without a description takes its first line, cut at 150 characters: never half an emoji.
  put(proj, 'long.md', `${'x'.repeat(149)}📅tail\n`, t0 + 50_000)
  importClaude({ home, store })
  assert.equal(store.get('long').description, `${'x'.repeat(149)}📅`)
})

test('adopt: Claude Code points at the store, but never away from a folder the person chose', () => {
  const { home } = fresh()
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
  const file = path.join(home, '.claude', 'settings.json')
  fs.writeFileSync(file, JSON.stringify({ model: 'opus', autoMemoryDirectory: '~/.claude/memory' }))
  assert.deepEqual(adoptClaude({ home }), { changed: true, from: '~/.claude/memory' })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { model: 'opus', autoMemoryDirectory: '~/.taskdesk/memory' })
  assert.ok(fs.existsSync(`${file}.before-taskdesk-memory`))
  assert.equal(adoptClaude({ home }).changed, false)
  fs.writeFileSync(file, JSON.stringify({ autoMemoryDirectory: '~/my-notes' }))
  assert.equal(adoptClaude({ home }).changed, false)
  fs.writeFileSync(file, '{}')
  assert.equal(adoptClaude({ home }).changed, true)
})

test('runOp is what `taskdesk memory <op> --json` runs: save, search, list, forget', () => {
  const { home } = fresh()
  runOp('save', fb, { home })
  assert.equal(runOp('search', { query: 'merge' }, { home })[0].type, 'feedback')
  const list = runOp('list', {}, { home })
  assert.equal(list.notes.length, 1)
  assert.equal(list.notes[0].body, undefined, 'the list has no bodies')
  assert.throws(() => runOp('nope', {}, { home }), /unknown memory operation/)
  // No name at all: a line that says how to give one, not a TypeError (#5859).
  assert.throws(() => runOp('get', {}, { home }), /get needs a note name: memory get <name>/)
})

test('the memory command takes the note name as the argument too: memory get <name>', () => {
  const { home, store } = fresh()
  runOp('save', { ...fb, name: 'tado' }, { home })
  const bin = path.join(import.meta.dirname, '..', 'bin', 'dreamshift')
  const env = { ...process.env, HOME: home, USERPROFILE: home, TASKDESK_KIT_HOME: path.join(home, '.config', 'taskdesk'), TASKDESK_KIT_SECRETS: 'file', TASKDESK_KIT_NO_UPDATE: '1' }
  const get = (...args) => spawnSync(process.execPath, [bin, 'memory', ...args, '--dir', store.dir], { encoding: 'utf8', input: '', env })
  const got = get('get', 'tado', '--json')
  assert.equal(got.status, 0, got.stderr)
  assert.equal(JSON.parse(got.stdout).name, 'tado')
  const none = get('get')
  assert.equal(none.status, 1)
  assert.match(none.stderr, /get needs a note name: memory get <name>/)
})

test('sync: a note forgotten on one side goes to the other side\'s trash and out of both indexes', () => {
  const base = path.join(root, 'sync')
  const mac = new Store(path.join(base, 'mac'))
  const server = new Store(path.join(base, 'server'))
  const state = path.join(base, 'state.json')
  mac.save(fb)
  mac.save({ type: 'user', description: 'Prefers English answers', body: 'Answer in English.' })
  const sides = () => [localSide(mac.dir, path.join(base, 'mb')), localSide(server.dir, path.join(base, 'sb'))]
  syncSides(...sides(), { stateFile: state, target: 't' })
  assert.equal(server.notes().length, 2)
  // Forgotten on the server later than the Mac's copy last changed.
  server.forget('prefers-english-answers', { now: Date.now() + 5000 })
  const lines = syncSides(...sides(), { stateFile: state, target: 't' })
  assert.ok(lines.some((l) => /forgotten on the server, now also on the Mac: prefers-english-answers\.md/.test(l)), lines.join('\n'))
  assert.equal(mac.get('prefers-english-answers'), null)
  assert.equal(mac.trash()[0].name, 'prefers-english-answers')
  assert.doesNotMatch(mac.indexText(), /prefers-english/)
  assert.doesNotMatch(server.indexText(), /prefers-english/)
  assert.deepEqual(syncSides(...sides(), { stateFile: state, target: 't' }), [])
})

test('import: the same name from two projects keeps both, a project note is scoped to its folder, secrets stay out', () => {
  const { home, store } = fresh()
  const appA = path.join(home, 'Source', 'app.a')
  const appB = path.join(home, 'Source', 'b-app')
  fs.mkdirSync(appA, { recursive: true })
  fs.mkdirSync(appB, { recursive: true })
  const enc = (p) => p.replace(/[/.]/g, '-')
  assert.equal(projectPath(enc(appA), home), '~/Source/app.a')
  assert.equal(projectPath(enc(appB), home), '~/Source/b-app')
  assert.equal(projectPath('-no-such-place-here', home), null)
  const a = path.join(home, '.claude', 'projects', enc(appA), 'memory')
  const b = path.join(home, '.claude', 'projects', enc(appB), 'memory')
  fs.mkdirSync(a, { recursive: true })
  fs.mkdirSync(b, { recursive: true })
  fs.writeFileSync(path.join(a, 'role.md'), '---\nname: role\ndescription: Role in app A\ntype: project\n---\nA lead\n')
  fs.writeFileSync(path.join(b, 'role.md'), '---\nname: role\ndescription: Role in app B\ntype: project\n---\nB reviewer\n')
  fs.writeFileSync(path.join(b, 'key.md'), '---\nname: key\ndescription: the key\n---\nsk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\n')
  const r = importClaude({ home, store })
  assert.deepEqual(r.imported.sort(), ['role', `role--${slugOf(enc(appB))}`].sort())
  assert.equal(r.secrets.length, 1)
  assert.equal(store.get('key'), null)
  assert.equal(store.get('role').project, '~/Source/app.a')
  assert.deepEqual(store.search('role', { project: appA }).map((h) => h.name), ['role'])
  assert.deepEqual(store.brief({ project: path.join(home, 'Elsewhere') }).total, 0, 'project notes stay out of other folders')
  // B changes later: it updates its own copy, never A's.
  fs.writeFileSync(path.join(b, 'role.md'), '---\nname: role\ndescription: Role in app B\ntype: project\n---\nB lead now\n')
  const t = Date.now() + 60_000
  fs.utimesSync(path.join(b, 'role.md'), new Date(t), new Date(t))
  importClaude({ home, store })
  assert.match(store.get('role').body, /A lead/)
  assert.match(store.get(`role--${slugOf(enc(appB))}`).body, /B lead now/)
})

test('import: a project folder with a space or underscore (Claude Code makes every such character "-") keeps its note scoped', () => {
  const { home, store } = fresh()
  const app = path.join(home, 'Source', 'my_app', 'Client Work')
  fs.mkdirSync(app, { recursive: true })
  const enc = (p) => p.replace(/[^A-Za-z0-9]/g, '-') // Claude Code's folder name in ~/.claude/projects
  assert.equal(projectPath(enc(app), home), '~/Source/my_app/Client Work')
  const mem = path.join(home, '.claude', 'projects', enc(app), 'memory')
  fs.mkdirSync(mem, { recursive: true })
  fs.writeFileSync(path.join(mem, 'tests.md'), '---\nname: tests\ndescription: Run the tests with pytest -x\ntype: project\n---\npytest -x\n')
  importClaude({ home, store })
  assert.equal(store.brief({ project: path.join(home, 'Elsewhere') }).total, 0, 'a note of my_app stays out of other folders')
})

test('lint names notes with a secret (Claude Code can write them natively)', () => {
  const { store } = fresh()
  fs.mkdirSync(store.dir, { recursive: true })
  fs.writeFileSync(path.join(store.dir, 'tok.md'), '---\nname: tok\ndescription: a token\ntype: reference\n---\nghp_abcdefghijklmnopqrstuvwxyz0123456789\n')
  assert.deepEqual(store.lint().secrets, ['tok'])
})

test('a MEMORY.md kept in a dotfiles repo stays a link when a save changes the index', () => {
  const { home, store } = fresh()
  const dot = path.join(home, 'dotfiles')
  fs.mkdirSync(dot, { recursive: true })
  fs.mkdirSync(store.dir, { recursive: true })
  fs.writeFileSync(path.join(dot, 'MEMORY.md'), '# Mine\n')
  fs.symlinkSync(path.join(dot, 'MEMORY.md'), path.join(store.dir, 'MEMORY.md'))
  store.save(fb)
  assert.ok(fs.lstatSync(path.join(store.dir, 'MEMORY.md')).isSymbolicLink())
  assert.match(fs.readFileSync(path.join(dot, 'MEMORY.md'), 'utf8'), /^# Mine\n- \[.*\]\(.*\.md\)/)
})

test('adopt keeps a linked settings.json a link; unadopt gives Claude Code its folder back', () => {
  const { home } = fresh()
  const dot = path.join(home, 'dotfiles')
  fs.mkdirSync(dot, { recursive: true })
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(dot, 'settings.json'), JSON.stringify({ model: 'opus', autoMemoryDirectory: '~/.claude/memory' }))
  const file = path.join(home, '.claude', 'settings.json')
  fs.symlinkSync(path.join(dot, 'settings.json'), file)
  assert.equal(adoptClaude({ home }).changed, true)
  assert.ok(fs.lstatSync(file).isSymbolicLink())
  assert.equal(JSON.parse(fs.readFileSync(path.join(dot, 'settings.json'), 'utf8')).autoMemoryDirectory, '~/.taskdesk/memory')
  assert.deepEqual(unadoptClaude({ home }), { changed: true, to: '~/.claude/memory' })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { model: 'opus', autoMemoryDirectory: '~/.claude/memory' })
  assert.equal(unadoptClaude({ home }).changed, false, 'not ours any more: left alone')
})

test('sync: a note restored after a forget stays, on both sides', () => {
  const base = path.join(root, 'sync2')
  const mac = new Store(path.join(base, 'mac'))
  const server = new Store(path.join(base, 'server'))
  const state = path.join(base, 'state.json')
  mac.save(fb)
  const sides = () => [localSide(mac.dir, path.join(base, 'mb')), localSide(server.dir, path.join(base, 'sb'))]
  syncSides(...sides(), { stateFile: state, target: 't' })
  const name = mac.notes()[0].name
  mac.forget(name)
  syncSides(...sides(), { stateFile: state, target: 't' })
  assert.equal(server.get(name), null)
  server.restore(name)
  syncSides(...sides(), { stateFile: state, target: 't' })
  assert.ok(server.get(name), 'still there after the next sync')
  assert.ok(mac.get(name), 'and back on the other side')
})

test('a path of the other machine or one this user may not read is not gone', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-home-'))
  fs.mkdirSync(path.join(home, '.taskdesk'))
  assert.equal(pathGone('~/.taskdesk/gone', 'a file', home, 'linux'), true)
  assert.equal(pathGone('~/.taskdesk/gone', 'Chrome on the Mac uses it', home, 'linux'), false)
  assert.equal(pathGone('~/.taskdesk/gone', 'Chrome on the Mac uses it', home, 'darwin'), true)
  assert.equal(pathGone('~/agents/notes', 'the agents folder', home, 'linux'), false)
  assert.equal(pathGone('/Users/someone/agents', '', home, 'linux'), false)
  assert.equal(pathGone('~/Library/Messages/chat.db', '', home, 'linux'), false)
  assert.equal(pathGone('/home/td-alice/x', '', home, 'darwin'), false)
  assert.equal(pathGone('~/.taskdesk', '', home, 'linux'), false)
  const locked = path.join(home, 'locked')
  fs.mkdirSync(locked)
  fs.chmodSync(locked, 0)
  if (process.getuid?.() !== 0) assert.equal(pathGone(path.join(locked, 'f'), '', home, 'linux'), false)
  fs.chmodSync(locked, 0o700)
})

test('lint skips the paths of a note whose project folder is on another machine', () => {
  const { store, home } = fresh()
  fs.mkdirSync(store.dir, { recursive: true })
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true })
  fs.writeFileSync(path.join(store.dir, 'p.md'), '---\nname: p\ndescription: d\nmetadata:\n  type: reference\n  project: ~/elsewhere\n---\nKey `~/.ssh/other-key`.\n')
  assert.deepEqual(store.lint({ home }).gonePaths, [])
  fs.mkdirSync(path.join(home, 'elsewhere'))
  assert.deepEqual(store.lint({ home }).gonePaths, [{ name: 'p', path: '~/.ssh/other-key' }])
})

test('save: updating a note with $ replacement patterns in title or description keeps MEMORY.md intact', () => {
  const { store } = fresh()
  store.save({ name: 'shell', title: 'Old', description: 'Old desc', type: 'reference', body: 'Body' })
  store.save({ name: 'other', title: 'Other', description: 'Second note', type: 'reference', body: 'Other body' })
  store.save({ name: 'shell', title: 'Shell $$ PID', description: "Use $& and $' carefully", type: 'reference', body: 'Body' })
  const idx = store.indexText()
  assert.equal(
    idx,
    `- [Shell $$ PID](shell.md) — Use $& and $' carefully\n- [Other](other.md) — Second note\n`,
  )
})

test('indexLine: a description cut at 150 keeps whole characters', () => {
  const line = indexLine({ name: 'x', file: 'x.md', description: 'a'.repeat(149) + '😀rest' })
  assert.equal(line.endsWith('😀'), true)
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(line), false)
})

test('save: a long non-Latin description keeps whole characters in the index title', () => {
  const { store } = fresh()
  const description = 'あ'.repeat(79) + '😀' + 'more text'
  store.save({ description, type: 'user', body: 'Body.' })
  const idx = store.indexText()
  const title = idx.match(/^- \[(.*)\]\(/m)?.[1] ?? ''
  assert.equal(title.endsWith('😀'), true, idx)
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(idx), false)
})

test('import: Codex memories and Antigravity Knowledge Items come in like Claude Code notes', () => {
  const { home, store } = fresh()
  const t0 = Date.parse('2026-12-01T00:00:00Z')
  const codex = path.join(home, '.codex', 'memories_v2')
  fs.mkdirSync(codex, { recursive: true })
  const put = (p, text, t) => {
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, text)
    fs.utimesSync(p, new Date(t), new Date(t))
  }
  put(path.join(codex, 'MEMORY.md'), [
    '# Task Group: Billing service deploys',
    'scope: How the billing service is built and shipped',
    'applies_to: cwd=/home/a/Source/billing; reuse_rule=same repo',
    '## Task 1: deploy to staging, worked',
    '### rollout_summary_files',
    '- rollout_summaries/x.md (cwd=/home/a/Source/billing, thread_id=1)',
    '### keywords',
    '- deploy, staging',
    '# Task Group: Release notes',
    'scope: Writing release notes',
    `applies_to: cwd=${home}/Source/notes; reuse_rule=same repo`,
    '## Reusable knowledge',
    '- notes go in CHANGELOG.md',
    '',
  ].join('\n'), t0)
  put(path.join(codex, 'memory_summary.md'), 'v1\n## User Profile\n- backend developer\n## User preferences\n- short answers\n## General Tips\n- none\n', t0)
  const ki = path.join(home, '.gemini', 'antigravity', 'knowledge', 'ki-1')
  put(path.join(ki, 'metadata.json'), JSON.stringify({ title: 'Heating CLI', summary: 'How to run the tado CLI' }), t0)
  put(path.join(ki, 'artifacts', 'overview.md'), '# tado\n`tado status`\n', t0)
  put(path.join(home, '.gemini', 'antigravity', 'knowledge', 'empty', 'metadata.json'), '{}', t0)

  const items = codexItems(codex)
  assert.deepEqual(items.map((i) => i.name), ['codex-billing-service-deploys', 'codex-release-notes', 'codex-user-profile', 'codex-user-preferences'])
  assert.equal(antigravityItems(path.dirname(ki)).length, 1, 'an item without text is skipped')

  const r = importOthers({ home, store, env: {}, now: t0 + 1 })
  assert.equal(r.imported.length, 5)
  const deploy = store.get('codex-billing-service-deploys')
  assert.equal(deploy.type, 'project')
  assert.equal(deploy.source, 'codex')
  assert.equal(deploy.project, '/home/a/Source/billing', 'a folder outside the home stays as it is')
  // Under the home: ~/…, like Claude Code's project notes, so it fits the same project on the server after memory sync.
  assert.equal(store.get('codex-release-notes').project, '~/Source/notes')
  assert.equal(codexItems(codex, home).find((i) => i.name === 'codex-release-notes').project, '~/Source/notes')
  assert.equal(deploy.description, 'How the billing service is built and shipped')
  assert.doesNotMatch(deploy.body, /rollout_summaries/)
  assert.equal(store.get('codex-user-preferences').type, 'feedback')
  assert.match(store.get('codex-user-preferences').body, /short answers/)
  const heat = store.get('antigravity-heating-cli')
  assert.equal(heat.source, 'antigravity')
  assert.equal(heat.description, 'How to run the tado CLI')
  assert.match(heat.body, /tado status/)
  assert.match(store.indexText(), /antigravity-heating-cli\.md/)
  assert.deepEqual(importOthers({ home, store, env: {} }).imported, [], 'nothing new: nothing again')

  // Changed in Codex: comes in again; forgotten in the store: stays forgotten.
  put(path.join(codex, 'memory_summary.md'), 'v1\n## User preferences\n- very short answers\n', t0 + 10_000)
  assert.deepEqual(importOthers({ home, store, env: {}, now: t0 + 20_000 }).updated, ['codex-user-preferences'])
  store.forget('antigravity-heating-cli', { now: t0 + 30_000 })
  fs.writeFileSync(path.join(store.dir, '.imported.json'), '{}')
  importOthers({ home, store, env: {} })
  assert.equal(store.get('antigravity-heating-cli'), null)

  // A secret never comes in; CODEX_HOME moves Codex's folder; importAll adds up both imports.
  const other = path.join(home, 'codexhome', 'memories')
  put(path.join(other, 'memory_summary.md'), '## User preferences\n- password: hunter2-correct-horse\n', t0 + 50_000)
  const s = importAll({ home, store, env: { CODEX_HOME: path.join(home, 'codexhome') } })
  assert.equal(s.secrets.length, 1)
  assert.ok(s.from.includes(other))
})

test("import: a Codex group's folder with spaces keeps its whole path", () => {
  const { home } = fresh()
  const codex = path.join(home, '.codex', 'memories_v2')
  fs.mkdirSync(codex, { recursive: true })
  fs.writeFileSync(path.join(codex, 'MEMORY.md'), `# Task Group: Invoice exports\napplies_to: cwd=${home}/Source/Client Work; reuse_rule=same repo\n- run make export\n`)
  assert.deepEqual(codexItems(codex, home).map((i) => i.project), ['~/Source/Client Work'])
})

test('import: no Codex or Antigravity folders, nothing happens', () => {
  const { home, store } = fresh()
  assert.deepEqual(importOthers({ home, store, env: {} }), { imported: [], updated: [], skipped: 0, secrets: [], renamed: [], from: [] })
})

test('import: Codex and Antigravity titles in other scripts keep separate notes and their titles in the index', () => {
  const { home, store } = fresh()
  const t0 = Date.parse('2026-12-01T00:00:00Z')
  const codex = path.join(home, '.codex', 'memories_v2')
  fs.mkdirSync(codex, { recursive: true })
  fs.writeFileSync(path.join(codex, 'MEMORY.md'), '# Task Group: 会議は毎週10時から\n- Monday 10:00\n# Task Group: 締め切りは毎月10日\n- 10th of each month\n')
  for (const [id, title] of [['ki-1', '東京 office'], ['ki-2', '大阪 office']]) {
    const ki = path.join(home, '.gemini', 'antigravity', 'knowledge', id)
    fs.mkdirSync(path.join(ki, 'artifacts'), { recursive: true })
    fs.writeFileSync(path.join(ki, 'metadata.json'), JSON.stringify({ title }))
    fs.writeFileSync(path.join(ki, 'artifacts', 'note.md'), id)
  }
  assert.equal(importOthers({ home, store, env: {}, now: t0 }).imported.length, 4)
  assert.match(store.indexText(), /^- \[東京 office\]\(antigravity-office-[0-9a-f]{8}\.md\)/m)
})

test('import: a changed Codex scope or Claude Code description reaches the index line, its title stays', () => {
  const { home, store } = fresh()
  const t0 = Date.parse('2026-12-01T00:00:00Z')
  const put = (p, text, t) => {
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, text)
    fs.utimesSync(p, new Date(t), new Date(t))
  }
  const codex = path.join(home, '.codex', 'memories_v2', 'MEMORY.md')
  const taskGroup = (scope) => `# Task Group: Billing deploys\nscope: ${scope}\n## Reusable knowledge\n- ${scope}\n`
  put(codex, taskGroup('Billing deploys go through Jenkins'), t0)

  const claude = path.join(home, '.claude', 'projects', '-home-a-Source', 'memory')
  const claudeNote = (desc) => `---\nname: office\ndescription: ${desc}\nmetadata:\n  type: user\n---\n${desc}\n`
  put(path.join(claude, 'office.md'), claudeNote('Office is in Berlin'), t0)
  put(path.join(claude, 'MEMORY.md'), '- [Team office](office.md) — Office is in Berlin\n', t0)

  importOthers({ home, store, env: {}, now: t0 + 1 })
  importClaude({ home, store, now: t0 + 1 })
  assert.match(store.indexText(), /^- \[Codex billing deploys\]\(codex-billing-deploys\.md\) — Billing deploys go through Jenkins$/m)
  assert.match(store.indexText(), /^- \[Team office\]\(office\.md\) — Office is in Berlin$/m)

  put(codex, taskGroup('Billing deploys go through GitHub Actions'), t0 + 10_000)
  put(path.join(claude, 'office.md'), claudeNote('Office moved to Hamburg'), t0 + 10_000)
  importOthers({ home, store, env: {}, now: t0 + 20_000 })
  importClaude({ home, store, now: t0 + 20_000 })
  assert.match(store.indexText(), /^- \[Codex billing deploys\]\(codex-billing-deploys\.md\) — Billing deploys go through GitHub Actions$/m)
  assert.match(store.indexText(), /^- \[Team office\]\(office\.md\) — Office moved to Hamburg$/m)
})

test("a note's YAML forms read as YAML means them: '' in single quotes, block values, a value that goes on", () => {
  const note = (desc) => `---\nname: x\ndescription: ${desc}\nmetadata:\n  type: feedback\n---\nBody`
  assert.equal(parseNote(note("'Don''t push to main'")).meta.description, "Don't push to main")
  assert.equal(parseNote(note('>-\n  Folded text\n  continues here')).meta.description, 'Folded text continues here')
  assert.equal(parseNote(note('|\n  line one\n  line two\n')).meta.description, 'line one\nline two')
  assert.equal(parseNote(note('Long text\n  that goes on')).meta.description, 'Long text that goes on')
  // The type under metadata still reads after a block value; the body is untouched.
  const p = parseNote(note('>-\n  Folded text'))
  assert.deepEqual([p.meta.type, p.body], ['feedback', 'Body'])
  // Written back, the note keeps the plain apostrophe.
  const back = renderNote({ ...parseNote(note("'Don''t push to main'")).meta, updated: '2026-12-18' }, 'Body')
  assert.equal(parseNote(back).meta.description, "Don't push to main")
})

test('a description YAML would read as something else is quoted', () => {
  const line = (v) => /^description: (.*)$/m.exec(renderNote({ name: 'x', description: v, type: 'reference' }, 'Body'))[1]
  for (const v of ['@home', '- check the logs', 'yes', 'no', 'null', '2026-12-14', '1.5', 'on', '~', '#tag'])
    assert.equal(line(v), JSON.stringify(v), v)
  assert.equal(line('plain words'), 'plain words')
  assert.equal(line('github.com/owner/repo'), 'github.com/owner/repo')
})

test('an empty quoted frontmatter value stays the empty string, a key with nothing after it still starts a block', () => {
  // renderNote (and Claude Code) write `description: ""` for a note without one; read as a block, it saved back as [object Object].
  const { meta } = parseNote('---\nname: x\ndescription: ""\nmetadata:\n  type: user\n---\nB')
  assert.deepEqual([meta.description, meta.type], ['', 'user'])
})

test('import: a long description or body is cut to the store\'s limits at whole characters', () => {
  const { home, store } = fresh()
  const t0 = Date.parse('2026-12-01T00:00:00Z')
  const kis = path.join(home, '.gemini', 'antigravity', 'knowledge')
  const ki = (id, meta, body) => {
    for (const [p, text] of [[path.join(kis, id, 'metadata.json'), JSON.stringify(meta)], [path.join(kis, id, 'artifacts', 'overview.md'), body]]) {
      fs.mkdirSync(path.dirname(p), { recursive: true })
      fs.writeFileSync(p, text)
      fs.utimesSync(p, new Date(t0), new Date(t0))
    }
  }
  ki('ki-emoji', { title: 'Deploy notes', summary: 'a'.repeat(199) + '🚀 and more' }, 'x'.repeat(3979) + '😀' + 'x'.repeat(2000))
  ki('ki-chinese', { title: 'Chinese notes', summary: 'Notes in Chinese' }, '部署'.repeat(1500))
  ki('ki-ascii', { title: 'Long notes', summary: 'A long note' }, 'x'.repeat(5000))
  importOthers({ home, store, env: {}, now: t0 + 1 })
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|\uFFFD/
  const emoji = store.get('antigravity-deploy-notes')
  // The cut at 200 falls inside the emoji: it is left out whole.
  assert.equal(emoji.description, 'a'.repeat(199))
  assert.equal(emoji.body, 'x'.repeat(3979) + '\n\n(shortened)')
  // Three bytes a character: cut to the byte limit save and lint count, at whole characters.
  const chinese = store.get('antigravity-chinese-notes')
  assert.ok(Buffer.byteLength(chinese.body) <= LIMITS.body)
  assert.match(chinese.body, /^(部署)+部?\n\n\(shortened\)$/)
  // One byte a character: the same cut as before.
  assert.equal(store.get('antigravity-long-notes').body, 'x'.repeat(3980) + '\n\n(shortened)')
  assert.ok(!store.notes().some((n) => lone.test(n.description + n.body)))
  assert.deepEqual(store.lint({ home }).tooLong, [])
})
