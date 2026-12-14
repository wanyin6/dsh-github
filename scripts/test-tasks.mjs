// Registry and routine verification against real repositories on disk.
// No network, no token: proves the bookkeeping and the two offline routines.
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureRepo, noreplyIdentity, stage, commit } from '../lib/git.js'
import { ProjectRegistry, runRoutine, runProject, runDueProjects, ROUTINES, maintenancePrompt } from '../lib/tasks.js'

const base = await mkdtemp(join(tmpdir(), 'dsh-tasks-'))
const registryPath = join(base, 'projects.json')
const journalPath = join(base, 'journal.json')

let failures = 0
const check = (name, condition, detail = '') => {
  if (condition) console.log(`  ok   ${name}`)
  else {
    failures += 1
    console.log(`  FAIL ${name}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

try {
  const registry = new ProjectRegistry({ path: registryPath, journalPath })
  const identity = noreplyIdentity('tasks-test', 3)

  // A project that is in good shape.
  const good = join(base, 'good')
  await mkdir(good, { recursive: true })
  await ensureRepo(good, { init: true })
  await writeFile(join(good, 'package.json'), JSON.stringify({ name: 'good', version: '1.0.0', scripts: { test: 'node --test' } }, null, 2))
  await writeFile(join(good, 'README.md'), '# good\nA well-kept project.\n')
  await writeFile(join(good, 'LICENSE'), 'MIT\n')
  await writeFile(join(good, '.gitignore'), 'node_modules/\n.env\n')
  await writeFile(join(good, 'AGENTS.md'), '# Rules\nVerify before claiming done.\n')
  await writeFile(join(good, 'SECURITY.md'), '# Security\nReport to security@example.com\n')
  await mkdir(join(good, '.github', 'workflows'), { recursive: true })
  await writeFile(join(good, '.github', 'workflows', 'ci.yml'), 'name: ci\non: [push]\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n')
  await stage(good)
  await commit(good, 'chore: initial project', { identity })

  // A project that has a committed secret.
  const bad = join(base, 'bad')
  await mkdir(bad, { recursive: true })
  await ensureRepo(bad, { init: true })
  await writeFile(join(bad, 'index.js'), `const token = 'ghp_${'z'.repeat(36)}'\nmodule.exports = token\n`)
  await stage(bad)
  await commit(bad, 'feat: something', { identity })

  // 1. Registration reads real facts from disk.
  const goodEntry = await registry.add(good, { routines: ['health', 'secrets'], intervalHours: 1 })
  check('register records the root', goodEntry.root.endsWith('good'), goodEntry.root)
  check('register records the real test command', goodEntry.testCommand === 'npm test', String(goodEntry.testCommand))
  check('register records the language', goodEntry.language === 'JavaScript/TypeScript', String(goodEntry.language))

  const badEntry = await registry.add(bad)
  check('register accepts a second project', badEntry.root.endsWith('bad'))

  const listed = await registry.list()
  check('registry lists both projects', listed.projects.length === 2, String(listed.projects.length))

  // 2. Re-registering updates in place instead of duplicating.
  await registry.add(good, { intervalHours: 6 })
  const afterUpdate = await registry.list()
  check('re-register updates instead of duplicating', afterUpdate.projects.length === 2, String(afterUpdate.projects.length))
  const refreshed = await registry.get(good)
  check('re-register keeps the new interval', refreshed.intervalHours === 6, String(refreshed.intervalHours))

  // 3. The health routine on the good project.
  const healthGood = await runRoutine('health', goodEntry, {})
  check('health runs on a clean project', healthGood.status !== 'failed', JSON.stringify(healthGood.findings))
  check('health reports a numeric score', typeof healthGood.findings.score === 'number', String(healthGood.findings.score))

  // 4. The secrets routine on the project with a committed token.
  const secretsBad = await runRoutine('secrets', badEntry, {})
  check('secrets routine fails on a committed token', secretsBad.status === 'failed', secretsBad.summary)
  check('secrets routine counts the finding', (secretsBad.findings.tree + secretsBad.findings.history) > 0, JSON.stringify(secretsBad.findings))

  // 5. An unknown routine is refused rather than silently doing nothing.
  const unknown = await runRoutine('not-a-routine', goodEntry, {})
  check('unknown routine fails loudly', unknown.status === 'failed' && /unknown routine/.test(unknown.reason ?? ''))

  // 6. A token-needing routine without a client fails with a clear reason.
  const ciNoClient = await runRoutine('ci', goodEntry, { http: null })
  check('ci routine without a client fails clearly', ciNoClient.status === 'failed' && /authenticated/.test(ciNoClient.summary))

  // 7. runProject aggregates and journals.
  const runGood = await runProject(goodEntry, { registry })
  check('runProject returns a status', ['ok', 'attention', 'failed'].includes(runGood.status), runGood.status)
  const journal = await registry.journal()
  check('runProject writes a journal entry', journal.entries.length >= 1, String(journal.entries.length))
  check('journal entry names the routines', Array.isArray(journal.entries[0]?.routines), JSON.stringify(journal.entries[0]))

  // 8. The recorded last-check time reaches the registry.
  const checked = await registry.get(good)
  check('last checked time is recorded', typeof checked.lastCheckedAt === 'string', String(checked.lastCheckedAt))

  // 9. Staleness: the project that was just checked is not stale; the one that
  //    was only probed by a single routine never recorded a check, so it is.
  const stale = await registry.stale()
  const staleRoots = stale.stale.map((row) => row.root.split(/[\\/]/).pop())
  check('a just-checked project is not stale', !staleRoots.includes('good'), JSON.stringify(staleRoots))
  check('a never-checked project reports as never checked', stale.stale.some((row) => row.never === true), JSON.stringify(stale.stale))

  // 10. Force it stale by moving the clock forward.
  const staleLater = await registry.stale(Date.now() + 8 * 3_600_000)
  check('moving the clock forward makes both stale', staleLater.stale.length === 2, JSON.stringify(staleLater.stale.map((row) => row.root)))
  check('stale entry reports the interval', staleLater.stale.every((row) => typeof row.intervalHours === 'number'))

  // 11. dueOnly skips the project that is inside its interval and runs the one
  //     that has never been checked.
  const notDue = await runDueProjects({ registry, dueOnly: true })
  check('dueOnly skips fresh projects', notDue.ran === 1, String(notDue.ran))
  check('dueOnly ran the never-checked project', notDue.results.every((row) => row.root.split(/[\\/]/).pop() !== 'good'), JSON.stringify(notDue.results.map((row) => row.root)))

  // 12. dueOnly runs them once they are old.
  const realNow = Date.now()
  const dueLater = await runDueProjects({ registry, dueOnly: true, now: realNow + 48 * 3_600_000 })
  check('dueOnly runs the aged projects', dueLater.ran === 2, String(dueLater.ran))

  // 13. A missing root is reported, not crashed.
  const missing = join(base, 'gone')
  await mkdir(missing, { recursive: true })
  await registry.add(missing)
  await rm(missing, { recursive: true, force: true })
  const withMissing = await runDueProjects({ registry, dueOnly: false })
  check('a vanished root is reported as failed', withMissing.results.some((row) => row.status === 'failed'))
  await registry.remove(missing)

  // 14. Removal is real.
  const removed = await registry.remove(bad)
  check('remove drops the entry', removed.removed === 1, JSON.stringify(removed))

  // 15. The routine catalogue is complete and self-describing.
  check('every routine declares whether it needs a token', ROUTINES.every((row) => typeof row.needsToken === 'boolean'))
  check('every routine has a description', ROUTINES.every((row) => typeof row.description === 'string' && row.description.length > 10))

  // 16. The maintenance prompt is a real instruction, not a placeholder.
  const prompt = await maintenancePrompt({ registry })
  check('maintenance prompt names a project', prompt.includes('good'), prompt.slice(0, 120))
  check('maintenance prompt names the tool to call', prompt.includes('github_task_run'), prompt.slice(0, 200))

  const emptyPrompt = await maintenancePrompt({ registry: new ProjectRegistry({ path: join(base, 'none.json'), journalPath: join(base, 'none-journal.json') }) })
  check('maintenance prompt handles an empty registry', /No project is registered/.test(emptyPrompt), emptyPrompt.slice(0, 100))
} finally {
  await rm(base, { recursive: true, force: true })
}

console.log(failures === 0 ? '\ntasks: all checks passed' : `\ntasks: ${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
