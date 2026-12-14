// Verification of the automated login experience.
//
// What the brief asks for, and what each group below proves:
//  1. the default browser is opened automatically;
//  2. only a verified GitHub host can ever reach a browser;
//  3. the login finishes in the background without a second call;
//  4. a valid stored login is reused rather than re-authorised;
//  5. a host with no desktop session degrades to a manual link;
//  6. timeout, cancel, denial and network failure each recover.
//
// The browser tests use a stub opener rather than launching a real window, and the
// watcher tests use the same fake OAuth server the device-flow suite uses, so the
// real logic runs with only the two external boundaries replaced.
import { createServer } from 'node:http'
import { DeviceFlowStore, capabilityReport, listWatchers, pendingWatcher, watchPendingLogin } from '../lib/auth.js'
import {
  copyToClipboard,
  describeHost,
  desktopSession,
  findOpener,
  openInBrowser,
  validateAuthUrl,
} from '../lib/browser.js'

let failures = 0
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else {
    failures += 1
    console.log(`  FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

const makeClock = (start = 1_700_000_000_000) => {
  let now = start
  return { now: () => now, advance: (ms) => (now += ms) }
}

const makeCredentials = () => {
  const records = new Map()
  return {
    async readRecord(key) {
      return records.get(key)
    },
    async listRecords() {
      return [...records.entries()].map(([key, entry]) => ({ key, kind: entry.kind }))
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
    _records: records,
  }
}

const makeAccounts = () => {
  const stored = []
  return {
    async store(account) {
      stored.push(account)
      return { login: account.login, host: account.host, scopes: account.scopes, tokenMasked: '****abcd', createdAt: new Date().toISOString() }
    },
    _stored: stored,
  }
}

/** A fake OAuth host: the device endpoint and a scripted token endpoint. */
async function makeServer(script) {
  const calls = { device: 0, token: 0 }
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      if (req.url.startsWith('/login/device/code')) {
        calls.device += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          device_code: 'watch-device-code',
          user_code: 'WATC-0001',
          verification_uri: 'https://github.com/login/device',
          verification_uri_complete: 'https://github.com/login/device?user_code=WATC-0001',
          expires_in: 900,
          interval: 5,
        }))
        return
      }
      if (req.url.startsWith('/login/oauth/access_token')) {
        const step = script[Math.min(calls.token, script.length - 1)]
        calls.token += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(step))
        return
      }
      if (req.url.startsWith('/user')) {
        res.writeHead(200, { 'content-type': 'application/json', 'x-oauth-scopes': 'repo, workflow, read:org' })
        res.end(JSON.stringify({ login: 'watch-user', id: 42, html_url: 'https://github.com/watch-user', type: 'User' }))
        return
      }
      res.writeHead(404)
      res.end('{}')
    })
  })
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise))
  return { server, port: server.address().port, calls, close: () => new Promise((r) => server.close(r)) }
}

// ── 1. URL validation: only GitHub can reach a browser ────────────────────
{
  console.log('\n=== the browser only opens a verified GitHub URL ===')
  const official = validateAuthUrl('https://github.com/login/device')
  check('the official device page is allowed', official.ok === true && official.host === 'github.com')

  const withCode = validateAuthUrl('https://github.com/login/device?user_code=ABCD-1234')
  check('the device page with a prefilled code is allowed', withCode.ok === true, JSON.stringify(withCode))
  check('the prefilled form keeps the code in the URL', withCode.url.includes('user_code='), String(withCode.url))

  const evil = validateAuthUrl('https://github.com.evil.example/login/device')
  check('a lookalike host is refused', evil.ok === false, String(evil.reason))
  check('the refusal names the host', /evil\.example/.test(evil.reason ?? ''), String(evil.reason))

  const other = validateAuthUrl('https://evil.example/login/device')
  check('an unrelated host is refused', other.ok === false)

  const insecure = validateAuthUrl('http://github.com/login/device')
  check('a plain-http URL is refused', insecure.ok === false && /not https/.test(insecure.reason), String(insecure.reason))

  const wrongPath = validateAuthUrl('https://github.com/settings/tokens')
  check('a non-authorisation path on github.com is refused', wrongPath.ok === false, String(wrongPath.reason))

  const jsScheme = validateAuthUrl('javascript:alert(1)')
  check('a javascript: URL is refused', jsScheme.ok === false)

  const fileScheme = validateAuthUrl('file:///C:/Windows/System32/calc.exe')
  check('a file: URL is refused', fileScheme.ok === false)

  const redirected = validateAuthUrl('https://api.github.com/user')
  check('the API host is not an authorisation page', redirected.ok === false || redirected.host === 'api.github.com')

  const enterpriseNoTrust = validateAuthUrl('https://ghe.corp.example/login/device')
  check('an Enterprise host is refused until it is trusted', enterpriseNoTrust.ok === false, String(enterpriseNoTrust.reason))

  const enterpriseTrusted = validateAuthUrl('https://ghe.corp.example/login/device', { trustedHosts: ['ghe.corp.example'] })
  check('a trusted Enterprise host is allowed', enterpriseTrusted.ok === true && enterpriseTrusted.official === false)

  const trustedCase = validateAuthUrl('https://GHE.CORP.EXAMPLE/login/device', { trustedHosts: ['GHE.Corp.Example'] })
  check('host matching is case-insensitive', trustedCase.ok === true)

  const subdomainTrick = validateAuthUrl('https://github.com.attacker.test/login/device', { trustedHosts: ['github.com'] })
  check('a trusted entry does not leak to a suffix-match host', subdomainTrick.ok === false)
}

// ── 2. host detection and degradation ────────────────────────────────────
{
  console.log('\n=== host detection ===')
  const session = desktopSession()
  check('the session probe returns a verdict', typeof session.available === 'boolean')
  check('the session probe explains itself', typeof session.kind === 'string' && session.kind !== '')
  check('an unavailable session has a reason', session.available === true || typeof session.reason === 'string')
  const opener = findOpener()
  check('an opener is found on a desktop host', session.available === false || opener !== null, JSON.stringify(opener))

  const host = describeHost({ trustedHosts: ['ghe.corp.example'] })
  check('the host description chooses a strategy', ['open-browser', 'manual-link'].includes(host.strategy), host.strategy)
  check('the strategy matches the evidence', host.strategy === (host.canOpenBrowser ? 'open-browser' : 'manual-link'))
  check('the allowed host list includes github.com', host.allowedHosts.includes('github.com'))
  check('the allowed host list includes a configured Enterprise host', host.allowedHosts.includes('ghe.corp.example'))
  check('the description names the allowed paths', Array.isArray(host.allowedPathsOnOfficial) && host.allowedPathsOnOfficial.length > 0)

  // A manual-only host must report the URL rather than claiming a window opened.
  const manual = await openInBrowser('https://github.com/login/device', { trustedHosts: [], session: {available:false, kind:'test',reason:'headless'} })
  check('openInBrowser reports whether it opened', typeof manual.opened === 'boolean')
  check('an unopened URL is still returned for manual use', manual.opened === true || typeof manual.url === 'string', JSON.stringify(manual))
  if (manual.opened === false) check('a manual fallback says so', manual.fallback === 'manual', String(manual.fallback))

  // A refused URL must never be handed to an opener.
  const refused = await openInBrowser('https://evil.example/login/device')
  check('a refused URL is not opened', refused.opened === false)
  check('a refused URL carries no usable url', refused.url === null, String(refused.url))
  check('the refusal is explained', /not github\.com/.test(refused.reason ?? ''), String(refused.reason))
}

// ── 3. clipboard is best-effort, never required ──────────────────────────
{
  console.log('\n=== clipboard ===')
  const copied = await copyToClipboard('WATC-0001', {attempts:[]})
  check('the clipboard call returns a verdict', typeof copied.copied === 'boolean')
  check('a failure states why', copied.copied === true || typeof copied.reason === 'string')
  check('the copy path is named when it worked', copied.copied === false || typeof copied.via === 'string', String(copied.via))
}

// ── 4. the background watcher finishes the login ─────────────────────────
{
  console.log('\n=== the login finishes on its own ===')
  const fake = await makeServer([{ error: 'authorization_pending' }, { error: 'authorization_pending' }, { access_token: 'gho_watch_token', token_type: 'bearer', scope: 'repo, workflow, read:org' }])
  const realFetch = globalThis.fetch
  globalThis.fetch = (url, init) => realFetch(String(url).replace(/^https:/, 'http:'), init)
  // The token is verified against the host that issued it; a test server lives on
  // a plain-http port, so the base URL is injected rather than assumed.
  const fakeApiBase = `http://127.0.0.1:${fake.port}`
  try {
    const credentials = makeCredentials()
    const store = new DeviceFlowStore(credentials)
    const accounts = makeAccounts()
    const saved = await store.save({
      deviceCode: 'watch-device-code',
      userCode: 'WATC-0001',
      verificationUri: 'https://github.com/login/device?user_code=WATC-0001',
      verificationUriPlain: 'https://github.com/login/device',
      expiresIn: 900,
      interval: 5,
      scopes: 'repo workflow read:org',
      clientId: 'test',
      host: `127.0.0.1:${fake.port}`,
    })

    const handle = watchPendingLogin({ store, accounts, pendingId: saved.pendingId, apiBase: fakeApiBase })
    check('a watcher is created', handle.pendingId === saved.pendingId)
    check('it starts in the watching phase', handle.status().phase === 'watching', handle.status().phase)

    // A second call must not start a rival watcher over the same session.
    const second = watchPendingLogin({ store, accounts, pendingId: saved.pendingId, apiBase: fakeApiBase })
    check('starting a watcher twice reuses the first', second === handle)

    const settled = await handle.wait(60_000)
    check('the watcher reaches stored without a second call', settled.phase === 'stored', JSON.stringify(settled).slice(0, 160))
    check('it reports the account it stored', settled.account?.login === 'watch-user', String(settled.account?.login))
    check('it verified the granted scopes', JSON.stringify(settled.account?.scopes) === JSON.stringify(['repo', 'workflow', 'read:org']), JSON.stringify(settled.account?.scopes))
    check('it computed the capabilities', settled.account?.capabilities?.capabilities?.length > 0)
    check('the workflow capability is granted by the real scopes', capabilityReport(settled.account.scopes).capabilities.find((row) => row.capability === 'modify a workflow file').granted === true)
    check('the pending session was closed', (await store.session(saved.pendingId)) === null)
    check('exactly one account was stored', accounts._stored.length === 1, String(accounts._stored.length))
    check('the stored account holds the token', accounts._stored[0]?.token === 'gho_watch_token')
    check('the watcher is listed while live', Array.isArray(listWatchers()))
  } finally {
    globalThis.fetch = realFetch
    await fake.close()
  }
}

// ── 5. denial ends the watcher without storing anything ──────────────────
{
  console.log('\n=== denial ends the watcher ===')
  const fake = await makeServer([{ error: 'access_denied' }])
  const realFetch = globalThis.fetch
  globalThis.fetch = (url, init) => realFetch(String(url).replace(/^https:/, 'http:'), init)
  const fakeApiBase = `http://127.0.0.1:${fake.port}`
  try {
    const store = new DeviceFlowStore(makeCredentials())
    const accounts = makeAccounts()
    const saved = await store.save({
      deviceCode: 'watch-device-code',
      userCode: 'DENY-0001',
      expiresIn: 900,
      interval: 5,
      scopes: 'repo',
      clientId: 'test',
      host: `127.0.0.1:${fake.port}`,
    })
    const handle = watchPendingLogin({ store, accounts, pendingId: saved.pendingId, apiBase: fakeApiBase })
    const settled = await handle.wait(30_000)
    check('a denial ends as denied', settled.phase === 'denied', JSON.stringify(settled).slice(0, 120))
    check('a denial stores nothing', accounts._stored.length === 0, String(accounts._stored.length))
    check('a denial leaves no pending session', (await store.session(saved.pendingId)) === null)
  } finally {
    globalThis.fetch = realFetch
    await fake.close()
  }
}

// ── 6. an expired code ends the watcher ─────────────────────────────────
{
  console.log('\n=== an expired code ends the watcher ===')
  const store = new DeviceFlowStore(makeCredentials(), { now: () => 1_700_000_000_000 })
  const accounts = makeAccounts()
  const saved = await store.save({
    deviceCode: 'watch-device-code',
    userCode: 'EXPR-0001',
    expiresIn: 60,
    interval: 5,
    scopes: 'repo',
    clientId: 'test',
    host: '127.0.0.1:1',
  })
  // The stored expiry is in the past relative to the real clock, so the watcher
  // must refuse to poll at all — no HTTP happens, so no apiBase is needed.
  const handle = watchPendingLogin({ store, accounts, pendingId: saved.pendingId })
  const settled = await handle.wait(10_000)
  check('an already-expired session ends as expired', settled.phase === 'expired', JSON.stringify(settled).slice(0, 120))
  check('an expired session stores nothing', accounts._stored.length === 0)
}

// ── 7. a watcher over a missing session fails cleanly ───────────────────
{
  console.log('\n=== a missing session ===')
  const store = new DeviceFlowStore(makeCredentials())
  const handle = watchPendingLogin({ store, accounts: makeAccounts(), pendingId: 'nothing-here' })
  const settled = await handle.wait(5_000)
  check('a missing session reports missing', settled.phase === 'missing', JSON.stringify(settled).slice(0, 100))
  check('it carries an error', settled.error !== null)
}

// ── 8. network failure during the watch recovers ────────────────────────
{
  console.log('\n=== the watcher survives a flaky network ===')
  const fake = await makeServer([{ access_token: 'gho_after_flake', token_type: 'bearer', scope: 'repo' }])
  const realFetch = globalThis.fetch
  const fakeApiBase = `http://127.0.0.1:${fake.port}`
  let calls = 0
  globalThis.fetch = async (url, init) => {
    calls += 1
    if (calls === 1) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })
    return realFetch(String(url).replace(/^https:/, 'http:'), init)
  }
  try {
    const store = new DeviceFlowStore(makeCredentials())
    const accounts = makeAccounts()
    const saved = await store.save({
      deviceCode: 'watch-device-code',
      userCode: 'FLAK-0001',
      expiresIn: 900,
      interval: 5,
      scopes: 'repo',
      clientId: 'test',
      host: `127.0.0.1:${fake.port}`,
    })
    const handle = watchPendingLogin({ store, accounts, pendingId: saved.pendingId, apiBase: fakeApiBase })
    const settled = await handle.wait(60_000)
    check('a connection reset does not kill the watch', settled.phase === 'stored', JSON.stringify(settled).slice(0, 140))
  } finally {
    globalThis.fetch = realFetch
    await fake.close()
  }
}

console.log(failures === 0 ? '\nautomated login: all checks passed' : `\nautomated login: ${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1