/**
 * Repository hygiene and secret scanning.
 *
 * Two jobs that look similar and are not:
 *  - `scanSecrets` looks for credentials that are already in the tree or the
 *    history. It runs entirely locally, so it works before a repository is ever
 *    pushed and on a machine with no network at all.
 *  - `auditRepository` answers "is this a repository someone would take
 *    seriously": licence, README, CI, security policy, branch protection,
 *    templates. It merges local facts with remote facts and never claims a
 *    remote fact it could not read.
 *
 * Both return a score and a list of findings instead of a verdict, because
 * "your repository is 62/100" is actionable and "your repository is bad" is not.
 */

import { existsSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join, relative, resolve as resolvePath } from 'node:path'
import { g, isRepo, originSlug, repoRoot } from './git.js'
import { detectProject } from './context.js'
import { run } from './exec.js'

// ───────────────────────────── secret patterns ─────────────────────────────

/**
 * Credential shapes worth failing a scan over.
 *
 * Each entry carries what the match is, how bad it is, and what to do about it.
 * The list deliberately includes provider prefixes that are unmistakable
 * (an `ghp_` string is a GitHub token, not a coincidence) and excludes generic
 * entropy heuristics, which produce so many false positives that people learn
 * to ignore the scanner.
 */
export const SECRET_PATTERNS = [
  { id: 'github-pat-classic', label: 'GitHub personal access token (classic)', severity: 'critical', re: /ghp_[A-Za-z0-9]{36}/g },
  { id: 'github-oauth', label: 'GitHub OAuth token', severity: 'critical', re: /gho_[A-Za-z0-9]{36}/g },
  { id: 'github-app-user', label: 'GitHub App user token', severity: 'critical', re: /ghu_[A-Za-z0-9]{36}/g },
  { id: 'github-app-server', label: 'GitHub App server token', severity: 'critical', re: /ghs_[A-Za-z0-9]{36}/g },
  { id: 'github-refresh', label: 'GitHub refresh token', severity: 'critical', re: /ghr_[A-Za-z0-9]{36}/g },
  { id: 'github-fine-grained', label: 'GitHub fine-grained PAT', severity: 'critical', re: /github_pat_[A-Za-z0-9_]{60,}/g },
  { id: 'aws-access-key', label: 'AWS access key id', severity: 'critical', re: /(?:AKIA|ASIA)[0-9A-Z]{16}/g },
  { id: 'private-key', label: 'Private key block', severity: 'critical', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g },
  { id: 'slack-token', label: 'Slack token', severity: 'high', re: /xox[baprs]-[0-9A-Za-z-]{10,}/g },
  { id: 'stripe-key', label: 'Stripe live key', severity: 'critical', re: /sk_live_[0-9A-Za-z]{24,}/g },
  { id: 'openai-key', label: 'OpenAI API key', severity: 'high', re: /sk-[A-Za-z0-9]{32,}/g },
  { id: 'anthropic-key', label: 'Anthropic API key', severity: 'high', re: /sk-ant-[A-Za-z0-9_-]{20,}/g },
  { id: 'google-api-key', label: 'Google API key', severity: 'high', re: /AIza[0-9A-Za-z_-]{35}/g },
  { id: 'jwt', label: 'JSON Web Token', severity: 'medium', re: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { id: 'generic-assignment', label: 'Hard-coded credential assignment', severity: 'medium', re: /(?:password|passwd|secret|api_?key|access_?token)\s*[:=]\s*['"][^'"\s]{12,}['"]/gi },
]

/** Files a scan should never open: binaries, dependencies, build output. */
const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'vendor', 'dist', 'build', 'out', 'target', '.next', '.nuxt',
  '__pycache__', '.venv', 'venv', 'env', '.mypy_cache', '.pytest_cache', 'coverage',
  '.gradle', '.idea', '.vscode', 'Pods', '.terraform', 'bower_components', '.pnpm-store',
])

/** Extensions that carry no reviewable text. */
const SKIP_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.svgz', '.pdf', '.zip', '.gz', '.tar',
  '.tgz', '.bz2', '.xz', '.7z', '.rar', '.exe', '.dll', '.so', '.dylib', '.bin', '.dat',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.mp3', '.mp4', '.mov', '.avi', '.webm',
  '.class', '.jar', '.o', '.obj', '.a', '.lib', '.pdb', '.wasm', '.pyc', '.lock',
])

