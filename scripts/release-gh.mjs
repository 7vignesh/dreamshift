// What the release channels read from GitHub, through `gh api` only (GH_TOKEN or the person's own gh login; no Apple
// or Google key): tags, commits, check runs, releases, issues. Builds come from the tags the build workflows set
// (ios-b<build> from testflight.yml, android-b<versionCode> from android-release.yml; the older android-v<versionName>
// tags stay readable). Used by
// scripts/release-status.mjs and scripts/promote.mjs; the rules themselves are in release-lib.mjs.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  betaVersion, buildTags, canaryGate, canarySummary, changelogSection, ciState, compareVersions, hoursSince, isGreen, newestBeta, newestStable, nextBetaNumber,
  mobilePlatforms, releasePlatformChoice, phoneBuildsFromNotes, chromeItems,
  desktopProblem, marketingVersionOf, notesFromCommits, parseReleaseBranch, thanksLines, versionGap, versionLabel, parseVersion, pickBuild, pickStableBeta, releaseTags, retagAfterStable, trunkTags, unreleasedEntries,
} from './release-lib.mjs'
import { parseInfo } from './desktop-files.mjs'

export const REPO = process.env.GITHUB_REPOSITORY || 'dreamshiftdev/dreamshift'
export const BRANCH = process.env.RELEASE_BRANCH || 'master'

/** Validates a branch passed to planBeta/planStable: default BRANCH (master) or a hotfix release/X.Y branch. */
function resolveBranch(branch) {
  const ref = String(branch ?? '').trim() || BRANCH
  if (ref === BRANCH) return { branch: ref, releaseBranch: null }
  const rb = parseReleaseBranch(ref)
  if (!rb) throw new Error(`Only ${BRANCH} or a release/X.Y branch may be promoted, not ${ref}.`)
  return { branch: ref, releaseBranch: rb }
}

/** `gh api <path>` as JSON; null on 404. With `lines`, a --jq filter whose output lines are JSON values (paginated). */
export function gh(path, { jq, paginate = false } = {}) {
  const args = ['api', ...(paginate ? ['--paginate'] : []), ...(jq ? ['--jq', jq] : []), path]
  let out
  try {
    out = execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 })
  } catch (e) {
    const err = String(e.stderr || e.message)
    if (/HTTP 404|Not Found/.test(err)) return null
    throw new Error(`gh api ${path}: ${err.trim().slice(0, 300)}`)
  }
  if (jq) return out.split('\n').filter(Boolean).map((l) => JSON.parse(l))
  return out.trim() ? JSON.parse(out) : null
}

