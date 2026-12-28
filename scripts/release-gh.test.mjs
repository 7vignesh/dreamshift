// The glue of the promotion plans (scripts/release-gh.mjs planBeta, planStable) against a fake `gh`: answers come from a
// fixture of API paths (already in the shape the --jq filters give), so the plans run end to end without GitHub.
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'fake-gh-'))
const fixture = join(dir, 'fixture.json')
// The fake gh: the last argument is the API path; an array answers as JSON lines (what --jq gives), else one JSON value.
writeFileSync(join(dir, 'gh'), `#!/usr/bin/env node
const fs = require('fs')
const args = process.argv.slice(2)
if (args[0] === 'release' && args[1] === 'create' && process.env.FAKE_GH_PUBLISHED_NOTES) {
  fs.copyFileSync(args[args.indexOf('--notes-file') + 1], process.env.FAKE_GH_PUBLISHED_NOTES)
  process.exit(0)
}
const f = JSON.parse(fs.readFileSync(process.env.FAKE_GH_FIXTURE, 'utf8'))
const path = process.argv[process.argv.length - 1]
let v = f[path]
// A branch's commits with since/until: the fixture's plain list (per_page=100), filtered by date as GitHub does.
const parts = path.split('&')
const when = parts.length === 3 && parts[0].includes('/commits?sha=') && /^(since|until)=/.test(parts[1]) && parts[1].split('=')
const plain = when && parts[0] + '&per_page=100'
if (!(path in f) && plain && plain in f) {
  const t = Date.parse(decodeURIComponent(when[1]))
  const list = f[plain].filter((c) => (when[0] === 'since' ? Date.parse(c.date) >= t : Date.parse(c.date) <= t))
  v = when[0] === 'until' ? list.slice(0, Number(parts[2].split('=')[1])) : list
} else if (!(path in f)) { process.stderr.write('gh: Not Found (HTTP 404) ' + path); process.exit(1) }
// One page of a branch's commits unless --paginate, as GitHub gives it.
const per = path.includes('/commits?sha=') && Number(new URLSearchParams(path.split('?')[1]).get('per_page'))
if (per && Array.isArray(v) && !args.includes('--paginate')) v = v.slice(0, per)
process.stdout.write(Array.isArray(v) ? v.map((x) => JSON.stringify(x)).join('\\n') + '\\n' : JSON.stringify(v))
`)
chmodSync(join(dir, 'gh'), 0o755)
process.env.PATH = `${dir}:${process.env.PATH}`
process.env.FAKE_GH_FIXTURE = fixture
process.env.GITHUB_REPOSITORY = 'acme/app'
process.env.RELEASE_BRANCH = 'master'
process.env.CHAT_CANARY_REPORT = join(dir, 'no-canary.json')
const { canaryStatus, findCandidate, planBeta, planStable } = await import('./release-gh.mjs')
test.after(() => rmSync(dir, { recursive: true, force: true }))

const R = 'repos/acme/app'
const sha = (c) => c.repeat(40)
const hoursAgo = (h) => new Date(Date.now() - h * 36e5).toISOString()
// A commit's files as the contents API gives them.
const file = (text) => ({ content: Buffer.from(text).toString('base64') })
const pkg = (version) => file(JSON.stringify({ name: 'taskdesk', version }))
const yml = (version) => file(`settings:\n  base:\n    MARKETING_VERSION: "${version}"\n`)
const green = [
  { name: 'Typecheck, test, build', status: 'completed', conclusion: 'success', started_at: hoursAgo(2) },
  { name: 'Server mode (Linux)', status: 'completed', conclusion: 'success', started_at: hoursAgo(2) },
  { name: 'Private data scan', status: 'completed', conclusion: 'success', started_at: hoursAgo(2) },
]
const canaryGreen = [{ state: 'success', description: 'Green: 22 passed, 0 skipped', created_at: hoursAgo(3), updated_at: hoursAgo(3) }]

