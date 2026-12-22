// The merge queue's pure parts (scripts/merge-queue/merge-queue.mjs): which checks decide a PR, how a trunk CI run is
// judged, and the queue's order. Nothing here calls GitHub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkState, runVerdict, trunkHealth, trunkHealthOf, trunkCapacity, order, forkWait, reviewedHead, canUpdate, headSources, hasMergeQueue, needsWorkflowScope, PR_FIELDS, CORE_CHECKS, TRUNK_JOBS } from './merge-queue/merge-queue.mjs'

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
