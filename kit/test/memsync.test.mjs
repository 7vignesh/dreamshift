// `taskdesk memory sync` (lib/memsync.mjs, lib/memory-io.mjs): two temp folders stand for the Mac and the server;
// the server side also goes through a fake `ssh` that runs the command here, so the script sent to the server is
// tested as it runs there. Run: node --test test/*.test.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckmem-')))
process.env.HOME = root
process.env.TASKDESK_KIT_HOME = path.join(root, '.config', 'taskdesk')
const { mergeIndex, planSync, syncSides, localSide, remoteSide, sshRemote, Unreachable } = await import('../lib/memsync.mjs')

const fm = (name, body) => `---\nname: ${name}\ndescription: ${name}\nmetadata:\n  type: project\n---\n\n${body}\n`
const put = (dir, name, text, mtime) => {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, name), text)
  if (mtime) fs.utimesSync(path.join(dir, name), new Date(mtime), new Date(mtime))
}
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8')
const has = (dir, name) => fs.existsSync(path.join(dir, name))
let n = 0
const pair = () => {
  const base = path.join(root, `p${++n}`)
  return { mac: path.join(base, 'mac'), server: path.join(base, 'server'), state: path.join(base, 'state.json'), base }
}
const sides = p => [localSide(p.mac, path.join(p.base, 'mac-backups')), localSide(p.server, path.join(p.base, 'server-backups'))]
const T = Date.parse('2026-11-19T12:00:00Z')

test('MEMORY.md: server order, newer side wins per file, Mac-only lines appended, no duplicates', () => {
  const server = '# Memory\n- [A](a.md) — a old\n- [B](b.md) — b\n- [S](s.md) — only server\n- [B](b.md) — dup\n'
  const mac = '# Memory\n- [M](m.md) — only mac\n- [A](a.md) — a new\n- [B](b.md) — b\n'
  assert.equal(mergeIndex(server, mac, true), '# Memory\n- [A](a.md) — a new\n- [B](b.md) — b\n- [S](s.md) — only server\n- [M](m.md) — only mac\n')
  assert.equal(mergeIndex(server, mac, false), '# Memory\n- [A](a.md) — a old\n- [B](b.md) — b\n- [S](s.md) — only server\n- [M](m.md) — only mac\n')
  assert.equal(mergeIndex('', '- [M](m.md) — only mac\n'), '- [M](m.md) — only mac\n')
  assert.equal(mergeIndex('- [S](s.md) — only server\n', ''), '- [S](s.md) — only server\n')
  assert.equal(mergeIndex('', ''), '')
})

test('plan: newer wins, tie goes to the server, one-sided files copied, known ones gone on one side are deletions', () => {
  const f = (sha, mtimeMs) => ({ sha, mtimeMs })
  const plan = planSync(
    { 'a.md': f('1', T + 60_000), 'b.md': f('2', T), 'c.md': f('3', T), 'mac-new.md': f('4', T), 'gone-srv.md': f('5', T - 60_000), 'changed-after.md': f('6', T + 60_000) },
    { 'a.md': f('x', T), 'b.md': f('y', T + 500), 'c.md': f('z', T + 60_000), 'srv-new.md': f('7', T) },
    { lastSync: T - 1, known: ['gone-srv.md', 'changed-after.md', 'a.md', 'b.md', 'c.md'] },
  )
  assert.deepEqual(plan.push, ['a.md', 'changed-after.md', 'mac-new.md'])
  assert.deepEqual(plan.pull, ['b.md', 'c.md', 'srv-new.md'])
  assert.deepEqual(plan.deleted, [{ name: 'gone-srv.md', on: 'server' }])
})

test('sync both ways, MEMORY.md merged, the replaced file backed up, then nothing to do', () => {
  const p = pair()
  put(p.mac, 'MEMORY.md', '- [A](a.md) — a\n- [M](mac.md) — m\n', T)
  put(p.server, 'MEMORY.md', '- [A](a.md) — a\n- [S](srv.md) — s\n', T)
  put(p.mac, 'mac.md', fm('mac', 'from the Mac'), T)
  put(p.server, 'srv.md', fm('srv', 'from the server'), T)
  put(p.mac, 'a.md', fm('a', 'new on the Mac'), T + 3_600_000)
  put(p.server, 'a.md', fm('a', 'old on the server'), T)
  const [mac, server] = sides(p)
  const out = syncSides(mac, server, { stateFile: p.state, target: 't' })
  assert.ok(out.some(l => /server → Mac: srv\.md/.test(l)), out.join('\n'))
  assert.ok(out.some(l => /Mac → server: a\.md, mac\.md/.test(l)), out.join('\n'))
  assert.ok(out.includes('MEMORY.md: merged'))
  for (const d of [p.mac, p.server]) {
    assert.equal(read(d, 'MEMORY.md'), '- [A](a.md) — a\n- [S](srv.md) — s\n- [M](mac.md) — m\n')
    assert.match(read(d, 'a.md'), /new on the Mac/)
    assert.ok(has(d, 'mac.md') && has(d, 'srv.md'))
  }
  // mtime kept, so the copy does not look newer next time
  assert.ok(Math.abs(fs.statSync(path.join(p.server, 'a.md')).mtimeMs - (T + 3_600_000)) < 1000)
  const backups = path.join(p.base, 'server-backups')
  const [run] = fs.readdirSync(backups)
  assert.match(fs.readFileSync(path.join(backups, run, 'a.md'), 'utf8'), /old on the server/)
  assert.deepEqual(syncSides(mac, server, { stateFile: p.state, target: 't' }), [])
})