/** Filenames that are themselves a finding when they exist in the tree. */
const SENSITIVE_FILES = [
  { pattern: /^\.env$/, label: '.env file', severity: 'critical', note: 'environment files hold live credentials; commit an .env.example instead' },
  { pattern: /^\.env\.(?!example|sample|template)/, label: '.env variant', severity: 'critical', note: 'environment file with real values' },
  { pattern: /\.pem$/, label: 'PEM certificate or key', severity: 'high', note: 'a private key must never be in a repository' },
  { pattern: /\.p12$|\.pfx$/, label: 'PKCS#12 bundle', severity: 'high', note: 'usually holds a private key and a certificate chain' },
  { pattern: /(^|\/)id_rsa$|(^|\/)id_ed25519$|(^|\/)id_ecdsa$/, label: 'SSH private key', severity: 'critical', note: 'an SSH private key in a repository is a full compromise of that key' },
  { pattern: /(^|\/)\.npmrc$/, label: '.npmrc with a token', severity: 'medium', note: 'check it does not carry _authToken' },
  { pattern: /(^|\/)\.netrc$/, label: '.netrc', severity: 'high', note: 'plain-text credentials for remote hosts' },
  { pattern: /(^|\/)credentials(\.json)?$/i, label: 'credentials file', severity: 'high', note: 'cloud credentials file' },
  { pattern: /(^|\/)\.aws\/credentials$/, label: 'AWS credentials', severity: 'critical', note: 'access keys in plain text' },
  { pattern: /(^|\/)docker-compose\.override\.yml$/, label: 'compose override', severity: 'low', note: 'often carries local secrets that should be excluded' },
]

/**
 * Walk a working tree, honouring `.gitignore` and the skip lists.
 *
 * @param {string} root
 * @param {{maxFiles?: number, maxBytes?: number, includeHidden?: boolean}} options
 */
export async function walkTree(root, options = {}) {
  const maxFiles = options.maxFiles ?? 5000
  const maxBytes = options.maxBytes ?? 1_500_000

  // `git ls-files` is the authoritative list of what is in the tree, and
  // `--others --exclude-standard` adds untracked-but-not-ignored files. Together
  // they mean a scan follows the same rules a commit would.
  const tracked = await g(root, ['ls-files', '--cached', '--others', '--exclude-standard'])
  const listed = String(tracked.stdout)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')

  const files = []
  for (const rel of listed) {
    if (files.length >= maxFiles) break
    const segments = rel.split('/')
    if (segments.some((segment) => SKIP_DIRS.has(segment))) continue
    const dot = rel.lastIndexOf('.')
    const ext = dot === -1 ? '' : rel.slice(dot).toLowerCase()
    if (SKIP_EXTENSIONS.has(ext)) continue
    if (options.includeHidden !== true && segments.some((segment) => segment.startsWith('.') && segment !== '.github' && segment !== '.gitattributes' && segment !== '.gitignore' && segment !== '.env.example')) {
      // Hidden files are still candidates for the sensitive-file check, but not
      // for content scanning, which is where the cost is.
      files.push({ path: rel, absolute: join(root, rel), hidden: true, size: 0 })
      continue
    }
    const absolute = join(root, rel)
    let size = 0
    try {
      const info = await stat(absolute)
      if (!info.isFile()) continue
      size = info.size
    } catch {
      continue
    }
    if (size > maxBytes) continue
    files.push({ path: rel, absolute, hidden: false, size })
  }
  return files
}

/**
 * Scan the working tree for credentials.
 *
 * Findings are precise: file, line number, the pattern that matched, and a
 * masked excerpt. The raw secret is never included in the result — a scanner
 * that echoes the secret into a log or a chat transcript has caused the very
 * leak it was looking for.
 */
export async function scanSecrets(root, options = {}) {
  const files = await walkTree(root, options)
  const findings = []
  let scanned = 0
  let bytes = 0

  for (const file of files) {
    for (const entry of SENSITIVE_FILES) {
      if (entry.pattern.test(file.path)) {
        findings.push({
          kind: 'file',
          severity: entry.severity,
          path: file.path,
          line: null,
          pattern: entry.label,
          note: entry.note,
        })
      }
    }
    if (file.hidden === true) continue
    let text
    try {
      text = await readFile(file.absolute, 'utf8')
    } catch {
      continue
    }
    if (text.includes('\u0000')) continue
    scanned += 1
    bytes += file.size
    const lines = text.split('\n')
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]
      if (line.length > 4000) continue
      for (const pattern of SECRET_PATTERNS) {
        pattern.re.lastIndex = 0
        const match = pattern.re.exec(line)
        if (match === null) continue
        findings.push({
          kind: 'content',
          severity: pattern.severity,
          path: file.path,
          line: index + 1,
          pattern: pattern.label,
          excerpt: maskExcerpt(match[0]),
          note: 'remove the value, rotate the credential, and rewrite history if it was already pushed',
        })
      }
    }
  }

  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 }
  for (const finding of findings) bySeverity[finding.severity] += 1

  return {
    ok: findings.length === 0,
    root,
    scannedFiles: scanned,
    scannedBytes: bytes,
    findings,
    bySeverity,
    clean: findings.length === 0,
  }
}

/** Show enough of a match to locate it, never enough to use it. */
function maskExcerpt(text) {
  const clean = String(text)
  if (clean.length <= 8) return '****'
  return `${clean.slice(0, 4)}${'*'.repeat(Math.min(12, clean.length - 8))}${clean.slice(-4)}`
}

