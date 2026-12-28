#!/usr/bin/env node
// The merge queue for dreamshiftdev/dreamshift (README.md next to this file).
// Sessions no longer merge into the trunk (master) themselves: they label a ready PR `queue` (or `queue:hotfix`), and
// this bot, one process on an always-on server, merges the labelled PRs one after the other and keeps the trunk green.
// Builds and deploys are never cancelled for it: servers update themselves from master, the slow builds run after the
// merge. Repository and trunk: MERGE_QUEUE_REPO, MERGE_QUEUE_TRUNK (defaults below).
//
//   merge-queue.mjs run              the loop (systemd user service taskdesk-merge-queue)
//   merge-queue.mjs once             one pass, then exit
//   merge-queue.mjs status           what the queue sees right now (read-only)
//   merge-queue.mjs inspect <pr>     one PR as the queue sees it (read-only)
//   merge-queue.mjs wait <pr>        for sessions: wait until the PR is merged (exit 0) or blocked (exit 1)
//   merge-queue.mjs pause [reason] | resume | force
//
// No packages: Node 22 and the gh CLI (signed in; its token merges, comments and labels).
// Tests of the pure parts: scripts/merge-queue.test.mjs.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = process.env.MERGE_QUEUE_REPO || 'dreamshiftdev/dreamshift';
const [OWNER, NAME] = REPO.split('/');
const TRUNK = process.env.MERGE_QUEUE_TRUNK || 'master';
export const L = { queue: 'queue', hotfix: 'queue:hotfix', blocked: 'queue:blocked' };
// 30 s between passes. Use bulk queries for trunk jobs because the gh login's API quota is shared.
const TICK_MS = Number(process.env.MERGE_QUEUE_TICK_MS || 30000);
const MAX_MERGES_PER_PASS = 5; // PRs without shared files merged back to back before the trunk CI catches up
const MAX_UNCHECKED_TRUNK_COMMITS = 12;
const TRUNK_RUN_PAGE = 100;
const TRUNK_RUN_PAGES = 10; // GitHub caps filtered workflow-run listings at 1,000 results
const TRUNK_CHECK_BATCH = 25; // most passes only need the newest batch
const TRUNK_LOOKBACK_HOURS = 2;
const STATUS_TITLE = 'Merge queue';
const STATE_DIR = process.env.MERGE_QUEUE_STATE_DIR || join(homedir(), '.local/state/taskdesk-merge-queue');
const STATE_FILE = join(STATE_DIR, 'state.json');
let CLONE_DIR = join(STATE_DIR, 'clone-readonly'); // `run`/`once` use their own clone ('clone'), status/inspect this one
// Files many PRs add their own lines to (the changelog's Unreleased list): GitHub's own conflict check is enough there,
// they do not make a PR wait for an update with the trunk, and a conflict in them is resolved by keeping both sides.
const OVERLAP_IGNORE = new Set(['CHANGELOG.md']);
// The checks that decide a merge: the repository's required checks, the CI core (ci.yml and private-scan.yml). All must
// be there and green. Everything else (iOS, Android, the design audit, the desktop builds, mesh, native) never blocks.
export const CORE_CHECKS = ['CI passed', 'Private data scan'];
// Trunk health: the core jobs of ci.yml's push runs on the trunk (the private data scan is its own workflow).
export const TRUNK_CI = 'ci.yml';
export const TRUNK_JOBS = ['CI passed'];
const PROTECTED = new Set([TRUNK]); // never a PR head (of this repository) the queue updates or merges
// Batches (native mode; README.md, "Batches"): PRs that are ready are tested together once and then handed over.
const BATCHES = process.env.MERGE_QUEUE_BATCHES !== 'off';
const BATCH_WAIT_MS = Number(process.env.MERGE_QUEUE_BATCH_WAIT_MS || 10 * 60e3); // the first ready PR waits this long for others
const BATCH_MAX = 10; // or until this many are ready
const BATCH_ALONE = 4; // a failed batch of at most this many: its PRs go to GitHub's queue one by one, side by side
const BATCH_TIMEOUT_MS = 90 * 60e3; // a batch without a CI result by then counts as failed
const BATCH_PATIENCE_MS = 10 * 60e3; // how long a batch waits for a run to appear, or for a PR that is not ready right now
const BATCH_DROPS = 3; // dropped this often in a row (the trunk kept moving): its PRs go one by one
export const BATCH_PREFIX = 'queue-batch/';
const QUEUE_MERGE = (head) => `Merge ${TRUNK} into ${head} (merge queue`; // the queue's own merge commits

// ---------------------------------------------------------------------------------------------------------------------
// pure parts (tested)

/** 'green' | 'pending' | 'red' (with the failing names), from a commit's check contexts (GraphQL CheckRun / StatusContext).
 * Several runs of one check (a re-run, a PR edit that re-ran the private scan) count by the newest; a queued run
 * (not started yet) is newer than every finished one. */
const when = (c) => c.startedAt || (c.status !== 'COMPLETED' ? '~' : c.completedAt || '');
export function checkState(contexts, names = CORE_CHECKS) {
  const runs = new Map();
  for (const c of contexts || []) {
    if (c.__typename !== 'CheckRun' || !names.includes(c.name)) continue;
    const had = runs.get(c.name);
    if (!had || when(c) >= when(had)) runs.set(c.name, c);
  }
  const failed = [];
  let pending = false;
  for (const name of names) {
    const c = runs.get(name);
    if (!c || c.status !== 'COMPLETED') pending = true;
    else if (c.conclusion !== 'SUCCESS') failed.push(name);
  }
  if (failed.length) return { state: 'red', failed };
  return { state: pending ? 'pending' : 'green', failed };
}

/** One push run of the trunk CI judged by its core jobs only (jobs of its latest attempt):
 * 'green' | 'red' (failed names) | 'running' (a core job not done yet) | 'none' (cancelled or missing: says nothing). */
export function runVerdict(jobs, names = TRUNK_JOBS) {
  const by = new Map();
  for (const j of jobs || []) if (names.includes(j.name)) by.set(j.name, j);
  const failed = [];
  let running = false;
  let none = false;
  for (const name of names) {
    const j = by.get(name);
    if (!j) { none = true; continue; }
    if (j.status !== 'completed') running = true;
    else if (['failure', 'timed_out'].includes(j.conclusion)) failed.push(name);
    else if (j.conclusion !== 'success') none = true; // cancelled, skipped: the run says nothing
  }
  if (failed.length) return { state: 'red', failed };
  if (running) return { state: 'running', failed };
  return { state: none ? 'none' : 'green', failed };
}

/** Trunk health from the newest push runs (newest first) and a job reader: the newest run whose core jobs decided.
 * A run being re-run (attempt > 1) whose core jobs still run counts as 'rerunning'; none found: 'unknown'. */
export function trunkHealthOf(runs, jobsOf) {
  let checked = 0;
  for (const r of runs) {
    const jobs = jobsOf(r);
    checked++;
    const info = { id: r.id, sha: r.head_sha, url: r.html_url, attempt: r.run_attempt, done: r.status === 'completed' };
    const v = runVerdict(jobs);
    if (v.state === 'green' || v.state === 'red') return { ...info, state: v.state, failed: v.failed };
    if (r.run_attempt > 1 && (v.state === 'running' || !info.done)) return { ...info, state: 'rerunning' };
  }
  return { state: 'unknown', checked };
}

/** A PR from a fork is handled like one from this repository, with two more rules: its newest code needs an approving
 * review (outside code: an approval of an older commit is not enough, reviewedHead), and the queue updates its branch
 * only when the author lets maintainers push to it (canUpdate). Returns null (go on) or the step to show while it waits. */
export function forkWait(pr, pushed) {
  if (!pr.fork) return null;
  if (pr.review !== 'APPROVED') return 'waiting for an approving review (a PR from a fork)';
  if (!reviewedHead(pr, pushed)) return 'waiting for a review of its newest commit (a PR from a fork)';
  return null;
}
/** Whether the queue may push to the PR's branch (merge the trunk into it). */
export const canUpdate = (pr) => !pr.fork || !!pr.canModify;

/** Whether the code at the PR's head was reviewed: an approving review on the head commit itself, or the head is the
 * commit the queue pushed itself (`pushed`, from its state file: never the commit's message or author, which anyone can
 * write) on top of an approved commit. Only then does the queue approve a fork's waiting CI runs (GitHub holds them until
 * a maintainer does). */