/** The stable v0.3.2 on A (with its beta), master at B whose package.json says `version`. */
function afterStable({ version = '0.3.2', pr = [{ number: 1012, url: 'https://github.com/acme/app/pull/1012' }] } = {}) {
  writeFileSync(fixture, JSON.stringify({
    [`${R}/git/matching-refs/tags/?per_page=100`]: [
      { ref: 'refs/tags/v0.3.2', sha: sha('a'), type: 'commit' },
      { ref: 'refs/tags/v0.3.2-beta.2', sha: sha('a'), type: 'commit' },
    ],
    [`${R}/commits/master`]: [{ sha: sha('b'), date: hoursAgo(1), subject: 'B' }],
    [`${R}/commits/${sha('b')}`]: [{ sha: sha('b'), date: hoursAgo(1), subject: 'B' }],
    [`${R}/compare/${sha('a')}...${sha('b')}?per_page=1`]: [{ status: 'ahead' }],
    [`${R}/commits/${sha('b')}/check-runs?per_page=100`]: green,
    [`${R}/commits/${sha('b')}/pulls`]: [],
    [`${R}/contents/package.json?ref=${sha('b')}`]: pkg(version),
    [`${R}/pulls?state=open&head=acme:changelog-v0.3.2`]: pr,
  }))
}

