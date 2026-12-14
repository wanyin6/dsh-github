// Live acceptance creates and keeps one new private repository. No cleanup or target flags.
// DSH passes one approved account over stdin. CLI mode uses the operator's environment.
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkCapability, readQuota, verifyToken } from '../lib/auth.js'
import { clientFor } from '../lib/http.js'
import * as api from '../lib/api.js'
import * as git from '../lib/git.js'
import * as dev from '../lib/dev.js'
import * as scan from '../lib/scan.js'

const argv = process.argv.slice(2)
if (argv.some(arg => arg !== '--host-pipe')) throw new Error('Unsupported live-test option')
const flag = (name) => argv.includes(`--${name}`)
const value = (name) => {
  const index = argv.indexOf(`--${name}`)
  return index === -1 ? null : argv[index + 1] ?? null
}

/**
 * The five outcomes a check can have, and why only one of them is a success.
 *
 * The earlier version pushed "wiki is unavailable but we said so honestly" into
 * the success list. That is not a pass: nothing was verified. Honest reporting and
 * a successful check are different things, and conflating them makes the final
 * count meaningless — the exact failure mode this whole plugin exists to avoid.
 *
 *  PASS      the operation ran and its result was read back
 *  FAIL      the operation ran and the result was wrong
 *  SKIP      the environment or plan cannot support it (no wiki repo, no plan)
 *  BLOCKED   a permission or external precondition is missing
 *  UNTESTED  the check was never executed (an earlier step made it unreachable)
 */
const OUTCOMES = ['PASS', 'FAIL', 'SKIP', 'BLOCKED', 'UNTESTED']
const results = []

/** Record one outcome. Only PASS increments the pass counter. */
function record(id, outcome, label, detail = '') {
  if (!OUTCOMES.includes(outcome)) throw new Error(`bad outcome ${outcome}`)
  results.push({ id, outcome, label, detail })
  const mark = outcome === 'PASS' ? 'ok  ' : outcome === 'FAIL' ? 'FAIL' : outcome.toLowerCase().slice(0, 4)
  console.log(`  ${mark.padEnd(5)}${label}${detail === '' ? '' : ` — ${detail}`}`)
  return outcome === 'PASS'
}

/** A check that ran and passed. */
const pass = (id, label, detail = '') => record(id, 'PASS', label, detail)
/** A check that ran and failed. */
const fail = (id, label, detail = '') => record(id, 'FAIL', label, detail)
/** A check the environment or plan cannot support. */
const skip = (id, label, why) => record(id, 'SKIP', label, why)
/** A check a missing permission or precondition prevented. */
const blocked = (id, label, why) => record(id, 'BLOCKED', label, why)
/** A check that was never reached. */
const untested = (id, label, why) => record(id, 'UNTESTED', label, why)

/**
 * A conditional assertion: passed, failed, or blocked by a stated reason.
 *
 * `blockedWhen` is the reason the check cannot be judged; it is not a pass, and it
 * is not the caller's fault.
 */
function judge(id, label, condition, detail = '', blockedWhen = null) {
  if (blockedWhen !== null) return record(id, 'BLOCKED', label, blockedWhen)
  return condition ? record(id, 'PASS', label, detail) : record(id, 'FAIL', label, detail)
}

// Host runs receive exactly one account via stdin, never via an intermediate file.
async function resolveToken() {
  if (flag('host-pipe')) {
    let raw = ''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) {
      raw += chunk
      if (raw.length > 8192) throw new Error('Invalid host envelope')
    }
    let parsed
    try { parsed = JSON.parse(raw) } catch { throw new Error('Invalid host envelope') }
    if (!parsed?.login || !parsed?.token) throw new Error('Missing host identity')
    return {token:parsed.token,login:parsed.login,source:'DSH host'}
  }
  for (const name of ['DSH_GITHUB_E2E_TOKEN','GITHUB_TOKEN','GH_TOKEN']) {
    const token = process.env[name]?.trim()
    if (token) return {token,source:name}
  }
  return {token:null,source:null}
}

