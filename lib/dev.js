/**
 * The autonomous development loop: change, verify, commit, push, confirm.
 *
 * The single rule this module enforces, because the specification names it: a
 * result is only reported as success when it was observed. Concretely:
 *  - A test run reports the command it ran, its exit code, and the tail of its
 *    output. A test command that does not exist is a failure, not a pass.
 *  - A push is followed by an actual read of the remote ref, so "pushed" means
 *    GitHub holds the commit.
 *  - A workflow run is followed by polling until it reaches a conclusion, so
 *    "CI passed" means a completed run with conclusion `success`.
 *  - Nothing anywhere flips a test to passing by editing the test. The module
 *    cannot even express that: it only runs commands and reads their results.
 */

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { run, runCommand } from './exec.js'
import {
  commit as gitCommit,
  currentBranch,
  diff as gitDiff,
  g,
  originSlug,
  parseRemote,
  push as gitPush,
  repoRoot,
  stage,
  status,
} from './git.js'
import { detectProject } from './context.js'

/**
 * Run a project's verification command and report exactly what happened.
 *
 * `command` defaults to what the project declares, so callers pass nothing and
 * still get the right command for this repository instead of a guess.
 *
 * @param {string} root
 * @param {{command?: string, timeoutMs?: number, env?: Record<string,string>,
 *          signal?: AbortSignal, kind?: 'test'|'build'|'lint'|'typecheck'|'custom'}} options
 */
export async function verify(root, options = {}) {
  const detected = await detectProject(root)
  const kind = options.kind ?? 'test'
  const declared =
    kind === 'test' ? detected.test : kind === 'build' ? detected.build : kind === 'lint' ? detected.lint : kind === 'typecheck' ? detected.typecheck : null
  const command = options.command ?? declared

  if (command === null || command === undefined || String(command).trim() === '') {
    return {
      ok: false,
      kind,
      command: null,
      reason: `this project declares no ${kind} command`,
      hint: 'add a real command to package.json scripts, a Makefile target, or the project state file; a verification that cannot run is not a verification',
      ran: false,
    }
  }

  const started = Date.now()
  const result = await runCommand(command, {
    cwd: root,
    timeoutMs: options.timeoutMs ?? 600_000,
    env: options.env,
    signal: options.signal,
  })

  const output = `${result.stdout}${result.stderr === '' ? '' : `\n${result.stderr}`}`
  return {
    ok: result.ok,
    kind,
    command,
    exitCode: result.code,
    timedOut: result.timedOut,
    durationMs: Date.now() - started,
    ran: true,
    stdoutTail: tail(result.stdout, options.tailLines ?? 60),
    stderrTail: tail(result.stderr, options.tailLines ?? 40),
    outputTail: tail(output, options.tailLines ?? 80),
    // A verdict a caller can quote without re-deriving it from an exit code.
    verdict: result.ok
      ? `${kind} command \`${command}\` exited 0`
      : result.timedOut
        ? `${kind} command \`${command}\` timed out after ${options.timeoutMs ?? 600_000}ms; its result is unknown`
        : `${kind} command \`${command}\` exited ${result.code}`,
  }
}

/** Last N lines of a text blob. */
function tail(text, lines) {
  if (typeof text !== 'string' || text.trim() === '') return ''
  const split = text.replace(/\s+$/, '').split('\n')
  return split.length <= lines ? split.join('\n') : `…(${split.length - lines} earlier lines omitted)\n${split.slice(-lines).join('\n')}`
}

/**
 * The full loop for one change: verify, stage, commit, push, then confirm the
 * remote holds the commit.
 *
 * Every step records its own outcome, so a failure halfway reports exactly
 * which steps ran rather than a single opaque error.
 *
 * @param {string} root
 * @param {{message: string, paths?: string[], verifyFirst?: boolean,
 *          testCommand?: string, identity?: {name: string, email: string},
 *          token?: string, remote?: string, branch?: string, signal?: AbortSignal,
 *          timeoutMs?: number}} options
 */