export function reviewedHead(pr, pushed) {
  const approved = new Set((pr.approvedAt || []).filter(Boolean));
  if (approved.has(pr.sha)) return true;
  return !!pushed && pushed.sha === pr.sha && approved.has(pushed.from);
}

/** The queue's order: `queue:hotfix` first, then by the time the label was added. */
export function order(prs) {
  return [...prs].sort((a, b) => (a.hotfix !== b.hotfix ? (a.hotfix ? -1 : 1) : (a.queuedAt || '').localeCompare(b.queuedAt || '')));
}

const has = (list, p) => list.some((q) => q.number === p.number && q.sha === p.sha);

/** Which PRs go next, from the ready ones in the queue's order ({ number, sha, readyAt }): null (wait for more), or
 * { prs, split } with at most `max` PRs. The halves of a batch that failed or was dropped (`halves`, { prs, at }: `at`
 * is since when it could start) go first; a half waits only for its PRs that are still queued on the same commit
 * (`queued`) but not ready right now, for `patience` at most. PRs that left the queue or got a new commit fall out. */
export function nextBatch(ready, halves, queued, now, { wait = BATCH_WAIT_MS, max = BATCH_MAX, patience = BATCH_PATIENCE_MS } = {}) {
  for (const half of halves) {
    const left = half.prs.filter((h) => has(queued, h));
    const prs = left.map((h) => ready.find((p) => p.number === h.number && p.sha === h.sha)).filter(Boolean);
    if (prs.length < left.length && now - half.at < patience) return null;
    if (prs.length) return { prs, split: true };
  }
  if (!ready.length) return null;
  if (ready.length < max && now - Math.min(...ready.map((p) => p.readyAt)) < wait) return null;
  return { prs: ready.slice(0, max), split: false };
}

/** The two halves of a failed batch: each is tested on its own next. */
export function halvesOf(prs) {
  const mid = Math.ceil(prs.length / 2);
  return [prs.slice(0, mid), prs.slice(mid)].filter((h) => h.length);
}

/** What to do with the batch under test (`check`: 'green' | 'red' | 'pending' | 'none', no run at all):
 * 'drop'   build a new one: master moved, or a PR left the queue or got a new commit (`queued`: { number, sha } of the
 *          PRs that still have the label), so what was tested is not what would land; or it is green, but one of its PRs
 *          has not been ready for too long;
 * 'land'   hand its PRs over; only while all are `ready` and nothing is in GitHub's queue ahead of them;
 * 'halve' | 'alone'  its checks failed: test the halves, or (a small one, or no run ever started) let GitHub's queue
 *          test each PR;
 * 'wait'. */
export function batchStep(batch, { check, trunk, queued, ready, ahead, now }) {
  const all = (list) => batch.prs.every((b) => has(list, b));
  if (trunk !== batch.base || !all(queued)) return 'drop';
  if (check === 'green') {
    if (ahead) return 'wait';
    if (all(ready)) return 'land';
    return now - (batch.greenAt ?? now) > BATCH_PATIENCE_MS ? 'drop' : 'wait';
  }
  if (check === 'none' && now - batch.at > BATCH_PATIENCE_MS) return 'alone';
  if (check === 'red' || now - batch.at > BATCH_TIMEOUT_MS) return batch.prs.length <= BATCH_ALONE ? 'alone' : 'halve';
  return 'wait';
}

/** Whether the trunk stopped inside a batch: its files are those of a state between two of the batch's PRs (`trees`, one
 * per PR), because a later PR was taken out on the way. Only the state with the whole batch was tested. */
export function stoppedInside(trees, tree) {
  return tree !== trees.at(-1) && trees.includes(tree);
}

// ---------------------------------------------------------------------------------------------------------------------
// gh helpers

function gh(args, { input, allowFail = false } = {}) {
  try {
    return execFileSync('gh', args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 32 << 20 });
  } catch (err) {
    if (allowFail) return null;
    const msg = (err.stderr || err.message || '').toString().trim();
    throw new Error(`gh ${args.slice(0, 3).join(' ')}: ${msg}`);
  }
}
const api = (path, opts) => JSON.parse(gh(['api', path], opts) || 'null');
function apiWrite(method, path, body, { allowFail = false } = {}) {
  const out = gh(['api', '-X', method, path, '--input', '-'], { input: JSON.stringify(body || {}), allowFail });
  return out === null ? null : out.trim() ? JSON.parse(out) : {};
}
function graphql(query, vars = {}) {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [k, v] of Object.entries(vars)) args.push(typeof v === 'number' ? '-F' : '-f', `${k}=${v}`);
  return JSON.parse(gh(args)).data;
}

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------------------------------
// state (runs already re-run, blocked PRs, the status issue)

/** Native mode: the trunk has GitHub's merge queue (classic branch protection "Require merge queue" or a ruleset's
 * merge_queue rule; GraphQL `mergeQueue(branch)` is not null for both). The bot then only hands PRs over (enqueue, with
 * the hotfix ahead): GitHub builds the combined state (trunk + the PRs ahead + the PR), runs the core checks on it and
 * merges, so no branch updates, no overlap rule and no unchecked-commit limit are needed. Read every pass, so switching
 * the setting on or off in the repository settings switches the bot too. */
export function hasMergeQueue(data) {
  return !!data?.repository?.mergeQueue?.id;
}
let nativeEntries = 0; // PRs in GitHub's queue at the last read
let lastNative = false; // a failed read keeps the last answer: a hiccup must not switch the mode
function nativeMode() {
  if (process.env.MERGE_QUEUE_NATIVE === 'off') return false;
  const on = process.env.MERGE_QUEUE_NATIVE === 'on';
  try {
    const q = `query($owner:String!,$name:String!,$b:String!){ repository(owner:$owner,name:$name){ mergeQueue(branch:$b){ id entries(first:1){ totalCount } } } }`;
    const data = graphql(q, { owner: OWNER, name: NAME, b: TRUNK });
    lastNative = hasMergeQueue(data);
    nativeEntries = data?.repository?.mergeQueue?.entries?.totalCount ?? 0;
  } catch {}
  return on || lastNative;
}

function loadState() {
  try {
    return { reran: [], blocked: {}, errors: {}, pushed: {}, runsLooked: {}, policyUpdated: {}, enqueued: {}, handOver: {}, ready: {}, halves: [], batch: null, batchErrors: 0, batchDrops: 0, verify: null, ...JSON.parse(readFileSync(STATE_FILE, 'utf8')) };
  } catch {
    return { reran: [], blocked: {}, errors: {}, pushed: {}, runsLooked: {}, policyUpdated: {}, enqueued: {}, handOver: {}, ready: {}, halves: [], batch: null, batchErrors: 0, batchDrops: 0, verify: null, statusIssue: null, lastStatus: '' };
  }
}
function saveState(s) {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STATE_FILE + '.tmp', JSON.stringify(s, null, 2));
  renameSync(STATE_FILE + '.tmp', STATE_FILE);
}

// ---------------------------------------------------------------------------------------------------------------------
// reading GitHub

/** The PR fields the queue reads. Reviews: only those of people with write access (writersOnly), so an approval from an
 * account outside the repository never counts as a review of a fork's newest commit (reviewedHead). */
export const PR_FIELDS = `
  id number title url isDraft isInMergeQueue isCrossRepository baseRefName headRefName headRefOid mergeable author { login }
  maintainerCanModify reviewDecision headRepository { nameWithOwner }
  latestOpinionatedReviews(first: 30, writersOnly: true) { nodes { state commit { oid } } }
  labels(first: 30) { nodes { name } }
  timelineItems(itemTypes: [LABELED_EVENT], last: 30) { nodes { ... on LabeledEvent { createdAt label { name } } } }
  commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: 100) { nodes {
    __typename ... on CheckRun { name status conclusion startedAt completedAt } ... on StatusContext { context state } } } } } } }`;

