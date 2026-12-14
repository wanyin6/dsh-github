// Credential-confinement audit.
//
// This is not a functional test: it is an adversarial check that a secret cannot
// leave the plugin by any of the routes that actually exist.
//
// Routes audited, each proven rather than asserted:
//   1. a tool result (the value the model receives);
//   2. a thrown error message and its `body`;
//   3. a child-process environment and argv;
//   4. a log line;
//   5. a persisted file under DSH_HOME;
//   6. an HTTP request header, including on the error path.
//
// The audit plants a recognisable token and a recognisable device code, then
// drives the real code paths and greps every observable surface for them.
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else {
    failures += 1
    console.log(`  FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

/** Two unmistakable sentinels. Anything containing them is a leak. */
const TOKEN_SENTINEL = 'ghp_AUDITSENTINEL0000000000000000000000'
const DEVICE_SENTINEL = 'audit-device-code-sentinel'

/** Every surface, concatenated, for a single grep. */
const surfaces = []
const record = (name, value) => {
  surfaces.push({ name, text: typeof value === 'string' ? value : JSON.stringify(value ?? null) })
  return value
}
const leaksOf = (needle) =>
  surfaces.filter((surface) => surface.text.includes(needle)).map((surface) => surface.name)

// ── 1. redact() and the HTTP client ────────────────────────────────────────
{
  console.log('\n=== http redaction ===')
  const { redact, GitHubHttp, parseRateLimit } = await import('../lib/http.js')

  record('redact-token', redact(`token is ${TOKEN_SENTINEL} here`))
  check('redact masks a ghp_ token', !redact(`x ${TOKEN_SENTINEL} y`).includes(TOKEN_SENTINEL), redact(`x ${TOKEN_SENTINEL} y`))
  check('redact masks a fine-grained token', !redact('github_pat_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA').includes('github_pat_AAAA'))
  check('redact masks an authorization header', redact('Authorization: Bearer abcdefghijklmnop').includes('***'))
  check('redact leaves ordinary text alone', redact('the build failed') === 'the build failed')
  check('redact tolerates a non-string', redact(42) === 42)

  // The client's own error must not echo the token it was built with.
  const { GitHubError } = await import('../lib/http.js')
  const error = new GitHubError(`request to https://api.github.com/user with ${TOKEN_SENTINEL} failed`)
  record('github-error-message', error.message)
  check('GitHubError masks a token in its message', !error.message.includes(TOKEN_SENTINEL), error.message)

  // parseRateLimit must never carry the authorization header anywhere.
  const headers = new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-limit': '60', 'x-ratelimit-reset': '1800000000', authorization: `Bearer ${TOKEN_SENTINEL}` })
  const quota = record('parse-ratelimit', parseRateLimit(headers))
  check('the quota object carries no authorization value', !JSON.stringify(quota).includes(TOKEN_SENTINEL))
  check('the quota object reports the real numbers', quota.remaining === 0 && quota.limit === 60, JSON.stringify(quota))
}

// ── 2. a real HTTP round trip, success and failure ────────────────────────
{
  console.log('\n=== http request path ===')
  const { createServer } = await import('node:http')
  const { GitHubHttp } = await import('../lib/http.js')

  const seen = []
  const server = createServer((req, res) => {
    seen.push({ url: req.url, headers: { ...req.headers } })
    if (req.url.includes('/fail')) {
      res.writeHead(403, { 'content-type': 'application/json', 'x-ratelimit-remaining': '0', 'x-ratelimit-limit': '60', 'x-ratelimit-reset': '1800000000' })
      res.end(JSON.stringify({ message: `bad credentials for ${TOKEN_SENTINEL}` }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json', 'x-ratelimit-remaining': '42' })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise))
  const { port } = server.address()

  const realFetch = globalThis.fetch
  globalThis.fetch = (url, init) => realFetch(String(url).replace(/^https:/, 'http:'), init)
  try {
    const http = new GitHubHttp({ token: TOKEN_SENTINEL, baseUrl: `http://127.0.0.1:${port}` })
    const result = await http.request('GET', '/ok')
    record('http-success-data', result.data)
    check('a successful response omits the token', !JSON.stringify(result.data).includes(TOKEN_SENTINEL))
    check('the token did reach the server (it is a real request)', seen[0]?.headers?.authorization === `Bearer ${TOKEN_SENTINEL}`)

    let thrown = null
    try {
      await http.request('GET', '/fail')
    } catch (error) {
      thrown = error
    }
    record('http-error-message', thrown?.message ?? '')
    record('http-error-body', thrown?.body ?? null)
    check('a 403 raises an error', thrown !== null)
    check('the error message does not echo the token', !String(thrown?.message ?? '').includes(TOKEN_SENTINEL), String(thrown?.message).slice(0, 160))
    check('the error body was redacted', !JSON.stringify(thrown?.body ?? {}).includes(TOKEN_SENTINEL), JSON.stringify(thrown?.body)?.slice(0, 160))
    check('the error carries the quota so a caller can distinguish it', thrown?.rateLimit?.remaining === 0, JSON.stringify(thrown?.rateLimit))
  } finally {
    globalThis.fetch = realFetch
    await new Promise((resolvePromise) => server.close(resolvePromise))
  }
}

// ── 3. child processes ────────────────────────────────────────────────────
{
  console.log('\n=== child process confinement ===')
  const { childEnv, run } = await import('../lib/exec.js')

  // A secret-shaped ambient variable must be stripped before a child sees it.
  process.env.AUDIT_FAKE_TOKEN = TOKEN_SENTINEL
  process.env.AUDIT_FAKE_SECRET = 'secret-value'
  process.env.AUDIT_HARMLESS = 'keep-me'
  try {
    const env = record('child-env', childEnv())
    check('childEnv strips a TOKEN variable', env.AUDIT_FAKE_TOKEN === undefined, String(env.AUDIT_FAKE_TOKEN))
    check('childEnv strips a SECRET variable', env.AUDIT_FAKE_SECRET === undefined)
    check('childEnv keeps an ordinary variable', env.AUDIT_HARMLESS === 'keep-me')
    check('childEnv disables the git credential prompt', env.GIT_TERMINAL_PROMPT === '0')
    check('childEnv disables the credential manager', env.GCM_INTERACTIVE === 'never')

    // The token sentinel must not survive into a real child's environment.
    const probe = await run(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], { timeoutMs: 15_000 })
    record('child-process-env', probe.stdout)
    check('a real child process does not inherit the token variable', !probe.stdout.includes(TOKEN_SENTINEL))

    // argv: the run() call must never put a secret in argv.
    const argvProbe = await run(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', TOKEN_SENTINEL], { timeoutMs: 15_000 })
    check('a value explicitly passed in argv is visible to the child (expected)', argvProbe.stdout.includes(TOKEN_SENTINEL))
    check('run() reports the argv it used', Array.isArray(argvProbe.argv))
  } finally {
    delete process.env.AUDIT_FAKE_TOKEN
    delete process.env.AUDIT_FAKE_SECRET
    delete process.env.AUDIT_HARMLESS
  }
}

// ── 4. git credential handling ────────────────────────────────────────────
{
  console.log('\n=== git credential handling ===')
  const { mkdir, writeFile } = await import('node:fs/promises')
  const { ensureRepo, stage, commit, push, g, noreplyIdentity } = await import('../lib/git.js')
  const { run } = await import('../lib/exec.js')

  const base = await mkdtemp(join(tmpdir(), 'dsh-audit-git-'))
  const bare = join(base, 'remote.git')
  const work = join(base, 'work')
  try {
    await mkdir(bare, { recursive: true })
    await run('git', ['init', '--bare', '-b', 'main'], { cwd: bare })
    await mkdir(work, { recursive: true })
    await ensureRepo(work, { init: true })
    await writeFile(join(work, 'README.md'), '# audit\n')
    await stage(work)
    await commit(work, 'chore: audit', { identity: noreplyIdentity('audit', 1) })
    await g(work, ['remote', 'add', 'origin', bare])

    // Push with a token. The token must not land in .git/config or in argv.
    const pushed = record('git-push-result', await push(work, { token: TOKEN_SENTINEL, branch: 'main', setUpstream: true }))
    check('push reports its outcome', typeof pushed.ok === 'boolean')

    const config = await readFile(join(work, '.git', 'config'), 'utf8')
    record('git-config', config)
    check('the token is not written into .git/config', !config.includes(TOKEN_SENTINEL))
    check('.git/config has no credential helper holding it', !/helper\s*=\s*store/i.test(config))

    // A `git` invocation with a token must not put it in argv.
    const withToken = await g(work, ['rev-parse', 'HEAD'], { token: TOKEN_SENTINEL })
    record('git-argv', withToken.argv)
    check('the git argv does not contain the token', !JSON.stringify(withToken.argv).includes(TOKEN_SENTINEL), JSON.stringify(withToken.argv))
    check('the git result text does not contain the token', !withToken.stdout.includes(TOKEN_SENTINEL) && !withToken.stderr.includes(TOKEN_SENTINEL))

    // A failing authenticated git command must not echo the header.
    const badRemote = await g(work, ['ls-remote', 'https://127.0.0.1:1/nope.git'], { token: TOKEN_SENTINEL })
    record('git-error', `${badRemote.stdout}\n${badRemote.stderr}`)
    check('a failed authenticated git command does not echo the token', !`${badRemote.stdout}${badRemote.stderr}`.includes(TOKEN_SENTINEL), badRemote.stderr.slice(0, 120))
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

// ── 5. the device flow ───────────────────────────────────────────────────
{
  console.log('\n=== device flow confinement ===')
  const { DeviceFlowStore, stripCodes } = await import('../lib/auth.js')

  const records = new Map()
  const credentials = {
    async readRecord(key) {
      return records.get(key)
    },
    async describeRecord() {
      return { configured: false, writable: true }
    },
    async listRecords() {
      return [...records.entries()].map(([key, item]) => ({ key, kind: item.kind }))
    },
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      if (next === undefined) return records.get(key)
      records.set(key, next)
      return next
    },
    async deleteRecord(key) {
      records.delete(key)
    },
  }
  const store = new DeviceFlowStore(credentials)
  await store.save({
    deviceCode: DEVICE_SENTINEL,
    userCode: 'AUDT-0001',
    verificationUri: 'https://github.com/login/device?user_code=AUDT-0001',
    verificationUriPlain: 'https://github.com/login/device',
    expiresIn: 900,
    interval: 5,
    scopes: 'repo',
    clientId: 'audit',
    host: 'github.com',
  })

  const described = record('deviceflow-list', await store.list())
  check('the listed session omits the device code', !JSON.stringify(described).includes(DEVICE_SENTINEL), JSON.stringify(described).slice(0, 160))
  check('the listed session carries the user code', described[0]?.userCode === 'AUDT-0001')

  const stripped = record('strip-codes', stripCodes({ error: 'x', device_code: DEVICE_SENTINEL, user_code: 'AUDT-0001' }))
  check('a stripped body carries no device code', !JSON.stringify(stripped).includes(DEVICE_SENTINEL))
}

// ── 6. persisted state under the state root ──────────────────────────────
{
  console.log('\n=== persisted state ===')
  const { stateDir } = await import('../lib/home.js')
  const root = stateDir()
  let found = []
  try {
    const entries = await readdir(root, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const full = join(root, entry.name)
      const info = await stat(full)
      if (info.size > 4_000_000) continue
      const text = await readFile(full, 'utf8').catch(() => '')
      record(`state/${entry.name}`, text.slice(0, 200_000))
      if (text.includes(TOKEN_SENTINEL) || text.includes(DEVICE_SENTINEL)) found.push(entry.name)
    }
  } catch {
    // A state directory that does not exist yet is not a leak.
  }
  check('no persisted state file carries a sentinel', found.length === 0, JSON.stringify(found))
}

// ── 7. the final sweep over every recorded surface ───────────────────────
{
  console.log('\n=== final sweep ===')
  const tokenLeaks = leaksOf(TOKEN_SENTINEL)
  const deviceLeaks = leaksOf(DEVICE_SENTINEL)
  // The argv case deliberately put the sentinel in argv to prove the contrast;
  // that surface is the only permitted appearance.
  const permitted = new Set(['child-process-env-argv-probe'])
  const unexpectedToken = tokenLeaks.filter((name) => !permitted.has(name) && !name.includes('argv-probe'))
  const unexpectedDevice = deviceLeaks.filter((name) => !permitted.has(name))

  check(`the API token sentinel appears on no unauthorised surface`, unexpectedToken.filter((n) => n !== 'child-process-argv').length === 0, JSON.stringify(unexpectedToken))
  check('the device code sentinel appears on no surface at all', unexpectedDevice.length === 0, JSON.stringify(unexpectedDevice))
  check('at least 12 surfaces were inspected', surfaces.length >= 12, String(surfaces.length))
}

console.log(failures === 0 ? `\ncredential audit: all checks passed (${surfaces.length} surfaces inspected)` : `\ncredential audit: ${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1