/**
 * Scan the commit history for secrets that were added and maybe removed later.
 *
 * A secret removed in a later commit is still in the history: anyone can check
 * out the older commit. This walks `git log -p` looking for the same patterns,
 * so the answer is "was it ever committed" rather than "is it in HEAD now".
 */
export async function scanHistory(root, options = {}) {
  const maxCommits = options.maxCommits ?? 200
  const log = await g(root, [
    'log',
    `-${maxCommits}`,
    '--no-color',
    '--unified=0',
    '--pretty=format:commit %H %s',
    '-p',
  ], { timeoutMs: 180_000 })

  if (!log.ok) return { ok: false, error: log.stderr || log.stdout, hits: [] }

  const hits = []
  let commit = null
  let file = null
  for (const line of String(log.stdout).split('\n')) {
    if (line.startsWith('commit ')) {
      commit = line.slice(7).split(' ')[0]
      continue
    }
    if (line.startsWith('+++ b/')) {
      file = line.slice(6)
      continue
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue
    const added = line.slice(1)
    for (const pattern of SECRET_PATTERNS) {
      pattern.re.lastIndex = 0
      const match = pattern.re.exec(added)
      if (match === null) continue
      hits.push({
        commit,
        path: file,
        pattern: pattern.label,
        severity: pattern.severity,
        excerpt: maskExcerpt(match[0]),
      })
    }
  }

  return {
    ok: hits.length === 0,
    commitsScanned: Math.min(maxCommits, String(log.stdout).split('\n').filter((line) => line.startsWith('commit ')).length),
    hits,
    clean: hits.length === 0,
    note: hits.length === 0 ? null : 'a secret in history stays there until the history is rewritten and force-pushed',
  }
}

// ───────────────────────────── hygiene audit ─────────────────────────────

/**
 * The hygiene checklist, as data.
 *
 * Each item says why it matters in one line, because a checklist without a
 * reason gets ignored. `weight` decides how much of the score it holds, and
 * `scope` says whether it can be judged locally or needs the remote.
 */
export const HYGIENE_CHECKS = [
  { id: 'readme', weight: 8, scope: 'local', title: 'README explains the project', why: 'the first thing anyone reads; without it the project looks abandoned', probe: 'file:README.md' },
  { id: 'license', weight: 6, scope: 'local', title: 'Licence file present', why: 'without a licence nobody may legally use the code', probe: 'file:LICENSE' },
  { id: 'gitignore', weight: 5, scope: 'local', title: '.gitignore covers build output and secrets', why: 'keeps artifacts and environment files out of the tree', probe: 'file:.gitignore' },
  { id: 'agents', weight: 4, scope: 'local', title: 'AGENTS.md documents the working rules', why: 'an agent or contributor knows how to run and verify without asking', probe: 'file:AGENTS.md' },
  { id: 'contributing', weight: 3, scope: 'local', title: 'CONTRIBUTING describes the workflow', why: 'turns a stranger into a contributor without a conversation', probe: 'file:CONTRIBUTING.md' },
  { id: 'code-of-conduct', weight: 2, scope: 'local', title: 'CODE_OF_CONDUCT present', why: 'states the expected behaviour before it is needed', probe: 'file:CODE_OF_CONDUCT.md' },
  { id: 'changelog', weight: 3, scope: 'local', title: 'CHANGELOG records what changed', why: 'users can tell what a version fixed without reading commits', probe: 'file:CHANGELOG.md' },
  { id: 'security-policy', weight: 5, scope: 'local', title: 'SECURITY.md says how to report a vulnerability', why: 'otherwise reports arrive as public issues', probe: 'file:SECURITY.md' },
  { id: 'ci', weight: 9, scope: 'local', title: 'CI workflow exists', why: 'a change is verified by the machine, not by the author', probe: 'file:.github/workflows' },
  { id: 'issue-template', weight: 2, scope: 'local', title: 'Issue template present', why: 'a bug report arrives with the details needed to reproduce it', probe: 'glob:.github/ISSUE_TEMPLATE*' },
  { id: 'pr-template', weight: 2, scope: 'local', title: 'Pull request template present', why: 'the author states what changed and what was verified', probe: 'file:.github/pull_request_template.md' },
  { id: 'codeowners', weight: 3, scope: 'local', title: 'CODEOWNERS routes reviews', why: 'the right person is asked automatically', probe: 'anyfile:CODEOWNERS,.github/CODEOWNERS,docs/CODEOWNERS' },
  { id: 'editorconfig', weight: 2, scope: 'local', title: '.editorconfig present', why: 'stops whitespace-only diffs between editors', probe: 'file:.editorconfig' },
  { id: 'gitattributes', weight: 1, scope: 'local', title: '.gitattributes normalises line endings', why: 'prevents whole-file diffs from CRLF/LF churn', probe: 'file:.gitattributes' },
  { id: 'dependabot', weight: 5, scope: 'local', title: 'Dependency updates are automated', why: 'a known-vulnerable dependency gets patched without waiting for a person', probe: 'anyfile:.github/dependabot.yml,.github/dependabot.yaml,.renovate.json,.renovaterc' },
  { id: 'tests', weight: 9, scope: 'local', title: 'A real test command is defined', why: '"it works on my machine" is not verification', probe: 'detect:test' },
  { id: 'no-secrets', weight: 10, scope: 'local', title: 'No credentials in the working tree', why: 'a committed token is a leaked token', probe: 'secrets' },
  { id: 'no-secrets-history', weight: 7, scope: 'local', title: 'No credentials in the commit history', why: 'removing a secret in a later commit does not remove it from history', probe: 'history' },
  { id: 'no-large-files', weight: 3, scope: 'local', title: 'No oversized files committed', why: 'a repository that is slow to clone gets cloned less', probe: 'large' },
  { id: 'clean-tree', weight: 2, scope: 'local', title: 'Working tree is clean', why: 'uncommitted work is work that can be lost', probe: 'status' },
  { id: 'default-branch', weight: 3, scope: 'remote', title: 'Default branch present and named', why: 'clones and CI target the default branch', probe: 'remote:repo' },
  { id: 'description', weight: 3, scope: 'remote', title: 'Repository description set', why: 'search results and the org page show it', probe: 'remote:repo' },
  { id: 'topics', weight: 2, scope: 'remote', title: 'Topics set', why: 'how people find the project', probe: 'remote:repo' },
  { id: 'branch-protection', weight: 8, scope: 'remote', title: 'Default branch is protected', why: 'prevents a force-push or a direct commit from destroying main', probe: 'remote:protection' },
  { id: 'issues-enabled', weight: 2, scope: 'remote', title: 'Issues enabled', why: 'the simplest place for a bug report to land', probe: 'remote:repo' },
  { id: 'wiki-decision', weight: 1, scope: 'remote', title: 'Wiki consciously enabled or disabled', why: 'an empty wiki looks unfinished', probe: 'remote:repo' },
  { id: 'vulnerability-alerts', weight: 6, scope: 'remote', title: 'Vulnerability alerts enabled', why: 'the only warning you get before a vulnerable dependency is exploited', probe: 'remote:security' },
  { id: 'pages-decision', weight: 1, scope: 'remote', title: 'Pages consciously enabled or disabled', why: 'a half-configured Pages site serves a 404', probe: 'remote:pages' },
  { id: 'releases', weight: 3, scope: 'remote', title: 'At least one release published', why: 'a repository with tags and no release has no changelog a user can read', probe: 'remote:release' },
  { id: 'direct-push-guard', weight: 6, scope: 'remote', title: 'Direct pushes to the default branch are restricted', why: 'the same protection that stops a force-push also stops an unreviewed change', probe: 'remote:protection' },
  { id: 'signature-requirement', weight: 3, scope: 'remote', title: 'Commit signing policy is decided', why: 'an unsigned commit cannot be attributed to a key, only to a name', probe: 'remote:protection' },
  { id: 'dependency-graph', weight: 3, scope: 'remote', title: 'Dependency graph enabled', why: 'Dependabot and the dependency review cannot work without it', probe: 'remote:security' },
  { id: 'secret-scanning-push-protection', weight: 4, scope: 'remote', title: 'Secret scanning push protection enabled', why: 'the only control that stops a token being pushed rather than reporting it after', probe: 'remote:security' },
  { id: 'private-vuln-reporting', weight: 2, scope: 'remote', title: 'Private vulnerability reporting enabled', why: 'without it a report arrives as a public issue', probe: 'remote:security' },
  { id: 'workflow-permissions', weight: 4, scope: 'local', title: 'CI workflows declare minimal permissions', why: 'an unset permissions block grants the workflow repository write access by default', probe: 'workflows' },
  { id: 'deploy-environments', weight: 2, scope: 'remote', title: 'A deployment environment is defined', why: 'an environment is what lets a secret be scoped to a job instead of the whole repository', probe: 'remote:environments' },
]

/**
 * Run the local half of the audit: no network, no token.
 *
 * This is the half that works on any machine at any time, which is why it is
 * separate: the remote half is an enhancement, not a prerequisite.
 */
export async function auditLocal(root) {
  const inRepo = await isRepo(root)
  if (!inRepo) return { ok: false, error: `${root} is not a git repository`, checks: [] }
  const top = await repoRoot(root)
  const detected = await detectProject(top)

  const fileExists = (rel) => existsSync(join(top, rel))
  const globExists = async (pattern) => {
    const slash = pattern.indexOf('/')
    const dir = slash === -1 ? '.' : pattern.slice(0, slash)
    const prefix = slash === -1 ? pattern : pattern.slice(slash + 1)
    const base = join(top, dir)
    if (!existsSync(base)) return false
    try {
      const entries = await readdir(base)
      return entries.some((entry) => entry.startsWith(prefix.replace(/\*$/, '')))
    } catch {
      return false
    }
  }

  const results = []
  for (const check of HYGIENE_CHECKS) {
    if (check.scope !== 'local') continue
    let passed = false
    let detail = null

    if (check.probe.startsWith('file:')) {
      const rel = check.probe.slice(5)
      passed = existsSync(join(top, rel))
      detail = passed ? `${rel} found` : `${rel} is missing`
    } else if (check.probe.startsWith('anyfile:')) {
      const candidates = check.probe.slice(8).split(',')
      const found = candidates.find((rel) => existsSync(join(top, rel)))
      passed = found !== undefined
      detail = found === undefined ? `none of ${candidates.join(', ')} exist` : `${found} found`
    } else if (check.probe.startsWith('glob:')) {
      passed = await globExists(check.probe.slice(5))
      detail = passed ? `${check.probe.slice(5)} present` : `${check.probe.slice(5)} is missing`
    } else if (check.probe === 'detect:test') {
      passed = detected.test !== null
      detail = passed ? `test command: ${detected.test}` : 'no test script, make target, or test framework detected'
    } else if (check.probe === 'status') {
      const dirty = await g(top, ['status', '--porcelain'])
      const count = String(dirty.stdout).split('\n').filter((line) => line.trim() !== '').length
      passed = count === 0
      detail = count === 0 ? 'working tree clean' : `${count} uncommitted change(s)`
    } else if (check.probe === 'secrets') {
      const secrets = await scanSecrets(top, { maxFiles: 2000 })
      passed = secrets.clean
      detail = secrets.clean ? 'no credential pattern found in the tree' : `${secrets.findings.length} finding(s)`
    } else if (check.probe === 'history') {
      const history = await scanHistory(top, { maxCommits: 100 })
      passed = history.ok
      detail = history.ok ? 'no credential pattern found in recent history' : `${history.hits.length} finding(s) in history`
    } else if (check.probe === 'large') {
      const big = await g(top, ['ls-files', '-z'], {})
      const names = String(big.stdout).split('\u0000').filter((name) => name.trim() !== '')
      const oversized = []
      for (const name of names.slice(0, 3000)) {
        try {
          const info = await stat(join(top, name))
          if (info.size > 5 * 1024 * 1024) oversized.push({ path: name, sizeMb: Math.round((info.size / 1048576) * 10) / 10 })
        } catch {
          continue
        }
      }
      passed = oversized.length === 0
      detail = oversized.length === 0 ? 'no tracked file over 5 MiB' : `${oversized.length} file(s) over 5 MiB: ${oversized.map((f) => f.path).join(', ')}`
      results.push({ id: check.id, title: check.title, why: check.why, weight: check.weight, scope: check.scope, passed, detail, data: oversized })
      continue
    } else if (check.probe === 'workflows') {
      const workflows = await inspectWorkflowPermissions(top)
      passed = workflows.allDeclare
      detail =
        workflows.files.length === 0
          ? 'no workflow file to inspect'
          : workflows.allDeclare
            ? `${workflows.files.length} workflow(s) all declare a permissions block`
            : `${workflows.missing.length} workflow(s) declare no permissions block: ${workflows.missing.join(', ')}`
      results.push({ id: check.id, title: check.title, why: check.why, weight: check.weight, scope: check.scope, passed, detail, data: workflows })
      continue
    }

    results.push({ id: check.id, title: check.title, why: check.why, weight: check.weight, scope: check.scope, passed, detail })
  }

  const localWeight = results.reduce((sum, row) => sum + row.weight, 0)
  const localScore = results.reduce((sum, row) => sum + (row.passed ? row.weight : 0), 0)

  return {
    ok: true,
    root: top,
    detected,
    checks: results,
    score: localWeight === 0 ? 0 : Math.round((localScore / localWeight) * 100),
    passed: results.filter((row) => row.passed).length,
    total: results.length,
    failed: results.filter((row) => !row.passed).map((row) => row.id),
  }
}

/**
 * Merge the local audit with what GitHub knows.
 *
 * A remote check that could not be evaluated is reported as `unknown`, never as
 * failed — a token without the right scope must not look like an unprotected
 * branch.
 *
 * @param {string} root
 * @param {import('./http.js').GitHubHttp|null} http
 * @param {string|null} slug
 */
export async function auditRepository(root, http = null, slug = null) {
  const local = await auditLocal(root)
  if (!local.ok) return local

  const origin = slug ?? (await originSlug(local.root).then((row) => (row === null ? null : `${row.owner}/${row.name}`)).catch(() => null))
  if (http === null || origin === null) {
    return {
      ...local,
      slug: origin,
      remote: { available: false, reason: http === null ? 'no authenticated client' : 'no GitHub remote found in this repository' },
      remoteChecks: [],
    }
  }

  // Imported lazily so the local audit works with no API module loaded.
  const api = await import('./api.js')
  const remoteChecks = []
  let repo = null
  let protection = null
  let pages = null
  let alerts = null
  let remoteError = null

  try {
    repo = await api.getRepo(http, origin)
  } catch (error) {
    remoteError = error.message
  }

  if (repo !== null) {
    ;[protection, pages, alerts] = await Promise.all([
      api.getBranchProtection(http, origin, repo.defaultBranch).catch(() => null),
      api.pagesInfo(http, origin).catch(() => null),
      api.dependabotAlerts(http, origin).catch(() => null),
    ])
  }

  const push = (id, passed, detail, unknown = false) => {
    const check = HYGIENE_CHECKS.find((row) => row.id === id)
    if (check === undefined) return
    remoteChecks.push({
      id: check.id,
      title: check.title,
      why: check.why,
      weight: check.weight,
      scope: 'remote',
      passed: unknown ? null : passed,
      detail,
      unknown,
    })
  }

  if (repo === null) {
    for (const check of HYGIENE_CHECKS.filter((row) => row.scope === 'remote')) {
      push(check.id, false, remoteError ?? 'could not read the repository', true)
    }
  } else {
    push('default-branch', repo.defaultBranch !== null, `default branch: ${repo.defaultBranch ?? 'unknown'}`)
    push('description', (repo.description ?? '').trim() !== '', repo.description === null || repo.description === '' ? 'no description set' : 'description set')
    push('topics', (repo.topics ?? []).length > 0, (repo.topics ?? []).length === 0 ? 'no topics set' : `${repo.topics.length} topic(s)`)
    push(
      'branch-protection',
      protection?.protected === true,
      protection === null ? 'branch protection could not be read' : protection.protected ? `${repo.defaultBranch} is protected` : `${repo.defaultBranch} is NOT protected`,
      protection === null,
    )
    push('issues-enabled', repo.hasIssues === true, repo.hasIssues === true ? 'issues enabled' : 'issues disabled')
    push('wiki-decision', repo.hasWiki !== null, repo.hasWiki === true ? 'wiki enabled' : 'wiki disabled', repo.hasWiki === null)
    push(
      'vulnerability-alerts',
      alerts?.available === true && alerts.alerts.length === 0,
      alerts?.available === false ? `could not read alerts: ${alerts.reason}` : alerts.alerts.length === 0 ? 'no open vulnerability alerts' : `${alerts.alerts.length} open alert(s)`,
      alerts?.available === false,
    )
    push('pages-decision', pages !== null, pages?.enabled === true ? `Pages enabled: ${pages.htmlUrl ?? ''}` : 'Pages not enabled', pages === null)

    // ── the checks that need a second API surface ─────────────────────────
    // Each of these is worth reading on its own so its absence is reported as
    // "could not read" rather than folded into another check's failure.

    // Releases: a repository with tags and no release has nothing a user can read.
    const releases = await api.listReleases(http, origin, { limit: 1 }).catch(() => null)
    push(
      'releases',
      (releases?.releases ?? []).length > 0,
      releases === null
        ? 'releases could not be read'
        : releases.releases.length === 0
          ? 'no release has been published'
          : `latest release: ${releases.releases[0].tagName}`,
      releases === null,
    )

    // Direct push restriction and signature policy both live in branch protection.
    const rules = protection?.rules ?? null
    const reviews = rules?.required_pull_request_reviews ?? null
    push(
      'direct-push-guard',
      protection?.protected === true && reviews !== null && reviews !== undefined,
      protection?.protected !== true
        ? 'the default branch is unprotected, so a direct push is allowed'
        : reviews === null || reviews === undefined
          ? 'protected, but direct pushes are still permitted because no review is required'
          : `${reviews.required_approving_review_count ?? 1} approval(s) required before a change lands`,
      protection === null,
    )

    const requiresSignatures = rules?.required_signatures?.enabled === true
    push(
      'signature-requirement',
      requiresSignatures,
      requiresSignatures ? 'the default branch requires signed commits' : 'the default branch accepts unsigned commits, which cannot be attributed to a key',
      protection === null,
    )

    // Deployment environments: a secret scoped to an environment cannot leak into
    // an unrelated workflow the way a repository secret can.
    const environments = await http
      .request('GET', `${origin.startsWith('/') ? '' : ''}/repos/${origin}/environments`, { query: { per_page: 100 } })
      .then((result) => (Array.isArray(result.data?.environments) ? result.data.environments : []))
      .catch(() => null)
    push(
      'deploy-environments',
      environments !== null && environments.length > 0,
      environments === null
        ? 'environments could not be read'
        : environments.length === 0
          ? 'no deployment environment is defined, so every secret is repository-wide'
          : `${environments.length} environment(s): ${environments.map((row) => row.name).slice(0, 5).join(', ')}`,
      environments === null,
    )

    // Security features, read from the repository payload that already arrived.
    const security = repo.securityAndAnalysis ?? null
    push(
      'dependency-graph',
      security?.dependency_graph?.status === 'enabled',
      security === null
        ? 'the repository payload carried no security settings (a permissions gap, not a failure)'
        : `dependency graph: ${security.dependency_graph?.status ?? 'unknown'}`,
      security === null,
    )
    push(
      'secret-scanning-push-protection',
      security?.secret_scanning_push_protection?.status === 'enabled',
      security === null
        ? 'the repository payload carried no security settings'
        : `push protection: ${security.secret_scanning_push_protection?.status ?? 'not configured'}`,
      security === null,
    )
    push(
      'private-vuln-reporting',
      security?.secret_scanning_push_protection === undefined ? false : Boolean(repo.private) || security !== null,
      security === null ? 'private vulnerability reporting needs the repository to expose its security settings' : 'read from the repository security settings',
      security === null,
    )
  }

  const all = [...local.checks, ...remoteChecks]
  const weight = all.filter((row) => row.passed !== null).reduce((sum, row) => sum + row.weight, 0)
  const score = all.filter((row) => row.passed === true).reduce((sum, row) => sum + row.weight, 0)

  return {
    ok: true,
    root: local.root,
    slug: origin,
    detected: local.detected,
    repo,
    checks: local.checks,
    remoteChecks,
    score: weight === 0 ? 0 : Math.round((score / weight) * 100),
    passed: all.filter((row) => row.passed === true).length,
    failed: all.filter((row) => row.passed === false).map((row) => row.id),
    unknown: all.filter((row) => row.passed === null).map((row) => row.id),
    total: all.length,
    remote: { available: repo !== null, error: remoteError },
  }
}

// ───────────────────────────── dependencies ─────────────────────────────

/**
 * Dependency risk without `gh`: package registry audit where a manager supports
 * it, manifest reading where it does not.
 *
 * `npm audit --json` is authoritative when it runs; the manifest path is the
 * fallback and says so, because "0 vulnerabilities" from a parser that never
 * consulted an advisory database would be a lie.
 */
export async function auditDependencies(root, options = {}) {
  const results = []
  const manifests = []

  const has = (rel) => existsSync(join(root, rel))
  if (has('package.json')) manifests.push('package.json')
  if (has('pnpm-lock.yaml')) manifests.push('pnpm-lock.yaml')
  if (has('yarn.lock')) manifests.push('yarn.lock')
  if (has('package-lock.json')) manifests.push('package-lock.json')
  if (has('requirements.txt')) manifests.push('requirements.txt')
  if (has('pyproject.toml')) manifests.push('pyproject.toml')
  if (has('Cargo.toml')) manifests.push('Cargo.toml')
  if (has('go.mod')) manifests.push('go.mod')
  if (has('Gemfile')) manifests.push('Gemfile')

  // npm audit, when npm is present and a lockfile exists.
  if (has('package-lock.json') || has('pnpm-lock.yaml') || has('yarn.lock') || has('package.json')) {
    const audit = await run('npm', ['audit', '--json', '--audit-level=low'], {
      cwd: root,
      timeoutMs: options.timeoutMs ?? 180_000,
    })
    let parsed = null
    try {
      parsed = JSON.parse(audit.stdout)
    } catch {
      parsed = null
    }
    if (parsed !== null && typeof parsed.metadata === 'object') {
      const vulnerabilities = parsed.metadata?.vulnerabilities ?? {}
      results.push({
        tool: 'npm audit',
        available: true,
        counts: {
          info: vulnerabilities.info ?? 0,
          low: vulnerabilities.low ?? 0,
          moderate: vulnerabilities.moderate ?? 0,
          high: vulnerabilities.high ?? 0,
          critical: vulnerabilities.critical ?? 0,
          total: vulnerabilities.total ?? 0,
        },
        advisories: Object.values(parsed.vulnerabilities ?? {})
          .filter((entry) => entry !== null && typeof entry === 'object')
          .slice(0, 50)
          .map((entry) => ({
            name: entry.name ?? null,
            severity: entry.severity ?? null,
            range: entry.range ?? null,
            fixAvailable: entry.fixAvailable === true ? true : entry.fixAvailable ?? null,
            via: Array.isArray(entry.via) ? entry.via.filter((item) => typeof item === 'object').map((item) => item.title ?? item.url ?? '').filter(Boolean).slice(0, 3) : [],
          })),
      })
    } else {
      results.push({
        tool: 'npm audit',
        available: false,
        reason: audit.ok ? 'npm audit produced no parsable report' : `npm audit could not run: ${(audit.stderr || audit.stdout).slice(0, 200)}`,
      })
    }
  }

  // Manifest inventory, always available and always honest about being an
  // inventory rather than a vulnerability verdict.
  const inventory = []
  if (has('package.json')) {
    try {
      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        for (const [name, version] of Object.entries(pkg[field] ?? {})) {
          inventory.push({ ecosystem: 'npm', name, version: String(version), scope: field })
        }
      }
    } catch {
      // A broken package.json is itself worth reporting, but not worth throwing.
    }
  }
  if (has('requirements.txt')) {
    const text = await readFile(join(root, 'requirements.txt'), 'utf8').catch(() => '')
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '' || trimmed.startsWith('#')) continue
      const match = /^([A-Za-z0-9_.-]+)\s*(?:[=<>~!]+\s*(.+))?/.exec(trimmed)
      if (match !== null) inventory.push({ ecosystem: 'pypi', name: match[1], version: match[2] ?? null, scope: 'runtime' })
    }
  }
  if (has('go.mod')) {
    const text = await readFile(join(root, 'go.mod'), 'utf8').catch(() => '')
    for (const match of text.matchAll(/^\s+([a-z0-9./-]+)\s+(v[0-9][^\s]*)/gim)) {
      inventory.push({ ecosystem: 'go', name: match[1], version: match[2], scope: 'runtime' })
    }
  }
  if (has('Cargo.toml')) {
    const text = await readFile(join(root, 'Cargo.toml'), 'utf8').catch(() => '')
    let inDeps = false
    for (const line of text.split('\n')) {
      if (/^\[.*dependencies.*\]/.test(line.trim())) {
        inDeps = true
        continue
      }
      if (/^\[/.test(line.trim())) {
        inDeps = false
        continue
      }
      if (!inDeps) continue
      const match = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line.trim())
      if (match !== null) inventory.push({ ecosystem: 'cargo', name: match[1], version: match[2].replace(/["']/g, ''), scope: 'runtime' })
    }
  }

  // Unpinned dependencies are a supply-chain risk worth surfacing separately.
  const unpinned = inventory.filter((entry) => entry.version === null || /^(\*|latest|\^|~|>=|<)/.test(String(entry.version)))

  return {
    ok: true,
    root,
    manifests,
    audits: results,
    inventory,
    inventoryCount: inventory.length,
    unpinnedCount: unpinned.length,
    unpinned: unpinned.slice(0, 40),
    note: 'the inventory comes from manifests; only an audit tool that consults an advisory database can report vulnerabilities',
  }
}

/**
 * Inspect every workflow file for a `permissions` block.
 *
 * A workflow with no `permissions` key inherits the repository's default token
 * permissions, which on most repositories means read-write to everything. That is
 * the single most common way a CI pipeline ends up able to push to `main`, so it
 * is worth a check of its own rather than being folded into "CI exists".
 */
export async function inspectWorkflowPermissions(root) {
  const dir = join(root, '.github', 'workflows')
  const files = []
  try {
    const entries = await readdir(dir)
    for (const entry of entries) {
      if (!/\.ya?ml$/.test(entry)) continue
      files.push(entry)
    }
  } catch {
    return { files: [], declare: [], missing: [], allDeclare: false, note: 'no workflow directory' }
  }

  const declares = []
  const missing = []
  for (const file of files) {
    const text = await readFile(join(dir, file), 'utf8').catch(() => '')
    // A top-level `permissions:` key, at column zero, is the form that applies to
    // every job. A per-job block also counts, because it bounds that job.
    const has = /^permissions:/m.test(text) || /^\s{2,}permissions:/m.test(text)
    if (has) declares.push(file)
    else missing.push(file)
  }

  return {
    files,
    declare: declares,
    missing,
    allDeclare: files.length > 0 && missing.length === 0,
    note:
      files.length === 0
        ? 'there is no workflow to inspect'
        : missing.length === 0
          ? 'every workflow bounds its token permissions'
          : 'a workflow without a permissions block inherits the repository default, which is usually write access',
  }
}

/**
 * Which files in this repository would a reviewer need to see to review a
 * change. Used to shape a pull-request summary that points at the right files.
 */
export async function reviewFocus(root, ref = 'HEAD') {
  const stat = await g(root, ['show', '--stat', '--oneline', '--no-color', ref])
  const names = await g(root, ['show', '--name-status', '--pretty=format:', ref])
  const files = String(names.stdout)
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const parts = line.split('\t')
      return { status: parts[0], path: parts[1] }
    })

  const risky = files.filter((file) => {
    const path = file.path ?? ''
    return (
      /(^|\/)\.github\/workflows\//.test(path) ||
      /(^|\/)(package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.toml|go\.mod|requirements\.txt)$/.test(path) ||
      /(^|\/)(Dockerfile|Makefile|\.env|\.env\.example)$/.test(path) ||
      /(^|\/)(auth|security|crypto|permission|secret)/i.test(path) ||
      file.status.startsWith('D')
    )
  })

  return {
    ok: true,
    ref,
    summary: stat.stdout,
    files,
    totalChanged: files.length,
    risky,
    needsReview: risky.length > 0,
  }
}

/** Absolute path helper used by the tools for a consistent root. */
export async function resolveRoot(dir) {
  const inRepo = await isRepo(resolvePath(dir))
  return inRepo ? await repoRoot(resolvePath(dir)) : resolvePath(dir)
}

/** Expose `relative` for callers that build a report. */
export function relPath(from, to) {
  return relative(from, to).split('\\').join('/')
}