// One GraphQL call per pass: the open PRs with a queue label (only those matter; a search, so a repository with many
// open PRs loses none) and the status issue with its labels (the control labels).
function snapshot() {
  const q = `query($q:String!,$owner:String!,$name:String!){
    search(query: $q, type: ISSUE, first: 100) { nodes { ... on PullRequest { ${PR_FIELDS} } } }
    repository(owner:$owner,name:$name){ issues(labels: ["merge-queue-status"], states: OPEN, first: 1) {
      nodes { number labels(first: 20) { nodes { name } } } } } }`;
  const search = `repo:${REPO} is:pr is:open label:"${L.queue}","${L.hotfix}"`;
  const d = graphql(q, { q: search, owner: OWNER, name: NAME });
  const issue = d.repository.issues.nodes[0];
  return {
    prs: d.search.nodes.filter((n) => n.number).map(shapePr),
    issue: issue ? { number: issue.number, labels: issue.labels.nodes.map((l) => l.name) } : null,
  };
}
function onePr(number) {
  const q = `query($owner:String!,$name:String!,$n:Int!){ repository(owner:$owner,name:$name){ pullRequest(number:$n){
    state ${PR_FIELDS} } } }`;
  const pr = graphql(q, { owner: OWNER, name: NAME, n: Number(number) }).repository.pullRequest;
  return { ...shapePr(pr), state: pr.state };
}

function shapePr(pr) {
  const labels = pr.labels.nodes.map((l) => l.name);
  const labelledAt = (name) =>
    pr.timelineItems.nodes.filter((e) => e.label?.name === name).map((e) => e.createdAt).sort().pop() || null;
  const commit = pr.commits.nodes[0]?.commit;
  const contexts = commit?.statusCheckRollup?.contexts.nodes || [];
  return {
    id: pr.id,
    inQueue: !!pr.isInMergeQueue, // in GitHub's merge queue (native mode)
    number: pr.number,
    title: pr.title,
    url: pr.url,
    draft: pr.isDraft,
    fork: pr.isCrossRepository,
    base: pr.baseRefName,
    head: pr.headRefName,
    sha: pr.headRefOid,
    mergeable: pr.mergeable, // MERGEABLE | CONFLICTING | UNKNOWN
    author: pr.author?.login,
    headRepo: pr.headRepository?.nameWithOwner || REPO, // a fork's own repository: the queue pushes updates there
    canModify: !!pr.maintainerCanModify,
    review: pr.reviewDecision, // APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | null
    approvedAt: (pr.latestOpinionatedReviews?.nodes || []).filter((r) => r.state === 'APPROVED').map((r) => r.commit?.oid),
    labels,
    queuedAt: [labelledAt(L.hotfix), labelledAt(L.queue)].filter(Boolean).sort().pop() || null,
    checks: checkState(commit?.oid === pr.headRefOid ? contexts : []),
  };
}

const TRUNK_SUITES = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on CheckSuite {
      id
      workflowRun { databaseId runAttempt }
      checkRuns(first: 100, filterBy: { checkType: LATEST }) {
        pageInfo { hasNextPage }
        nodes { name status conclusion }
      }
    }
  }
}`;

function trunkJobs(runs, query) {
  const ids = runs.map((r) => r.check_suite_node_id);
  if (ids.some((id) => !id)) throw new Error('GitHub did not return the trunk CI check suites');
  // Send the input as GraphQL JSON. The shared helper only handles scalar variables.
  const { nodes } = query(TRUNK_SUITES, ids);
  const suites = new Map(nodes.filter(Boolean).map((suite) => [suite.id, suite]));
  return (r) => {
    const suite = suites.get(r.check_suite_node_id);
    if (suite?.workflowRun?.databaseId !== r.id || suite.workflowRun.runAttempt !== r.run_attempt ||
        !Array.isArray(suite.checkRuns?.nodes) || suite.checkRuns.pageInfo?.hasNextPage !== false) {
      throw new Error(`GitHub did not return all jobs for trunk CI run ${r.id}, attempt ${r.run_attempt}`);
    }
    return suite.checkRuns.nodes.map((job) => ({
      name: job.name, status: job.status.toLowerCase(), conclusion: job.conclusion?.toLowerCase(),
    }));
  };
}

function queryTrunkSuites(query, ids) {
  return JSON.parse(gh(['api', 'graphql', '--input', '-'],
    { input: JSON.stringify({ query, variables: { ids } }) })).data;
}

export function trunkHealth(request = api, query = queryTrunkSuites, now = Date.now()) {
  const cutoff = now - TRUNK_LOOKBACK_HOURS * 60 * 60 * 1000;
  const through = new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z');
  let checked = 0;
  for (let page = 1; page <= TRUNK_RUN_PAGES; page++) {
    const params = new URLSearchParams({ branch: TRUNK, event: 'push', created: `<=${through}`, per_page: TRUNK_RUN_PAGE, page });
    const { workflow_runs: runs } = request(`repos/${REPO}/actions/workflows/${TRUNK_CI}/runs?${params}`);
    // On a quiet branch, an older check of the actual tip still applies. An older commit cannot clear newer pushes.
    const oldTip = page === 1 && runs.length > 0 && Date.parse(runs[0].created_at) < cutoff;
    const recent = oldTip ? runs.slice(0, 1) : runs.filter((r) => Date.parse(r.created_at) >= cutoff);
    for (let i = 0; i < recent.length; i += TRUNK_CHECK_BATCH) {
      const batch = recent.slice(i, i + TRUNK_CHECK_BATCH);
      const health = trunkHealthOf(batch, trunkJobs(batch, query));
      if (health.state !== 'unknown') {
        if (oldTip && health.state === 'green' && request(`repos/${REPO}/commits/${TRUNK}`).sha !== health.sha) {
          return { state: 'unknown', checked: 1 };
        }
        return health;
      }
      checked += health.checked;
    }
    if (oldTip || recent.length < TRUNK_RUN_PAGE) return { state: 'unknown', checked };
  }
  return { state: 'unknown', checked, lookupLimit: true };
}

// Count actual commits, including pushes outside the queue and commits whose CI GitHub hasn't listed yet.
// The queue squash-merges, so each successful merge uses one slot.
export function trunkCapacity(sha, request = api) {
  const { ahead_by: ahead, behind_by: behind } =
    request(`repos/${REPO}/compare/${sha}...${encodeURIComponent(TRUNK)}?per_page=1`);
  if (behind !== 0 || !Number.isSafeInteger(ahead) || ahead < 0) {
    throw new Error(`green CI commit ${sha.slice(0, 8)} is not verified as an ancestor of ${TRUNK}`);
  }
  return { ahead, available: Math.max(0, MAX_UNCHECKED_TRUNK_COMMITS - ahead) };
}

// Files the PR changes, and whether the trunk changed any of them since the PR branched off (then the PR gets
// the trunk merged in and runs CI again before it is merged; otherwise it is merged as it is). From the bot's clone:
// GitHub's compare API lists at most 300 files.
function overlapWithTrunk(pr) {
  const git = fetchFor(pr);
  const base = git('merge-base', `origin/${TRUNK}`, pr.sha).trim();
  const behind = Number(git('rev-list', '--count', `${base}..origin/${TRUNK}`).trim());
  if (!behind) return { behind: 0, overlap: [] };
  const names = (from, to) => git('diff', '--name-only', '--no-renames', from, to).split('\n').filter(Boolean);
  const trunkSet = new Set(names(base, `origin/${TRUNK}`));
  return { behind, overlap: names(base, pr.sha).filter((f) => trunkSet.has(f) && !OVERLAP_IGNORE.has(f)) };
}

let who = null;
function identity() {
  if (!who) {
    const u = api('user');
    who = ['-c', `user.name=${u.login}`, '-c', `user.email=${u.id}+${u.login}@users.noreply.github.com`];
  }
  return who;
}

// The bot's own clone (blobless), with the trunk fetched. Returns a git runner for it.
function fetchTrunk() {
  const dir = CLONE_DIR;
  // Pushes sign in with the gh login, whatever the user's own git credential setup is.
  // The queue's merge commits carry the gh login's no-reply address.
  const auth = ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', ...identity()];
  const git = (...args) => execFileSync('git', [...auth, '-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  try {
    git('rev-parse', '--git-dir');
  } catch {
    mkdirSync(STATE_DIR, { recursive: true });
    execFileSync('git', [...auth, 'clone', '--quiet', '--filter=blob:none', '--no-checkout', `https://github.com/${REPO}.git`, dir], { stdio: 'ignore' });
  }
  git('remote', 'set-url', 'origin', `https://github.com/${REPO}.git`);
  git('fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${TRUNK}:refs/remotes/origin/${TRUNK}`);
  return git;
}
// The same with the PR's head as refs/mq/head.
function fetchFor(pr) {
  const git = fetchTrunk();
  let first = null;
  for (const { remote, ref } of headSources(pr)) {
    try {
      git('fetch', '--quiet', '--no-tags', remote, `+${ref}:refs/mq/head`);
      return git;
    } catch (err) {
      first ||= err;
    }
  }
  throw first;
}

