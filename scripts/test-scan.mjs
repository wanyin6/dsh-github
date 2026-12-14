// Scanner verification: plant real-shaped secrets, assert they are found, then
// clean up. Run with `node scripts/test-scan.mjs`.
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureRepo, stage, commit, noreplyIdentity } from '../lib/git.js'
import { scanSecrets, scanHistory, auditLocal, auditDependencies } from '../lib/scan.js'

const root = await mkdtemp(join(tmpdir(), 'dsh-scan-'))
let failures = 0
const check = (name, condition, detail = '') => {
  if (condition) {
    console.log(`  ok   ${name}`)
  } else {
    failures += 1
    console.log(`  FAIL ${name}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

try {
  await ensureRepo(root, { init: true })
  const identity = noreplyIdentity('scanner-test', 1)

  // Clean baseline first: a repository with nothing secret must scan clean.
  await writeFile(join(root, 'README.md'), '# clean project\n')
  await writeFile(join(root, '.gitignore'), 'node_modules/\n.env\n')
  await stage(root)
  await commit(root, 'chore: initial clean commit', { identity })
  const clean = await scanSecrets(root)
  check('clean repository scans clean', clean.clean === true, JSON.stringify(clean.findings))

  // Plant credential-shaped values in files that are actually tracked.
  await writeFile(join(root, 'config.js'), `const t = "ghp_${'a'.repeat(36)}"\nconst k = "AKIA${'B'.repeat(16)}"\n`)
  await writeFile(join(root, 'aws.pem'), '-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----\n')
  const dirty = await scanSecrets(root)
  const found = (id) => dirty.findings.some((finding) => finding.pattern.toLowerCase().includes(id))

  check('detects a GitHub classic token', dirty.findings.some((f) => f.pattern.includes('classic')))
  check('detects an AWS access key', found('aws'))
  check('detects a private key block', dirty.findings.some((f) => f.pattern.includes('Private key') || f.pattern.includes('PEM')))
  check('reports line numbers', dirty.findings.every((f) => f.kind === 'file' || typeof f.line === 'number'))
  check('never echoes the full secret', dirty.findings.every((f) => f.excerpt === undefined || f.excerpt.includes('*')))
  check('counts severity', dirty.bySeverity.critical > 0, JSON.stringify(dirty.bySeverity))

  // Commit the secret so the history scan has something to find.
  await stage(root)
  await commit(root, 'feat: add config', { identity })
  const history = await scanHistory(root, { maxCommits: 20 })
  check('history scan finds the committed secret', history.hits.length > 0, JSON.stringify(history.hits))
  check('history hit names the commit', history.hits.every((hit) => typeof hit.commit === 'string' && hit.commit.length >= 7))

  // Local audit must run with no network and produce a score.
  const audit = await auditLocal(root)
  check('local audit runs', audit.ok === true)
  check('local audit scores 0-100', audit.score >= 0 && audit.score <= 100, String(audit.score))
  check('local audit fails no-secrets', audit.failed.includes('no-secrets') || audit.failed.includes('no-secrets-history'))
  check('local audit reports passed and total', audit.passed <= audit.total)

  // Dependency inventory on a manifest.
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { left: '^1.0.0', exact: '2.3.4' } }, null, 2))
  const deps = await auditDependencies(root, { timeoutMs: 20_000 })
  check('dependency inventory reads package.json', deps.inventoryCount === 2, String(deps.inventoryCount))
  check('unpinned dependencies are surfaced', deps.unpinnedCount >= 1, String(deps.unpinnedCount))
  check('dependency audit says whether a real audit ran', deps.audits.every((row) => typeof row.available === 'boolean'))
} finally {
  await rm(root, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nscanner: all checks passed' : `\nscanner: ${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
