// The merge queue's pure parts (scripts/merge-queue/merge-queue.mjs): which checks decide a PR, how a trunk CI run is
// judged, and the queue's order. Nothing here calls GitHub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkState, runVerdict, trunkHealth, trunkHealthOf, trunkCapacity, order, forkWait, reviewedHead, canUpdate, headSources, hasMergeQueue, needsWorkflowScope, nextBatch, halvesOf, batchStep, stoppedInside, PR_FIELDS, CORE_CHECKS, TRUNK_JOBS } from './merge-queue/merge-queue.mjs'

const run = (name, status = 'COMPLETED', conclusion = 'SUCCESS', startedAt = '2026-12-10T10:00:00Z') =>
  ({ __typename: 'CheckRun', name, status, conclusion, startedAt })
const core = (over = {}) => CORE_CHECKS.map((n) => over[n] ?? run(n))

test('a PR is green only when every core check is there and green', () => {
  assert.deepEqual(checkState(core()), { state: 'green', failed: [] })
  assert.equal(checkState(core().slice(1)).state, 'pending') // one missing
  assert.equal(checkState(core({ 'CI passed': run('CI passed', 'IN_PROGRESS', null) })).state, 'pending')
  assert.deepEqual(checkState(core({ 'CI passed': run('CI passed', 'COMPLETED', 'FAILURE') })), { state: 'red', failed: ['CI passed'] })
  assert.equal(checkState(core({ 'Private data scan': run('Private data scan', 'COMPLETED', 'CANCELLED') })).state, 'red')
  assert.equal(checkState(core({ 'CI passed': run('CI passed', 'COMPLETED', 'SKIPPED') })).state, 'red')
  assert.equal(checkState([]).state, 'pending')
})

test('other checks never block a PR', () => {
  const others = [run('Build and screenshots', 'COMPLETED', 'FAILURE'), run('Desktop app (Windows)', 'IN_PROGRESS', null),
    run('Design audit', 'COMPLETED', 'FAILURE'), run('Dreamshift network (Go)', 'QUEUED', null), { __typename: 'StatusContext', context: 'x', state: 'FAILURE' }]
  assert.equal(checkState([...core(), ...others]).state, 'green')
})

test('several runs of one check count by the newest', () => {
  const old = run('Private data scan', 'COMPLETED', 'CANCELLED', '2026-12-10T09:00:00Z')
  const now = run('Private data scan', 'COMPLETED', 'SUCCESS', '2026-12-10T09:05:00Z')
  assert.equal(checkState([...core().slice(0, 1), now, old]).state, 'green')
  assert.equal(checkState([...core().slice(0, 1), old, { ...now, status: 'IN_PROGRESS', conclusion: null }]).state, 'pending')
})

const job = (name, status = 'completed', conclusion = 'success') => ({ name, status, conclusion })
const coreJobs = (over = {}) => TRUNK_JOBS.map((n) => over[n] ?? job(n))

test('a trunk CI run is judged by its core jobs only', () => {
  assert.equal(runVerdict([...coreJobs(), job('Desktop app (Windows)', 'completed', 'failure'), job('Desktop app (Linux)', 'in_progress', null)]).state, 'green')
  assert.deepEqual(runVerdict(coreJobs({ 'CI passed': job('CI passed', 'completed', 'failure') })), { state: 'red', failed: ['CI passed'] })
  assert.equal(runVerdict(coreJobs({ 'CI passed': job('CI passed', 'completed', 'timed_out') })).state, 'red')
  assert.equal(runVerdict(coreJobs({ 'CI passed': job('CI passed', 'in_progress', null) })).state, 'running')
  assert.equal(runVerdict(coreJobs({ 'CI passed': job('CI passed', 'completed', 'cancelled') })).state, 'none')
  assert.equal(runVerdict(coreJobs().slice(1)).state, 'none')
  // a red core job decides even while another still runs
  assert.equal(runVerdict(['a', 'b'].map((n) => job(n, n === 'a' ? 'completed' : 'in_progress', n === 'a' ? 'failure' : null)), ['a', 'b']).state, 'red')
})

