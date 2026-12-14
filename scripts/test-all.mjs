// Run every local verification suite in order and report one verdict.
//
// "Local" here is meaningful: none of these need a GitHub token or network
// access beyond what the OS already provides. They prove the parts of the plugin
// that can be proven without an account — module load, tool registration, the
// git surface, the scanner, the development loop, the maintenance registry — so
// a failure in one of them is never mistaken for "the token is missing".
import { spawn } from 'node:child_process'

const SUITES = [
  { name: 'plugin load', file: 'scripts/test-plugin.mjs', what: 'every tool registers with a valid schema' },
  { name: 'auth policy', file: 'scripts/test-auth.mjs', what: 'scope minimality, capability report, pending-session store' },
  { name: 'device flow', file: 'scripts/test-deviceflow.mjs', what: 'the five login outcomes against a fake OAuth server' },
  { name: 'automated login', file: 'scripts/test-login.mjs', what: 'browser opening, host allow-list, background watcher, reuse, degradation' },
  { name: 'Windows login', file: 'scripts/test-windows-login.mjs', what: 'GCM consent, reuse and isolated handoff' },
  { name: 'host reuse', file: 'scripts/test-host-login.mjs', what: 'tool invocation and restart with stubbed Git and network' },
  { name: 'credentials', file: 'scripts/test-secrets.mjs', what: 'a token cannot leave by any observable route' },
  { name: 'git surface', file: 'scripts/test-git.mjs', what: 'init, commit, branch, merge, conflict, tag, checkpoint, worktree' },
  { name: 'scanner', file: 'scripts/test-scan.mjs', what: 'secret detection, history scan, hygiene audit, dependency inventory' },
  { name: 'dev loop', file: 'scripts/test-dev.mjs', what: 'verify, commit, push, remote confirmation, diff review' },
  { name: 'extra', file: 'scripts/test-extra.mjs', what: 'wiki clone-write-push, signing status, projects v2 guards, environment probe' },
  { name: 'tasks', file: 'scripts/test-tasks.mjs', what: 'registry, routines, journal, staleness' },
  { name: 'e2e harness', file: 'scripts/test-e2e-harness.mjs', what: 'the outcome model, credential handling and pre-flight of the live run' },
  { name: 'documentation', file: 'scripts/test-docs.mjs', what: 'every count a document states matches the source' },
]

/** Run one node script and collect its exit code and output. */
function runSuite(file, extraArgs = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [file, ...extraArgs], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
    })
    let out = ''
    child.stdout.on('data', (chunk) => {
      out += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      out += String(chunk)
    })
    child.on('close', (code) => resolve({ code, out }))
    child.on('error', (error) => resolve({ code: 1, out: String(error) }))
  })
}

const results = []
let measuredToolCount = 0
for (const suite of SUITES) {
  process.stdout.write(`\n=== ${suite.name} (${suite.what}) ===\n`)
  // The documentation check needs the tool count the plugin-load suite measured,
  // so the two cannot drift apart.
  const args = suite.name === 'documentation' ? [String(measuredToolCount)] : []
  const result = await runSuite(suite.file, args)
  const lines = result.out.trimEnd().split('\n')
  const passes = lines.filter((line) => line.includes('  ok   ')).length
  const failures = lines.filter((line) => line.includes('  FAIL')).length
  if (suite.name === 'plugin load') {
    const measured = /\((\d+) tools verified\)/.exec(result.out)
    if (measured !== null) measuredToolCount = Number(measured[1])
  }
  process.stdout.write(`${lines.slice(-3).join('\n')}\n`)
  results.push({ ...suite, code: result.code, passes, failures })
}

process.stdout.write('\n=== summary ===\n')
let totalPasses = 0
let totalFailures = 0
let failedSuites = 0
for (const row of results) {
  totalPasses += row.passes
  totalFailures += row.failures
  if (row.code !== 0) failedSuites += 1
  process.stdout.write(`${row.code === 0 ? 'PASS' : 'FAIL'}  ${row.name.padEnd(14)} ${String(row.passes).padStart(3)} ok, ${row.failures} failed\n`)
}
process.stdout.write(`\n${totalPasses} assertions passed, ${totalFailures} failed, ${failedSuites} of ${results.length} suites failed\n`)
process.exitCode = failedSuites === 0 ? 0 : 1