export async function landChange(root, options) {
  const steps = []
  const top = (await repoRoot(root)) ?? root

  // 1. Verify before committing. A commit that was never tested is a guess.
  if (options.verifyFirst !== false) {
    const verification = await verify(top, {
      command: options.testCommand,
      kind: options.verifyKind ?? 'test',
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    })
    steps.push({ step: 'verify', ...pickVerification(verification) })
    if (!verification.ok) {
      return {
        ok: false,
        failedAt: 'verify',
        steps,
        reason: verification.reason ?? verification.verdict,
        note: 'nothing was committed; fix the failure or explain why the verification is not applicable',
      }
    }
  } else {
    steps.push({ step: 'verify', skipped: true, reason: 'verification was explicitly skipped' })
  }

  // 2. Stage and commit.
  const staged = await stage(top, options.paths)
  steps.push({ step: 'stage', ok: staged.ok, files: staged.staged.length, error: staged.error ?? null })
  if (!staged.ok) return { ok: false, failedAt: 'stage', steps, reason: staged.error }
  if (staged.staged.length === 0) {
    return { ok: false, failedAt: 'stage', steps, reason: 'nothing to commit: no staged change' }
  }

  const committed = await gitCommit(top, options.message, { identity: options.identity })
  steps.push({ step: 'commit', ok: committed.ok, sha: committed.shortSha ?? null, error: committed.error ?? null })
  if (!committed.ok) return { ok: false, failedAt: 'commit', steps, reason: committed.error }

  // 3. Push, then read the remote ref back.
  const branch = options.branch ?? (await currentBranch(top))
  const pushed = await gitPush(top, {
    token: options.token,
    remote: options.remote ?? 'origin',
    branch,
    setUpstream: true,
  })
  steps.push({ ok: pushed.ok, step: 'push', head: pushed.head ?? null, error: pushed.error ?? null, nonFastForward: pushed.nonFastForward, authFailed: pushed.authFailed })
  if (!pushed.ok) return { ok: false, failedAt: 'push', steps, reason: pushed.error, commit: committed.shortSha }

  // 4. Prove the remote has it. `git ls-remote` asks GitHub, not the local ref.
  const remote = options.remote ?? 'origin'
  const remoteRef = branch === null ? null : `refs/heads/${branch}`
  let remoteSha = null
  if (remoteRef !== null) {
    const ls = await g(top, ['ls-remote', remote, remoteRef], { token: options.token })
    if (ls.ok) remoteSha = String(ls.stdout).split(/\s+/)[0] ?? null
  }
  const confirmed = remoteSha !== null && committed.sha !== null && remoteSha === committed.sha
  steps.push({ step: 'confirm', ok: confirmed, remoteSha, localSha: committed.sha, note: confirmed ? 'the remote ref matches the local commit' : 'the remote ref could not be confirmed' })

  return {
    ok: confirmed,
    failedAt: confirmed ? null : 'confirm',
    steps,
    branch,
    commit: committed.shortSha,
    fullSha: committed.sha,
    remoteSha,
    files: committed.files,
    reason: confirmed ? null : 'the push was accepted but the remote ref does not match the local commit; do not report this as landed',
  }
}

/** Keep a verification result compact enough for a tool return value. */
function pickVerification(verification) {
  return {
    ok: verification.ok,
    ran: verification.ran,
    command: verification.command,
    exitCode: verification.exitCode ?? null,
    verdict: verification.verdict ?? verification.reason,
    reason: verification.reason ?? null,
    outputTail: verification.outputTail ?? null,
    durationMs: verification.durationMs ?? null,
  }
}

/**
 * Watch a pushed commit through GitHub Actions and report the real conclusion.
 *
 * This is the method behind "do not claim the build passed because the push
 * succeeded". A repository with no workflow returns `noWorkflow`, which is a
 * distinct answer from "passed" and from "failed".
 */