test('trunk health: the newest run whose core jobs decided', () => {
  const r = (id, attempt = 1, status = 'completed') => ({ id, head_sha: `sha${id}`, html_url: `u${id}`, run_attempt: attempt, status })
  const jobs = { 3: coreJobs({ 'CI passed': job('CI passed', 'in_progress', null) }), 2: coreJobs(), 1: coreJobs({ 'CI passed': job('CI passed', 'completed', 'failure') }) }
  assert.equal(trunkHealthOf([r(3, 1, 'in_progress'), r(2), r(1)], (x) => jobs[x.id]).id, 2) // a run in progress is skipped
  assert.equal(trunkHealthOf([r(3, 1, 'in_progress'), r(2), r(1)], (x) => jobs[x.id]).state, 'green')
  const red = trunkHealthOf([r(1)], (x) => jobs[x.id])
  assert.deepEqual([red.state, red.failed, red.done], ['red', ['CI passed'], true])
  // core jobs green while the desktop jobs still run: green before the run has finished
  assert.equal(trunkHealthOf([r(2, 1, 'in_progress')], () => [...coreJobs(), job('Desktop app (Windows)', 'in_progress', null)]).state, 'green')
  assert.equal(trunkHealthOf([r(3, 2, 'in_progress'), r(2)], (x) => jobs[x.id]).state, 'rerunning')
  assert.equal(trunkHealthOf([r(4), r(2)], (x) => (x.id === 4 ? coreJobs({ 'CI passed': job('CI passed', 'completed', 'cancelled') }) : jobs[x.id])).id, 2)
  assert.equal(trunkHealthOf([], () => []).state, 'unknown')
})

const now = Date.parse('2026-12-15T23:32:00Z')

function trunkBacklog(count, results, tip = `sha${count}`) {
  const runs = Array.from({ length: count }, (_, i) => {
    const id = count - i
    return {
      id, head_sha: `sha${id}`, check_suite_node_id: `suite${id}`, status: 'queued', run_attempt: 1,
      created_at: new Date(now - 60_000).toISOString(), ...results[id]?.run,
    }
  })
  const pages = []
  const batches = []
  const request = (url) => {
    if (url.includes('/commits/')) return { sha: tip }
    assert.match(url, /\/workflows\/ci\.yml\/runs\?/)
    const params = new URLSearchParams(url.split('?')[1])
    assert.equal(params.get('event'), 'push')
    assert.equal(params.get('created'), '<=2026-12-15T23:32:00Z')
    const page = Number(params.get('page'))
    const size = Number(params.get('per_page'))
    pages.push(page)
    return { workflow_runs: runs.slice((page - 1) * size, page * size) }
  }
  const query = (_, ids) => {
    batches.push(ids)
    return { nodes: ids.map((id) => {
      const run = runs.find((r) => r.check_suite_node_id === id)
      const result = results[run.id]
      return {
        id, workflowRun: { databaseId: run.id, runAttempt: result?.suiteAttempt ?? run.run_attempt },
        checkRuns: { pageInfo: { hasNextPage: false }, nodes: (result?.jobs ?? []).map((j) => ({
          name: j.name, status: j.status.toUpperCase(), conclusion: j.conclusion?.toUpperCase(),
        })) },
      }
    }) }
  }
  return { health: () => trunkHealth(request, query, now), pages, batches }
}

test('trunk health finds a green run behind 19 queued pushes', () => {
  const backlog = trunkBacklog(20, { 1: { jobs: coreJobs() } })
  const health = backlog.health()
  assert.deepEqual([health.state, health.id, backlog.batches.length], ['green', 1, 1])
})

test('trunk health stops at a newer red run or its queued retry, even beyond the old window', () => {
  const green = { jobs: coreJobs() }
  const failed = { jobs: coreJobs({ 'CI passed': job('CI passed', 'completed', 'failure') }) }
  const retry = { run: { run_attempt: 2 } } // GitHub has not listed the retry's jobs yet
  for (const [result, expected] of [[failed, 'red'], [retry, 'rerunning']]) {
    const health = trunkBacklog(20, { 1: green, 2: result }).health()
    assert.deepEqual([health.state, health.id], [expected, 2])
  }
})

test('trunk health follows pages through a burst of more than 100 queued pushes', () => {
  const backlog = trunkBacklog(121, { 1: { jobs: coreJobs() } })
  const health = backlog.health()
  assert.deepEqual([health.state, health.id], ['green', 1])
  assert.deepEqual(backlog.pages, [1, 2])
  assert.deepEqual(backlog.batches.map((ids) => ids.length), [25, 25, 25, 25, 21])
})

test('a saturated workflow history stops querying and recovers when a newer check finishes', () => {
  const results = { 1: { jobs: coreJobs() } }
  const backlog = trunkBacklog(1101, results)
  assert.deepEqual(backlog.health(), { state: 'unknown', checked: 1000, lookupLimit: true })
  assert.equal(backlog.pages.length, 10)
  results[1090] = { jobs: coreJobs() }
  assert.equal(backlog.health().id, 1090)
})