// Where the PR's head is fetched from, in order: GitHub's pull ref, then the branch in the repository it lives in
// (GitHub sometimes never makes refs/pull/N/head for a PR). Callers check refs/mq/head is still pr.sha.
export function headSources(pr, repo = REPO) {
  return [
    { remote: 'origin', ref: `refs/pull/${pr.number}/head` },
    { remote: `https://github.com/${pr.headRepo || repo}.git`, ref: `refs/heads/${pr.head}` },
  ];
}

// The control: the repository variable MERGE_QUEUE ('' | 'pause <reason>' | 'force'), else the labels `merge-queue:pause`
// / `merge-queue:force` on the status issue (for a gh login that may not read variables, e.g. a GitHub App's user
// token: 403). Only "not found" or "not allowed" means unset; any other error ends the pass (nothing merged).
const CTL = { pause: 'merge-queue:pause', force: 'merge-queue:force' };
function statusIssue() {
  return api(`repos/${REPO}/issues?state=open&labels=merge-queue-status&per_page=5`)[0] || null;
}
let varReadable = true; // false once the login was refused: no REST call per pass for it after that
function control(labels) {
  let v = '';
  if (varReadable) {
    try {
      v = JSON.parse(gh(['api', `repos/${REPO}/actions/variables/MERGE_QUEUE`])).value.trim();
    } catch (err) {
      if (/Resource not accessible by integration/.test(err.message)) varReadable = false;
      else if (!/HTTP 404/.test(err.message)) throw err;
    }
  }
  if (v.startsWith('pause')) return v; // a pause always wins
  if (labels.includes(CTL.pause)) return `pause (label ${CTL.pause} on the status issue)`;
  return v || (labels.includes(CTL.force) ? 'force' : '');
}

// ---------------------------------------------------------------------------------------------------------------------
// writing GitHub

function comment(number, body) {
  apiWrite('POST', `repos/${REPO}/issues/${number}/comments`, { body });
}
function addLabels(number, labels) {
  apiWrite('POST', `repos/${REPO}/issues/${number}/labels`, { labels });
}
function removeLabel(number, label) {
  try {
    gh(['api', '-X', 'DELETE', `repos/${REPO}/issues/${number}/labels/${encodeURIComponent(label)}`]);
  } catch (err) {
    if (!/HTTP 404/.test(err.message)) throw err; // the label was not there
  }
}
function block(pr, why, state) {
  log(`#${pr.number} blocked: ${why}`);
  addLabels(pr.number, [L.blocked]);
  removeLabel(pr.number, L.queue);
  removeLabel(pr.number, L.hotfix);
  if (state) state.blocked[pr.number] = new Date().toISOString();
  const again = pr.fork
    ? 'Thanks for the PR! Push the fix to your branch, and a maintainer puts it back in the queue.'
    : `Fix it on the branch, then add the \`${pr.labels.includes(L.hotfix) ? L.hotfix : L.queue}\` label again (\`gh pr edit ${pr.number} --add-label ${L.queue}\`).`;
  comment(pr.number, `**Merge queue: taken out of the queue.** ${why}\n\n${again}`);
}

// ---------------------------------------------------------------------------------------------------------------------
// one pass

async function pass(state, { dryRun = false } = {}) {
  const snap = snapshot();
  const ctl = control(snap.issue?.labels || []); // '' | 'pause …' | 'force'
  const prs = snap.prs;
  if (snap.issue && !state.statusIssue) state.statusIssue = snap.issue.number;
  const status = { at: new Date().toISOString(), hold: null, queue: [], notes: [] };

  // A label `queue` added again after a block (later than the block) clears the block.
  for (const pr of prs) {
    if (!pr.labels.includes(L.blocked) || !(pr.labels.includes(L.queue) || pr.labels.includes(L.hotfix))) continue;
    if (state.blocked[pr.number] && (pr.queuedAt || '') <= state.blocked[pr.number]) continue;
    if (!dryRun) {
      removeLabel(pr.number, L.blocked);
      delete state.blocked[pr.number];
    }
    pr.labels = pr.labels.filter((l) => l !== L.blocked);
  }

  // Trunk health (non-native mode only; in native mode GitHub's merge queue runs the core checks on the combined state
  // before advancing the trunk, so push runs on the trunk never hold enqueuing): the newest push run of CI on the trunk
  // whose core jobs decided. Red holds normal merges (hotfixes still go, so the fix can land). A red run is re-run once,
  // when it has finished (a flaky runner should not stop everyone; GitHub re-runs only finished runs).
  const native = nativeMode();
  if (native) status.notes.push("GitHub's merge queue builds and merges: the bot hands PRs over once their own checks are green");
  let ci;
  let capacity;
  let healthUnavailable = false;
  if (!native) {
    try {
      ci = trunkHealth();
      if (ci.state === 'green') {
        capacity = trunkCapacity(ci.sha);
        status.notes.push(`${capacity.ahead}/${MAX_UNCHECKED_TRUNK_COMMITS} commits after the last green core check: ${ci.url}`);
      }
    } catch (err) {
      healthUnavailable = true;
      status.hold = `could not verify ${TRUNK} CI: ${err.message.split('\n')[0].slice(0, 220)}`;
    }
    if (ci?.state === 'red' && ci.attempt === 1 && !state.reran.includes(ci.id) && !dryRun) {
      if (ci.done) {
        if (gh(['run', 'rerun', String(ci.id), '--failed', '-R', REPO], { allowFail: true }) !== null) {
          state.reran = [...state.reran.slice(-50), ci.id];
          status.notes.push(`${TRUNK} CI failed (${ci.failed.join(', ')}), re-running it once: ${ci.url}`);
        }
      } else status.notes.push(`${TRUNK} CI failed (${ci.failed.join(', ')}); re-run once when the run has finished: ${ci.url}`);
    }
    if (ci?.state === 'red') status.hold = `${TRUNK} CI is red (${ci.failed.join(', ')}): ${ci.url}`;
    if (ci?.state === 'rerunning') status.hold = `${TRUNK} CI is being re-run: ${ci.url}`;
    if (ci?.state === 'unknown') {
      status.hold = `no current ${TRUNK} CI result in ${ci.checked} checked runs${ci.lookupLimit ? ' (lookup limit reached)' : ''}`;
    }
    if (capacity?.available === 0) status.hold = `waiting for ${TRUNK} core checks (unchecked commit limit reached)`;
  }
  const paused = ctl.startsWith('pause');
  if (paused) status.hold = `paused by hand (repo variable MERGE_QUEUE: "${ctl}")`;
  else if (ctl === 'force' && status.hold && !healthUnavailable && !capacity) {
    status.notes.push(`ignoring: ${status.hold} (MERGE_QUEUE=force)`);
    status.hold = null;
  }

  const queued = order(
    prs
      .filter((p) => p.base === TRUNK && !p.draft && (p.labels.includes(L.queue) || p.labels.includes(L.hotfix)))
      .map((p) => ({ ...p, hotfix: p.labels.includes(L.hotfix) })),
  );

  // One PR's error (a fetch, a refused merge, a failed label call) never stops the PRs behind it: it is noted, and
  // after MAX_ERRORS passes in a row on the same head commit the PR is taken out with the error.
  const merged = { n: 0 };
  const ready = []; // native mode with batches: PRs that could be handed over now, in order
  const open = new Set(prs.map((p) => p.number));
  for (const n of Object.keys(state.enqueued)) if (!open.has(Number(n))) delete state.enqueued[n];
  try {
    for (const pr of queued) {
      const entry = { pr: pr.number, title: pr.title, hotfix: pr.hotfix, step: '' };
      status.queue.push(entry);
      try {
        step(pr, entry, { state, status, paused, healthUnavailable, capacity, dryRun, merged, native, ready });
        if (ready.at(-1)?.pr !== pr) delete state.errors[pr.number]; // a ready PR's errors come from runBatches
      } catch (err) {
        failed(pr, entry, err, { state, dryRun });
      }
    }
    if (native && BATCHES) runBatches(ready, { queued, state, status, dryRun, paused });
  } finally {
    if (!dryRun) updateStatusIssue(state, status);
  }
  return status;
}