test('a deletion is logged once and never copied; an edit after it is copied back', () => {
  const p = pair()
  put(p.mac, 'x.md', fm('x', 'x'), T)
  put(p.server, 'x.md', fm('x', 'x'), T)
  put(p.mac, 'y.md', fm('y', 'y'), T)
  put(p.server, 'y.md', fm('y', 'y'), T)
  const [mac, server] = sides(p)
  let clock = T + 1000
  const now = () => new Date(clock)
  assert.deepEqual(syncSides(mac, server, { stateFile: p.state, target: 't', now }), [])
  fs.rmSync(path.join(p.mac, 'x.md'))
  fs.rmSync(path.join(p.server, 'y.md'))
  clock += 60_000
  const out = syncSides(mac, server, { stateFile: p.state, target: 't', now })
  assert.equal(out.filter(l => /deleted on the Mac, NOT deleted .*x\.md/.test(l)).length, 1, out.join('\n'))
  assert.equal(out.filter(l => /deleted on the server, NOT deleted .*y\.md/.test(l)).length, 1, out.join('\n'))
  assert.ok(has(p.server, 'x.md') && !has(p.mac, 'x.md'))
  assert.ok(has(p.mac, 'y.md') && !has(p.server, 'y.md'))
  clock += 60_000
  assert.deepEqual(syncSides(mac, server, { stateFile: p.state, target: 't', now }), [], 'logged once')
  // someone edits the server's x.md after the deletion: it comes back
  put(p.server, 'x.md', fm('x', 'edited later'), clock + 5000)
  clock += 60_000
  const again = syncSides(mac, server, { stateFile: p.state, target: 't', now })
  assert.ok(again.some(l => /server → Mac: x\.md/.test(l)), again.join('\n'))
  assert.match(read(p.mac, 'x.md'), /edited later/)
  // another pair of folders: no deletions known, everything one-sided is copied
  const out2 = syncSides(mac, server, { stateFile: p.state, target: 'other', now })
  assert.ok(out2.some(l => /Mac → server: y\.md/.test(l)), out2.join('\n'))
})

test('a file changed between plan and write is left alone (next run)', () => {
  const p = pair()
  put(p.mac, 'a.md', fm('a', 'mac newer'), T + 60_000)
  put(p.server, 'a.md', fm('a', 'server'), T)
  const [mac, inner] = sides(p)
  const server = { ...inner, write: (files, stamp) => (put(p.server, 'a.md', fm('a', 'agent wrote this'), T + 120_000), inner.write(files, stamp)) }
  const out = syncSides(mac, server, { stateFile: p.state, target: 't' })
  assert.ok(out.some(l => /changed on the server during the sync, next run: a\.md/.test(l)), out.join('\n'))
  assert.match(read(p.server, 'a.md'), /agent wrote this/)
})

test('through ssh: the script sent to the server lists, reads and writes; no ssh connection = Unreachable', () => {
  const p = pair()
  const bin = path.join(p.base, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  // fake ssh: skip the -o options and the host, run the command with bash here
  fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/bash\nwhile [ "$1" = -o ]; do shift 2; done\nhost=$1; shift\n[ "$host" = down ] && { echo "ssh: connect to host down: timed out" >&2; exit 255; }\nexec bash -c "$*"\n', { mode: 0o755 })
  const PATH = process.env.PATH
  process.env.PATH = `${bin}:${PATH}`
  try {
    put(p.mac, 'MEMORY.md', '- [M](m.md) — m\n', T)
    put(p.mac, 'm.md', fm('m', 'mac'), T)
    put(p.server, 'MEMORY.md', '- [S](s.md) — s\n', T)
    put(p.server, 's.md', fm('s', 'server'), T)
    const [mac] = sides(p)
    const server = remoteSide(sshRemote('myserver', null), p.server)
    const out = syncSides(mac, server, { stateFile: p.state, target: 't' })
    assert.ok(out.includes('MEMORY.md: merged'), out.join('\n'))
    assert.equal(read(p.server, 'MEMORY.md'), '- [S](s.md) — s\n- [M](m.md) — m\n')
    assert.equal(read(p.mac, 's.md'), fm('s', 'server'))
    assert.equal(read(p.server, 'm.md'), fm('m', 'mac'))
    assert.throws(() => remoteSide(sshRemote('down', null), p.server).list(), Unreachable)
  } finally {
    process.env.PATH = PATH
  }
})