test('a beta whose package.json is already a stable release is refused: merge the version bump first, with its pull request', async () => {
  afterStable()
  await assert.rejects(planBeta({ commit: sha('b') }), (e) => /package\.json is 0\.3\.2, which is already released as the stable v0\.3\.2: merge the version bump first/.test(e.message) && /#1012/.test(e.message))
  afterStable({ pr: [] })
  await assert.rejects(planBeta({ commit: sha('b') }), (e) => /merge the version bump first/.test(e.message) && !/#\d/.test(e.message))
})

test('the beta takes the newest complete desktop build, however many merges ago it was', () => {
  const commit = (c) => [{ sha: sha(c), date: hoursAgo(9), subject: c }]
  writeFileSync(fixture, JSON.stringify({
    // The head F is far past the nightly build B; its list of commits is not even read (no answer for it here).
    [`${R}/commits/master`]: commit('f'),
    [`${R}/commits/${sha('b')}`]: commit('b'),
    [`${R}/commits/${sha('a')}`]: commit('a'),
    [`${R}/compare/${sha('d')}...${sha('f')}?per_page=1`]: [{ status: 'diverged' }],
    [`${R}/compare/${sha('c')}...${sha('f')}?per_page=1`]: [{ status: 'ahead' }],
    [`${R}/compare/${sha('b')}...${sha('f')}?per_page=1`]: [{ status: 'ahead' }],
    [`${R}/git/ref/tags/desktop-v0.5.12`]: { object: { type: 'tag', sha: 't12' } },
    [`${R}/git/tags/t12`]: { message: 'Run: 12\nFingerprint: x\nmacOS: no' },
    [`${R}/git/ref/tags/desktop-v0.5.11`]: { object: { type: 'tag', sha: 't11' } },
    [`${R}/git/tags/t11`]: { message: 'Run: 11\nFingerprint: x\nmacOS: yes' },
    [`${R}/commits/${sha('b')}/check-runs?per_page=100`]: green,
  }))
  const tags = [
    { name: 'desktop-v0.5.13', sha: sha('d') }, // a hotfix branch's build
    { name: 'desktop-v0.5.12', sha: sha('c') }, // without its macOS files
    { name: 'desktop-v0.5.11', sha: sha('b') },
    { name: 'desktop-v0.5.10', sha: sha('a') },
  ]
  assert.equal(findCandidate(tags, { desktopOnly: true })?.sha, sha('b'))
})

/** The stable v0.3.2 on A, the beta v0.3.3-beta.1 on B with its iPhone build ios-b2120. */
function betaToStable({ pkgAtB = '0.3.3', iosAtB = '0.3.3', platforms = 'server,desktop,ios' } = {}) {
  writeFileSync(fixture, JSON.stringify({
    [`${R}/git/matching-refs/tags/?per_page=100`]: [
      { ref: 'refs/tags/v0.3.2', sha: sha('a'), type: 'commit' },
      { ref: 'refs/tags/v0.3.3-beta.1', sha: sha('b'), type: 'commit' },
      { ref: 'refs/tags/ios-b2120', sha: sha('b'), type: 'commit' },
    ],
    [`${R}/commits/${sha('b')}`]: [{ sha: sha('b'), date: hoursAgo(80), subject: 'B' }],
    [`${R}/compare/${sha('a')}...${sha('b')}?per_page=100`]: [{ sha: sha('b'), subject: 'B' }],
    [`${R}/releases/tags/v0.3.3-beta.1`]: { published_at: hoursAgo(80), body: `iPhone build: 2120. Android: 0.3.2 (180).\nPlatforms: ${platforms}` },
    [`${R}/releases/tags/v0.3.2`]: { body: 'iPhone build: 2100. Android: 0.3.2 (180).' },
    [`${R}/contents/package.json?ref=${sha('b')}`]: pkg(pkgAtB),
    [`${R}/contents/ios/project.yml?ref=${sha('b')}`]: yml(iosAtB),
    [`${R}/commits/${sha('b')}/statuses?per_page=30`]: canaryGreen,
    [`${R}/issues?labels=chat-canary&state=open&per_page=100`]: [],
  }))
}

test('a stable plan: the beta\'s commit and its iPhone build carry the release\'s version', async () => {
  betaToStable()
  const p = await planStable({ commit: sha('b') })
  assert.equal(p.tag, 'v0.3.3')
  assert.deepEqual(p.ios, { build: 2120, version: '0.3.3', tag: 'ios-b2120', sha: sha('b') })
})

test('promotion publishes the approved Markdown with its generated metadata', () => {
  betaToStable()
  const script = fileURLToPath(new URL('./promote.mjs', import.meta.url))
  const plan = join(dir, 'plan.json')
  const published = join(dir, 'published.md')
  const reviewed = '## Changes\n\n- A concrete improvement.'
  const env = { ...process.env, RUNNER_TEMP: dir, REVIEWED_NOTES: reviewed, FAKE_GH_PUBLISHED_NOTES: published }
  const promote = (...args) => spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' })
  const planArgs = ['plan', '--to', 'stable', '--commit', sha('b'), '--out', plan]
  const dryRun = promote(...planArgs, '--dry-run')
  assert.equal(dryRun.status, 0, dryRun.stderr)
  assert.match(dryRun.stdout, /Source notes/)
  const rejected = promote('release', '--plan', plan)
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr + rejected.stdout, /Provide the reviewed release notes/)
  assert.throws(() => readFileSync(published), { code: 'ENOENT' })

  const stale = promote(...planArgs, '--reviewed-tag', 'v0.3.4')
  assert.equal(stale.status, 1)
  assert.match(stale.stderr + stale.stdout, /reviewed release must match v0.3.3/)
  const ready = promote(...planArgs, '--reviewed-tag', 'v0.3.3')
  assert.equal(ready.status, 0, ready.stderr)
  const release = promote('release', '--plan', plan)
  assert.equal(release.status, 0, release.stderr)
  const notes = readFileSync(published, 'utf8')
  assert.ok(notes.startsWith(reviewed))
  assert.ok(notes.includes('https://github.com/acme/app/compare/v0.3.2...v0.3.3'))
  assert.ok(notes.includes('Stable from v0.3.3-beta.1. iPhone build: 2120. Android: 0.3.2 (180).'))
  assert.ok(notes.includes('Platforms: server,desktop,ios'))
})

test('a stable plan whose iPhone build is another version fails before any tag (not in the App Store job)', async () => {
  betaToStable({ iosAtB: '0.3.2' })
  await assert.rejects(planStable({ commit: sha('b') }), /selected ios needs a build of 0\.3\.3 on this beta \(found 0\.3\.2\)/)
})

test('a stable plan never tags a commit whose package.json says another version', async () => {
  betaToStable({ pkgAtB: '0.3.2' })
  await assert.rejects(planStable({ commit: sha('b') }), /commit bbbbbbbb carries version 0\.3\.2 \(package\.json\), not 0\.3\.3/)
})

test('desktop stable keeps both previous stable phone builds and skips store jobs', async () => {
  betaToStable({ iosAtB: '0.3.2', platforms: 'server,desktop' })
  const p = await planStable({ commit: sha('b') })
  assert.equal(p.ios, null)
  assert.equal(p.android, null)
  assert.deepEqual(p.channelPhones, { ios: { build: 2100 }, android: { versionName: '0.3.2', versionCode: 180 } })
})

test('an approved phone beta can reuse the commit of a desktop beta', async () => {
  betaToStable({ platforms: 'server,desktop' })
  const f = JSON.parse(readFileSync(fixture, 'utf8'))
  f[`${R}/commits/master`] = f[`${R}/commits/${sha('b')}`]
  f[`${R}/commits/${sha('b')}/check-runs?per_page=100`] = green
  writeFileSync(fixture, JSON.stringify(f))
  await assert.rejects(planBeta({ commit: sha('b') }), /already the beta/)
  const p = await planBeta({ commit: sha('b'), platforms: 'ios' })
  assert.equal(p.tag, 'v0.3.3-beta.2')
  assert.equal(p.ios.build, 2120)
  assert.equal(p.android, null)
  assert.equal(p.channelPhones.android.versionCode, 180)
})

test('hotfix from release/X.Y: beta ignores newer-minor master betas and pre-stable betas, respects platform opt-in, stable promotes after 2 h', async () => {
  const { planText } = await import('./release-gh.mjs')
  // v0.4.0 is stable on A (with a later v0.4.0-beta.3 on master commit X before 0.5.0);
  // master is at M with v0.5.0-beta.2 and newer edge phone builds;
  // release/0.4 branched from A to H (0.4.1) with its own desktop/iOS/Android builds.
  const baseFixture = {
    [`${R}/git/matching-refs/tags/?per_page=100`]: [
      { ref: 'refs/tags/v0.4.0', sha: sha('a'), type: 'commit' },
      { ref: 'refs/tags/v0.4.0-beta.3', sha: sha('c'), type: 'commit' },
      { ref: 'refs/tags/v0.5.0-beta.2', sha: sha('m'), type: 'commit' },
      { ref: 'refs/tags/ios-b2200', sha: sha('m'), type: 'commit' },
      { ref: 'refs/tags/android-b300', sha: sha('m'), type: 'commit' },
      { ref: 'refs/tags/desktop-v0.5.210', sha: sha('m'), type: 'commit' },
      { ref: 'refs/tags/ios-b2201', sha: sha('h'), type: 'commit' },
      { ref: 'refs/tags/android-b301', sha: sha('h'), type: 'commit' },
      { ref: 'refs/tags/desktop-v0.4.211', sha: sha('h'), type: 'commit' },
    ],
    [`${R}/commits/release%2F0.4`]: [{ sha: sha('h'), date: hoursAgo(3), subject: 'Hotfix 0.4.1' }],
    [`${R}/commits?sha=release%2F0.4&per_page=60`]: [{ sha: sha('h'), date: hoursAgo(3), subject: 'Hotfix 0.4.1' }, { sha: sha('a'), date: hoursAgo(100), subject: '0.4.0' }],
    [`${R}/commits/${sha('h')}`]: [{ sha: sha('h'), date: hoursAgo(3), subject: 'Hotfix 0.4.1' }],
    [`${R}/commits/${sha('h')}/check-runs?per_page=100`]: green,
    [`${R}/commits/${sha('h')}/pulls`]: [],
    [`${R}/compare/${sha('c')}...${sha('h')}?per_page=1`]: [{ status: 'diverged' }],
    [`${R}/compare/${sha('m')}...${sha('h')}?per_page=1`]: [{ status: 'diverged' }],
    [`${R}/compare/${sha('a')}...${sha('h')}?per_page=1`]: [{ status: 'ahead' }],
    [`${R}/compare/${sha('a')}...${sha('h')}?per_page=100`]: [{ sha: sha('h'), subject: 'Hotfix 0.4.1' }],
    [`${R}/releases/tags/v0.4.0`]: { body: 'iPhone build: 2150. Android: 0.4.0 (250).' },
    [`${R}/releases/tags/desktop-v0.4.211`]: { published_at: hoursAgo(3), assets: [{ name: 'Taskdesk-arm64.dmg' }] },
    [`${R}/git/ref/tags/desktop-v0.4.211`]: { object: { type: 'commit', sha: 'x' } }, // a build from before: its release has the files
    [`${R}/contents/package.json?ref=${sha('h')}`]: pkg('0.4.1'),
    [`${R}/contents/ios/project.yml?ref=${sha('h')}`]: yml('0.4.1'),
    [`${R}/contents/CHANGELOG.md?ref=${sha('h')}`]: file('# Changelog\n\n## Unreleased\n\n## 0.4.1 (2026-12-10)\n\n- Fix stable crash.\n'),
    [`${R}/commits/${sha('h')}/statuses?per_page=30`]: canaryGreen,
    [`${R}/issues?labels=regression&state=open&per_page=100`]: [],
    [`${R}/issues?labels=chat-canary&state=open&per_page=100`]: [],
  }
  writeFileSync(fixture, JSON.stringify(baseFixture))

  await assert.rejects(planBeta({ branch: 'feature/foo' }), /Only master or a release\/X\.Y branch may be promoted/)

  // Default server,desktop hotfix beta keeps previous stable phone builds and ignores master's v0.4.0-beta.3 / v0.5.0-beta.2.
  const desktopBeta = await planBeta({ branch: 'release/0.4' })
  assert.equal(desktopBeta.tag, 'v0.4.1-beta.1')
  assert.equal(desktopBeta.branch, 'release/0.4')
  assert.equal(desktopBeta.hotfix, true)
  assert.equal(desktopBeta.platforms, 'server,desktop')
  assert.equal(desktopBeta.since, 'v0.4.0')
  assert.equal(desktopBeta.ios, null)
  assert.equal(desktopBeta.android, null)
  assert.deepEqual(desktopBeta.channelPhones, { ios: { build: 2150 }, android: { versionName: '0.4.0', versionCode: 250 } })
  assert.equal(desktopBeta.desktop.tag, 'desktop-v0.4.211')
  assert.match(planText(desktopBeta, true), /hotfix from release\/0\.4/)

  // Explicit mobile opt-in on the hotfix branch selects the release/0.4 phone builds.
  const allBeta = await planBeta({ branch: 'release/0.4', platforms: 'all' })
  assert.equal(allBeta.tag, 'v0.4.1-beta.1')
  assert.equal(allBeta.platforms, 'all')
  assert.equal(allBeta.ios.build, 2201)
  assert.equal(allBeta.android.versionCode, 301)

  const script = fileURLToPath(new URL('./promote.mjs', import.meta.url))
  const plan = join(dir, 'hotfix-plan.json')
  const published = join(dir, 'hotfix-published.md')
  const reviewed = 'Fixes a crash after updating.'
  const env = { ...process.env, RUNNER_TEMP: dir, REVIEWED_NOTES: reviewed, FAKE_GH_PUBLISHED_NOTES: published }
  const ready = spawnSync(process.execPath, [
    script, 'plan', '--to', 'beta', '--branch', 'release/0.4', '--commit', sha('h'),
    '--platforms', 'all', '--reviewed-tag', allBeta.tag, '--out', plan,
  ], { env, encoding: 'utf8' })
  assert.equal(ready.status, 0, ready.stderr + ready.stdout)
  const release = spawnSync(process.execPath, [script, 'release', '--plan', plan], { env, encoding: 'utf8' })
  assert.equal(release.status, 0, release.stderr)
  const notes = readFileSync(published, 'utf8')
  assert.ok(notes.startsWith(reviewed))
  assert.ok(notes.includes('https://github.com/acme/app/compare/v0.4.0...v0.4.1-beta.1'))
  assert.ok(notes.includes('Beta of 0.4.1. iPhone build: 2201. Android: 0.4.1 (301). Desktop app: desktop-v0.4.211.'))
  assert.ok(notes.includes('Platforms: server,desktop,ios,android'))
  assert.ok(notes.includes('https://dreamshift.dev/download.html?channel=beta'))

  // Now v0.4.1-beta.1 (platforms: all) has been on beta for 3 hours (>= 2 h hotfix rule, < 24 h regular rule).
  writeFileSync(fixture, JSON.stringify({
    ...baseFixture,
    [`${R}/git/matching-refs/tags/?per_page=100`]: [
      ...baseFixture[`${R}/git/matching-refs/tags/?per_page=100`],
      { ref: 'refs/tags/v0.4.1-beta.1', sha: sha('h'), type: 'commit' },
    ],
    [`${R}/releases/tags/v0.4.1-beta.1`]: {
      published_at: hoursAgo(3),
      body: 'Beta of 0.4.1. iPhone build: 2201. Android: 0.4.1 (301). Desktop app: desktop-v0.4.211.\nPlatforms: server,desktop,ios,android',
      assets: [],
    },
  }))

  const stable = await planStable({ branch: 'release/0.4' })
  assert.equal(stable.tag, 'v0.4.1')
  assert.equal(stable.branch, 'release/0.4')
  assert.equal(stable.hotfix, true)
  assert.equal(stable.platforms, 'all')
  assert.equal(stable.ios.build, 2201)
  assert.equal(stable.android.versionCode, 301)
  assert.equal(stable.retag, null)
  assert.deepEqual(stable.changelog, ['- Fix stable crash.'])
  assert.equal(stable.warnings.length, 0)
  assert.match(planText(stable, true), /leaving master's version unchanged/)
})

test('a master beta after a hotfix beta: the hotfix beta (release/0.4, not on master) is not master\'s last beta', async () => {
  // v0.4.0 stable on A; the hotfix v0.4.1-beta.1 on H (release/0.4, not on master); master at M on 0.5.0 with its desktop build.
  const fx = {
    [`${R}/git/matching-refs/tags/?per_page=100`]: [
      { ref: 'refs/tags/v0.4.0', sha: sha('a'), type: 'commit' },
      { ref: 'refs/tags/v0.4.1-beta.1', sha: sha('h'), type: 'commit' },
      { ref: 'refs/tags/desktop-v0.5.300', sha: sha('m'), type: 'commit' },
    ],
    [`${R}/commits/master`]: [{ sha: sha('m'), date: hoursAgo(1), subject: 'M' }],
    [`${R}/commits/${sha('m')}`]: [{ sha: sha('m'), date: hoursAgo(1), subject: 'M' }],
    [`${R}/commits/${sha('m')}/check-runs?per_page=100`]: green,
    [`${R}/commits/${sha('m')}/pulls`]: [],
    [`${R}/compare/${sha('h')}...${sha('m')}?per_page=1`]: [{ status: 'diverged' }],
    [`${R}/compare/${sha('a')}...${sha('m')}?per_page=1`]: [{ status: 'ahead' }],
    [`${R}/compare/${sha('a')}...${sha('m')}?per_page=100`]: [{ sha: sha('m'), subject: 'M' }],
    [`${R}/releases/tags/v0.4.0`]: { body: 'iPhone build: 2150. Android: 0.4.0 (250).' },
    // A build tag of desktop-release.yml (no release): its message says the macOS files are there.
    [`${R}/git/ref/tags/desktop-v0.5.300`]: { object: { type: 'tag', sha: 'tagobj300' } },
    [`${R}/git/tags/tagobj300`]: { message: 'Dreamshift desktop 0.5.0 (build 300)\n\nCommit: x\nRun: 300\nFingerprint: f\nmacOS: yes\n', object: { sha: 'x' } },
    [`${R}/contents/package.json?ref=${sha('m')}`]: pkg('0.5.0'),
    [`${R}/commits/${sha('m')}/statuses?per_page=30`]: canaryGreen,
    [`${R}/issues?labels=chat-canary&state=open&per_page=100`]: [],
  }
  writeFileSync(fixture, JSON.stringify(fx))
  const p = await planBeta({ commit: sha('m') })
  assert.equal(p.tag, 'v0.5.0-beta.1')
  assert.equal(p.since, 'v0.4.0')
  assert.equal(p.desktop.tag, 'desktop-v0.5.300')
})

test('chat canary gate blocks beta and stable unless green within 24 h or explicitly overridden (--skip-canary)', async () => {
  betaToStable()
  const f = JSON.parse(readFileSync(fixture, 'utf8'))
  // Remove GitHub canary status: stable promotion must fail
  delete f[`${R}/commits/${sha('b')}/statuses?per_page=30`]
  f[`${R}/commits?sha=master&per_page=100`] = [{ sha: sha('b'), date: hoursAgo(1), subject: 'B' }]
  writeFileSync(fixture, JSON.stringify(f))
  await assert.rejects(planStable({ commit: sha('b') }), /Chat canary gate failed: No chat canary run found/)

  // Red GitHub canary status also blocks
  f[`${R}/commits/${sha('b')}/statuses?per_page=30`] = [{ state: 'failure', description: 'Red: 1 failed', created_at: hoursAgo(2), updated_at: hoursAgo(2) }]
  writeFileSync(fixture, JSON.stringify(f))
  await assert.rejects(planStable({ commit: sha('b') }), /Chat canary gate failed: Latest chat canary.*failed/)

  // Explicit override allows planning with a warning (and works through promote.mjs --skip-canary)
  const overridden = await planStable({ commit: sha('b'), skipCanary: true })
  assert.equal(overridden.tag, 'v0.3.3')
  assert.ok(overridden.warnings.some((w) => w.startsWith('skip_canary:')))

  const script = fileURLToPath(new URL('./promote.mjs', import.meta.url))
  const outPlan = join(dir, 'skip-canary-plan.json')
  const env = { ...process.env, RUNNER_TEMP: dir }
  const blocked = spawnSync(process.execPath, [script, 'plan', '--to', 'stable', '--commit', sha('b'), '--dry-run', '--out', outPlan], { env, encoding: 'utf8' })
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr + blocked.stdout, /Chat canary gate failed/)
  const allowed = spawnSync(process.execPath, [script, 'plan', '--to', 'stable', '--commit', sha('b'), '--dry-run', '--skip-canary', '--out', outPlan], { env, encoding: 'utf8' })
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.match(allowed.stdout, /Warning: skip_canary:/)

  // Local fresh green report satisfies the gate when newer than a stale GitHub status
  const localReport = join(dir, 'local-canary.json')
  writeFileSync(localReport, JSON.stringify({
    fullCommit: sha('b'),
    ended: Date.now() - 3600_000,
    verdict: { pass: 22, fail: 0, skip: 0, ok: true },
  }))
  const prevReport = process.env.CHAT_CANARY_REPORT
  process.env.CHAT_CANARY_REPORT = localReport
  try {
    const p = await planStable({ commit: sha('b') })
    assert.equal(p.canary.ok, true)
    assert.equal(p.canary.source, 'local')
  } finally {
    process.env.CHAT_CANARY_REPORT = prevReport
  }
})

test('the canary gate reads every commit of a busy day: a green run 120 merges back but inside 24 h counts', () => {
  const commits = Array.from({ length: 150 }, (_, i) => ({ sha: `d${String(i).padStart(39, '0')}`, date: hoursAgo(i * 0.15), subject: `D${i}` }))
  const fx = {
    [`${R}/commits?sha=master&per_page=100`]: [...commits, { sha: sha('q'), date: hoursAgo(30), subject: 'Old head' }],
    [`${R}/commits/${commits[120].sha}/statuses?per_page=30`]: canaryGreen,
    [`${R}/issues?labels=chat-canary&state=open&per_page=100`]: [],
  }
  writeFileSync(fixture, JSON.stringify(fx))
  const found = canaryStatus({ commitSha: commits[0].sha })
  assert.equal(found.ok, true, found.reason)
})

test('the canary gate looks back by time: a green run more than 15 commits back but inside 24 h counts, one before the window\'s first commit not', () => {
  // 30 commits merged in the last 20 h; the canary ran on the 25th newest. Then an older head from 30 h ago.
  const commits = Array.from({ length: 30 }, (_, i) => ({ sha: `c${String(i).padStart(39, '0')}`, date: hoursAgo(i * 0.6), subject: `C${i}` }))
  const fx = {
    [`${R}/commits?sha=master&per_page=100`]: [...commits, { sha: sha('o'), date: hoursAgo(30), subject: 'Old head' }, { sha: sha('p'), date: hoursAgo(40), subject: 'Older' }],
    [`${R}/commits/${commits[24].sha}/statuses?per_page=30`]: canaryGreen,
    [`${R}/issues?labels=chat-canary&state=open&per_page=100`]: [],
  }
  writeFileSync(fixture, JSON.stringify(fx))
  const found = canaryStatus({ commitSha: commits[0].sha })
  assert.equal(found.ok, true, found.reason)

  // Nothing merged for a day: the run on the head from before the window still counts.
  delete fx[`${R}/commits/${commits[24].sha}/statuses?per_page=30`]
  fx[`${R}/commits/${sha('o')}/statuses?per_page=30`] = canaryGreen
  writeFileSync(fixture, JSON.stringify(fx))
  assert.equal(canaryStatus({ commitSha: commits[0].sha }).ok, true)

  // A status further back than that head is not looked at (its run tested an older head than the window's first).
  delete fx[`${R}/commits/${sha('o')}/statuses?per_page=30`]
  fx[`${R}/commits/${sha('p')}/statuses?per_page=30`] = canaryGreen
  writeFileSync(fixture, JSON.stringify(fx))
  assert.equal(canaryStatus({ commitSha: commits[0].sha }).ok, false)
})

const { ciOf } = await import('./release-gh.mjs')
test('a commit between two PRs of a merge queue batch does not count as tested', () => {
  const passed = [...green, { name: 'CI passed', status: 'completed', conclusion: 'success', started_at: hoursAgo(2) }]
  const mark = (conclusion) => ({ name: 'Tested only with the PRs behind it', status: 'completed', conclusion, started_at: hoursAgo(2) })
  const ci = (runs) => {
    writeFileSync(fixture, JSON.stringify({ [`${R}/commits/${sha('b')}/check-runs?per_page=100`]: runs, [`${R}/commits/${sha('b')}/pulls`]: [] }))
    return ciOf(sha('b'))
  }
  assert.equal(ci([...passed, mark('skipped')]), 'green')
  assert.equal(ci([...passed, mark('success')]), 'unknown')
})