const MAX_ERRORS = 3;
// Notes an error of one PR; after MAX_ERRORS in a row on the same head commit it is taken out with the error.
function failed(pr, entry, err, { state, dryRun }) {
  const why = err.message.split('\n')[0].slice(0, 300);
  const e = state.errors[pr.number]?.sha === pr.sha ? state.errors[pr.number] : { sha: pr.sha, n: 0 };
  e.n++;
  state.errors[pr.number] = e;
  entry.step = `error (${e.n}/${MAX_ERRORS}): ${why}`;
  log(`#${pr.number}: ${entry.step}`);
  if (e.n >= MAX_ERRORS && !dryRun) {
    delete state.errors[pr.number];
    try { block(pr, `The queue failed ${MAX_ERRORS} times on ${pr.sha.slice(0, 8)}: ${why}`, state); } catch {}
  }
}
const GRACE_MS = 120e3; // GitHub shows a PR in its queue within seconds; a PR missing after this was taken out

function step(pr, entry, { state, status, paused, healthUnavailable, capacity, dryRun, merged, native, ready }) {
  if (pr.labels.includes(L.blocked)) return (entry.step = 'blocked');
  if (!pr.fork && PROTECTED.has(pr.head)) return (entry.step = 'not handled (protected branch): merge by hand');
  if (native && pr.inQueue) return (entry.step = "in GitHub's merge queue");
  if (paused) return (entry.step = 'paused');
  if (healthUnavailable) return (entry.step = 'waiting for trunk CI information');
  const waitFork = forkWait(pr, state.pushed[pr.number]);
  if (waitFork) return (entry.step = waitFork);
  if (!pr.hotfix) {
    if (capacity && merged.n >= capacity.available) {
      status.hold = `waiting for ${TRUNK} core checks (unchecked commit limit reached)`;
      return (entry.step = 'waiting for trunk CI capacity');
    }
    if (status.hold) return (entry.step = 'held');
  }
  if (merged.n >= MAX_MERGES_PER_PASS) return (entry.step = 'next pass');
  if (pr.mergeable === 'CONFLICTING') {
    if (!canUpdate(pr)) {
      entry.step = 'conflict (fork, maintainers may not push): taken out';
      if (!dryRun) block(pr, `It conflicts with \`${TRUNK}\`. Rebase it on \`${TRUNK}\`, resolve, push.`, state);
      return;
    }
    entry.step = `conflict: merging ${TRUNK} into the branch`;
    if (!dryRun) updateBranch(pr, `It conflicts with \`${TRUNK}\`.`, state);
    return;
  }
  if (pr.mergeable !== 'MERGEABLE') return (entry.step = 'GitHub still computing mergeability');
  if (pr.checks.state === 'red') {
    entry.step = `checks red: ${pr.checks.failed.join(', ')}`;
    if (!dryRun) block(pr, `Checks failed on ${pr.sha.slice(0, 8)}: ${pr.checks.failed.join(', ')}.`, state);
    return;
  }
  if (pr.checks.state === 'pending') {
    entry.step = 'waiting for checks';
    // GitHub holds a fork's workflow runs until a maintainer approves them: the queue does, for reviewed code only.
    if (pr.fork && !dryRun) {
      const n = approveForkRuns(pr, state);
      if (n) entry.step = `waiting for checks (approved ${n} CI run${n > 1 ? 's' : ''} of the fork)`;
    }
    return;
  }

  if (native) {
    // Handed over before on this commit and no longer in the queue: GitHub took it out (the combined state failed or
    // conflicted). Taken out here too, so a PR does not loop through the queue.
    const handed = state.enqueued[pr.number];
    if (handed?.sha === pr.sha && Date.now() - handed.at < GRACE_MS) return (entry.step = "handed over to GitHub's merge queue");
    if (handed?.sha === pr.sha) {
      entry.step = "removed from GitHub's merge queue: taken out";
      if (!dryRun) {
        delete state.enqueued[pr.number];
        block(pr, `GitHub's merge queue removed it: the checks on the combined state (${TRUNK} plus the PRs ahead plus this one) failed or it no longer merges cleanly. See the PR's checks and the queue entry, fix the branch, push, add \`queue\` again.`, state);
      }
      return;
    }
    // A hotfix goes at once; a PR that changes workflow files goes alone (the bot's login may not push those).
    if (BATCHES && !pr.hotfix && state.handOver[pr.number] !== pr.sha) {
      ready.push({ pr, entry });
      return;
    }
    handOver(pr, entry, { state, dryRun });
    return;
  }
  const { behind, overlap } = overlapWithTrunk(pr);
  if (overlap.length && !canUpdate(pr)) {
    entry.step = `behind ${TRUNK} with shared files (fork, maintainers may not push): taken out`;
    if (!dryRun) block(pr, `\`${TRUNK}\` changed files this PR changes too (${overlap.slice(0, 5).join(', ')}), and the queue may not push to the branch. Rebase it on \`${TRUNK}\` and push (or allow edits by maintainers).`, state);
    return;
  }
  if (overlap.length) {
    entry.step = `updating with ${TRUNK} (overlaps: ${overlap.slice(0, 3).join(', ')}${overlap.length > 3 ? ', …' : ''})`;
    if (!dryRun) updateBranch(pr, `\`${TRUNK}\` changed files this PR changes too (${overlap.slice(0, 5).join(', ')}).`, state);
    return;
  }
  entry.step = behind ? `merging (${behind} behind, no shared files)` : 'merging';
  if (dryRun) return;
  try {
    mergePr(pr); // throws when GitHub refuses: counted as an error of this PR
  } catch (err) {
    // A long-behind branch can miss a check the trunk's rules require now ("the base branch policy prohibits the
    // merge"): the trunk merged in once runs every check fresh. Done once per head commit, then it counts as an error.
    if (!/base branch policy/.test(err.message) || !canUpdate(pr) || state.policyUpdated[pr.number] === pr.sha) throw err;
    state.policyUpdated[pr.number] = pr.sha;
    entry.step = `merge refused by the branch rules: merging ${TRUNK} into the branch for fresh checks`;
    updateBranch(pr, 'GitHub refused the merge (the base branch policy).', state);
    return;
  }
  merged.n++;
  entry.step = 'merged';
  const sha = api(`repos/${REPO}/pulls/${pr.number}`, { allowFail: true })?.merge_commit_sha;
  if (sha) entry.step = `merged as ${sha.slice(0, 8)}`;
  log(`#${pr.number} ${entry.step}: ${pr.title}`);
  delete state.errors[pr.number];
  delete state.pushed[pr.number];
  delete state.runsLooked[pr.number];
  delete state.policyUpdated[pr.number];
}

// Native mode: hands one PR to GitHub's merge queue.
function handOver(pr, entry, { state, dryRun }) {
  entry.step = pr.hotfix ? "handing over to GitHub's merge queue (ahead)" : "handing over to GitHub's merge queue";
  if (dryRun) return;
  try {
    enqueue(pr);
  } catch (err) {
    // GitHub refuses a token without the `workflow` scope for a PR that changes .github/workflows. The bot's login
    // may be such a token: a person (or agent) whose login has the scope hands the PR over: `merge-queue.mjs enqueue <pr>`.
    if (!needsWorkflowScope(err.message)) throw err;
    entry.step = 'changes workflow files: hand it to the queue with `merge-queue.mjs enqueue <pr>` (a login with the workflow scope)';
    if (!state.handOver[pr.number] || state.handOver[pr.number] !== pr.sha) {
      state.handOver[pr.number] = pr.sha;
      comment(pr.number, `**Merge queue:** this PR changes workflow files, and the bot's GitHub login may not hand those to the merge queue. Someone with the \`workflow\` scope runs \`node scripts/merge-queue/merge-queue.mjs enqueue ${pr.number}\` (the label \`queue\` stays; the bot waits).`);
    }
    return;
  }
  state.enqueued[pr.number] = { sha: pr.sha, at: Date.now() };
  nativeEntries++; // a batch behind it in the same pass waits for it
  delete state.errors[pr.number];
  log(`#${pr.number} handed over to GitHub's merge queue: ${pr.title}`);
}