test('normal merges consume capacity after the last green commit and recover when CI catches up', () => {
  const compare = (ahead, behind = 0) => (url) => {
    assert.match(url, /\/compare\/green\.\.\.[^?]+\?per_page=1$/)
    return { ahead_by: ahead, behind_by: behind }
  }
  assert.deepEqual(trunkCapacity('green', compare(11)), { ahead: 11, available: 1 })
  assert.deepEqual(trunkCapacity('green', compare(12)), { ahead: 12, available: 0 })
  assert.deepEqual(trunkCapacity('green', compare(100)), { ahead: 100, available: 0 })
  assert.deepEqual(trunkCapacity('green', compare(2)), { ahead: 2, available: 10 })
  assert.throws(() => trunkCapacity('green', compare(12, 1)), /not verified as an ancestor/)
  assert.throws(() => trunkCapacity('green', compare(undefined)), /not verified as an ancestor/)
})

test('an old green result only clears the queue if it still describes the branch tip', () => {
  const old = { jobs: coreJobs(), run: { created_at: '2026-12-15T19:00:00Z', status: 'completed' } }
  assert.deepEqual(trunkBacklog(2, { 1: old }).health(), { state: 'unknown', checked: 1 })
  assert.deepEqual(trunkBacklog(1, { 1: old }, 'sha-newer').health(), { state: 'unknown', checked: 1 })
  assert.equal(trunkBacklog(1, { 1: old }).health().state, 'green')
})

test('a check suite from another attempt cannot be skipped in favor of older green jobs', () => {
  const backlog = trunkBacklog(2, { 1: { jobs: coreJobs() }, 2: { run: { run_attempt: 2 }, suiteAttempt: 1 } })
  assert.throws(() => backlog.health(), /run 2, attempt 2/)
})

test('a queued re-run (not started yet) counts over an older cancelled one', () => {
  const cancelled = run('Private data scan', 'COMPLETED', 'CANCELLED', '2026-12-10T09:00:00Z')
  const queued = { ...run('Private data scan', 'QUEUED', null), startedAt: null }
  assert.equal(checkState([...core().slice(0, 1), cancelled, queued]).state, 'pending')
  assert.equal(checkState([...core().slice(0, 1), queued, cancelled]).state, 'pending')
})

test('order: hotfixes first, then by the time the label was added', () => {
  const prs = [
    { number: 1, hotfix: false, queuedAt: '2026-12-10T10:00:00Z' },
    { number: 2, hotfix: true, queuedAt: '2026-12-10T11:00:00Z' },
    { number: 3, hotfix: false, queuedAt: '2026-12-10T09:00:00Z' },
    { number: 4, hotfix: true, queuedAt: '2026-12-10T10:30:00Z' },
    { number: 5, hotfix: false, queuedAt: null },
  ]
  assert.deepEqual(order(prs).map((p) => p.number), [4, 2, 5, 3, 1])
})

test('jobs are read again while the overall run still waits', () => {
  const results = {}
  const backlog = trunkBacklog(1, results)
  assert.equal(backlog.health().state, 'unknown')
  results[1] = { jobs: coreJobs() }
  assert.equal(backlog.health().state, 'green')
})

const forkPr = (over = {}) => ({ fork: true, sha: 'h2', head: 'fix-x', review: 'APPROVED', approvedAt: ['h2'], canModify: true, ...over })

test('a PR from a fork goes in only when its newest commit was approved', () => {
  assert.equal(forkWait(forkPr()), null)
  assert.match(forkWait(forkPr({ review: 'REVIEW_REQUIRED', approvedAt: [] })), /approving review/)
  assert.match(forkWait(forkPr({ review: null })), /approving review/)
  // approved, then the author pushed again: the new commit was not reviewed
  assert.match(forkWait(forkPr({ approvedAt: ['h1'] })), /newest commit/)
  // a PR from this repository keeps the old rules
  assert.equal(forkWait({ fork: false, review: null, approvedAt: [] }), null)
})

test("the queue's own update of an approved fork counts as reviewed, a commit that only looks like one does not", () => {
  const pr = forkPr({ sha: 'm1', approvedAt: ['h1'] })
  assert.equal(reviewedHead(pr, { sha: 'm1', from: 'h1' }), true)
  assert.equal(forkWait(pr, { sha: 'm1', from: 'h1' }), null)
  assert.equal(reviewedHead(pr, { sha: 'm0', from: 'h1' }), false) // the author pushed on top of the queue's commit
  assert.equal(reviewedHead(pr, { sha: 'm1', from: 'h0' }), false) // the queue merged into a commit nobody approved
  assert.equal(reviewedHead(pr, undefined), false) // no record: a "Merge master into … (merge queue)" message proves nothing
  assert.equal(reviewedHead(forkPr({ approvedAt: [null, 'h2'] })), true)
})