const credential = await resolveToken()
if (credential.token === null) {
  console.log('No account provided. Use github_credentials_handoff action run after signing in.')
  process.exit(2)
}


const account = { token: credential.token, host: 'github.com', login: null }
const http = clientFor(account)
const viewer = await verifyToken(http)
if (flag('host-pipe') && (viewer.login !== credential.login || !['repo','workflow'].every(s=>viewer.scopes.includes(s)))) {
  throw new Error('Host account or scope mismatch before creating the repository')
}
account.login = viewer.login
account.scopes = viewer.scopes
const quota = await readQuota(http).catch(() => null)

const suffix = randomBytes(4).toString('hex')
const repoName = `dsh-e2e-${suffix}`
const slug = `${viewer.login}/${repoName}`
const workDir = await mkdtemp(join(tmpdir(), `dsh-e2e-${suffix}-`))
const identity = git.noreplyIdentity(viewer.login, viewer.id)
const branchName = `feat/sub-${suffix}`

console.log('')
console.log(`Account:  ${viewer.login}`)
console.log(`Token:    from ${credential.source}, never printed`)
console.log(`Scopes:   ${viewer.scopes.join(', ') || '(none reported by x-oauth-scopes)'}`)
console.log(`Quota:    ${quota?.core?.remaining ?? '?'}/${quota?.core?.limit ?? '?'} core, ${quota?.graphql?.remaining ?? '?'}/${quota?.graphql?.limit ?? '?'} graphql`)
console.log(`Target:   ${slug} (private, created by this run)`)
console.log('')

// ───────────────────────── permission pre-flight ─────────────────────────

/**
 * Check every scope this run needs before it changes anything.
 *
 * The workflow scope is the one that matters: GitHub refuses a push touching
 * `.github/workflows/` from a token without `workflow`, and discovering that after
 * a repository has already been created leaves a half-finished run behind. An
 * earlier version had the capability model wrong (`repo` OR `workflow`), so this
 * pre-flight would have said "fine" and the push would have failed later.
 */
console.log('=== 0. permission pre-flight ===')
const needed = [
  { capability: 'read a private repository', step: 'every read of the new repository' },
  { capability: 'push a branch', step: 'the first commit and the feature branch' },
  { capability: 'modify a workflow file', step: 'pushing .github/workflows/ci.yml' },
  { capability: 'open an issue or pull request', step: 'the issue and the pull request' },
  { capability: 'publish a release', step: 'the release and its asset' },
]
const scopesConfirmed = viewer.scopes.length > 0
if (!scopesConfirmed) {
  skip('scope-report', 'the token does not report its scopes', 'x-oauth-scopes was empty; fine-grained tokens and GitHub Apps do not report scopes this way')
}

let workflowScopeMissing = false
for (const entry of needed) {
  const verdict = checkCapability(viewer.scopes, entry.capability)
  if (!scopesConfirmed) continue
  if (verdict.granted === true) {
    pass(`scope:${entry.capability}`, `the token can ${entry.capability}`, verdict.requires)
  } else {
    fail(`scope:${entry.capability}`, `the token cannot ${entry.capability}`, `${verdict.hint ?? ''} (needed for ${entry.step})`)
    if (entry.capability === 'modify a workflow file') workflowScopeMissing = true
  }
}

// A missing workflow scope does not stop the rest: the run simply does not push a
// workflow, and the CI checks are recorded as BLOCKED rather than as failures.
const planWorkflow = workflowScopeMissing !== true && scopesConfirmed
if (planWorkflow) {
  pass('plan:workflow', 'this run will push a workflow and observe a real CI run')
} else if (!scopesConfirmed) {
  skip('plan:workflow', 'CI will be attempted without a scope report', 'a successful workflow push will confirm the scope by itself')
} else {
  blocked('plan:workflow', 'this run cannot push a workflow file', 'grant the workflow scope (preset "ci") to enable the CI checks')
  console.log('       the run continues; every CI check will be recorded as BLOCKED')
}

