// Drive the real polling state machine against a fake GitHub OAuth server.
//
// The previous suite covers the session store; this one covers the state machine
// itself — the five outcomes a login can reach — because those were reachable
// only through real browser interaction, which is exactly why the login bug went
// unnoticed. A local HTTP server speaking the two OAuth endpoints makes each
// outcome reproducible here instead.
import { createServer } from 'node:http'
import { pollDeviceFlow, startDeviceFlow } from '../lib/auth.js'

let failures = 0
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else {
    failures += 1
    console.log(`  FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

/**
 * A fake OAuth host. `script` is the sequence of answers the access-token
 * endpoint gives, one per poll.
 */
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
          device_code: 'dev-code-xyz',
          user_code: 'WXYZ-9876',
          verification_uri: 'https://github.com/login/device',
          verification_uri_complete: 'https://github.com/login/device?user_code=WXYZ-9876',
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
      res.writeHead(404)
      res.end('{}')
    })
  })
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise))
  const { port } = server.address()
  return { server, port, calls, close: () => new Promise((r) => server.close(r)) }
}

try {
  // ── 1. approval on the first poll ──────────────────────────────────────
  {
    console.log('\n=== approved on the first poll ===')
    const fake = await makeServer([{ access_token: 'gho_test_token_value', token_type: 'bearer', scope: 'repo,read:org' }])
    const host = `127.0.0.1:${fake.port}`
    // The module builds `https://<host>/...`, so point it at the fake by using the
    // https-agnostic host form the module accepts for enterprise hosts.
    const flow = {
      deviceCode: 'dev-code-xyz',
      interval: 5,
      host,
      clientId: 'test',
      expiresIn: 900,
      deadline: Date.now() + 20_000,
    }
    // Rewrite the scheme for the local server by patching global fetch once.
    const realFetch = globalThis.fetch
    globalThis.fetch = (url, init) => realFetch(String(url).replace(/^https:/, 'http:'), init)
    try {
      const outcome = await pollDeviceFlow({ ...flow, interval: 5 })
      check('polling returns approved', outcome.state === 'approved', JSON.stringify(outcome).slice(0, 120))
      check('the token is returned to the caller', outcome.token === 'gho_test_token_value')
      check('the granted scopes are parsed', JSON.stringify(outcome.scopes) === JSON.stringify(['repo', 'read:org']), JSON.stringify(outcome.scopes))
    } finally {
      globalThis.fetch = realFetch
      await fake.close()
    }
  }

  // ── 2. pending then approved (the normal path) ────────────────────────
  {
    console.log('\n=== pending, then approved ===')
    const fake = await makeServer([
      { error: 'authorization_pending' },
      { error: 'authorization_pending' },
      { access_token: 'gho_after_two_polls', token_type: 'bearer', scope: 'repo' },
    ])
    const realFetch = globalThis.fetch
    globalThis.fetch = (url, init) => realFetch(String(url).replace(/^https:/, 'http:'), init)
    try {
      const ticks = []
      const outcome = await pollDeviceFlow({
        deviceCode: 'dev-code-xyz',
        interval: 5,
        host: `127.0.0.1:${fake.port}`,
        clientId: 'test',
        expiresIn: 900,
        deadline: Date.now() + 30_000,
        onTick: (state) => ticks.push(state),
      })
      check('it keeps waiting through two pending answers', outcome.state === 'approved', JSON.stringify(outcome).slice(0, 120))
      check('it polled three times', fake.calls.token === 3, String(fake.calls.token))
      check('progress was reported', ticks.length >= 2, String(ticks.length))
    } finally {
      globalThis.fetch = realFetch
      await fake.close()
    }
  }

  // ── 3. denied ────────────────────────────────────────────────────────
  {
    console.log('\n=== denied in the browser ===')
    const fake = await makeServer([{ error: 'access_denied' }])
    const realFetch = globalThis.fetch
    globalThis.fetch = (url, init) => realFetch(String(url).replace(/^https:/, 'http:'), init)
    try {
      const outcome = await pollDeviceFlow({
        deviceCode: 'dev-code-xyz',
        interval: 5,
        host: `127.0.0.1:${fake.port}`,
        clientId: 'test',
        expiresIn: 900,
        deadline: Date.now() + 20_000,
      })
      check('a denial returns denied, not an exception', outcome.state === 'denied', JSON.stringify(outcome))
      check('a denial carries no token', outcome.token === undefined)
    } finally {
      globalThis.fetch = realFetch
      await fake.close()
    }
  }

  // ── 4. expired ───────────────────────────────────────────────────────
  {
    console.log('\n=== expired on the server side ===')
    const fake = await makeServer([{ error: 'expired_token' }])
    const realFetch = globalThis.fetch
    globalThis.fetch = (url, init) => realFetch(String(url).replace(/^https:/, 'http:'), init)
    try {
      const outcome = await pollDeviceFlow({
        deviceCode: 'dev-code-xyz',
        interval: 5,
        host: `127.0.0.1:${fake.port}`,
        clientId: 'test',
        expiresIn: 900,
        deadline: Date.now() + 20_000,
      })
      check('an expired code returns expired', outcome.state === 'expired', JSON.stringify(outcome))
    } finally {
      globalThis.fetch = realFetch
      await fake.close()
    }
  }

  // ── 5. local deadline ────────────────────────────────────────────────
  {
    console.log('\n=== the wait budget is not the code lifetime ===')
    const fake = await makeServer([{ error: 'authorization_pending' }])
    const realFetch = globalThis.fetch
    globalThis.fetch = (url, init) => realFetch(String(url).replace(/^https:/, 'http:'), init)
    try {
      // A fresh code and a wait budget that runs out first. This must answer
      // "still pending", not "expired": the code is valid for another 15 minutes
      // and the operator can still approve it. An earlier version returned
      // expired here and told the operator to start over on a live code.
      const outcome = await pollDeviceFlow({
        deviceCode: 'dev-code-xyz',
        interval: 5,
        host: `127.0.0.1:${fake.port}`,
        clientId: 'test',
        deadline: Date.now() + 1_200,
        codeExpiresAt: Date.now() + 900_000,
      })
      check('an exhausted wait budget returns pending', outcome.state === 'pending', JSON.stringify(outcome))
      check('a pending result reports how long it waited', typeof outcome.waitingSeconds === 'number')
      check('it polled at least once', fake.calls.token >= 1, String(fake.calls.token))
    } finally {
      globalThis.fetch = realFetch
      await fake.close()
    }
  }

  // ── 5b. a genuinely expired code ─────────────────────────────────────
  {
    console.log('\n=== a code past its own lifetime ===')
    const fake = await makeServer([{ error: 'authorization_pending' }])
    const realFetch = globalThis.fetch
    globalThis.fetch = (url, init) => realFetch(String(url).replace(/^https:/, 'http:'), init)
    try {
      const outcome = await pollDeviceFlow({
        deviceCode: 'dev-code-xyz',
        interval: 5,
        host: `127.0.0.1:${fake.port}`,
        clientId: 'test',
        deadline: Date.now() + 60_000,
        // The code itself is already dead.
        codeExpiresAt: Date.now() - 1000,
      })
      check('a dead code returns expired regardless of the wait budget', outcome.state === 'expired', JSON.stringify(outcome))
      check('it did not poll a dead code', fake.calls.token === 0, String(fake.calls.token))
    } finally {
      globalThis.fetch = realFetch
      await fake.close()
    }
  }

  // ── 6. cancellation ──────────────────────────────────────────────────
  {
    console.log('\n=== cancelled mid-wait ===')
    const fake = await makeServer([{ error: 'authorization_pending' }])
    const realFetch = globalThis.fetch
    globalThis.fetch = (url, init) => realFetch(String(url).replace(/^https:/, 'http:'), init)
    try {
      const controller = new AbortController()
      const polling = pollDeviceFlow({
        deviceCode: 'dev-code-xyz',
        interval: 5,
        host: `127.0.0.1:${fake.port}`,
        clientId: 'test',
        expiresIn: 900,
        deadline: Date.now() + 30_000,
        signal: controller.signal,
      })
      setTimeout(() => controller.abort(), 50)
      const outcome = await polling
      check('an abort returns cancelled, not an exception', outcome.state === 'cancelled', JSON.stringify(outcome))
      check('a cancelled login carries no token', outcome.token === undefined)
    } finally {
      globalThis.fetch = realFetch
      await fake.close()
    }
  }

  // ── 7. slow_down widens the interval ─────────────────────────────────
  {
    console.log('\n=== slow_down is honoured ===')
    const fake = await makeServer([
      { error: 'slow_down' },
      { access_token: 'gho_after_slow_down', token_type: 'bearer', scope: 'repo' },
    ])
    const realFetch = globalThis.fetch
    globalThis.fetch = (url, init) => realFetch(String(url).replace(/^https:/, 'http:'), init)
    try {
      const begun = Date.now()
      const outcome = await pollDeviceFlow({
        deviceCode: 'dev-code-xyz',
        interval: 5,
        host: `127.0.0.1:${fake.port}`,
        clientId: 'test',
        expiresIn: 900,
        deadline: Date.now() + 40_000,
      })
      check('slow_down still ends in approval', outcome.state === 'approved', JSON.stringify(outcome).slice(0, 100))
      check('slow_down lengthened the wait beyond one interval', Date.now() - begun >= 4_000, `${Date.now() - begun}ms`)
    } finally {
      globalThis.fetch = realFetch
      await fake.close()
    }
  }

  // ── 8. startDeviceFlow returns the public half plus the secret ───────
  {
    console.log('\n=== startDeviceFlow ===')
    const fake = await makeServer([{ error: 'authorization_pending' }])
    const realFetch = globalThis.fetch
    globalThis.fetch = (url, init) => realFetch(String(url).replace(/^https:/, 'http:'), init)
    try {
      const flow = await startDeviceFlow({ host: `127.0.0.1:${fake.port}`, clientId: 'test', scopes: ['repo'] })
      check('the device code is available to the caller', flow.deviceCode === 'dev-code-xyz')
      check('the user code is available', flow.userCode === 'WXYZ-9876')
      check('the complete verification url is preferred', flow.verificationUri.includes('user_code='), flow.verificationUri)
      check('the plain url is also kept', flow.verificationUriPlain === 'https://github.com/login/device')
      check('the scope string matches the request', flow.scopes === 'repo', flow.scopes)
      check('an issue time is recorded', typeof flow.issuedAt === 'string')
    } finally {
      globalThis.fetch = realFetch
      await fake.close()
    }
  }

  // ── 9. a broken response is refused, and its body is stripped ────────
  {
    console.log('\n=== a bad client id is refused ===')
    const fake = await makeServer([{ error: 'authorization_pending' }])
    // Replace the device endpoint answer with a rejection that still echoes codes.
    const realFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      const target = String(url).replace(/^https:/, 'http:')
      if (target.includes('/login/device/code')) {
        return new Response(
          JSON.stringify({ error: 'unauthorized_client', device_code: 'must-not-leak', user_code: 'ALSO-MUST-NOT-LEAK' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return realFetch(target, init)
    }
    try {
      let thrown = null
      try {
        await startDeviceFlow({ host: `127.0.0.1:${fake.port}`, clientId: 'bad', scopes: ['repo'] })
      } catch (error) {
        thrown = error
      }
      check('a rejected client id throws', thrown !== null)
      check('the message does not carry the device code', thrown !== null && !thrown.message.includes('must-not-leak'), thrown?.message)
      check('the error body is stripped of codes', thrown !== null && JSON.stringify(thrown.body ?? {}).includes('must-not-leak') === false, JSON.stringify(thrown?.body))
    } finally {
      globalThis.fetch = realFetch
      await fake.close()
    }
  }

  // ── 10. a transient network failure is not a failed login ────────────
  {
    console.log('\n=== a flaky network must not kill the login ===')
    const fake = await makeServer([{ access_token: 'gho_after_reset', token_type: 'bearer', scope: 'repo' }])
    const realFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = async (url, init) => {
      calls += 1
      // The first poll dies the way a real connection reset does.
      if (calls === 1) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } })
      return realFetch(String(url).replace(/^https:/, 'http:'), init)
    }
    try {
      const outcome = await pollDeviceFlow({
        deviceCode: 'dev-code-xyz',
        interval: 5,
        host: `127.0.0.1:${fake.port}`,
        clientId: 'test',
        deadline: Date.now() + 30_000,
        codeExpiresAt: Date.now() + 900_000,
      })
      check('a connection reset is retried, not fatal', outcome.state === 'approved', JSON.stringify(outcome).slice(0, 120))
      check('the login recovered on a later poll', calls >= 2, String(calls))
    } finally {
      globalThis.fetch = realFetch
      await fake.close()
    }
  }

  // ── 11. a real authorisation failure is still fatal ─────────────────
  {
    console.log('\n=== a real failure still fails ===')
    const fake = await makeServer([{ error: 'incorrect_client_credentials' }])
    const realFetch = globalThis.fetch
    globalThis.fetch = (url, init) => realFetch(String(url).replace(/^https:/, 'http:'), init)
    try {
      let thrown = null
      try {
        await pollDeviceFlow({
          deviceCode: 'dev-code-xyz',
          interval: 5,
          host: `127.0.0.1:${fake.port}`,
          clientId: 'bad',
          deadline: Date.now() + 20_000,
          codeExpiresAt: Date.now() + 900_000,
        })
      } catch (error) {
        thrown = error
      }
      check('a rejected application raises an error', thrown !== null)
      check('the message names the problem', /incorrect_client_credentials/.test(thrown?.message ?? ''), thrown?.message)
    } finally {
      globalThis.fetch = realFetch
      await fake.close()
    }
  }

  // ── 12. a POST that times out at the connection level is retried ─────
  {
    console.log('\n=== a POST connection timeout is retried ===')
    const fake = await makeServer([{ error: 'authorization_pending' }])
    const realFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = async (url, init) => {
      calls += 1
      // The real failure shape on this machine: a POST that never connects while a
      // GET to the same host works. Node surfaces it as UND_ERR_CONNECT_TIMEOUT.
      if (calls === 1) {
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })
      }
      return realFetch(String(url).replace(/^https:/, 'http:'), init)
    }
    try {
      const flow = await startDeviceFlow({ host: `127.0.0.1:${fake.port}`, clientId: 'test', scopes: ['repo'] })
      check('startDeviceFlow retries past a connection timeout', flow.deviceCode === 'dev-code-xyz', String(flow.deviceCode))
      check('it took more than one attempt', calls >= 2, String(calls))
    } finally {
      globalThis.fetch = realFetch
      await fake.close()
    }
  }

  // ── 13. a cancel during the retry pause is still honoured ────────────
  {
    console.log('\n=== a cancel during a retry pause is honoured ===')
    const fake = await makeServer([{ error: 'authorization_pending' }])
    const realFetch = globalThis.fetch
    const controller = new AbortController()
    let calls = 0
    globalThis.fetch = async (url, init) => {
      calls += 1
      if (calls === 1) {
        setTimeout(() => controller.abort(), 10)
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })
      }
      return realFetch(String(url).replace(/^https:/, 'http:'), init)
    }
    try {
      const outcome = await pollDeviceFlow({
        deviceCode: 'dev-code-xyz',
        interval: 5,
        host: `127.0.0.1:${fake.port}`,
        clientId: 'test',
        deadline: Date.now() + 30_000,
        codeExpiresAt: Date.now() + 900_000,
        signal: controller.signal,
      })
      check('a cancel during the retry pause returns cancelled', outcome.state === 'cancelled', JSON.stringify(outcome))
    } finally {
      globalThis.fetch = realFetch
      await fake.close()
    }
  }
} catch (error) {
  failures += 1
  console.log(`  FAIL suite crashed — ${error.message}`)
}

console.log(failures === 0 ? '\ndevice flow state machine: all checks passed' : `\ndevice flow state machine: ${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1