// ---------------------------------------------------------------------------------------------------------------------
// batches (native mode)
//
// GitHub's merge queue runs the full CI once per PR. So the bot first merges the ready PRs on top of the trunk in its
// clone, one commit each as GitHub's squash merge makes them, pushes that as queue-batch/<n> and lets ci.yml test it
// once. Green: it hands the PRs over in the same order, and ci.yml skips the core jobs of a merge_group whose files are
// exactly one of the batch's states (batch-covers.sh). GitHub still does every merge and needs the required checks; when
// anything differs, its run is simply a full one.

function runBatches(ready, { queued, state, status, dryRun, paused }) {
  const now = Date.now();
  // Since when each PR is ready, per head commit. Kept while it is queued: GitHub computes "mergeable" anew after every
  // merge, and a PR that waited does not start over for it.
  const since = {};
  for (const p of queued) if (state.ready[p.number]?.sha === p.sha) since[p.number] = state.ready[p.number];
  for (const { pr } of ready) since[pr.number] ??= { sha: pr.sha, at: now };
  if (!dryRun) state.ready = since;
  const list = ready.map((r) => ({ ...r, number: r.pr.number, sha: r.pr.sha, readyAt: since[r.pr.number].at }));
  // The batch's PRs that are ready, in the batch's order.
  const members = () => (state.batch?.prs || []).map((b) => list.find((r) => r.number === b.number)).filter(Boolean);
  const show = (rows, text) => { for (const r of rows) r.entry.step = text; };
  const give = (rows) => {
    for (const r of rows) {
      try { handOver(r.pr, r.entry, { state, dryRun }); } catch (err) { failed(r.pr, r.entry, err, { state, dryRun }); }
    }
  };
  show(list, 'ready: waits for the next batch');
  if (paused) return;
  if (state.verify && verifying(state, status, now, dryRun)) return show(list, 'held');

  if (state.batch?.landing) {
    // Handed over: the branch stays until GitHub is done with its PRs, their merge_group runs look it up.
    if (nativeEntries > 0 || now - state.batch.landing < GRACE_MS) {
      status.notes.push(`batch ${state.batch.branch} is landing (${state.batch.prs.length} PRs)`);
      return;
    }
    if (dryRun) return;
    const { trunk, tree } = batchCheck(state.batch.sha);
    if (stoppedInside(state.batch.trees, tree)) {
      try {
        startVerify(state, trunk, state.batch.base);
        state.batchErrors = 0;
      } catch (err) {
        state.batchErrors = (state.batchErrors || 0) + 1;
        log(`could not test ${TRUNK} on its own (${state.batchErrors}/${MAX_ERRORS}): ${err.message.split('\n')[0]}`);
        if (state.batchErrors < MAX_ERRORS) return; // the next pass tries again
        state.batchErrors = 0; // the next batch tests these files too
      }
    }
    dropBatch(state);
    if (state.verify) return show(list, 'held');
  }
  if (state.batch) {
    const { check, url, trunk } = batchCheck(state.batch.sha);
    if (check === 'green') state.batch.greenAt ??= now;
    const todo = batchStep(state.batch, { check, trunk, queued, ready: list, ahead: nativeEntries, now });
    status.notes.push(`batch ${state.batch.branch} (${state.batch.prs.map((p) => `#${p.number}`).join(', ')}): ${check}${url ? `, ${url}` : ''}`);
    show(members(), `in batch ${state.batch.branch}: ${['pending', 'none'].includes(check) ? 'being tested' : check}`);
    if (todo === 'wait' || dryRun) return;
    log(`batch ${state.batch.branch}: ${check}, ${todo}`);
    if (todo === 'land') {
      state.batch.landing = now;
      saveState(state); // a restart between here and the end of the pass still knows that this batch is landing
      return give(members());
    }
    if (todo === 'halve') state.halves = [...halvesOf(state.batch.prs).map((prs) => ({ prs })), ...state.halves];
    // A half that was dropped stays a half: with other PRs again, the one that broke it could hide for good.
    if (todo === 'drop' && state.batch.split) state.halves = [{ prs: state.batch.prs }, ...state.halves];
    state.batchDrops = todo === 'drop' ? (state.batchDrops || 0) + 1 : 0;
    const rows = members();
    dropBatch(state);
    if (todo === 'alone' || state.batchDrops >= BATCH_DROPS) {
      state.batchDrops = 0;
      return give(rows);
    }
  }

  // GitHub's queue empties first (a hotfix, a PR that went alone): a batch is built on the trunk it lands on.
  if (nativeEntries > 0 || dryRun) return;
  state.halves = state.halves.filter((h) => h.prs.some((p) => has(queued, p)));
  if (state.halves[0]) state.halves[0].at ??= now;
  // After a merge GitHub computes "mergeable" for every PR again: without this, the first one done would go alone.
  const settling = queued.some((p) => since[p.number] && p.mergeable === 'UNKNOWN');
  state.settling = settling ? state.settling || now : null;
  if (settling && now - state.settling < BATCH_PATIENCE_MS) return;
  const next = nextBatch(list, state.halves, queued, now);
  if (!next) return;
  const taken = () => { state.halves = state.halves.filter((h) => !next.prs.some((n) => has(h.prs, n))); };
  if (next.prs.length === 1) return taken(), give(next.prs);
  try {
    const built = buildBatch(next.prs, { state, give, split: next.split });
    taken(); // not before: after an error a half is tried again as that half
    state.batchErrors = 0;
    if (!built) return;
    show(members(), `in batch ${state.batch.branch}: being tested`);
  } catch (err) {
    // Never hold the queue for a batch that cannot be built: after MAX_ERRORS tries these PRs go one by one.
    state.batchErrors = (state.batchErrors || 0) + 1;
    status.notes.push(`could not build a batch (${state.batchErrors}/${MAX_ERRORS}): ${err.message.split('\n')[0].slice(0, 220)}`);
    log(status.notes.at(-1));
    if (state.batchErrors >= MAX_ERRORS) {
      state.batchErrors = 0;
      taken();
      give(next.prs);
    }
  }
}

/** The CI result of a pushed branch, 'green' | 'red' | 'pending' | 'none' (no job at all yet; 'CI passed' only: the
 * private data scan runs per PR), and the trunk's commit and files (tree) now. */
function batchCheck(sha) {
  const q = `query($owner:String!,$name:String!,$sha:GitObjectID!,$ref:String!){ repository(owner:$owner,name:$name){
    ref(qualifiedName:$ref){ target { oid ... on Commit { tree { oid } } } }
    object(oid:$sha){ ... on Commit { statusCheckRollup { contexts(first: 100) { nodes {
      __typename ... on CheckRun { name status conclusion startedAt completedAt detailsUrl } } } } } } } }`;
  const repo = graphql(q, { owner: OWNER, name: NAME, sha, ref: `refs/heads/${TRUNK}` }).repository;
  const nodes = repo.object?.statusCheckRollup?.contexts.nodes || [];
  const check = nodes.length ? checkState(nodes, ['CI passed']).state : 'none';
  return { check, tree: repo.ref.target.tree.oid, url: nodes.find((n) => n.name === 'CI passed')?.detailsUrl, trunk: repo.ref.target.oid };
}

/** Merges the PRs one after the other on top of the trunk and pushes the result as a batch branch; true when one is
 * being tested. A PR that conflicts with the ones before it stays out (the next batch takes it, or the bot updates its
 * branch once the others landed); one that changes workflow files goes to GitHub's queue alone. */
function buildBatch(items, { state, give, split }) {
  const git = fetchFor(items[0].pr);
  const base = git('rev-parse', `refs/remotes/origin/${TRUNK}`).trim();
  let tip = base;
  const took = [];
  const trees = [];
  for (const item of items) {
    const { pr } = item;
    fetchFor(pr);
    if (git('rev-parse', 'refs/mq/head').trim() !== pr.sha) continue; // the branch moved: next pass
    const from = git('merge-base', base, pr.sha).trim();
    if (git('diff', '--name-only', '--no-renames', from, pr.sha).split('\n').some((f) => f.startsWith('.github/workflows/'))) {
      give([item]);
      if (state.enqueued[pr.number]?.sha === pr.sha) return false; // it moves the trunk: the batch is built after it
      continue;
    }
    let tree;
    try {
      tree = git('merge-tree', '--write-tree', '--no-messages', tip, pr.sha).trim();
    } catch (err) {
      if (err.status === 1) continue; // conflicts with a PR ahead of it
      throw err;
    }
    // One commit per PR. Not with the PR's own messages: a "[skip ci]" in one would leave the batch without a run.
    tip = git('commit-tree', tree, '-p', tip, '-m', `Batch: #${pr.number}`).trim();
    took.push(item);
    trees.push(tree);
  }
  if (took.length < 2) {
    give(took);
    return false;
  }
  // Left over from a bot that stopped halfway: no batch is under test now.
  for (const { ref } of api(`repos/${REPO}/git/matching-refs/heads/${BATCH_PREFIX}`)) deleteBranch(ref.replace('refs/heads/', ''));
  const branch = `${BATCH_PREFIX}${new Date().toISOString().slice(0, 19).replace(/\D/g, '')}-${took.length}`;
  git('push', '--quiet', 'origin', `${tip}:refs/heads/${branch}`);
  state.batch = { branch, sha: tip, base, trees, split, prs: took.map((t) => ({ number: t.number, sha: t.sha })), at: Date.now() };
  log(`batch ${branch} (${tip.slice(0, 8)}): ${took.map((t) => `#${t.number}`).join(', ')}`);
  return true;
}

function deleteBranch(branch) {
  gh(['api', '-X', 'DELETE', `repos/${REPO}/git/refs/heads/${branch}`], { allowFail: true });
}
function dropBatch(state) {
  deleteBranch(state.batch.branch);
  state.batch = null;
}

/** Tests the trunk as it is now: its files in a new commit (GitHub's checks on the trunk's own commit are the short ones
 * of its merge_group) on top of the batch's `base`, so ci.yml sees what landed since, on a branch of its own. */
function startVerify(state, trunk, base) {
  const git = fetchTrunk();
  const sha = git('commit-tree', `${trunk}^{tree}`, '-p', base, '-m', `Check ${TRUNK} at ${trunk.slice(0, 8)}`).trim();
  const branch = `${BATCH_PREFIX}verify-${trunk.slice(0, 12)}`;
  git('push', '--quiet', '--force', 'origin', `${sha}:refs/heads/${branch}`);
  state.verify = { branch, sha, trunk, at: Date.now(), reran: false };
  log(`${TRUNK} (${trunk.slice(0, 8)}) stopped inside a batch: testing it on ${branch}`);
}

/** Follows that test; true while normal PRs wait for it. Red is re-run once, then it holds until the trunk moves (a
 * hotfix gets its own full run in GitHub's queue). */
function verifying(state, status, now, dryRun) {
  const v = state.verify;
  const { check, url, trunk } = batchCheck(v.sha);
  const end = (why) => {
    log(`${v.branch}: ${why}`);
    if (!dryRun) {
      deleteBranch(v.branch);
      state.verify = null;
    }
    return false;
  };
  if (trunk !== v.trunk) return end(`${TRUNK} moved on`);
  if (check === 'green') return end('green');
  if (check !== 'red' && now - v.at > BATCH_TIMEOUT_MS) return end('no result in time'); // the next batch tests these files too
  if (check === 'red' && !v.reran && !dryRun) {
    const run = api(`repos/${REPO}/actions/workflows/${TRUNK_CI}/runs?head_sha=${v.sha}&event=push&per_page=1`).workflow_runs?.[0];
    if (run?.status === 'completed' && gh(['run', 'rerun', String(run.id), '--failed', '-R', REPO], { allowFail: true }) !== null) {
      v.reran = true;
      v.at = now;
    }
  }
  status.hold = check === 'red' && v.reran && now - v.at > GRACE_MS
    ? `${TRUNK} failed its tests after only a part of a batch landed: ${url}. Fix it with \`${L.hotfix}\``
    : `testing ${TRUNK} after only a part of a batch landed${url ? `: ${url}` : ''}`;
  return true;
}

// Approves the fork's runs that wait for a maintainer ("action_required") on the PR's head commit. Called only after
// forkWait passed, so that code was reviewed (reviewedHead). One REST list per PR and head commit every 10 minutes at
// most (the REST quota is shared): runs show up a few seconds after a push, and a later look finds the ones it missed.
function approveForkRuns(pr, state) {
  const last = state.runsLooked[pr.number];
  if (last?.sha === pr.sha && Date.now() - last.at < 10 * 60e3) return 0;
  state.runsLooked[pr.number] = { sha: pr.sha, at: Date.now() };
  const runs = api(`repos/${REPO}/actions/runs?status=action_required&head_sha=${pr.sha}&per_page=20`).workflow_runs || [];
  let n = 0;
  for (const r of runs) {
    if (r.head_sha !== pr.sha || r.event !== 'pull_request') continue;
    if (apiWrite('POST', `repos/${REPO}/actions/runs/${r.id}/approve`, {}, { allowFail: true }) !== null) n++;
  }
  if (n) log(`#${pr.number}: approved ${n} waiting CI run(s) of the fork on ${pr.sha.slice(0, 8)}`);
  return n;
}

export const needsWorkflowScope = (message) => /without `?workflow`? scope/.test(message);

function enqueue(pr) {
  const q = `mutation($id:ID!,$sha:GitObjectID!,$jump:Boolean!){ enqueuePullRequest(input:{pullRequestId:$id, expectedHeadOid:$sha, jump:$jump}){ mergeQueueEntry { position } } }`;
  const args = ['api', 'graphql', '-f', `query=${q}`, '-f', `id=${pr.id}`, '-f', `sha=${pr.sha}`, '-F', `jump=${pr.hotfix ? 'true' : 'false'}`];
  try {
    gh(args);
  } catch (err) {
    throw new Error(`enqueue refused: ${err.message.split('\n')[0]}`);
  }
}

function mergePr(pr) {
  try {
    gh(['pr', 'merge', String(pr.number), '--squash', '--match-head-commit', pr.sha, '-R', REPO]);
  } catch (err) {
    throw new Error(`merge refused: ${err.message.replace(/^gh pr merge \S+: /, '')}`);
  }
}

// Merges the trunk into the PR's branch in the bot's own clone and pushes it (a normal push, so CI runs on it).
// Conflicts only in OVERLAP_IGNORE files (each PR adds its own lines) are resolved by keeping both sides; any other
// conflict leaves the branch alone. Returns 'pushed' or the list of conflicting files.
let pushedSha = null;
function mergeTrunkIntoBranch(pr) {
  const git = fetchFor(pr);
  const dir = CLONE_DIR;
  if (git('rev-parse', 'refs/mq/head').trim() !== pr.sha) return ['(the branch moved; next pass)'];
  git('reset', '--quiet', '--hard');
  git('checkout', '--quiet', '--force', '--detach', pr.sha);
  git('clean', '-fdq');
  let conflicts = [];
  try {
    git('merge', '--quiet', '--no-ff', '--no-edit', '-m', `${QUEUE_MERGE(pr.head)})`, `origin/${TRUNK}`);
  } catch {
    conflicts = git('diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);
    const other = conflicts.filter((f) => !OVERLAP_IGNORE.has(f));
    if (!conflicts.length || other.length) {
      git('merge', '--abort');
      return other.length ? other : ['(merge failed)'];
    }
    for (const f of conflicts) {
      const stage = (n) => { try { return git('show', `:${n}:${f}`); } catch { return ''; } }; // add/add: no base
      const tmp = (n) => { const t = join(STATE_DIR, `stage${n}`); writeFileSync(t, stage(n)); return t; };
      const [base, ours, theirs] = [tmp(1), tmp(2), tmp(3)];
      writeFileSync(join(dir, f), execFileSync('git', ['merge-file', '--union', '-p', ours, base, theirs], { encoding: 'utf8' }));
      git('add', '--', f);
    }
    git('commit', '--quiet', '--no-edit', '-m', `${QUEUE_MERGE(pr.head)}; kept both sides in ${conflicts.join(', ')})`);
  }
  // A fork's branch lives in the fork: pushed there (GitHub lets maintainers push when the author allowed it).
  const to = pr.fork ? `https://github.com/${pr.headRepo}.git` : 'origin';
  git('push', '--quiet', `--force-with-lease=refs/heads/${pr.head}:${pr.sha}`, to, `HEAD:refs/heads/${pr.head}`);
  pushedSha = git('rev-parse', 'HEAD').trim();
  log(`#${pr.number}: merged ${TRUNK} into ${pr.head}${conflicts.length ? ` (kept both sides: ${conflicts.join(', ')})` : ''}; waiting for CI`);
  return 'pushed';
}

function updateBranch(pr, why, state) {
  let r;
  try {
    r = mergeTrunkIntoBranch(pr);
  } catch (err) {
    r = [`(${err.message.split('\n')[0]})`];
  }
  if (r === 'pushed') {
    state.pushed[pr.number] = { sha: pushedSha, from: pr.sha }; // reviewedHead: the queue's own commit on top of pr.sha
    return true;
  }
  if (r[0] === '(the branch moved; next pass)') return false;
  block(pr, `${why} The queue could not merge \`${TRUNK}\` into the branch (conflicts: ${r.slice(0, 8).join(', ')}). Rebase it on \`${TRUNK}\`, resolve, push.`, state);
  return false;
}

function updateStatusIssue(state, status) {
  const lines = [
    `Updated ${status.at} by the merge queue (\`scripts/merge-queue/README.md\`).`,
    '',
    status.hold ? `**Holding normal merges:** ${status.hold}` : '**Running.**',
    ...status.notes.map((n) => `- ${n}`),
    '',
    status.queue.length ? '| PR | | Step |\n| --- | --- | --- |' : 'Queue empty.',
    ...status.queue.map((e) => `| #${e.pr} ${e.title.replace(/\|/g, '/')} | ${e.hotfix ? 'hotfix' : ''} | ${e.step} |`),
  ];
  const body = lines.join('\n');
  const key = body.replace(/^Updated .*$/m, '');
  if (key === state.lastStatus) return;
  if (!state.statusIssue) {
    state.statusIssue = statusIssue()?.number || apiWrite('POST', `repos/${REPO}/issues`, { title: STATUS_TITLE, body, labels: ['merge-queue-status'] }).number;
  }
  const ok = apiWrite('PATCH', `repos/${REPO}/issues/${state.statusIssue}`, { body, state: 'open' }, { allowFail: true });
  if (ok === null) state.statusIssue = null; // gone: found or created again next pass
  else state.lastStatus = key;
}

// ---------------------------------------------------------------------------------------------------------------------
// commands

function printStatus(status) {
  console.log(status.hold ? `HOLD: ${status.hold}` : 'running');
  for (const n of status.notes) console.log(`  note: ${n}`);
  if (!status.queue.length) console.log('queue empty');
  for (const e of status.queue) console.log(`#${e.pr}${e.hotfix ? ' [hotfix]' : ''}  ${e.step}  ${e.title}`);
}

// Exit codes: 0 merged, 1 taken out (or closed), 2 not queued, 3 GitHub did not answer for 5 minutes.
async function wait(number) {
  let last = '';
  let errorsSince = null;
  for (;;) {
    let pr;
    try {
      pr = onePr(number);
      errorsSince = null;
    } catch (err) {
      errorsSince ??= Date.now();
      if (Date.now() - errorsSince > 300e3) return console.log(`GitHub did not answer: ${err.message}`), 3;
      await sleep(30000); // GraphQL every 30 s: the REST quota is shared
      continue;
    }
    const queued = pr.labels.includes(L.queue) || pr.labels.includes(L.hotfix);
    if (pr.state === 'MERGED') return console.log(`#${number} merged`), 0;
    if (pr.state === 'CLOSED') return console.log(`#${number} was closed`), 1;
    if (pr.labels.includes(L.blocked) && !queued) {
      const out = gh(['api', '--paginate', `repos/${REPO}/issues/${number}/comments?per_page=100`, '--jq', '.[].body | select(startswith("**Merge queue: taken out")) | @json'], { allowFail: true }) || '';
      const why = out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).pop();
      console.log(`#${number} blocked by the merge queue:\n${why || '(no reason found)'}`);
      return 1;
    }
    if (!queued && !pr.labels.includes(L.blocked)) {
      console.log(`#${number} has no ${L.queue} label: add it first (gh pr edit ${number} --add-label ${L.queue})`);
      return 2;
    }
    const now = `checks ${pr.checks.state}, ${pr.mergeable.toLowerCase()}`;
    if (now !== last) console.log(`#${number} queued: ${now}`), (last = now);
    await sleep(30000); // GraphQL every 30 s: the REST quota is shared
  }
}

function setControl(value) {
  let ok;
  if (value) {
    ok = gh(['api', '-X', 'PATCH', `repos/${REPO}/actions/variables/MERGE_QUEUE`, '-f', 'name=MERGE_QUEUE', '-f', `value=${value}`], { allowFail: true });
    if (ok === null) ok = gh(['api', '-X', 'POST', `repos/${REPO}/actions/variables`, '-f', 'name=MERGE_QUEUE', '-f', `value=${value}`], { allowFail: true });
  } else ok = gh(['api', '-X', 'DELETE', `repos/${REPO}/actions/variables/MERGE_QUEUE`], { allowFail: true });
  // The labels on the status issue too: they work with every gh login that may label issues.
  const issue = statusIssue();
  if (issue) {
    const want = value.startsWith('pause') ? CTL.pause : value === 'force' ? CTL.force : null;
    for (const l of Object.values(CTL)) if (l !== want) removeLabel(issue.number, l);
    if (want) {
      addLabels(issue.number, [want]);
      if (value.startsWith('pause ')) comment(issue.number, `Paused: ${value.slice(6)}`);
    }
  } else if (ok === null) {
    console.error('could not set the variable MERGE_QUEUE and found no status issue (label merge-queue-status) to label');
    process.exit(1);
  }
  console.log(value ? `merge queue: ${value}` : 'merge queue: running normally');
}

// One merging process at a time (the service, or `once` while the service is stopped).
function takeLock() {
  mkdirSync(STATE_DIR, { recursive: true });
  const file = join(STATE_DIR, 'lock');
  try {
    const pid = Number(readFileSync(file, 'utf8'));
    if (pid && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        console.error(`another merge queue runs (pid ${pid}); stop it first (systemctl --user stop taskdesk-merge-queue)`);
        process.exit(1);
      } catch {} // stale
    }
  } catch {}
  writeFileSync(file, String(process.pid));
}

async function main() {
  const [cmd = 'status', ...rest] = process.argv.slice(2);
  if (cmd === 'status') return printStatus(await pass(loadState(), { dryRun: true }));
  if (cmd === 'inspect') {
    const pr = onePr(rest[0]);
    return console.log(JSON.stringify({ ...pr, trunk: pr.base === TRUNK ? overlapWithTrunk(pr) : null }, null, 2));
  }
  if (cmd === 'wait') return process.exit(await wait(rest[0]));
  if (cmd === 'enqueue') {
    // By hand, with the caller's own login (for PRs that change workflow files, see step()).
    const pr = onePr(rest[0]);
    enqueue({ ...pr, hotfix: pr.labels.includes(L.hotfix) });
    return console.log(`#${pr.number} handed to GitHub's merge queue`);
  }
  if (cmd === 'pause') return setControl(`pause ${rest.join(' ')}`.trim());
  if (cmd === 'resume') return setControl('');
  if (cmd === 'force') return setControl('force');
  if (cmd === 'once' || cmd === 'run') {
    CLONE_DIR = join(STATE_DIR, 'clone');
    takeLock();
    for (;;) {
      const state = loadState();
      try {
        const s = await pass(state);
        if (cmd === 'once') printStatus(s);
      } catch (err) {
        log('pass failed:', err.message);
      }
      saveState(state);
      if (cmd === 'once') return;
      await sleep(TICK_MS);
    }
  }
  console.error('usage: merge-queue.mjs run|once|status|inspect <pr>|wait <pr>|enqueue <pr>|pause [reason]|resume|force');
  process.exit(2);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