test('only reviews by people with write access count for a fork', () => {
  // GitHub lists every reviewer's latest review unless asked for writers only: an approval from an account outside the
  // repository on the newest commit must not pass reviewedHead while an older commit holds a maintainer's approval.
  assert.match(PR_FIELDS, /latestOpinionatedReviews\([^)]*writersOnly: true/)
})

test('the queue pushes to a fork only when the author allows edits by maintainers', () => {
  assert.equal(canUpdate(forkPr()), true)
  assert.equal(canUpdate(forkPr({ canModify: false })), false)
  assert.equal(canUpdate({ fork: false, canModify: false }), true)
})

test('the PR head comes from the pull ref, else from its branch in the repository it lives in', () => {
  assert.deepEqual(headSources({ number: 7, head: 'fix-x', headRepo: 'someone/fork' }, 'org/repo'), [
    { remote: 'origin', ref: 'refs/pull/7/head' },
    { remote: 'https://github.com/someone/fork.git', ref: 'refs/heads/fix-x' },
  ])
  assert.equal(headSources({ number: 7, head: 'fix-x' }, 'org/repo')[1].remote, 'https://github.com/org/repo.git')
})

test("native mode is on exactly when the trunk has GitHub's merge queue", () => {
  assert.equal(hasMergeQueue({ repository: { mergeQueue: { id: 'MQ_1' } } }), true)
  assert.equal(hasMergeQueue({ repository: { mergeQueue: null } }), false)
  assert.equal(hasMergeQueue(null), false)
})

test('the token refusal for workflow files is recognised', () => {
  assert.equal(needsWorkflowScope('enqueue refused: gh: Pull request refusing to allow a Personal Access Token to create or update workflow `.github/workflows/ci.yml` without `workflow` scope'), true)
  assert.equal(needsWorkflowScope('enqueue refused: not mergeable'), false)
})

const min = 60e3
const rdy = (number, readyAt = 0, sha = `s${number}`) => ({ number, sha, readyAt })
const nums = (b) => b && b.prs.map((p) => p.number)

test('a batch starts when the first PR waited long enough or enough are ready, in the queue order', () => {
  const opt = { wait: 10 * min, max: 3 }
  const next = (ready, now) => nextBatch(ready, [], ready, now, opt)
  assert.equal(next([], 99 * min), null)
  assert.equal(next([rdy(1, 5 * min), rdy(2, 8 * min)], 14 * min), null)
  assert.deepEqual(nums(next([rdy(1, 5 * min), rdy(2, 8 * min)], 15 * min)), [1, 2])
  assert.deepEqual(nums(next([rdy(4), rdy(1), rdy(2), rdy(3)], 0)), [4, 1, 2])
})

test('the halves of a failed batch go first and at once, without PRs that left or changed', () => {
  const halves = [{ at: 0, prs: [{ number: 1, sha: 's1' }, { number: 2, sha: 'old' }] }, { at: 0, prs: [{ number: 3, sha: 's3' }] }]
  const all = [rdy(9), rdy(1), rdy(2), rdy(3)]
  const next = nextBatch(all, halves, all, 0)
  assert.deepEqual([nums(next), next.split], [[1], true])
  assert.deepEqual(nums(nextBatch([rdy(3)], halves, [rdy(3)], 0)), [3])
  assert.equal(nextBatch([rdy(9)], halves, [rdy(9)], 0), null)
  assert.deepEqual(halvesOf([1, 2, 3, 4, 5]), [[1, 2, 3], [4, 5]])
  assert.deepEqual(halvesOf([1]), [[1]])
})

test('a half waits a while for its PRs that are queued but not ready right now, then goes without them', () => {
  const halves = [{ at: 0, prs: [{ number: 1, sha: 's1' }, { number: 2, sha: 's2' }] }]
  assert.equal(nextBatch([rdy(1), rdy(9)], halves, [rdy(1), rdy(2), rdy(9)], 9 * min), null)
  assert.deepEqual(nums(nextBatch([rdy(1), rdy(9)], halves, [rdy(1), rdy(2), rdy(9)], 10 * min)), [1])
  assert.deepEqual(nums(nextBatch([rdy(1), rdy(9)], halves, [rdy(1), rdy(9)], 0)), [1]) // #2 left the queue
})

