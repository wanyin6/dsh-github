// Verification of the autonomous development loop against a real local git
// repository and a real bare remote: no mocks, no simulated results.
//
// This proves the parts that do not need GitHub: verification, commit, push,
// remote-ref confirmation, diff review, and preflight. It also proves the loop
// refuses to report success when a step genuinely failed.
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from '../lib/exec.js'
import { ensureRepo, setRemote, noreplyIdentity, stage, commit } from '../lib/git.js'
import { verify, landChange, reviewDiff, preflight, briefProject, extractFailure, reportVerification } from '../lib/dev.js'

const base = await mkdtemp(join(tmpdir(), 'dsh-dev-'))
const bare = join(base, 'origin.git')
const work = join(base, 'work')

let failures = 0
const check = (name, condition, detail = '') => {
  if (condition) console.log(`  ok   ${name}`)
  else {
    failures += 1
    console.log(`  FAIL ${name}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

try {
  // A real bare repository stands in for GitHub: push and ls-remote are the same
  // code paths they will use against the real remote.
  await mkdir(bare, { recursive: true })
  await run('git', ['init', '--bare', '-b', 'main'], { cwd: bare })

  await mkdir(work, { recursive: true })
  await ensureRepo(work, { init: true })
  const identity = noreplyIdentity('dev-loop', 7)
  await setRemote(work, 'origin', bare)

  await writeFile(join(work, 'package.json'), JSON.stringify({
    name: 'dev-loop-fixture',
    version: '1.0.0',
    scripts: { test: 'node --test' },
  }, null, 2))
  await mkdir(join(work, 'test'), { recursive: true })
  await writeFile(join(work, 'test', 'sum.test.js'), [
    "import { test } from 'node:test'",
    "import assert from 'node:assert'",
    "import { sum } from '../src/sum.js'",
    "test('adds', () => { assert.equal(sum(1, 2), 3) })",
    '',
  ].join('\n'))
  await mkdir(join(work, 'src'), { recursive: true })
  await writeFile(join(work, 'src', 'sum.js'), 'export const sum = (a, b) => a + b\n')
  await stage(work)
  await commit(work, 'feat: add sum with a test', { identity })

  // 1. A genuine passing verification.
  const passing = await verify(work, { kind: 'test' })
  check('verify finds the declared test command', passing.command === 'npm test', String(passing.command))
  check('verify reports a real pass', passing.ok === true, passing.outputTail)

  // 2. A genuine failing verification: broken code, untouched test.
  await writeFile(join(work, 'src', 'sum.js'), 'export const sum = (a, b) => a - b\n')
  const failing = await verify(work, { kind: 'test' })
  check('verify reports a real failure', failing.ok === false)
  check('failing verdict names the exit code', /exited [1-9]/.test(failing.verdict), failing.verdict)

  // 3. The loop refuses to commit a failing change.
  const blocked = await landChange(work, { message: 'feat: broken', identity, token: undefined })
  check('landChange stops at verify', blocked.ok === false && blocked.failedAt === 'verify', JSON.stringify(blocked.failedAt))
  check('landChange explains what to do', /fix the failure/.test(blocked.note ?? ''), blocked.note)

  // 4. Fix the code and land the change for real.
  await writeFile(join(work, 'src', 'sum.js'), 'export const sum = (a, b) => a + b\n')
  await writeFile(join(work, 'src', 'mul.js'), 'export const mul = (a, b) => a * b\n')
  const landed = await landChange(work, { message: 'feat: add multiplication', identity })
  check('landChange verifies, commits, pushes', landed.ok === true, JSON.stringify(landed.steps))
  check('push is confirmed against the remote ref', landed.remoteSha === landed.fullSha, `${landed.remoteSha} vs ${landed.fullSha}`)

  const lsRemote = await run('git', ['ls-remote', bare, 'refs/heads/main'], { cwd: work })
  check('the bare remote really holds the commit', lsRemote.stdout.trim().startsWith(String(landed.fullSha).slice(0, 40)), lsRemote.stdout.trim())

  // 5. Preflight sees a healthy repository.
  const pre = await preflight(work)
  check('preflight reports a pusheable repository', pre.ok === true, JSON.stringify(pre.problems))
  check('preflight names the real test command', pre.testCommand === 'npm test', String(pre.testCommand))

  // 6. Diff review catches the "made it pass by deleting the test" shape.
  await writeFile(join(work, 'test', 'sum.test.js'), [
    "import { test } from 'node:test'",
    "test('adds', () => {",
    '  // assertion removed',
    '})',
    '',
  ].join('\n'))
  const review = await reviewDiff(work)
  check('diff review notices removed assertions', review.blockers > 0, JSON.stringify(review.observations))
  check('diff review names the file', review.observations.some((row) => row.path.includes('sum.test.js')))

  // 7. Diff review catches a swallowed error and a debug print.
  await writeFile(join(work, 'src', 'io.js'), [
    'export function load() {',
    '  try { JSON.parse("") } catch (error) {}',
    '  console.log("debug")',
    '  return 1',
    '}',
    '',
  ].join('\n'))
  const review2 = await reviewDiff(work)
  check('diff review notices an empty catch', review2.observations.some((row) => row.message.includes('empty catch')))
  check('diff review notices debug output', review2.observations.some((row) => row.message.includes('debug output')))

  // 8. Project brief reads the real conventions.
  await writeFile(join(work, 'AGENTS.md'), '# Rules\n\nNever weaken a test.\n')
  const brief = await briefProject(work)
  check('brief reads AGENTS.md', (brief.conventions.agents ?? '').includes('Never weaken a test'))
  check('brief names the test command', brief.nextStep.includes('npm test'), brief.nextStep)

  // 9. A project without a test command is not called verified.
  const empty = join(base, 'empty')
  await mkdir(empty, { recursive: true })
  await ensureRepo(empty, { init: true })
  const noTest = await verify(empty, { kind: 'test' })
  check('missing test command is a failure, not a pass', noTest.ok === false && noTest.ran === false, JSON.stringify(noTest))

  // 10. Failure log extraction keeps the error, drops the noise.
  const log = Array.from({ length: 200 }, (_, index) => `line ${index} noise`).join('\n') + '\n##[error]Process completed with exit code 1.\n'
  const extracted = extractFailure(log)
  check('log extraction finds the error line', extracted.includes('##[error]'), extracted.slice(0, 120))
  check('log extraction drops the noise', extracted.length < log.length)

  // 11. The verification report never claims a check that was not observed.
  //     The API surface is injected, so the comment body can be inspected without
  //     a network, and the claim is tested rather than asserted.
  {
    const posted = []
    const fakeApi = {
      getPull: async () => ({ number: 1, headSha: 'abc', htmlUrl: 'https://github.com/o/r/pull/1' }),
      upsertVerificationComment: async (_http, _slug, number, options) => {
        posted.push({ number, body: options.body })
        return { created: true, id: 90 + posted.length, htmlUrl: 'https://github.com/o/r/pull/1#issuecomment-99' }
      },
    }
    const fakeHttp = { host: 'github.com' }

    const nothing = await reportVerification(fakeHttp, 'o/r', 1, { api: fakeApi })
    check('with no evidence the report says unverified', /Treat this change as unverified/.test(posted[0].body), posted[0].body.slice(-160))
    check('the missing local check is stated, not implied', /not recorded/.test(posted[0].body))
    check('the missing ci check is stated, not implied', /not checked/.test(posted[0].body))
    check('the result reports unverified', nothing.verified === false)

    const failing = await reportVerification(fakeHttp, 'o/r', 1, {
      api: fakeApi,
      local: { ok: false, ran: true, command: 'npm test', exitCode: 1 },
      remote: { ok: false, state: 'failure', failingJobs: [{ name: 'test (22)' }] },
    })
    check('a failing local command is reported as failed', /Local command \| failed/.test(posted[1].body), posted[1].body.slice(0, 200))
    check('a failing run names the failing job', /failing: test \(22\)/.test(posted[1].body))
    check('a failing run is not called passed', failing.verified === false)

    const passing = await reportVerification(fakeHttp, 'o/r', 1, {
      api: fakeApi,
      local: { ok: true, ran: true, command: 'npm test', exitCode: 0, durationMs: 1200 },
      remote: { ok: true, state: 'success', runs: [{ name: 'ci', runId: 5, htmlUrl: 'https://github.com/o/r/actions/runs/5', state: 'success' }] },
    })
    check('a passing local command is reported as passed', /Local command \| passed/.test(posted[2].body))
    check('a passing run carries a real link', /\[ci #5\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/5\)/.test(posted[2].body))
    check('the report is verified when a real check passed', passing.verified === true)
    check('the columns summarise both sides', passing.columns.local === 'passed' && passing.columns.remote === 'success', JSON.stringify(passing.columns))

    const noWorkflow = await reportVerification(fakeHttp, 'o/r', 1, { api: fakeApi, remote: { ok: false, state: 'noWorkflow' } })
    check('a repository with no workflow says so', /no workflow/.test(posted[3].body), posted[3].body.slice(0, 200))
    check('no workflow is not reported as a pass', noWorkflow.verified === false)

  }
} finally {
  await rm(base, { recursive: true, force: true })
}

console.log(failures === 0 ? '\ndev loop: all checks passed' : `\ndev loop: ${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