/** Every tag of the repository: { name, sha } (sha of the commit, also for annotated tags). */
export function allTags() {
  const refs = gh(`repos/${REPO}/git/matching-refs/tags/?per_page=100`, { paginate: true, jq: '.[] | {ref, sha: .object.sha, type: .object.type}' }) ?? []
  return refs.map((r) => {
    let sha = r.sha
    if (r.type === 'tag') sha = gh(`repos/${REPO}/git/tags/${sha}`)?.object?.sha ?? sha
    return { name: r.ref.replace(/^refs\/tags\//, ''), sha }
  })
}

const containsCache = new Map()
/** Whether `sha` is `ancestor` or has it in its history. */
export function contains(ancestor, sha) {
  if (ancestor === sha) return true
  const key = `${ancestor}..${sha}`
  if (!containsCache.has(key)) {
    const c = gh(`repos/${REPO}/compare/${ancestor}...${sha}?per_page=1`, { jq: '{status}' })
    containsCache.set(key, ['ahead', 'identical'].includes(c?.[0]?.status))
  }
  return containsCache.get(key)
}

/** A commit by sha, tag or branch: { sha, date, subject }; null when there is none. */
export function commitOf(ref) {
  const c = gh(`repos/${REPO}/commits/${encodeURIComponent(ref)}`, { jq: '{sha, date: .commit.committer.date, subject: (.commit.message | split("\n")[0])}' })
  return c?.[0] ?? null
}

/** The newest commits of the branch, newest first. */
export const branchCommits = (n = 60, branch = BRANCH) =>
  gh(`repos/${REPO}/commits?sha=${encodeURIComponent(branch)}&per_page=${n}`, { jq: '.[] | {sha, date: .commit.committer.date, subject: (.commit.message | split("\n")[0])}' }) ?? []

/**
 * The commits of the branch since `since` (ms), newest first, and after them the newest one from before it: every head
 * a run inside the window can have tested. Paged, so a busy day with more than 100 merges is still read whole.
 */
export function branchCommitsSince(since, branch = BRANCH) {
  const jq = '.[] | {sha, date: .commit.committer.date, subject: (.commit.message | split("\n")[0])}'
  const iso = new Date(since).toISOString()
  const inside = gh(`repos/${REPO}/commits?sha=${encodeURIComponent(branch)}&since=${iso}&per_page=100`, { paginate: true, jq }) ?? []
  const before = gh(`repos/${REPO}/commits?sha=${encodeURIComponent(branch)}&until=${iso}&per_page=1`, { jq }) ?? []
  return [...inside, ...before.slice(0, 1)]
}

/** The commits in `head` that are not in `base`, oldest first ({ sha, subject }). Without base: none. */
export function commitsBetween(base, head) {
  if (!base || base === head) return []
  return gh(`repos/${REPO}/compare/${base}...${head}?per_page=100`, { paginate: true, jq: '.commits[] | {sha, login: (.author.login // ""), subject: (.commit.message | split("\n")[0])}' }) ?? []
}

const checkRuns = (sha) => gh(`repos/${REPO}/commits/${sha}/check-runs?per_page=100`, { jq: '.check_runs[] | {name, status, conclusion, started_at}' }) ?? []

/**
 * A commit's CI state (release-lib.mjs ciState): its own checks, else the ones of the pull request it came from.
 * 'unknown' for a commit the merge queue tested only together with the pull requests behind it (ci.yml, job `inside`).
 */
export function ciOf(sha) {
  const own = checkRuns(sha)
  if (own.some((r) => r.name === 'Tested only with the PRs behind it' && r.conclusion !== 'skipped')) return 'unknown'
  const pr = (gh(`repos/${REPO}/commits/${sha}/pulls`, { jq: '.[] | select(.merged_at != null) | {sha: .head.sha}' }) ?? [])[0]?.sha
  return ciState(own, pr ? checkRuns(pr) : null)
}

/** The text of a file at a commit, null when it is not there. */
export function fileAt(path, sha) {
  const f = gh(`repos/${REPO}/contents/${path}?ref=${sha}`)
  return f?.content ? Buffer.from(f.content, 'base64').toString('utf8') : null
}

/** When a release tag was published (its GitHub release), else its commit's date. */
export function releaseDate(tag, sha) {
  const r = gh(`repos/${REPO}/releases/tags/${encodeURIComponent(tag)}`)
  return r?.published_at || r?.created_at || commitOf(sha)?.date || null
}

/** The file names of a GitHub release ([] when there is none). */
export function releaseAssets(tag) {
  return gh(`repos/${REPO}/releases/tags/${encodeURIComponent(tag)}`)?.assets?.map((a) => a.name) ?? []
}

/**
 * What a desktop build tag says (scripts/desktop-files.mjs parseInfo): its annotated tag's message (run, fingerprint,
 * macOS files), else, for a build from before, its own release. null for an unknown tag.
 */
export function desktopInfo(tag) {
  const ref = gh(`repos/${REPO}/git/ref/tags/${encodeURIComponent(tag)}`)
  if (!ref) return null
  const message = ref.object?.type === 'tag' ? gh(`repos/${REPO}/git/tags/${ref.object.sha}`)?.message ?? '' : ''
  const release = /^Run: \d+/m.test(message) ? null : gh(`repos/${REPO}/releases/tags/${encodeURIComponent(tag)}`)
  return parseInfo(tag, { message, release })
}
const hasMacFiles = (tag) => !!desktopInfo(tag)?.mac
/** The files desktopProblem checks: a build with its macOS files counts as having its dmg. */
const desktopAssets = (tag) => (hasMacFiles(tag) ? ['Taskdesk-arm64.dmg'] : [])

/** Throws when the desktop build of a plan is not the app of its commit (desktopProblem). */
function checkDesktop(builds, sha, older, stable = false) {
  const problem = desktopProblem({ build: builds.desktop, sha, assets: builds.desktop ? desktopAssets(builds.desktop.tag) : [], older, stable })
  if (problem) throw new Error(problem)
}

/** The builds on a commit: the newest iPhone, Android and desktop build whose tag is on or before it. */
export async function buildsOn(sha, tags, phones = ['ios', 'android'], expected = null) {
  const { ios, android, desktop } = buildTags(tags)
  const i = phones.includes('ios') ? await pickBuild(ios.filter((b) => !expected || b.build === expected.ios?.build), (s) => contains(s, sha)) : null
  const a = phones.includes('android') ? await pickBuild(android.filter((b) => !expected || b.versionCode === expected.android?.versionCode), (s) => contains(s, sha)) : null
  const d = await pickBuild(desktop, (s) => contains(s, sha))
  return {
    ios: i ? { build: i.build, version: iosVersionAt(i.sha), tag: i.name, sha: i.sha } : null,
    android: androidInfo(a),
    desktop: d ? { version: d.version, tag: d.name, sha: d.sha } : null,
  }
}

/**
 * An Android build tag as the plan names it: { versionName, versionCode, tag, sha }. An android-b<versionCode> tag has
 * no versionName: it is package.json's version on the build's commit (android-release.yml builds with it).
 */
export function androidInfo(a) {
  if (!a) return null
  let versionName = a.versionName
  if (!versionName) { try { versionName = pkgVersionAt(a.sha) ?? null } catch { versionName = null } }
  return { versionName, versionCode: a.versionCode, tag: a.name, sha: a.sha }
}

/** The commits of the newest `n` desktop builds on the branch that have their macOS files, newest build first. */
function* desktopCommits(desktop, n, branch) {
  const head = commitOf(branch)?.sha
  const seen = new Set()
  for (const d of desktop) {
    if (!head || seen.size >= n) return
    if (seen.has(d.sha) || !contains(d.sha, head)) continue // another branch's build (a hotfix)
    seen.add(d.sha)
    const c = hasMacFiles(d.name) && commitOf(d.sha)
    if (c) yield c
    // Still here: this build is not taken. Said aloud, since the next one is a night older.
    console.error(`Passed over ${d.name} (${d.sha.slice(0, 8)}): ${c ? 'its checks are not green' : 'it has no macOS files'}.`)
  }
}

/**
 * The beta candidate: the newest commit of the branch whose checks are green and that holds the newest edge builds
 * (the newest iPhone and Android build tags). Throws when the newest green commit is older than an edge build.
 * With `desktopOnly` only commits a complete desktop build was made of (the newest `builds` of the branch): those are
 * read from the build tags, since the nightly build can be a hundred merges back by the evening.
 */
export function findCandidate(tags, { limit = 60, builds: newest = 7, desktopOnly = false, branch = BRANCH } = {}) {
  const { ios, android, desktop } = buildTags(tags)
  // On a hotfix release/X.Y branch, edge phone builds live on master and are not ancestors of the release branch.
  const edge = parseReleaseBranch(branch) ? [] : [ios[0], android[0]].filter(Boolean)
  // A promotion takes the app of its own commit (desktopProblem).
  for (const c of desktopOnly ? desktopCommits(desktop, newest, branch) : branchCommits(limit, branch)) {
    const ci = ciOf(c.sha)
    if (ci === 'red') continue
    if (!isGreen(ci)) continue
    const missing = edge.filter((b) => !contains(b.sha, c.sha))
    // With desktopOnly the phone builds may be newer than the newest desktop build (they come from other changes):
    // the phones then take their newest build on or before the commit, and the plan says so.
    if (missing.length && desktopOnly) return { ...c, ci, olderPhones: missing.map((b) => b.name) }
    if (missing.length) throw new Error(`The newest commit with green checks (${c.sha.slice(0, 8)}) is older than the edge build ${missing.map((b) => b.name).join(', ')}: wait for its checks or name a commit.`)
    return { ...c, ci }
  }
  return null
}

const pkgVersionAt = (sha) => JSON.parse(fileAt('package.json', sha) ?? '{}').version

/**
 * The version (CFBundleShortVersionString) of the iPhone build made of a commit: ios/project.yml's MARKETING_VERSION
 * there. testflight.yml builds with package.json's version, and release-lib.test.mjs keeps project.yml equal to it;
 * builds from before #1008 took project.yml's own value, so this is right for both. null when it cannot be read.
 */
export function iosVersionAt(sha) {
  try { return marketingVersionOf(fileAt('ios/project.yml', sha) ?? '') } catch { return null }
}

/**
 * The version bump a stable release leaves open (docs/RELEASING.md, "Version names"): null while package.json on the
 * branch is newer than the newest stable, else { version, stable, reason, pr } with the open pull request of the
 * branch changelog-<stable tag> (promote.mjs changelog), or pr null when none is open.
 */
export function versionBumpState(tags) {
  const names = tags.map((t) => t.name)
  const version = pkgVersionAt(commitOf(BRANCH).sha)
  const reason = versionGap(version, names)
  if (!reason) return null
  const stable = newestStable(names)
  const owner = REPO.split('/')[0]
  const pr = stable ? (gh(`repos/${REPO}/pulls?state=open&head=${owner}:changelog-${stable.tag}`, { jq: '.[] | {number, url: .html_url}' }) ?? [])[0] ?? null : null
  return { version, stable: stable?.tag ?? null, reason, pr }
}

/** Open issues with a label (pull requests left out): { number, title, url, createdAt }. */
export const openIssues = (label) => gh(`repos/${REPO}/issues?labels=${label}&state=open&per_page=100`, { paginate: true, jq: '.[] | select(.pull_request == null) | {number, title, url: .html_url, createdAt: .created_at}' }) ?? []

/** The newest `chat-canary` commit status on `sha`, or null. */
function canaryCommitStatus(sha) {
  const list = gh(`repos/${REPO}/commits/${sha}/statuses?per_page=30`, { jq: '.[] | select(.context == "chat-canary") | {state, description, created_at, updated_at}' }) ?? []
  return list[0] ? { ...list[0], sha } : null
}

/**
 * Evaluates the 24 h chat-canary release gate (docs/RELEASING.md, "Release test strategy") using both the local
 * nightly report (`~/.taskdesk/chat-canary/latest/result.json`, when present) and GitHub's `chat-canary` commit
 * status on `commitSha` or the newest commits of `branch`, plus open `chat-canary` issues.
 */
export function canaryStatus({ branch = BRANCH, commitSha = null, reportPath, maxAgeHours = 24 } = {}) {
  const realHome = process.env.TASKDESK_REAL_HOME || homedir()
  const file = reportPath ?? process.env.CHAT_CANARY_REPORT ?? join(realHome, '.taskdesk', 'chat-canary', 'latest', 'result.json')
  let report = null
  if (file && existsSync(file)) {
    try { report = JSON.parse(readFileSync(file, 'utf8')) } catch {}
  }
  let commitStatus = commitSha ? canaryCommitStatus(commitSha) : null
  if (!commitStatus) {
    // Look back by time, not by count: the merge queue can land dozens of commits a day.
    // A run inside the window tested the branch head of its moment: a commit from inside the window,
    // or the newest one from before it (nothing merged since), so the walk stops after that one.
    const since = Date.now() - maxAgeHours * 3600_000
    for (const c of branchCommitsSince(since, branch)) {
      const older = c.date && Date.parse(c.date) < since
      if (c.sha !== commitSha) {
        commitStatus = canaryCommitStatus(c.sha)
        if (commitStatus) break
      }
      if (older) break
    }
  }
  const issues = openIssues('chat-canary')
  return canaryGate({ report, commitStatus, openIssues: issues, maxAgeHours })
}

/** The extension's files that count (build-chrome-extension.mjs packs chrome-extension/extension). */
export const CHROME_DIR = 'chrome-extension/extension/'

/** The beta store item's id (CHROME_BETA_ID in server/chromestore.ts at the commit): '' while it does not exist. */
const chromeBetaId = (sha) => /CHROME_BETA_ID(?:\s*:\s*string)?\s*=\s*'([a-p]{32})'/.exec(fileAt('server/chromestore.ts', sha) ?? '')?.[1] ?? ''

/**
 * The Chrome extension of a promotion (release-lib chromeItems): { items: [{ item, version, since }], zip }, items
 * empty when no store item gets a new package (the release still carries the file).
 */
export function chromeOn(sha, tags, to, dreamshiftVersion) {
  if (!fileAt(`${CHROME_DIR}manifest.json`, sha)) return null
  const items = chromeItems({
    to, dreamshiftVersion, tags, betaItem: !!chromeBetaId(sha),
    changedSince: (from) => filesBetween(from, sha).some((f) => f.startsWith(CHROME_DIR)),
  })
  return { items, zip: `chrome-extension-${dreamshiftVersion.replace(/^v/, '')}.zip` }
}

/** The changed file names between two commits (GitHub lists up to 300; enough to tell whether a folder changed). */
export const filesBetween = (base, head) => base ? (gh(`repos/${REPO}/compare/${base}...${head}`, { jq: '.files[]?.filename | tojson' }) ?? []) : ['(no earlier release)']

export function releaseNotes(tag) {
  if (!tag) return ''
  return gh(`repos/${REPO}/releases/tags/${encodeURIComponent(tag)}`)?.body ?? ''
}

function channelPhones(builds, previousNotes) {
  const previous = phoneBuildsFromNotes(previousNotes)
  return { ios: builds.ios ?? previous.ios, android: builds.android ?? previous.android }
}

function checkPhoneSelection(builds, phones, version) {
  for (const phone of phones) {
    const build = builds[phone]
    const actual = phone === 'ios' ? build?.version : build?.versionName
    if (actual !== version) throw new Error(`The selected ${phone} needs a build of ${version} on this beta (found ${actual ?? 'none'}).`)
  }
}

/** The plan of a beta promotion (promote.yml): commit, tag, notes and the builds that go to the beta. */
export async function planBeta({ commit, branch, olderDesktop = false, platforms = 'server,desktop', skipCanary = false } = {}) {
  const { branch: ref, releaseBranch: rb } = resolveBranch(branch)
  const tags = allTags()
  const names = tags.map((t) => t.name)
  const warnings = []
  const phones = mobilePlatforms(platforms)
  let target
  if (commit) {
    target = commitOf(commit)
    if (!target) throw new Error(`No commit ${commit}.`)
    const head = commitOf(ref)
    if (!head) throw new Error(`No branch ${ref}.`)
    if (!contains(target.sha, head.sha)) throw new Error(`${commit} is not on ${ref}.`)
    target.ci = ciOf(target.sha)
    if (target.ci === 'red') throw new Error(`The checks of ${target.sha.slice(0, 8)} failed.`)
    if (!isGreen(target.ci)) warnings.push(`The checks of ${target.sha.slice(0, 8)} are ${target.ci}.`)
  } else {
    target = findCandidate(tags, { desktopOnly: true, branch: ref })
    if (!target) throw new Error(`No commit with green checks and a complete desktop build among the newest on ${ref}.`)
    if (phones.length && target.olderPhones) warnings.push(`Newer edge phone builds exist: ${target.olderPhones.join(', ')}.`)
  }
  // On a release/X.Y hotfix branch, ignore newer-minor betas from master and pre-stable X.Y.0 betas from master.
  const scopeNames = rb
    ? names.filter((n) => { const v = /^v/.test(n) ? parseVersion(n) : null; return v && v.major === rb.major && v.minor === rb.minor })
    : names
  const scopeStable = rb ? newestStable(scopeNames) : null
  const last = rb
    ? newestBeta(scopeNames.filter((n) => !scopeStable || compareVersions(n, scopeStable.tag) > 0))
    : newestBeta(trunkTags(scopeNames, pkgVersionAt(target.sha)))
  const lastSha = last ? tags.find((t) => t.name === last.tag).sha : null
  const previousNotes = releaseNotes(last?.tag ?? scopeStable?.tag)
  if (lastSha === target.sha && (!phones.length || releasePlatformChoice(previousNotes) === platforms)) {
    throw new Error(`${target.sha.slice(0, 8)} is already the beta ${last.tag} with this platform selection.`)
  }
  if (lastSha && !contains(lastSha, target.sha)) throw new Error(`${target.sha.slice(0, 8)} is older than the last beta ${last.tag}.`)
  // The beta's version is package.json's at its commit, the version all of its builds show; refused while it is
  // already a stable release (the version bump is not merged yet).
  let version
  try {
    version = betaVersion(pkgVersionAt(target.sha), names, rb ? { releaseBranch: ref } : undefined)
  } catch (e) {
    // Name the open version bump pull request, when there is one (release-status.mjs shows it too).
    const pr = !rb && e.versionGap ? versionBumpState(tags)?.pr : null
    if (pr) e.message = `${e.message} Its pull request: #${pr.number} ${pr.url}`
    throw e
  }
  const tag = `v${version}-beta.${nextBetaNumber(names, version)}`
  const baseSha = lastSha ?? newestStableSha(tags, scopeNames) ?? newestStableSha(tags, names)
  const commits = commitsBetween(baseSha, target.sha)
  const builds = await buildsOn(target.sha, tags, phones)
  checkPhoneSelection(builds, phones, version)
  checkDesktop(builds, target.sha, olderDesktop)
  const canary = canaryStatus({ branch: ref, commitSha: target.sha })
  if (!canary.ok) {
    if (!skipCanary) throw new Error(`Chat canary gate failed: ${canary.reason} Run scripts/chat-canary-nightly.sh or pass skip_canary=true (--skip-canary) after maintainer approval.`)
    warnings.push(`skip_canary: ${canary.reason}`)
  }
  if (builds.desktop && builds.desktop.sha !== target.sha) warnings.push(`older_desktop: the desktop build ${builds.desktop.tag} is from ${builds.desktop.sha.slice(0, 8)}, before this commit.`)
  const chrome = chromeOn(target.sha, tags, 'beta', tag)
  return {
    to: 'beta', canary, chrome, platforms, channelPhones: channelPhones(builds, previousNotes), sha: target.sha, subject: target.subject, date: target.date, ci: target.ci, version, tag, prerelease: true,
    ...(rb ? { branch: ref, hotfix: true } : {}),
    since: last?.tag ?? newestStable(scopeNames)?.tag ?? newestStable(names)?.tag ?? null,
    commits, notes: `${notesFromCommits(commits.map((c) => c.subject))}\n\n${thanksLines(commits.map((c) => c.login))}`, ...builds, warnings,
  }
}

function newestStableSha(tags, names) {
  const s = newestStable(names)
  return s ? tags.find((t) => t.name === s.tag).sha : null
}

/** The plan of a stable promotion: the newest beta (or the beta on `commit`) becomes vX.Y.Z. */
export async function planStable({ commit, branch, olderDesktop = false, skipCanary = false } = {}) {
  const { branch: ref, releaseBranch: rb } = resolveBranch(branch)
  const tags = allTags()
  const names = tags.map((t) => t.name)
  let beta
  if (commit) {
    const c = commitOf(commit)
    if (!c) throw new Error(`No commit ${commit}.`)
    if (rb) {
      const head = commitOf(ref)
      if (!head) throw new Error(`No branch ${ref}.`)
      if (!contains(c.sha, head.sha)) throw new Error(`${commit} is not on ${ref}.`)
    }
    const on = releaseTags(tags.filter((t) => t.sha === c.sha).map((t) => t.name)).filter((t) => t.beta !== null)
    if (!on.length) throw new Error(`${c.sha.slice(0, 8)} was never a beta: promote it to beta first.`)
    beta = on[0]
    if (rb) {
      const bv = parseVersion(beta.version)
      if (bv.major !== rb.major || bv.minor !== rb.minor) throw new Error(`${beta.tag} does not belong to ${ref}.`)
    }
  } else {
    // The newest beta that is 24 h old (2 h for a hotfix on release/X.Y) while no regression is open
    // (docs/RELEASING.md, the release train): the newest beta may be younger than that.
    const stable = newestStable(names)
    const head = rb ? commitOf(ref) : null
    if (rb && !head) throw new Error(`No branch ${ref}.`)
    // From master: a hotfix's beta (release/X.Y, an older minor) is not on master and never its stable.
    const trunk = rb ? null : new Set(trunkTags(names, pkgVersionAt(commitOf(ref).sha)))
    const betas = releaseTags(names)
      .filter((t) => {
        if (t.beta === null) return false
        if (stable && compareVersions(t.version, stable.version) <= 0) return false
        if (!rb) return trunk.has(t.tag)
        const v = parseVersion(t.version)
        if (v.major !== rb.major || v.minor !== rb.minor) return false
        return contains(tags.find((x) => x.name === t.tag).sha, head.sha)
      })
      .map((t) => ({ ...t, date: releaseDate(t.tag, tags.find((x) => x.name === t.tag).sha) }))
    if (!betas.length) throw new Error(rb ? `There is no beta on ${ref} newer than the stable release: promote it to beta first.` : 'There is no beta newer than the stable release: promote to beta first.')
    const pick = pickStableBeta({ betas, stable, regressions: openIssues('regression'), minHours: rb ? 2 : 24 })
    if (!pick.beta) throw new Error(`No beta may become stable: ${pick.reason} Name one with commit=<sha> to promote it anyway.`)
    beta = pick.beta
  }
  const sha = tags.find((t) => t.name === beta.tag).sha
  const tag = `v${beta.version}`
  if (names.includes(tag)) throw new Error(`${tag} exists already.`)
  // A tag never names another version than its commit's builds show.
  const at = pkgVersionAt(sha)
  if (at !== beta.version) throw new Error(`${beta.tag}'s commit ${sha.slice(0, 8)} carries version ${at ?? 'unknown'} (package.json), not ${beta.version}: it cannot become ${tag}. Promote a beta made since its version was ${beta.version}.`)
  const stable = newestStable(names)
  if (stable && compareVersions(beta.version, stable.version) <= 0) throw new Error(`${beta.tag} is not newer than the stable ${stable.tag}.`)
  const c = commitOf(sha)
  const changelogText = fileAt('CHANGELOG.md', sha) ?? ''
  const entries = unreleasedEntries(changelogText).length ? unreleasedEntries(changelogText) : (rb ? changelogSection(changelogText, beta.version) : [])
  const commits = commitsBetween(newestStableSha(tags, names), sha)
  const warnings = []
  const age = hoursSince(releaseDate(beta.tag, sha))
  const minAge = rb ? 2 : 24
  if (age !== null && age < minAge) {
    warnings.push(rb
      ? `The hotfix beta ${beta.tag} is only ${age} h old (the rule is at least 2 hours on beta).`
      : `The beta ${beta.tag} is only ${age} h old (the rule is at least 24 hours, unless it is a hotfix).`)
  }
  const betaNotes = releaseNotes(beta.tag)
  const platforms = releasePlatformChoice(betaNotes)
  const phones = mobilePlatforms(platforms)
  const builds = await buildsOn(sha, tags, phones, phoneBuildsFromNotes(betaNotes))
  checkDesktop(builds, sha, olderDesktop, true)
  checkPhoneSelection(builds, phones, beta.version)
  const canary = canaryStatus({ branch: ref, commitSha: sha })
  if (!canary.ok) {
    if (!skipCanary) throw new Error(`Chat canary gate failed: ${canary.reason} Run scripts/chat-canary-nightly.sh or pass skip_canary=true (--skip-canary) after maintainer approval.`)
    warnings.push(`skip_canary: ${canary.reason}`)
  }
  // Newer betas of the same version would sort below the stable: tag the newest beta again as the next version's first
  // beta, only when its commit carries that version (retagAfterStable).
  const betasWithSha = releaseTags(names).filter((t) => t.beta !== null).map((t) => ({ ...t, sha: tags.find((x) => x.name === t.tag).sha }))
  const re = retagAfterStable({ betas: betasWithSha, version: beta.version, sha, names, versionAt: pkgVersionAt })
  if (re?.blocked) warnings.push(`Newer betas than ${beta.tag} exist: ${re.blocked}`)
  const retag = re && !re.blocked ? { ...re, ...(await buildsOn(re.sha, tags, [])), channelPhones: phoneBuildsFromNotes(releaseNotes(re.from)), platforms: 'server,desktop' } : null
  if (retag) warnings.push(`Newer betas than ${beta.tag} exist: right after ${tag}, ${retag.from}'s commit ${retag.sha.slice(0, 8)} is tagged again as ${retag.tag}, so beta installs keep the newest code.`)
  if (builds.desktop && builds.desktop.sha !== sha) warnings.push(`older_desktop: the desktop build ${builds.desktop.tag} is from ${builds.desktop.sha.slice(0, 8)}, before this commit.`)
  const chrome = chromeOn(sha, tags, 'stable', beta.version)
  return {
    to: 'stable', canary, chrome, platforms, channelPhones: channelPhones(builds, releaseNotes(stable?.tag)), sha, subject: c?.subject, date: c?.date, version: beta.version, tag, prerelease: false, beta: beta.tag, retag,
    ...(rb ? { branch: ref, hotfix: true } : {}),
    since: stable?.tag ?? null, commits, changelog: entries,
    notes: `${entries.length ? entries.join('\n') : notesFromCommits(commits.map((x) => x.subject))}\n\n${thanksLines(commits.map((x) => x.login))}`, ...builds, warnings,
  }
}

/** Plan as text for the job summary and the log. */
export function planText(p, dryRun) {
  const out = [`${dryRun ? 'Dry run: nothing changes.' : 'Promotion'}${p.hotfix ? ` (hotfix from ${p.branch})` : ''} to ${p.to}: ${p.tag} on ${p.sha.slice(0, 8)} "${p.subject ?? ''}"${p.ci ? ` (checks: ${p.ci})` : ''}`]
  out.push(`Commit: ${p.sha}`)
  if (p.beta) out.push(`From the beta ${p.beta}.`)
  if (p.canary) out.push(`Chat canary: ${canarySummary(p.canary)}`)
  out.push(`Service installs on the ${p.to} channel: tag ${p.tag}${p.prerelease ? ' (GitHub pre-release)' : ' (GitHub release, Latest)'}.`)
  out.push(`Platforms: ${p.platforms}`)
  out.push(p.ios ? `iPhone: build ${p.ios.build} (${p.ios.tag}) → ${p.to === 'beta' ? 'TestFlight group "Public Beta" + beta review' : 'the App Store (skipped while the app is not on the App Store yet)'}`
    : 'iPhone: channel stays on its current build.')
  out.push(p.android ? `Android: ${versionLabel(p.android.versionName, p.android.versionCode)} (${p.android.tag}) → Play track ${p.to === 'beta' ? 'beta (open testing)' : 'production'}`
    : 'Android: channel stays on its current build.')
  out.push(p.desktop ? `Desktop app: ${p.desktop.tag} → its files on ${p.tag ?? 'the release'} (the ${p.to} channel)${p.to === 'stable' ? ', the download links and the apt/dnf repositories' : ''}`
    : 'Desktop app: no build on this commit, skipped.')
  const chromeItemsText = (p.chrome?.items ?? []).map((i) => `${i.item === 'beta' ? 'Dreamshift Beta' : 'Dreamshift'} ${i.version}`).join(' and ')
  out.push(chromeItemsText ? `Chrome extension: ${chromeItemsText} → the Chrome Web Store (live once approved); the file ${p.chrome.zip} on the release`
    : 'Chrome extension: unchanged, the store items keep their versions; its package goes on the release too.')
  if (p.to === 'stable' && p.ios) out.push('Check first: the selected iPhone build passed Public Beta review.')
  if (p.to === 'stable' && p.android) out.push('Check first: the selected Android build is live on open testing.')
  if (p.to === 'stable') {
    out.push(p.hotfix
      ? `Then a branch with CHANGELOG "${p.version}" added to ${BRANCH} (leaving ${BRANCH}'s version unchanged), for a pull request.`
      : `Then a branch with CHANGELOG "Unreleased" → "${p.version}" and package.json, ios/project.yml and android/VERSION → the next patch version, for a pull request. Merge it right after the release with queue:hotfix: until then no beta can be made, and once Apple approves ${p.version} it refuses iPhone uploads of ${p.version}.`)
  }
  for (const w of p.warnings ?? []) out.push(`Warning: ${w}`)
  out.push('', `Source notes (${p.commits.length} commit(s) since ${p.since ?? 'the start'}):`, p.notes)
  return out.join('\n')
}

export { hoursSince, parseVersion }