test('a batch lands only when what was tested is what lands', () => {
  const batch = { base: 'm1', at: 0, prs: [{ number: 1, sha: 's1' }, { number: 2, sha: 's2' }] }
  const now = { check: 'green', trunk: 'm1', queued: [rdy(1), rdy(2), rdy(3)], ready: [rdy(1), rdy(2)], ahead: 0, now: 5 * min }
  assert.equal(batchStep(batch, now), 'land')
  assert.equal(batchStep(batch, { ...now, trunk: 'm2' }), 'drop')
  assert.equal(batchStep(batch, { ...now, queued: [rdy(1)] }), 'drop') // one left the queue
  assert.equal(batchStep(batch, { ...now, queued: [rdy(1), rdy(2, 0, 'new')] }), 'drop') // a new commit
  assert.equal(batchStep(batch, { ...now, ready: [rdy(1)] }), 'wait') // GitHub still computes something about #2
  assert.equal(batchStep(batch, { ...now, ahead: 1 }), 'wait') // a hotfix is in GitHub's queue
  assert.equal(batchStep(batch, { ...now, check: 'pending' }), 'wait')
  // Green, but #2 has not been ready for more than 10 minutes: built again without it, unless something is ahead.
  const stuck = { ...now, ready: [rdy(1)], now: 16 * min }
  assert.equal(batchStep({ ...batch, greenAt: 5 * min }, stuck), 'drop')
  assert.equal(batchStep({ ...batch, greenAt: 7 * min }, stuck), 'wait')
  assert.equal(batchStep({ ...batch, greenAt: 5 * min }, { ...stuck, ahead: 1 }), 'wait')
})

test('master is tested again only when it stopped between two PRs of a batch', () => {
  assert.equal(stoppedInside(['t1', 't2', 't3'], 't2'), true)
  assert.equal(stoppedInside(['t1', 't2', 't3'], 't3'), false) // the whole batch landed: tested
  assert.equal(stoppedInside(['t1', 't2', 't3'], 'other'), false) // a full run of GitHub's queue tested it
  assert.equal(stoppedInside(['t1', 't1'], 't1'), false)
})

test('a failed batch: a small one goes one by one, a big one in halves; no result in time counts as failed', () => {
  const of = (n) => ({ base: 'm1', at: 0, prs: Array.from({ length: n }, (_, i) => ({ number: i, sha: `s${i}` })) })
  const at = (n, check, now) => batchStep(of(n), { check, trunk: 'm1', queued: of(n).prs, ready: of(n).prs, ahead: 0, now })
  assert.equal(at(4, 'red', 0), 'alone')
  assert.equal(at(5, 'red', 0), 'halve')
  assert.equal(at(5, 'pending', 89 * min), 'wait')
  assert.equal(at(5, 'pending', 91 * min), 'halve')
  assert.equal(at(9, 'none', 9 * min), 'wait')
  assert.equal(at(9, 'none', 11 * min), 'alone') // no run started: GitHub's queue tests each one
})

// batch-covers.sh with a stand-in for gh that answers from a table (path → text, after --jq).
const covers = (answers) => {
  const dir = mkdtempSync(join(tmpdir(), 'covers-'))
  writeFileSync(join(dir, 'gh'), `#!${process.execPath}
const a = ${JSON.stringify(answers)}
const k = Object.keys(a).find((k) => process.argv[3].includes(k))
if (k === undefined) process.exit(1)
console.log(a[k])
`, { mode: 0o755 })
  return spawnSync('bash', ['scripts/merge-queue/batch-covers.sh', 'c1'],
    { env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'o/r' }, encoding: 'utf8' })
}
const status = (answers) => covers(answers).status

test('a merge_group skips the core jobs only for exactly the files of a batch that passed', () => {
  const ok = { 'git/commits/c1': 't2', 'matching-refs': 'h1 refs/heads/queue-batch/1-2', compare: 't1\nt2', 'actions/workflows': 'success' }
  assert.equal(status(ok), 0)
  assert.match(covers(ok).stdout, /are the whole batch/)
  assert.match(covers({ ...ok, compare: 't2\nt3' }).stdout, /are a state inside the batch/) // ci.yml marks the commit
  assert.equal(status({ ...ok, compare: 't1\nt3' }), 1) // other files
  assert.equal(status({ ...ok, 'actions/workflows': 'failure' }), 1)
  assert.equal(status({ ...ok, 'actions/workflows': '' }), 1) // no push run of this repository
  assert.equal(status({ ...ok, 'matching-refs': '' }), 1) // no batch
  const { compare, ...noCompare } = ok
  assert.equal(status(noCompare), 1) // GitHub did not answer
})