export async function verifyRemote(http, slug, sha, options = {}) {
  if (http === null) {
    return { ok: false, state: 'no-client', reason: 'no authenticated GitHub client; the remote result cannot be read' }
  }
  const api = await import('./api.js')

  // Give Actions a moment to register the run for this commit.
  const discoverTimeoutMs = options.discoverTimeoutMs ?? 60_000
  const discoverStarted = Date.now()
  let candidates = []
  for (;;) {
    const listed = await api.listWorkflowRuns(http, slug, { limit: 20 })
    candidates = listed.runs.filter((row) => row.headSha === sha)
    if (candidates.length > 0) break
    if (Date.now() - discoverStarted > discoverTimeoutMs) break
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 5000))
    if (options.signal?.aborted === true) break
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      state: 'noWorkflow',
      sha,
      reason: `no workflow run appeared for commit ${String(sha).slice(0, 7)} within ${discoverTimeoutMs}ms`,
      note: 'a repository without CI cannot have a verified remote result; check was attempted, not skipped',
    }
  }

  const results = []
  for (const run of candidates) {
    const waited = await api.waitForRun(http, slug, run.id, {
      timeoutMs: options.timeoutMs ?? 900_000,
      intervalMs: options.pollMs ?? 10_000,
      signal: options.signal,
    })
    results.push({
      runId: run.id,
      name: run.name,
      htmlUrl: run.htmlUrl,
      state: waited.completed ? waited.conclusion : waited.timedOut ? 'timed-out' : 'cancelled',
      success: waited.success === true,
      elapsedMs: waited.elapsedMs,
      failingJobs: waited.failingJobs ?? [],
      note: waited.note ?? null,
    })
  }

  const allDone = results.every((row) => row.state !== 'timed-out' && row.state !== 'cancelled')
  const allPassed = allDone && results.every((row) => row.success === true)
  return {
    ok: allPassed,
    state: allPassed ? 'success' : allDone ? 'failure' : 'incomplete',
    sha,
    runs: results,
    // The log of the first failing job is what a fix needs; the caller can ask
    // for it explicitly, so it is not fetched here.
    failingJobs: results.flatMap((row) => row.failingJobs),
  }
}

/**
 * Fetch the failure evidence for a red build: the failing job's log.
 *
 * This exists so a fix starts from the real error message instead of from a
 * guess about what usually breaks.
 */
export async function failureLog(http, slug, options = {}) {
  const api = await import('./api.js')
  const jobs = Array.isArray(options.failingJobs) ? options.failingJobs : []
  if (jobs.length === 0) {
    return { ok: false, reason: 'no failing job was identified; pass the failingJobs from verifyRemote' }
  }
  const logs = []
  for (const job of jobs.slice(0, Number(options.limit ?? 3))) {
    try {
      const log = await api.jobLog(http, slug, job.id, { maxChars: options.maxChars ?? 20_000 })
      logs.push({ jobId: job.id, name: job.name, truncated: log.truncated, text: extractFailure(log.text) })
    } catch (error) {
      logs.push({ jobId: job.id, name: job.name, error: error.message })
    }
  }
  return { ok: logs.length > 0, logs }
}

/**
 * Pull the meaningful part out of a job log: an error line and its context,
 * not the whole 3000-line transcript.
 */