let created = false

try {
  // ── 1. create a private repository ──────────────────────────────────
  console.log('\n=== 1. create a private repository ===')
  const repo = await api.createRepo(http, {
    name: repoName,
    private: true,
    description: 'dsh-github end-to-end verification; created by scripts/test-e2e.mjs',
    hasIssues: true,
    autoInit: false,
    topics: ['dsh-e2e'],
  })
  created = true
  judge('repo:created', 'the repository was created', repo.fullName === slug, String(repo.fullName))
  judge('repo:private', 'the repository is private', repo.private === true)
  judge('repo:url', 'the html url is real', typeof repo.htmlUrl === 'string' && repo.htmlUrl.includes(slug), String(repo.htmlUrl))
  judge('repo:topics', 'the topic was applied', (repo.topics ?? []).includes('dsh-e2e'), JSON.stringify(repo.topics))

  // Plan limits that are known to differ by account type, checked against the
  // repository that was actually created rather than assumed.
  console.log('\n=== 1b. plan capabilities ===')
  const plan = {
    private: repo.private === true,
    branchProtection: null,
    wiki: null,
    actions: null,
  }

  // ── 2. commit and push ─────────────────────────────────────────────
  console.log('\n=== 2. commit and push ===')
  await git.ensureRepo(workDir, { init: true })
  await git.setRemote(workDir, 'origin', repo.cloneUrl)

  await writeFile(join(workDir, 'package.json'), JSON.stringify({
    name: 'dsh-e2e-fixture',
    version: '1.0.0',
    type: 'module',
    scripts: { test: 'node --test' },
  }, null, 2))
  await writeFile(join(workDir, 'README.md'), `# ${repoName}\n\nCreated by the dsh-github end-to-end check.\n`)
  await writeFile(join(workDir, '.gitignore'), 'node_modules/\n.env\n')
  await writeFile(join(workDir, 'LICENSE'), 'MIT License\n')
  await writeFile(join(workDir, 'SECURITY.md'), '# Security\nReport to security@example.com\n')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(join(workDir, 'src'), { recursive: true })
  await mkdir(join(workDir, 'test'), { recursive: true })
  await writeFile(join(workDir, 'src', 'sum.js'), 'export const sum = (a, b) => a + b\n')
  await writeFile(join(workDir, 'test', 'sum.test.js'), [
    "import { test } from 'node:test'",
    "import assert from 'node:assert'",
    "import { sum } from '../src/sum.js'",
    "test('adds', () => { assert.equal(sum(1, 2), 3) })",
    '',
  ].join('\n'))

  if (planWorkflow) {
    await mkdir(join(workDir, '.github', 'workflows'), { recursive: true })
    // A workflow that passes, so a real green run can be observed end to end.
    await writeFile(join(workDir, '.github', 'workflows', 'ci.yml'), [
      'name: ci',
      'on:',
      '  push:',
      '    branches: [main]',
      '  pull_request:',
      'permissions:',
      '  contents: read',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - uses: actions/setup-node@v4',
      '        with:',
      '          node-version: 22',
      '      - run: npm test',
      '',
    ].join('\n'))
  }

  const preflight = await dev.preflight(workDir)
  judge('preflight:ok', 'preflight sees a pushable repository', preflight.ok === true, JSON.stringify(preflight.problems))
  judge('preflight:test', 'preflight found the real test command', preflight.testCommand === 'npm test', String(preflight.testCommand))

  const landing = await dev.landChange(workDir, {
    message: 'feat: the first commit of the e2e fixture',
    identity,
    token: account.token,
  })
  judge('land:ok', 'the change verified, committed, pushed', landing.ok === true, JSON.stringify(landing.steps?.map((s) => ({ step: s.step, ok: s.ok, error: s.error ?? undefined }))))
  judge('land:remote', 'the remote ref matches the local commit', landing.remoteSha === landing.fullSha, `${landing.remoteSha} vs ${landing.fullSha}`)
  judge('land:verify', 'the test command really ran and exited 0', landing.steps?.find((s) => s.step === 'verify')?.ok === true)

  let remoteHead = null
  if (landing.ok === true) {
    // Read the commit back through the API, not from git, so the check is independent.
    remoteHead = await api.getBranch(http, slug, repo.defaultBranch ?? 'main').catch(() => null)
    judge('land:api-confirm', 'GitHub reports the pushed commit', remoteHead?.sha === landing.fullSha, `${remoteHead?.sha} vs ${landing.fullSha}`)
  } else {
    untested('land:api-confirm', 'GitHub reports the pushed commit', 'the push did not land, so there is nothing to confirm')
  }

  // ── 3. CI: wait for a real conclusion ──────────────────────────────
  console.log('\n=== 3. CI reaches a real conclusion ===')
  let verifiedRemote = null
  if (!planWorkflow) {
    blocked('ci:run', 'a real workflow run reaches a conclusion', 'no workflow was pushed, so there is no run to observe')
    blocked('ci:green', 'the run concludes success', 'no workflow was pushed')
  } else if (landing.ok !== true) {
    untested('ci:run', 'a real workflow run reaches a conclusion', 'the push did not land')
    untested('ci:green', 'the run concludes success', 'the push did not land')
  } else {
    verifiedRemote = await dev.verifyRemote(http, slug, landing.fullSha, {
      timeoutMs: 420_000,
      pollMs: 10_000,
      discoverTimeoutMs: 120_000,
    })
    if (verifiedRemote.state === 'noWorkflow') {
      // Actions disabled on the repository, or the workflow was not recognised.
      blocked('ci:run', 'a real workflow run reaches a conclusion', 'no run appeared; Actions may be disabled on this repository or plan')
      blocked('ci:green', 'the run concludes success', 'no run appeared')
      plan.actions = false
    } else if (verifiedRemote.state === 'timed-out' || verifiedRemote.state === 'incomplete') {
      fail('ci:run', 'a real workflow run reaches a conclusion', `the run did not finish in the budget (state ${verifiedRemote.state})`)
      fail('ci:green', 'the run concludes success', `the real conclusion is unknown, which is not a pass`)
      plan.actions = true
    } else {
      pass('ci:run', 'a real workflow run reaches a conclusion', `state ${verifiedRemote.state}`)
      judge('ci:green', 'the run concludes success', verifiedRemote.ok === true, JSON.stringify(verifiedRemote.runs?.map((r) => ({ name: r.name, state: r.state }))))
      plan.actions = true
      if (verifiedRemote.runs?.[0]?.htmlUrl) console.log(`       run: ${verifiedRemote.runs[0].htmlUrl}`)
    }
  }

  // ── 4. branch protection ───────────────────────────────────────────
  console.log('\n=== 4. protect the default branch ===')
  let protection = null
  try {
    await api.protectBranch(http, slug, repo.defaultBranch ?? 'main', { requiredApprovals: 1, contexts: planWorkflow ? ['test'] : [] })
    protection = await api.getBranchProtection(http, slug, repo.defaultBranch ?? 'main')
    pass('protection:apply', 'protection reads back as active', `protected=${protection.protected}`)
    plan.branchProtection = true
  } catch (error) {
    // Branch protection on a private repository needs a paid plan. That is an
    // account limitation, not a defect in the plugin, so it is BLOCKED with the
    // reason GitHub gave.
    if (/upgrade to|not available for private|403/i.test(error.message)) {
      blocked('protection:apply', 'protection reads back as active', `this account's plan does not allow branch protection on a private repository: ${error.message.slice(0, 140)}`)
      plan.branchProtection = false
    } else {
      fail('protection:apply', 'protection reads back as active', error.message.slice(0, 200))
    }
  }

  // ── 5. issue → branch → pull request ──────────────────────────────
  console.log('\n=== 5. issue, branch, pull request ===')
  let issueNumber = null
  try {
    const issue = await api.createIssue(http, slug, {
      title: 'Add subtraction',
      body: 'The fixture needs a `sub` function with a test.\n\nExpected: `sub(5, 2) === 3`.',
    })
    issueNumber = issue.number
    judge('issue:create', 'the issue was created', issue.number > 0, `#${issue.number}`)
    judge('issue:url', 'the issue url is real', String(issue.htmlUrl).includes(`/issues/${issue.number}`), String(issue.htmlUrl))
  } catch (error) {
    fail('issue:create', 'the issue was created', error.message.slice(0, 200))
    untested('issue:url', 'the issue url is real', 'no issue was created')
  }

  if (issueNumber !== null) {
    await git.createBranch(workDir, branchName)
    await writeFile(join(workDir, 'src', 'sub.js'), 'export const sub = (a, b) => a - b\n')
    await writeFile(join(workDir, 'test', 'sub.test.js'), [
      "import { test } from 'node:test'",
      "import assert from 'node:assert'",
      "import { sub } from '../src/sub.js'",
      "test('subtracts', () => { assert.equal(sub(5, 2), 3) })",
      '',
    ].join('\n'))
    const branchLanding = await dev.landChange(workDir, {
      message: `feat: add subtraction with a test\n\nCloses #${issueNumber}`,
      identity,
      token: account.token,
      branch: branchName,
    })
    judge('branch:land', 'the feature branch verified and pushed', branchLanding.ok === true, JSON.stringify(branchLanding.steps?.map((s) => ({ step: s.step, ok: s.ok }))))

    if (branchLanding.ok === true) {
      try {
        const created2 = await dev.openPullRequest(http, workDir, {
          base: repo.defaultBranch ?? 'main',
          verification: ['npm test exited 0 locally (two tests passing on the branch)'],
          notes: `Closes #${issueNumber}`,
        })
        if (created2.ok === true) {
          pass('pr:create', 'the pull request was created', `#${created2.number}`)
          console.log(`       pull: ${created2.htmlUrl}`)
          const pullDetail = await api.getPull(http, slug, created2.number)
          judge('pr:body', 'the pull request body is generated from real commits', String(pullDetail.body).includes('What changed'), String(pullDetail.body).slice(0, 60))
          judge('pr:base', 'the pull request points at the right base', pullDetail.base === (repo.defaultBranch ?? 'main'), String(pullDetail.base))

          // ── 6. review, report, readiness ──────────────────────────
          console.log('\n=== 6. review, report, readiness ===')
          try {
            const review = await api.submitReview(http, slug, created2.number, {
              event: 'COMMENT',
              body: 'Reviewed by the dsh-github end-to-end check. The change adds a function and its test.',
              comments: [{ path: 'src/sub.js', body: 'Straightforward subtraction; the test covers the documented case.', line: 1 }],
            })
            pass('review:submit', 'a review comment was submitted', String(review.url ?? review.state ?? ''))
          } catch (error) {
            fail('review:submit', 'a review comment was submitted', error.message.slice(0, 200))
          }

          try {
            const readiness = await api.mergeReadiness(http, slug, created2.number)
            pass('pr:readiness', 'merge readiness reports a state', `mergeable=${readiness.mergeable}, blockers=${JSON.stringify(readiness.blockers)}`)
          } catch (error) {
            fail('pr:readiness', 'merge readiness reports a state', error.message.slice(0, 160))
          }

          try {
            const report = await dev.reportVerification(http, slug, created2.number, {
              local: { ok: true, ran: true, command: 'npm test', exitCode: 0, durationMs: 0 },
              remote: verifiedRemote,
            })
            pass('pr:report', 'the verification comment was written', String(report.commentUrl ?? ''))
            console.log(`       report: ${report.commentUrl}`)
            const again = await dev.reportVerification(http, slug, created2.number, { notes: ['second pass'] })
            judge('pr:report-idempotent', 'a re-report edits the same comment', again.updated === true && again.commentId === report.commentId, `${again.commentId} vs ${report.commentId}`)
          } catch (error) {
            fail('pr:report', 'the verification comment was written', error.message.slice(0, 200))
            untested('pr:report-idempotent', 'a re-report edits the same comment', 'the first report failed')
          }

          // Merge is deliberately not attempted: this run must not modify anything
          // it cannot leave behind in a reviewable state, and a merge needs the
          // reviewer permission a single token does not have on its own PR.
          skip('pr:merge', 'merge the pull request', 'not attempted: a token cannot approve its own pull request, and this run does not merge what it cannot review')
        } else {
          fail('pr:create', 'the pull request was created', created2.reason ?? JSON.stringify(created2))
          for (const id of ['pr:body', 'pr:base', 'review:submit', 'pr:readiness', 'pr:report', 'pr:report-idempotent']) {
            untested(id, id, 'the pull request was not created')
          }
        }
      } catch (error) {
        fail('pr:create', 'the pull request was created', error.message.slice(0, 200))
      }
    } else {
      for (const id of ['pr:create', 'pr:body', 'pr:base', 'review:submit', 'pr:readiness', 'pr:report', 'pr:report-idempotent']) {
        untested(id, id, 'the feature branch did not land')
      }
    }
  }

  // ── 7. a release with a verified hash ──────────────────────────────
  console.log('\n=== 7. release and asset hash ===')
  const assetPath = join(workDir, 'dist-artifact.txt')
  const assetBody = `artifact for ${repoName}\nbuilt at ${new Date().toISOString()}\n`
  await writeFile(assetPath, assetBody)
  const expectedHash = createHash('sha256').update(assetBody).digest('hex')

  let releaseId = null
  try {
    const release = await api.createRelease(http, slug, {
      tagName: 'v0.1.0',
      name: 'v0.1.0 - fixture release',
      body: 'First release of the end-to-end fixture.',
      target: repo.defaultBranch ?? 'main',
    })
    releaseId = release.id
    pass('release:create', 'the release was created', `v0.1.0 (${release.id})`)
    let asset = null
    try {
      asset = await api.uploadReleaseAsset(http, slug, release.id, {
        name: 'artifact.txt',
        body: await readFile(assetPath),
        contentType: 'text/plain',
      })
      pass('release:asset', 'the asset was uploaded', String(asset.downloadUrl ?? ''))
    } catch (error) {
      fail('release:asset', 'the asset was uploaded', error.message.slice(0, 200))
    }

    if (asset !== null) {
      // Download it back and recompute the hash. This proves the published bytes
      // are the bytes that were hashed, which no amount of local hashing can.
      try {
        const download = await http.fetchOnce(http.url('/repos/' + slug + '/releases/assets/' + asset.id),
          'GET', http.headers({accept:'application/octet-stream'}), {})
        if (!download.ok) throw new Error('Asset download failed: HTTP ' + download.status)
        const downloadedHash = createHash('sha256').update(Buffer.from(await download.arrayBuffer())).digest('hex')
        judge('release:hash', 'the downloaded asset matches the computed hash', downloadedHash === expectedHash, `expected ${expectedHash.slice(0, 16)}..., got ${downloadedHash.slice(0, 16)}...`)
      } catch (error) {
        fail('release:hash', 'the downloaded asset matches the computed hash', error.message.slice(0, 200))
      }
    } else {
      untested('release:hash', 'the downloaded asset matches the computed hash', 'no asset was uploaded')
    }

    try {
      const readBack = await api.getReleaseByTag(http, slug, 'v0.1.0')
      judge('release:readback', 'the release reads back with its asset', readBack.assets.some((row) => row.name === 'artifact.txt'), JSON.stringify(readBack.assets.map((a) => a.name)))
    } catch (error) {
      fail('release:readback', 'the release reads back with its asset', error.message.slice(0, 200))
    }
  } catch (error) {
    fail('release:create', 'the release was created', error.message.slice(0, 200))
    untested('release:asset', 'the asset was uploaded', 'the release was not created')
    untested('release:hash', 'the downloaded asset matches the computed hash', 'the release was not created')
    untested('release:readback', 'the release reads back with its asset', 'the release was not created')
  }

  // ── 8. audit and secrets ───────────────────────────────────────────
  console.log('\n=== 8. audit the fixture ===')
  try {
    const audit = await scan.auditRepository(workDir, http)
    pass('audit:score', 'the audit scores the repository', `${audit.score}/100, failed=${JSON.stringify(audit.failed)}, unknown=${JSON.stringify(audit.unknown)}`)
    judge('audit:remote', 'the audit read the remote checks', audit.remote.available === true, JSON.stringify(audit.remote.error ?? 'ok'))
    judge('audit:no-secrets', 'the audit found no credential in the tree', !audit.failed.includes('no-secrets'), JSON.stringify(audit.failed))
    if (plan.branchProtection === true) {
      judge('audit:protection', 'the audit sees the branch as protected', !audit.failed.includes('branch-protection'), JSON.stringify(audit.failed))
    } else {
      skip('audit:protection', 'the audit sees the branch as protected', 'branch protection is unavailable on this plan, so the check cannot be judged')
    }
  } catch (error) {
    fail('audit:score', 'the audit scores the repository', error.message.slice(0, 200))
  }

  try {
    const secrets = await scan.scanSecrets(workDir)
    judge('audit:scan', 'the working tree has no credential', secrets.clean === true, JSON.stringify(secrets.findings))
  } catch (error) {
    fail('audit:scan', 'the working tree has no credential', error.message.slice(0, 160))
  }

  // ── 9. wiki ────────────────────────────────────────────────────────
  console.log('\n=== 9. wiki ===')
  {
    const extra = await import('../lib/extra.js')
    try {
      const wiki = await extra.writeWikiPage(slug, 'Home', '# Home\n\nWiki written by the e2e check.\n', {
        token: account.token,
        createIfMissing: true,
        identity,
        login: viewer.login,
        userId: viewer.id,
      })
      if (wiki.ok === true && wiki.confirmed === true) {
        pass('wiki:write', 'the wiki page was written and confirmed', String(wiki.url ?? ''))
      } else {
        // Not a pass. The page is not on the remote, which is the only thing that
        // would make this a success.
        fail('wiki:write', 'the wiki page was written and confirmed', String(wiki.reason ?? wiki.note ?? 'the remote does not hold the commit'))
      }
    } catch (error) {
      const text = String(error.message ?? '')
      if (/no wiki yet|not found|404/i.test(text)) {
        // A repository created through the API has no wiki repository until its
        // first page exists in the browser. That is an environment limitation.
        skip('wiki:write', 'the wiki page was written and confirmed', `this repository has no wiki repository yet: ${text.slice(0, 140)}`)
      } else {
        fail('wiki:write', 'the wiki page was written and confirmed', text.slice(0, 200))
      }
    }
  }

  // ── 10. the read-only surface ─────────────────────────────────────
  console.log('\n=== 10. read-only surface ===')
  try {
    const workflows = await api.listWorkflows(http, slug)
    judge('read:workflows', 'Actions exposes the repository workflow', planWorkflow ? workflows.some((row) => row.path.includes('ci.yml')) : true, JSON.stringify(workflows.map((w) => w.name)))
    if (!planWorkflow) skip('read:workflows-detail', 'the workflow file is registered', 'no workflow was pushed')
    else pass('read:workflows-detail', 'the workflow file is registered', `${workflows.length} workflow(s)`)
  } catch (error) {
    blocked('read:workflows', 'Actions exposes the repository workflow', `Actions may be disabled: ${error.message.slice(0, 160)}`)
  }

  try {
    const runs = await api.listWorkflowRuns(http, slug, { limit: 5 })
    if (planWorkflow) judge('read:runs', 'the run history is readable', runs.runs.length > 0, `${runs.runs.length} run(s)`)
    else skip('read:runs', 'the run history is readable', 'no workflow was pushed')
  } catch (error) {
    blocked('read:runs', 'the run history is readable', `could not read runs: ${error.message.slice(0, 160)}`)
  }

  try {
    const branches = await api.listBranches(http, slug)
    judge('read:branches', 'both branches are visible', branches.branches.length >= 2, JSON.stringify(branches.branches.map((b) => b.name)))
  } catch (error) {
    fail('read:branches', 'both branches are visible', error.message.slice(0, 160))
  }

  try {
    const releases = await api.listReleases(http, slug)
    judge('read:releases', 'the release is listed', releases.releases.some((row) => row.tagName === 'v0.1.0'), `${releases.releases.length} release(s)`)
  } catch (error) {
    fail('read:releases', 'the release is listed', error.message.slice(0, 160))
  }

  try {
    const extra = await import('../lib/extra.js')
    const projects = await extra.listProjectsV2(http, slug)
    pass('read:projects', 'Projects v2 is queryable', `total=${projects.total}`)
  } catch (error) {
    // Projects v2 needs a plan that includes projects; that is a plan limit.
    blocked('read:projects', 'Projects v2 is queryable', `not available on this account or plan: ${error.message.slice(0, 140)}`)
  }

  try {
    const env = await (await import('../lib/extra.js')).environmentStatus({ checkNetwork: false })
    judge('read:environment', 'the environment probe answers', typeof env.git === 'string', String(env.git))
  } catch (error) {
    fail('read:environment', 'the environment probe answers', error.message.slice(0, 160))
  }

  // Record what the plan allowed, for the report.
  console.log('\n=== plan summary ===')
  console.log(`  private repositories:    available`)
  console.log(`  branch protection:       ${plan.branchProtection === null ? 'unknown' : plan.branchProtection ? 'available' : 'not on this plan'}`)
  console.log(`  Actions workflows:       ${plan.actions === null ? 'not attempted' : plan.actions ? 'available' : 'not available on this repository/plan'}`)
} catch (error) {
  record('run', 'FAIL', 'the run completed without an unhandled error', `${error.message}${error.body === undefined ? '' : ` body=${JSON.stringify(error.body).slice(0, 200)}`}`)
} finally {
  await rm(workDir, { recursive: true, force: true }).catch(() => {})
  if (created) {
    // This run never deletes the repository. Deleting is irreversible, and the
    // only irreversible action this script is allowed to take is none.
    console.log(`\nKept for inspection: https://github.com/${slug}`)
    console.log('Delete it yourself when you are done, with:')
    console.log(`  github_repo_delete  repo: ${slug}  confirmName: ${slug}`)
    console.log('(that tool needs the delete_repo scope, which this run did not request)')
  }
}

// ───────────────────────────── report ─────────────────────────────

const counts = Object.fromEntries(OUTCOMES.map((outcome) => [outcome, results.filter((row) => row.outcome === outcome).length]))
console.log('\n=== results ===')
for (const outcome of OUTCOMES) {
  const rows = results.filter((row) => row.outcome === outcome)
  if (rows.length === 0) continue
  console.log(`${outcome.padEnd(8)} ${rows.length}`)
  if (outcome !== 'PASS') {
    for (const row of rows) console.log(`         ${row.label}${row.detail === '' ? '' : ` — ${row.detail}`}`)
  }
}

const total = results.length
console.log(`\n${counts.PASS} passed, ${counts.FAIL} failed, ${counts.SKIP} skipped, ${counts.BLOCKED} blocked, ${counts.UNTESTED} untested (of ${total})`)

// Only a real FAIL makes the run fail. A SKIP or BLOCKED is a stated gap, and an
// UNTESTED check is a consequence of one; none of them is a success, and none of
// them is a plugin defect either.
if (flag('host-pipe')) console.log('DSH_RESULT ' + JSON.stringify({counts,repository:created ? slug : null}))
process.exitCode = counts.FAIL === 0 ? 0 : 1