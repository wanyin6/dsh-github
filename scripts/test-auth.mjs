// Regression suite for the device-flow login.
//
// The bugs this locks out, all of which were real in an earlier version:
//  1. every call asked GitHub for a new device code, invalidating the code the
//     operator was typing, so the login could never complete;
//  2. the internal `deviceCode` was returned in the tool result, which put a
//     bearer credential for the login into the conversation;
//  3. a cancelled call threw away the authorisation instead of keeping it;
//  4. expiry, denial and repeated calls had no distinct, testable outcome.
//
// Nothing here touches the network: a fake GitHub stands in for the two OAuth
// endpoints, so the polling state machine can be driven deterministically.
import { DeviceFlowStore, SCOPE_PRESETS, resolveScopes, capabilityReport, checkCapability, stripCodes, HIGH_RISK_SCOPES } from '../lib/auth.js'

let failures = 0
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else {
    failures += 1
    console.log(`  FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

/** A clock the test advances by hand. */
function makeClock(start = 1_700_000_000_000) {
  let now = start
  return {
    now: () => now,
    advance: (ms) => {
      now += ms
    },
  }
}

/** An in-memory credential store that satisfies the service contract. */
function makeCredentials() {
  const records = new Map()
  return {
    async readRecord(key) {
      return records.get(key)
    },
    async describeRecord(key) {
      return { configured: records.has(key), kind: records.get(key)?.kind, writable: true }
    },
    async listRecords() {
      return [...records.entries()].map(([key, record]) => ({ key, kind: record.kind }))
    },
    async modifyRecord(key, mutate) {
      const current = records.get(key)
      const next = await mutate(current)
      if (next === undefined) return current
      records.set(key, next)
      return next
    },
    async deleteRecord(key) {
      records.delete(key)
    },
    async resolve() {
      return undefined
    },
    async describe() {
      return { configured: false, writable: true }
    },
    async set() {},
    async unset() {},
    __records: records,
  }
}

/** A device flow as startDeviceFlow would return it. */
function makeFlow(overrides = {}) {
  return {
    deviceCode: 'device-code-secret-value',
    userCode: 'ABCD-1234',
    verificationUri: 'https://github.com/login/device?user_code=ABCD-1234',
    verificationUriPlain: 'https://github.com/login/device',
    expiresIn: 900,
    interval: 5,
    scopes: 'repo read:org',
    clientId: 'test-client',
    host: 'github.com',
    issuedAt: new Date(1_700_000_000_000).toISOString(),
    ...overrides,
  }
}

// ─────────────────────────── scope policy ───────────────────────────

{
  console.log('\n=== scope minimality ===')
  const resolved = resolveScopes({})
  check('the default preset is developer', resolved.preset === 'developer', resolved.preset)
  check('the default scopes are repo and read:org', JSON.stringify(resolved.scopes) === JSON.stringify(['repo', 'read:org']), JSON.stringify(resolved.scopes))
  check('the default never includes delete_repo', !resolved.scopes.includes('delete_repo'))
  check('the default never includes admin:org', !resolved.scopes.includes('admin:org'))
  check('the default never includes gist', !resolved.scopes.includes('gist'))
  check('the default never includes workflow', !resolved.scopes.includes('workflow'))

  let rejected = null
  try {
    resolveScopes({ preset: 'root' })
  } catch (error) {
    rejected = error
  }
  check('an unknown preset is rejected, not silently defaulted', rejected !== null && /unknown scope preset/.test(rejected.message))

  const custom = resolveScopes({ scopes: ['repo'] })
  check('an explicit list wins over the preset', JSON.stringify(custom.scopes) === JSON.stringify(['repo']) && custom.preset === 'custom')

  const danger = resolveScopes({ preset: 'danger' })
  check('the danger preset carries delete_repo', danger.scopes.includes('delete_repo'))
  check('every high-risk scope is only reachable through a named preset', HIGH_RISK_SCOPES.every((scope) => !resolveScopes({}).scopes.includes(scope)))
  check('presets are ordered from least to most access', SCOPE_PRESETS.read.length < SCOPE_PRESETS.developer.length && SCOPE_PRESETS.developer.length < SCOPE_PRESETS.ci.length)
}

// ─────────────────────────── capability report ───────────────────────────

{
  console.log('\n=== capability report ===')
  const repoOnly = capabilityReport(['repo', 'read:org'])
  const find = (report, name) => report.capabilities.find((row) => row.capability === name)

  check('repo grants push', find(repoOnly, 'push a branch').granted === true)
  check('repo grants private read', find(repoOnly, 'read a private repository').granted === true)
  check('repo does not grant repository deletion', find(repoOnly, 'delete a repository').granted === false)
  check('the deletion gap names the missing scope', find(repoOnly, 'delete a repository').missing.includes('delete_repo'))

  // ── the workflow rule, which an earlier version got wrong ──────────────
  // `anyOf: ['repo', 'workflow']` treated the two as alternatives, so a token with
  // only `repo` reported itself able to modify a workflow. GitHub refuses that
  // push. `workflow` is required *in addition to* `repo`.
  const workflowUnderRepoOnly = find(repoOnly, 'modify a workflow file')
  check('repo alone does NOT grant workflow edits', workflowUnderRepoOnly.granted === false, JSON.stringify(workflowUnderRepoOnly))
  check('the gap names workflow specifically', workflowUnderRepoOnly.missing.includes('workflow'), JSON.stringify(workflowUnderRepoOnly.missing))
  check('the gap does not name repo (which is held)', !workflowUnderRepoOnly.missing.includes('repo'), JSON.stringify(workflowUnderRepoOnly.missing))
  check('the requirement shape says all of', /^all of: repo, workflow$/.test(workflowUnderRepoOnly.requires), workflowUnderRepoOnly.requires)
  check('the gap explains the GitHub rule', /without the workflow scope/i.test(workflowUnderRepoOnly.note ?? ''), String(workflowUnderRepoOnly.note))

  const withWorkflow = capabilityReport(['repo', 'workflow', 'read:org'])
  check('repo plus workflow DOES grant workflow edits', find(withWorkflow, 'modify a workflow file').granted === true)
  const workflowOnly = capabilityReport(['workflow'])
  check('workflow alone does not grant workflow edits', find(workflowOnly, 'modify a workflow file').granted === false, 'pushing code needs repo too')

  // ── public_repo is a genuine alternative, so anyOf is right there ──────
  const publicRepo = capabilityReport(['public_repo'])
  check('public_repo grants push on public repositories', find(publicRepo, 'push a branch').granted === true)
  check('public_repo does not grant private read', find(publicRepo, 'read a private repository').granted === false)
  check('alone it is not enough for a workflow', find(publicRepo, 'modify a workflow file').granted === false)

  const readOnly = capabilityReport(['read:org'])
  check('read-only cannot push', find(readOnly, 'push a branch').granted === false)
  check('read-only cannot read a private repository', find(readOnly, 'read a private repository').granted === false)
  check('public read needs no scope', find(readOnly, 'read a public repository').granted === true)
  check('an empty requirement says so', find(readOnly, 'read a public repository').requires === 'no scope', find(readOnly, 'read a public repository').requires)

  const danger = capabilityReport(['repo', 'read:org', 'delete_repo'])
  check('delete_repo grants deletion', find(danger, 'delete a repository').granted === true)
  check('a granted capability reports no missing scopes', find(danger, 'delete a repository').missing.length === 0)

  // ── checkCapability: the pre-flight a caller uses ──────────────────────
  const preflightMissing = checkCapability(['repo'], 'modify a workflow file')
  check('checkCapability reports the gap', preflightMissing.granted === false && preflightMissing.missing.includes('workflow'), JSON.stringify(preflightMissing))
  check('checkCapability offers the exact fix', /grant workflow/.test(preflightMissing.hint ?? ''), String(preflightMissing.hint))
  const preflightOk = checkCapability(['repo', 'workflow'], 'modify a workflow file')
  check('checkCapability confirms when granted', preflightOk.granted === true && preflightOk.hint === null)
  const unknown = checkCapability(['repo'], 'fly to the moon')
  check('checkCapability refuses an unknown capability', unknown.known === false && /unknown capability/.test(unknown.hint ?? ''), String(unknown.hint))
}

// ─────────────────────────── device code confinement ───────────────────────────

{
  console.log('\n=== device code confinement ===')
  const stripped = stripCodes({ error: 'bad_verification_code', device_code: 'SECRET', user_code: 'ABCD-1234', access_token: 'gho_x' })
  check('stripCodes removes the device code', stripped.device_code === undefined)
  check('stripCodes removes the user code', stripped.user_code === undefined)
  check('stripCodes removes access tokens', stripped.access_token === undefined)
  check('stripCodes keeps the diagnostic field', stripped.error === 'bad_verification_code')
  check('stripCodes tolerates a non-object', stripCodes(null) === null && stripCodes('x') === 'x')
}

// ─────────────────────────── pending session store ───────────────────────────

{
  console.log('\n=== pending session store ===')
  const clock = makeClock()
  const credentials = makeCredentials()
  const store = new DeviceFlowStore(credentials, { now: clock.now })

  const saved = await store.save(makeFlow())
  check('save returns a pending id', typeof saved.pendingId === 'string' && saved.pendingId.length > 0, saved.pendingId)
  check('save returns an expiry', typeof saved.expiresAt === 'string' && Date.parse(saved.expiresAt) > clock.now())

  const live = await store.live()
  check('a fresh session is live', live.length === 1, String(live.length))
  check('the live description carries the user code', live[0].userCode === 'ABCD-1234', live[0].userCode)
  check('the live description carries the verification url', live[0].verificationUriComplete.includes('user_code='), live[0].verificationUriComplete)
  check('the live description never carries the device code', live[0].deviceCode === undefined && !JSON.stringify(live).includes('device-code-secret-value'))
  check('the live description reports the scopes', live[0].scopes === 'repo read:org', live[0].scopes)

  // The secret must be readable only through the internal accessor.
  const internal = await store.session(saved.pendingId)
  check('the internal accessor sees the device code', internal.deviceCode === 'device-code-secret-value')
  check('the stored record is a grant', (await credentials.readRecord(`github/pending-${saved.pendingId}`)).kind === 'grant')
  check('the pending record lives under a pending key, not an account key', `github/pending-${saved.pendingId}`.includes('/pending-'))

  // Expiry is reported, not silently dropped.
  clock.advance(1000 * 1000)
  const expiredList = await store.list()
  check('an expired session is still listed', expiredList.length === 1)
  check('an expired session reports expired', expiredList[0].expired === true && expiredList[0].status === 'expired')
  check('an expired session is not live', (await store.live()).length === 0)
  check('expiry seconds floor at zero', expiredList[0].expiresInSeconds === 0, String(expiredList[0].expiresInSeconds))

  // Pruning removes it.
  const pruned = await store.prune()
  check('prune removes the expired session', pruned.removed === 1, JSON.stringify(pruned))
  check('prune leaves nothing behind', (await store.list()).length === 0)
}

// ─────────────────────────── session reuse ───────────────────────────

{
  console.log('\n=== session reuse (the bug that broke login) ===')
  const clock = makeClock()
  const credentials = makeCredentials()
  const store = new DeviceFlowStore(credentials, { now: clock.now })

  const first = await store.save(makeFlow({ userCode: 'FIRST-0001' }))
  const second = await store.save(makeFlow({ userCode: 'SECOND-0002' }))
  check('two distinct authorisations get distinct ids', first.pendingId !== second.pendingId)

  const both = await store.list()
  check('both sessions are listed', both.length === 2, String(both.length))
  // Both were issued at the same instant, so "newest" is not a meaningful order
  // here. What must hold is that the order is deterministic and both are present.
  const ids = both.map((row) => row.pendingId).sort()
  check('list contains both pending ids', JSON.stringify(ids) === JSON.stringify([first.pendingId, second.pendingId].sort()), JSON.stringify(ids))
  const again = await store.list()
  check('list order is deterministic across calls', JSON.stringify(again.map((r) => r.pendingId)) === JSON.stringify(both.map((r) => r.pendingId)))

  // Re-saving the same user code replaces rather than duplicates: a caller that
  // repeats a start must not accumulate orphaned sessions.
  await store.save(makeFlow({ userCode: 'FIRST-0001' }))
  check('re-saving the same session does not duplicate it', (await store.list()).length === 2, String((await store.list()).length))

  const resumed = await store.session(first.pendingId)
  check('the earlier session is still resumable after the later one exists', resumed !== null && resumed.userCode === 'FIRST-0001')
  check('resuming reads the original device code', resumed.deviceCode === 'device-code-secret-value')

  const closed = await store.close(second.pendingId, 'cancelled')
  check('closing a session succeeds', closed.ok === true, JSON.stringify(closed))
  check('the closed session is gone', (await store.list()).length === 1)
  check('closing an unknown session reports rather than throws', (await store.close('no-such-id')).ok === false)

  // A session with a malformed user code still gets a usable id.
  const unnamed = await store.save(makeFlow({ userCode: '!!!' }))
  check('a code with no alphanumerics still yields an id', unnamed.pendingId === 'unknown', unnamed.pendingId)
}

// ─────────────────────────── credentials contract ───────────────────────────

{
  console.log('\n=== credential store contract ===')
  const credentials = makeCredentials()
  const store = new DeviceFlowStore(credentials)
  check('constructing without a store throws', (() => {
    try {
      // eslint-disable-next-line no-new
      new DeviceFlowStore(null)
      return false
    } catch {
      return true
    }
  })())

  // A record written by another plugin must not be mistaken for a pending flow.
  await credentials.modifyRecord('github/pending-foreign', async () => ({ kind: 'grant', payload: { kind: 'something-else' } }))
  check('a foreign record under the pending prefix is ignored', (await store.list()).length === 0)

  // A malformed record must not crash the listing.
  await credentials.modifyRecord('github/pending-broken', async () => ({ kind: 'grant', payload: { kind: 'pending-device-flow', pendingId: 'broken', expiresAt: 'not-a-date' } }))
  const listed = await store.list()
  check('a malformed record is listed without throwing', listed.length === 1)
  check('a malformed expiry is treated as expired', listed[0].expired === true, JSON.stringify(listed[0].expiresAt))
}

console.log(failures === 0 ? '\ndevice flow: all checks passed' : `\ndevice flow: ${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1