export function extractFailure(text) {
  const lines = String(text).split('\n')
  const markers = [/##\[error\]/i, /error:/i, /failed/i, /not found/i, /cannot find/i, /exception/i, /\bERR!/i, /exit code/i]
  const hits = []
  for (let index = 0; index < lines.length; index += 1) {
    if (markers.some((re) => re.test(lines[index]))) {
      hits.push({ line: index + 1, text: lines[index].trim() })
      if (hits.length >= 12) break
    }
  }
  if (hits.length === 0) return tail(text, 40)
  const first = hits[0].line - 1
  return `…(${first} earlier lines omitted)\n${lines.slice(Math.max(0, first - 3), Math.min(lines.length, hits[hits.length - 1].line + 4)).join('\n')}`
}

/**
 * Import one field's value, so a caller can pass a form value through.
 *
 * Placeholder kept out of the public surface; see `reportVerification`.
 */
function cell(value) {
  return value === null || value === undefined || value === '' ? '—' : String(value)
}

/**
 * Record the observed verification result on the pull request itself.
 *
 * The point is that a reviewer reads one comment stating what was actually run
 * and what GitHub said, instead of trusting the author's summary. Three rules:
 *
 *  - the CI column is filled only from a completed run; "pending" and "not run"
 *    are said out loud rather than rendered as a pass;
 *  - the comment is updated in place on a re-run, not appended;
 *  - nothing is reported as verified that the caller did not observe. If no
 *    verification was supplied, the comment says the change is unverified.
 *
 * @param {import('./http.js').GitHubHttp} http
 * @param {string} slug
 * @param {number} number pull request number
 * @param {{local?: object|null, remote?: object|null, notes?: string[], api?: object}} evidence
 */
export async function reportVerification(http, slug, number, evidence = {}) {
  // The API surface is injectable so this function can be verified without a
  // network, which is what lets the claim "nothing unobserved is reported" be
  // tested instead of asserted.
  const api = evidence.api ?? (await import('./api.js'))
  const pull = await api.getPull(http, slug, number)

  const lines = []
  lines.push('## Verification')
  lines.push('')
  lines.push('| Check | Result | Evidence |')
  lines.push('| --- | --- | --- |')

  const local = evidence.local ?? null
  if (local === null) {
    lines.push('| Local command | not recorded | no local verification was supplied to this run |')
  } else {
    const verdict = local.ok === true ? 'passed' : local.ran === false ? 'could not run' : 'failed'
    lines.push(`| Local command | ${verdict} | \`${cell(local.command)}\` → exit ${cell(local.exitCode)}${local.durationMs === undefined ? '' : ` in ${local.durationMs}ms`} |`)
  }

  const remote = evidence.remote ?? null
  if (remote === null) {
    lines.push('| GitHub Actions | not checked | no workflow result was read for this commit |')
  } else if (remote.state === 'noWorkflow') {
    lines.push('| GitHub Actions | no workflow | no run exists for the head commit, so there is nothing to pass |')
  } else if (remote.ok === true) {
    const runs = (remote.runs ?? []).map((run) => `[${run.name} #${run.runId}](${run.htmlUrl}) → ${run.state}`).join(', ')
    lines.push(`| GitHub Actions | passed | ${cell(runs)} |`)
  } else {
    const failing = (remote.failingJobs ?? []).map((job) => job.name).filter(Boolean).join(', ')
    lines.push(`| GitHub Actions | ${cell(remote.state)} | ${failing === '' ? 'see the run for details' : `failing: ${failing}`} |`)
  }

  lines.push('')
  if (Array.isArray(evidence.notes) && evidence.notes.length > 0) {
    lines.push('Notes from this run:')
    lines.push('')
    for (const note of evidence.notes) lines.push(`- ${note}`)
    lines.push('')
  }

  const verified = local?.ok === true || remote?.ok === true
  lines.push(
    verified
      ? 'At least one automated check passed with its result observed. The other column states what was not checked.'
      : 'No automated check passed in this run. Treat this change as unverified until one does.',
  )
  lines.push('')

  const written = await api.upsertVerificationComment(http, slug, number, { body: lines.join('\n') })
  return {
    ok: true,
    number,
    updated: written.created !== true,
    commentId: written.id,
    commentUrl: written.htmlUrl,
    pullUrl: pull?.htmlUrl ?? null,
    verified,
    columns: {
      local: local === null ? 'not-recorded' : local.ok === true ? 'passed' : 'failed',
      remote: remote === null ? 'not-checked' : remote.state ?? (remote.ok === true ? 'passed' : 'failed'),
    },
  }
}

/**
 * Open a pull request from the current branch, filling the body from what the
 * branch actually changed.
 *
 * The body is generated from the real commit list and the real diff stat, so a
 * reviewer sees facts. `verifyRemote` output is included when it was observed,
 * never invented.
 */
export async function openPullRequest(http, root, options = {}) {
  const api = await import('./api.js')
  const top = (await repoRoot(root)) ?? root
  const origin = await originSlug(top)
  if (origin === null) return { ok: false, reason: 'this repository has no GitHub origin remote' }
  const slug = `${origin.owner}/${origin.name}`

  const branch = options.branch ?? (await currentBranch(top))
  if (branch === null) return { ok: false, reason: 'HEAD is detached; check out a branch before opening a pull request' }

  const repo = await api.getRepo(http, slug)
  const base = options.base ?? repo.defaultBranch
  if (branch === base) {
    return { ok: false, reason: `the current branch is the base branch (${base}); create a branch for this change` }
  }

  const comparison = await api.compare(http, slug, base, branch)
  if (comparison.totalCommits === 0) {
    return { ok: false, reason: `branch ${branch} has no commits beyond ${base}; push it first` }
  }

  const project = await detectProject(top)
  const lines = []
  lines.push(options.title ?? deriveTitle(comparison.commits, branch))
  lines.push('')
  lines.push('## What changed')
  lines.push('')
  for (const commit of comparison.commits.slice(0, 20)) {
    lines.push(`- ${commit.message.split('\n')[0]} (\`${commit.shortSha}\`)`)
  }
  lines.push('')
  if (comparison.files.length > 0) {
    lines.push('## Files')
    lines.push('')
    lines.push(`\`\`\`text`)
    lines.push(`${comparison.files.length} file(s) changed, +${comparison.files.reduce((sum, file) => sum + (file.additions ?? 0), 0)} −${comparison.files.reduce((sum, file) => sum + (file.deletions ?? 0), 0)}`)
    for (const file of comparison.files.slice(0, 40)) lines.push(`${file.status.padEnd(9)} ${file.filename}`)
    lines.push('```')
    lines.push('')
  }
  lines.push('## Verification')
  lines.push('')
  if (Array.isArray(options.verification) && options.verification.length > 0) {
    for (const entry of options.verification) lines.push(`- ${entry}`)
  } else if (project.test !== null) {
    lines.push(`- Test command for this project: \`${project.test}\``)
    lines.push('- Local result not recorded in this pull request body; CI is the authority.')
  } else {
    lines.push('- This project declares no test command. A reviewer must judge the change without an automated check.')
  }
  lines.push('')
  if (typeof options.notes === 'string' && options.notes.trim() !== '') {
    lines.push('## Notes')
    lines.push('')
    lines.push(options.notes.trim())
    lines.push('')
  }

  const created = await api.createPull(http, slug, {
    title: lines[0],
    head: branch,
    base,
    body: lines.join('\n'),
    draft: options.draft === true,
  })

  if (Array.isArray(options.reviewers) && options.reviewers.length > 0) {
    await api.requestReviewers(http, slug, created.number, { reviewers: options.reviewers }).catch(() => {})
  }

  return {
    ok: true,
    number: created.number,
    htmlUrl: created.htmlUrl,
    url: created.htmlUrl,
    title: created.title,
    base,
    head: branch,
    commits: comparison.totalCommits,
    files: comparison.files.length,
  }
}

/** A pull request title from the commits on the branch. */
function deriveTitle(commits, branch) {
  if (commits.length === 1) return commits[0].message.split('\n')[0]
  const name = branch.replace(/^(feat|fix|chore|docs|refactor|test|perf|build|ci)[/-]/, '').replace(/[-_]/g, ' ')
  return `${commits.length} commits: ${name}`
}

/**
 * A review of the current diff, written by reading the diff.
 *
 * The output is a set of observations with file and line references, plus the
 * questions a reviewer would ask. It is not a verdict, because a machine
 * reading a diff cannot know intent — but it can reliably notice a deleted test,
 * a swallowed error, a debug statement, and a change to CI.
 */
export async function reviewDiff(root, options = {}) {
  const top = (await repoRoot(root)) ?? root
  const range = options.from !== undefined && options.to !== undefined ? [`${options.from}...${options.to}`] : options.cached === true ? ['--cached'] : []
  const patch = await g(top, ['diff', '--no-color', '-U3', ...range], {})
  if (!patch.ok) return { ok: false, error: patch.stderr || patch.stdout }

  // `git diff` never shows an untracked file, but an untracked source file is a
  // real part of a pending change — and a debug print or a swallowed error in it
  // is exactly what a review must catch. Add them as synthetic patches.
  let combined = String(patch.stdout)
  if (options.includeUntracked !== false && range.length === 0) {
    const others = await g(top, ['ls-files', '--others', '--exclude-standard'])
    const untracked = String(others.stdout)
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .slice(0, Number(options.maxUntracked ?? 50))
    for (const rel of untracked) {
      const added = await readFile(join(top, rel), 'utf8').catch(() => null)
      if (added === null || added.includes('\u0000')) continue
      combined += `\ndiff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n`
      for (const line of added.split('\n').slice(0, 4000)) combined += `+${line}\n`
    }
  }

  const text = combined
  if (text.trim() === '') {
    return { ok: true, empty: true, observations: [], files: [], note: 'no diff to review in this range' }
  }

  const files = []
  let current = null
  for (const line of text.split('\n')) {
    if (line.startsWith('+++ b/')) {
      current = { path: line.slice(6), added: [], removed: [] }
      files.push(current)
      continue
    }
    if (current === null) continue
    if (line.startsWith('+') && !line.startsWith('+++')) current.added.push(line.slice(1))
    else if (line.startsWith('-') && !line.startsWith('---')) current.removed.push(line.slice(1))
  }

  const observations = []
  const note = (severity, path, message) => observations.push({ severity, path, message })

  for (const file of files) {
    const path = file.path
    const testFile = /(^|\/)(test|tests|spec|__tests__)\//.test(path) || /\.(test|spec)\.[a-z]+$/.test(path)

    // A deleted assertion is the shape of "made it pass by removing the check".
    const removedAssertions = file.removed.filter((line) => /\b(assert|expect|should|t\.(?:equal|deepEqual)|assertEqual|assert_eq)\b/.test(line))
    const addedAssertions = file.added.filter((line) => /\b(assert|expect|should|t\.(?:equal|deepEqual)|assertEqual|assert_eq)\b/.test(line))
    if (testFile && removedAssertions.length > addedAssertions.length) {
      note('blocker', path, `${removedAssertions.length} assertion(s) removed and ${addedAssertions.length} added — this is how a test is made to pass without the code passing`)
    }
    if (/describe\.skip|it\.skip|test\.skip|xit\(|xdescribe\(|@pytest\.mark\.skip|#\[ignore\]/.test(file.added.join('\n'))) {
      note('blocker', path, 'a test was skipped rather than fixed')
    }
    if (/(\.only|fit\(|fdescribe\()/.test(file.added.join('\n'))) {
      note('blocker', path, 'a focused test (.only/fit) was committed, which hides every other test in the file')
    }

    // A swallowed error makes a failure invisible.
    const swallowed = file.added.filter((line) => /catch\s*(\([^)]*\))?\s*\{\s*\}/.test(line) || /catch\s*\{\s*\/\//.test(line) || /except\s*:\s*pass/.test(line))
    if (swallowed.length > 0) note('high', path, `${swallowed.length} empty catch block(s) added — an error that is swallowed cannot be fixed`)
    if (file.added.some((line) => /catch\s*\([^)]*\)\s*\{\s*console\.(log|warn)/.test(line))) {
      note('medium', path, 'an error is logged instead of handled or rethrown')
    }

    if (file.added.some((line) => /console\.log\(|debugger;|breakpoint\(\)|print\(\s*["']debug/.test(line))) {
      note('medium', path, 'debug output was added')
    }
    if (file.added.some((line) => /\bTODO\b|\bFIXME\b|\bXXX\b/.test(line))) {
      note('low', path, 'a TODO/FIXME was added without an issue reference')
    }
    if (file.added.some((line) => /(ghp_|github_pat_|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/.test(line))) {
      note('blocker', path, 'a credential-shaped string was added to this diff')
    }
    if (/\.github\/workflows\//.test(path)) {
      note('high', path, 'a CI workflow changed — verify the run for this commit actually completes')
    }
    if (/(^|\/)(package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/.test(path)) {
      note('medium', path, 'dependency manifest changed — check what was added and why')
    }
    if (/(^|\/)(auth|security|crypto|permission)/i.test(path)) {
      note('high', path, 'security-relevant file changed — this needs a careful read, not a skim')
    }
    if (file.added.length === 0 && file.removed.length > 0 && !testFile) {
      note('medium', path, `${file.removed.length} line(s) deleted and nothing added — confirm the behaviour was not simply removed`)
    }
  }

  const blockers = observations.filter((row) => row.severity === 'blocker')
  return {
    ok: true,
    files: files.map((file) => ({ path: file.path, added: file.added.length, removed: file.removed.length })),
    observations,
    blockers: blockers.length,
    verdict: blockers.length === 0 ? 'no blocking pattern found by static reading' : `${blockers.length} blocking pattern(s) found`,
    caveat: 'this is a pattern review of the diff, not a correctness proof; the test result is the evidence',
  }
}

/**
 * Read what a project needs before an agent starts working in it, so a change is
 * made against the real conventions instead of a guess.
 */
export async function briefProject(root) {
  const top = (await repoRoot(root)) ?? root
  const detected = await detectProject(top)
  const origin = await originSlug(top).catch(() => null)
  const state = await status(top)

  const agentsDoc = await readFile(join(top, 'AGENTS.md'), 'utf8').catch(() => null)
  const readme = await readFile(join(top, 'README.md'), 'utf8').catch(() => null)
  const contributing = await readFile(join(top, 'CONTRIBUTING.md'), 'utf8').catch(() => null)

  return {
    ok: true,
    root: top,
    slug: origin === null ? null : `${origin.owner}/${origin.name}`,
    branch: state.branch,
    clean: state.clean,
    language: detected.language,
    packageManager: detected.packageManager,
    commands: { install: detected.install, build: detected.build, test: detected.test, lint: detected.lint, typecheck: detected.typecheck },
    conventions: {
      agents: agentsDoc === null ? null : trimDoc(agentsDoc, 4000),
      contributing: contributing === null ? null : trimDoc(contributing, 2500),
      readmeHead: readme === null ? null : trimDoc(readme, 1200),
    },
    files: detected.files,
    nextStep:
      detected.test === null
        ? 'no test command is declared — establishing one is the first useful change here'
        : `verify with \`${detected.test}\` before reporting any change as done`,
  }
}

/** Keep a document's beginning, which is where its rules are. */
function trimDoc(text, maxChars) {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n…(${text.length - maxChars} more characters)`
}

/**
 * Check that a repository can push at all, before a long run depends on it.
 *
 * Answering this up front is what stops an autonomous run from doing twenty
 * minutes of work and then failing on the push.
 */
export async function preflight(root, options = {}) {
  const problems = []
  const top = (await repoRoot(root)) ?? root

  if (!existsSync(join(top, '.git'))) problems.push({ issue: 'not a git repository', fix: 'run git init or clone the repository first' })

  const remotes = await g(top, ['remote']).then((result) => String(result.stdout).split('\n').map((line) => line.trim()).filter(Boolean)).catch(() => [])
  const originUrl = await g(top, ['remote', 'get-url', 'origin']).then((result) => (result.ok ? result.stdout.trim() : null)).catch(() => null)
  if (remotes.length === 0) {
    problems.push({ issue: 'no remote configured', fix: 'add one with `git remote add origin https://github.com/owner/repo.git`' })
  } else if (originUrl === null) {
    problems.push({ issue: 'no remote named origin', fix: 'rename or add an origin remote; push and conclusion checks default to it', severity: 'warning' })
  }

  const origin = originUrl === null ? null : parseRemote(originUrl)
  const branch = await currentBranch(top)
  if (branch === null) problems.push({ issue: 'HEAD is detached', fix: 'check out a branch before committing' })

  const state = await status(top)
  const detected = await detectProject(top)
  if (detected.test === null) {
    problems.push({ issue: 'no test command', fix: 'declare one so "verified" means something', severity: 'warning' })
  }

  let gl = null
  if (options.checkGlobals !== false) {
    gl = {}
    const version = await run('git', ['--version'], { cwd: top })
    gl.git = version.ok ? version.stdout.trim() : null
    if (gl.git === null) problems.push({ issue: 'git is not installed', fix: 'install git and make sure it is on PATH' })
  }

  return {
    ok: problems.filter((row) => row.severity !== 'warning').length === 0,
    root: top,
    branch,
    origin: origin === null ? null : `${origin.owner}/${origin.name}`,
    originUrl,
    isGithub: origin !== null && /github/i.test(origin.host ?? ''),
    remotes,
    dirty: state.isRepo === true && state.clean === false,
    changedFiles: state.isRepo === true ? (state.staged ?? 0) + (state.unstaged ?? 0) + (state.untracked ?? 0) : null,
    isRepo: state.isRepo === true,
    testCommand: detected.test,
    git: gl?.git ?? null,
    problems,
  }
}
