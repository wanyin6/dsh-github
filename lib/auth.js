import { githubFetch } from './network.js'
import { windowsProvider } from './windows-login.js'
/**
 * GitHub account handling: device-flow login, multi-account storage, quota.
 *
 * The token is the one secret this plugin touches, so it lives in exactly one
 * place: a `grant` record in the credential store, keyed `github/<slug>`. It is
 * never put in Config, never written to a project file, never returned from a
 * tool, and never logged. What tools see is a masked summary — login, scopes,
 * quota, and the last four characters of the token if anything at all.
 *
 * Login uses the GitHub CLI's public OAuth app through the device flow, the
 * same mechanism `gh auth login` uses. The client id is a public identifier, not
 * a secret; the user approves in a browser and the token arrives over the
 * back-channel. Nothing is pasted into the chat.
 */

import { GitHubError, GitHubHttp, parseRateLimit, sleep } from './http.js'
import { readJson, statePath, writeJson } from './home.js'

/**
 * A credential key, built locally instead of imported.
 *
 * `@deepseek-ai/dsh-credentials` exports `credentialKey`, but that package does
 * not resolve from a plugin installed into a profile (the profile's own
 * node_modules carries no `@deepseek-ai` tree). The brand it returns is a
 * compile-time string brand with no runtime behaviour, so the grammar is
 * reproduced here: two lowercase hyphenated segments joined by `/`.
 */
const KEY_SEGMENT_PATTERN = /^[a-z][a-z0-9-]*$/

/**
 * Brand a scope and an id as a credential key.
 *
 * @param {string} scope owning plugin name, such as `github`
 * @param {string} id that plugin's own addressing unit, such as an account slug
 */
export function credentialKey(scope, id) {
  for (const segment of [scope, id]) {
    if (!KEY_SEGMENT_PATTERN.test(segment)) {
      throw new TypeError(`credential key segment "${segment}" must match ${String(KEY_SEGMENT_PATTERN)}`)
    }
  }
  return `${scope}/${id}`
}

/**
 * Public OAuth app id used by the GitHub CLI, kept only as a convenience
 * default for a caller who has not registered their own app.
 *
 * It is a public identifier, not a secret, and it is what `gh auth login` uses.
 * Reusing it means the plugin works with no setup at all, but it also means the
 * authorization is granted to an application the operator did not register, and
 * its scope set and rate-limit identity are not under this plugin's control.
 *
 * `github_account_login` therefore accepts a `clientId`, and the bundle accepts an
 * `oauthClientId` setting: a caller who registers their own OAuth App gets an
 * identity that is theirs, with only the scopes they chose. See the README for
 * the exact registration steps.
 */
export const FALLBACK_CLIENT_ID = '178c6fc778ccc68e1d6a'

/** @deprecated kept for callers that imported the old name. */
export const DEFAULT_CLIENT_ID = FALLBACK_CLIENT_ID

/**
 * Scope presets, ordered from least to most access.
 *
 * The default is deliberately the smallest set that still does the documented
 * work: read a repository, push to it, open issues and pull requests, publish a
 * release. Nothing here can delete a repository, administer an organization, or
 * read private packages, and no preset includes `delete_repo` or `admin:org`
 * except `admin`, which a caller must name explicitly.
 *
 * `gist` and `read:user` are absent on purpose: this plugin has no Gist tool, and
 * `GET /user` works without `read:user`.
 */
export const SCOPE_PRESETS = {
  /** Public data and organization membership only. Cannot read a private repository. */
  read: ['read:org'],
  /** The default: read and write repositories, which covers issues, pull requests, releases and CI runs. */
  developer: ['repo', 'read:org'],
  /** Adds the ability to modify workflow files, which `repo` alone does not grant. */
  ci: ['repo', 'workflow', 'read:org'],
  /** Adds organization administration. A caller must ask for this by name. */
  admin: ['repo', 'workflow', 'read:org', 'admin:org'],
  /** Adds repository deletion. Irreversible; a caller must ask for this by name. */
  danger: ['repo', 'workflow', 'read:org', 'admin:org', 'delete_repo'],
}

/** The default scope list: the smallest set that covers the documented feature set. */
export const DEFAULT_SCOPES = SCOPE_PRESETS.developer

/**
 * The preset that can push a workflow file.
 *
 * Any task that adds or edits `.github/workflows/` needs `workflow`, which the
 * default `developer` preset does not carry on purpose. Naming it here means a
 * caller can be told exactly which preset to request instead of guessing.
 */
export const SCOPE_PRESET_FOR_WORKFLOWS = 'ci'

/** Scopes this plugin refuses to request unless the caller names the preset explicitly. */
export const HIGH_RISK_SCOPES = ['delete_repo', 'admin:org', 'admin:repo_hook', 'write:packages', 'admin:public_key']

/**
 * What each capability needs, so a tool can say "this would work" or "this needs
 * one more scope" before it fails mid-operation.
 *
 * Two shapes, and mixing them up is a real bug class:
 *
 *  - `allOf` — **every** listed scope is required. Pushing a workflow file is the
 *    case that matters: GitHub refuses it with "refusing to allow an OAuth App to
 *    create or update workflow ... without `workflow` scope", so `workflow` is
 *    required *in addition to* `repo`, not as an alternative to it. Treating them
 *    as alternatives made a token holding only `repo` look capable of modifying a
 *    workflow, and the gap surfaced later as a mystifying push rejection.
 *  - `anyOf` — at least one is enough, because the listed scopes are genuine
 *    alternative grants. `repo` and `public_repo` are the real case: `public_repo`
 *    allows the same writes, just only on public repositories.
 *
 * An empty `allOf` and an empty `anyOf` mean the capability needs no scope at all,
 * which is true for reading a public repository.
 */
export const CAPABILITY_SCOPES = [
  { capability: 'read a public repository', allOf: [], anyOf: [] },
  { capability: 'read a private repository', allOf: ['repo'], anyOf: [] },
  { capability: 'push a branch', allOf: [], anyOf: ['repo', 'public_repo'] },
  { capability: 'open an issue or pull request', allOf: [], anyOf: ['repo', 'public_repo'] },
  { capability: 'publish a release', allOf: [], anyOf: ['repo', 'public_repo'] },
  {
    // Both are required: `workflow` alone cannot push code, and `repo` alone can
    // push code but not a file under `.github/workflows/`.
    capability: 'modify a workflow file',
    allOf: ['repo', 'workflow'],
    anyOf: [],
    note: 'GitHub rejects a workflow push from a token without the workflow scope, even when it holds repo',
  },
  {
    // Only `repo` is asserted: organization-level repository-creation rights are
    // not an OAuth scope, so requiring `admin:org` here would report a gap that
    // granting a scope could never close.
    capability: 'create an organization repository',
    allOf: ['repo'],
    anyOf: [],
    note: 'also needs repository-creation rights inside the organization, which are not a scope',
  },
  { capability: 'manage organization members', allOf: ['admin:org'], anyOf: [] },
  { capability: 'read organization membership', allOf: [], anyOf: ['read:org'] },
  { capability: 'delete a repository', allOf: ['delete_repo'], anyOf: [] },
]

/**
 * Resolve the scope list for one login attempt.
 *
 * An explicit `scopes` array wins. Otherwise a preset name is used. Anything
 * outside the allowed set is rejected rather than silently dropped, because a
 * caller asking for a scope that will not be granted needs to know now.
 */
export function resolveScopes(options = {}) {
  if (Array.isArray(options.scopes) && options.scopes.length > 0) {
    const listed = options.scopes.map((entry) => String(entry).trim()).filter(Boolean)
    return { scopes: listed, preset: 'custom', requested: listed }
  }
  const preset = typeof options.preset === 'string' ? options.preset : 'developer'
  const known = SCOPE_PRESETS[preset]
  if (known === undefined) {
    throw new GitHubError(
      `unknown scope preset "${preset}"; choose one of ${Object.keys(SCOPE_PRESETS).join(', ')}`,
      { status: null },
    )
  }
  return { scopes: [...known], preset, requested: [...known] }
}

/**
 * Which capabilities a granted scope set supports.
 *
 * A capability is granted when every `allOf` scope is held **and** `anyOf` is
 * either empty or has at least one match. `missing` names exactly what to add, so
 * a caller can request the smallest upgrade instead of the largest preset.
 */
export function capabilityReport(granted) {
  const held = new Set((Array.isArray(granted) ? granted : []).map((entry) => String(entry)))
  // A token created with `repo` implicitly carries the repository sub-scopes; the
  // `x-oauth-scopes` header lists `repo` itself, so both spellings are checked.
  const has = (scope) => held.has(scope) || (scope.startsWith('repo:') && held.has('repo'))
  return {
    granted: [...held],
    capabilities: CAPABILITY_SCOPES.map((entry) => {
      const allOf = entry.allOf ?? []
      const anyOf = entry.anyOf ?? []
      const missingAll = allOf.filter((scope) => !has(scope))
      const anyOfSatisfied = anyOf.length === 0 || anyOf.some((scope) => has(scope))
      const missing = [...missingAll, ...(anyOfSatisfied ? [] : anyOf)]
      return {
        capability: entry.capability,
        granted: missing.length === 0,
        // Which requirement shape decided it, so a caller can explain the gap.
        requires:
          allOf.length === 0
            ? anyOf.length === 0
              ? 'no scope'
              : `any of: ${anyOf.join(', ')}`
            : anyOf.length === 0
              ? `all of: ${allOf.join(', ')}`
              : `all of: ${allOf.join(', ')} and any of: ${anyOf.join(', ')}`,
        missing,
        note: entry.note ?? null,
      }
    }),
  }
}

/**
 * Which OAuth application a login uses, described for the operator.
 *
 * The question "which app am I authorising, and what will it be able to reach" is
 * the one a careful person asks before clicking approve, and the earlier version
 * could not answer it. This returns the identity, how it was chosen, and the exact
 * permission set, without any secret.
 *
 * @param {{clientId?: string, scopes?: string[]}} options
 */
export function describeLoginIdentity(options = {}) {
  const configured = typeof options.clientId === 'string' ? options.clientId.trim() : ''
  const clientId = configured !== '' ? configured : FALLBACK_CLIENT_ID
  const scopes = Array.isArray(options.scopes) ? options.scopes : DEFAULT_SCOPES
  const usingFallback = configured === ''

  return {
    clientId,
    appIdentity: usingFallback ? 'GitHub CLI (public OAuth App)' : 'your own OAuth App',
    appIdentityId: usingFallback ? 'github-cli-public-app' : 'configured-oauth-app',
    isSharedPublicApp: usingFallback,
    chosenBecause: usingFallback
      ? 'no configured oauthClientId and no clientId argument, so the public GitHub CLI app is used'
      : 'a clientId was configured or supplied',
    scopes,
    scopeCount: scopes.length,
    highRiskScopes: scopes.filter((scope) => HIGH_RISK_SCOPES.includes(scope)),
    grantOwner: usingFallback
      ? 'the grant is attached to the GitHub CLI OAuth App, not to an app you registered'
      : 'the grant is attached to the OAuth App you registered',
    // What the token will actually be able to reach, in plain words.
    reach: usingFallback
      ? 'repositories you own or collaborate on, plus the organizations your membership allows; read through the REST and GraphQL API'
      : 'the same reach, scoped to what your own app requested',
    cannotReach: [
      'a repository you have no access to',
      'organization settings, unless admin:org was requested',
      'billing, or an account you are not signed in as',
    ],
    revoke: {
      sharedApp: 'https://github.com/settings/connections/applications/178c6fc778ccc68e1d6a',
      ownApp: `https://github.com/settings/connections/applications/${clientId}`,
      token: 'https://github.com/settings/tokens',
      how: usingFallback
        ? 'remove the GitHub CLI app from Authorized OAuth Apps; that revokes this and every other grant to it'
        : 'remove your own OAuth App from Authorized OAuth Apps',
    },
    recommendOwnApp:
      usingFallback === true
        ? 'register your own OAuth App and set oauthClientId so the grant belongs to an identity you control'
        : null,
  }
}

/**
 * The in-flight background watcher, keyed by pending id.
 *
 * One module-level registry means a login started by one tool call is still being
 * watched when the next call arrives, and a second `login` cannot start a rival
 * poll over the same session. This is what makes the flow feel automated: the
 * operator approves in the browser and the plugin notices by itself.
 */
const watchers = new Map()

/**
 * Watch a pending authorisation to completion in the background.
 *
 * The returned handle resolves once, exactly once, with the final stored account
 * or an error. `status()` answers "where is it now" without waiting.
 *
 * Why the background: the operator's approval arrives in a browser, not in a tool
 * call. A tool call that returns `awaiting-approval` and then requires the model
 * to call `resume` makes the *operator* do the waiting. A watcher on the Host side
 * finishes the login the moment GitHub issues the token, so the next thing the
 * model sees is "logged in".
 *
 * @param {object} options
 * @param {object} options.store the DeviceFlowStore
 * @param {object} options.accounts the AccountStore
 * @param {string} options.pendingId
 * @param {(account: object) => void} [options.onDone]
 * @param {(error: Error) => void} [options.onFail]
 */
export function watchPendingLogin(options) {
  const { store, accounts, pendingId } = options
  const existing = watchers.get(pendingId)
  if (existing !== undefined) return existing

  const state = {
    pendingId,
    phase: 'watching',
    startedAt: new Date().toISOString(),
    lastPollAt: null,
    polls: 0,
    account: null,
    error: null,
    done: false,
  }

  const promise = (async () => {
    // The session is read fresh: it may have been created by an earlier call.
    const session = await store.session(pendingId)
    if (session === null) {
      state.phase = 'missing'
      state.done = true
      state.error = new Error(`no pending authorisation with id ${pendingId}`)
      options.onFail?.(state.error)
      return null
    }

    const codeExpiresAt = Date.parse(session.expiresAt)
    if (Number.isFinite(codeExpiresAt) && codeExpiresAt <= Date.now()) {
      await store.close(pendingId, 'expired').catch(() => {})
      state.phase = 'expired'
      state.done = true
      state.error = new Error('the authorisation code expired before it was approved')
      options.onFail?.(state.error)
      return null
    }

    // A long, patient watch. The code lives 15 minutes; the watcher polls for that
    // whole window, because the operator may take minutes to reach a browser.
    const outcome = await pollDeviceFlow({
      deviceCode: session.deviceCode,
      interval: session.interval,
      host: session.host,
      clientId: session.clientId,
      codeExpiresAt,
      deadline: codeExpiresAt,
      onTick: (tick) => {
        state.lastPollAt = new Date().toISOString()
        state.polls = tick.elapsedSeconds
      },
    })

    if (outcome.state === 'approved') {
      state.phase = 'storing'
      /**
       * The token is verified against the same host that issued it.
       *
       * A GitHub Enterprise login must not be checked against api.github.com: the
       * token belongs to that instance, and a verification against a different host
       * would reject a perfectly good credential. `options.apiBase` exists so a
       * caller — or a test — can point the check at the endpoint it is exercising.
       */
      const baseUrl = options.apiBase ?? (session.host === 'github.com' ? undefined : `https://${session.host}/api/v3`)
      const http = new GitHubHttp({ token: outcome.token, timeoutMs: options.httpTimeoutMs ?? 30_000, baseUrl })
      let viewer
      try {
        viewer = await verifyToken(http)
      } catch (error) {
        await store.close(pendingId, 'failed').catch(() => {})
        state.phase = 'failed'
        state.done = true
        state.error = new Error(`GitHub issued a token but rejected it on first use: ${error.message}`)
        options.onFail?.(state.error)
        return null
      }
      const stored = await accounts.store({
        login: viewer.login,
        token: outcome.token,
        tokenType: outcome.tokenType,
        scopes: outcome.scopes.length > 0 ? outcome.scopes : viewer.scopes,
        host: session.host,
        userId: viewer.id,
        refreshToken: outcome.refreshToken,
        expiresIn: outcome.expiresIn,
      })
      await store.close(pendingId, 'completed').catch(() => {})
      state.phase = 'stored'
      state.done = true
      state.account = { ...stored, viewer, capabilities: capabilityReport(stored.scopes) }
      options.onDone?.(state.account)
      return state.account
    }

    if (outcome.state === 'denied') {
      await store.close(pendingId, 'denied').catch(() => {})
      state.phase = 'denied'
      state.done = true
      state.error = new Error('the authorisation was refused in the browser')
      options.onFail?.(state.error)
      return null
    }

    if (outcome.state === 'cancelled') {
      // The session survives: a cancelled watcher is not a cancelled login.
      state.phase = 'cancelled'
      state.done = true
      state.error = new Error('the watcher was cancelled; the authorisation is still pending')
      options.onFail?.(state.error)
      return null
    }

    // expired
    await store.close(pendingId, 'expired').catch(() => {})
    state.phase = 'expired'
    state.done = true
    state.error = new Error('the authorisation code expired before it was approved')
    options.onFail?.(state.error)
    return null
  })().finally(() => {
    // Keep the settled handle briefly so a status check right after completion
    // still sees the result, then drop it.
    setTimeout(() => {
      watchers.delete(pendingId)
    }, 60_000).unref?.()
  })

  const handle = {
    pendingId,
    promise,
    status: () => ({ ...state }),
    /** Wait at most `ms` for completion, returning the current state either way. */
    wait: async (ms) => {
      let timer
      try {
        await Promise.race([promise.catch(() => null), new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, ms)) })])
      } finally { clearTimeout(timer) }
      return { ...state }
    },
  }
  watchers.set(pendingId, handle)
  return handle
}

/** The live watcher for one pending authorisation, if any. */
export function pendingWatcher(pendingId) {
  return watchers.get(pendingId) ?? null
}

/** Every live watcher, for a status report. */
export function listWatchers() {
  return [...watchers.values()].map((handle) => handle.status())
}

/**
 * Check one capability by name, and say precisely what is missing.
 *
 * The end-to-end run calls this before it pushes a workflow file, so a scope gap
 * is discovered at the start rather than halfway through a run.
 */
export function checkCapability(granted, capability) {
  const report = capabilityReport(granted)
  const row = report.capabilities.find((entry) => entry.capability === capability)
  if (row === undefined) {
    return {
      known: false,
      capability,
      granted: false,
      missing: [],
      requires: null,
      hint: `unknown capability "${capability}"; known: ${report.capabilities.map((entry) => entry.capability).join('; ')}`,
    }
  }
  return {
    known: true,
    capability: row.capability,
    granted: row.granted,
    missing: row.missing,
    requires: row.requires,
    note: row.note,
    hint: row.granted ? null : `grant ${row.missing.join(', ')} to enable this`,
  }
}

/** Where the device code is granted. */
const DEVICE_CODE_URL = 'https://github.com/login/device/code'
const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token'

/** Credential-store scope segment. Must match /^[a-z][a-z0-9-]*$/. */
const CREDENTIAL_SCOPE = 'github'

/** Index file: which account is default, and the known accounts. */
const INDEX_FILE = 'accounts.json'

/** Turn a GitHub login into a legal credential-key segment. */
export function accountSlug(login) {
  const slug = String(login ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug === '' ? 'unknown' : slug
}

/** The credential key that stores one account's grant. */
export function accountKey(login) {
  return credentialKey(CREDENTIAL_SCOPE, accountSlug(login))
}

/** Mask a token so a surface can show *which* token is stored without showing it. */
export function maskToken(token) {
  if (typeof token !== 'string' || token.length < 8) return null
  return `****${token.slice(-4)}`
}

/**
 * Ask GitHub for a device code.
 *
 * The `device_code` this returns is a bearer credential for the *login*, not for
 * the API: whoever holds it can exchange it for a token once the operator
 * approves, without the operator doing anything else. It is therefore treated as
 * a secret — it is written to the credential store by `DeviceFlowStore` and
 * never placed in a tool result, a log line, or an error message.
 *
 * @param {{clientId?: string, scopes?: string[], host?: string,
 *          signal?: AbortSignal, timeoutMs?: number}} options
 */
export async function startDeviceFlow(options = {}) {
  const clientId = options.clientId ?? FALLBACK_CLIENT_ID
  const scopes = (Array.isArray(options.scopes) ? options.scopes : DEFAULT_SCOPES).join(' ')
  const host = options.host ?? 'github.com'
  const url = host === 'github.com' ? DEVICE_CODE_URL : `https://${host}/login/device/code`

  const response = await postForm(url, { client_id: clientId, scope: scopes }, options)
  const body = response.body
  /**
   * An `error` field always means the grant failed, even when a `device_code` is
   * also present. A rejection body that echoes a code must not be mistaken for a
   * successful grant, which would hand the caller a device code it could never
   * exchange.
   */
  if (typeof body?.error === 'string' && body.error !== '') {
    throw new GitHubError(`GitHub refused the device-code request: ${body.error}`, {
      status: response.status,
      body: stripCodes(body),
    })
  }
  if (typeof body?.device_code !== 'string' || typeof body?.user_code !== 'string') {
    throw new GitHubError('GitHub did not return a device code; the client id may not be enabled for device flow', {
      status: response.status,
      // The body of a failed grant never carries a code, but strip defensively.
      body: stripCodes(body),
    })
  }
  return {
    deviceCode: body.device_code,
    userCode: body.user_code,
    verificationUri: body.verification_uri_complete ?? body.verification_uri ?? 'https://github.com/login/device',
    verificationUriPlain: body.verification_uri ?? 'https://github.com/login/device',
    expiresIn: Number(body.expires_in ?? 900),
    interval: Number(body.interval ?? 5),
    scopes,
    clientId,
    host,
    issuedAt: new Date().toISOString(),
  }
}

/** Remove anything code-shaped from a body before it can reach a message. */
export function stripCodes(body) {
  if (body === null || typeof body !== 'object') return body
  const out = {}
  for (const [key, value] of Object.entries(body)) {
    if (/device_code|access_token|refresh_token|user_code/i.test(key)) continue
    out[key] = value
  }
  return out
}

/** Errors that mean "keep waiting" rather than "this failed". */
const PENDING_ERRORS = new Set(['authorization_pending', 'slow_down'])

/**
 * Poll until the operator approves, the code expires, or the caller aborts.
 *
 * Returns a discriminated result instead of throwing for the ordinary outcomes,
 * because every one of them is a state the tool must report precisely:
 *
 *  - `{state:'approved', token}` — the grant was issued.
 *  - `{state:'pending', waitingSeconds}` — this call's waiting budget ran out
 *    first; the authorisation is still alive and can be resumed.
 *  - `{state:'expired'}` — GitHub says the device code is dead, or its real
 *    expiry passed.
 *  - `{state:'denied'}` — the operator refused in the browser.
 *  - `{state:'cancelled'}` — the tool call was aborted.
 *
 * Two separate clocks are involved and conflating them is a real bug: `deadline`
 * is how long *this call* is willing to wait (running out of it means the code is
 * still valid), while `codeExpiresAt` is when GitHub will stop accepting the code
 * (running out of that means it is dead). An earlier version used one value for
 * both, so a short wait budget reported a fresh code as expired.
 *
 * @param {{deviceCode: string, interval: number, expiresIn?: number, host?: string,
 *          clientId?: string, signal?: AbortSignal,
 *          deadline?: number, codeExpiresAt?: number,
 *          onTick?: (state: {elapsedSeconds: number, interval: number}) => void}} flow
 */
export async function pollDeviceFlow(flow) {
  const clientId = flow.clientId ?? FALLBACK_CLIENT_ID
  const host = flow.host ?? 'github.com'
  const url = host === 'github.com' ? ACCESS_TOKEN_URL : `https://${host}/login/oauth/access_token`
  const started = Date.now()
  let interval = Math.max(5, Number(flow.interval ?? 5))

  /** When the device code itself stops being valid. */
  const codeExpiresAt = Number.isFinite(flow.codeExpiresAt)
    ? flow.codeExpiresAt
    : started + Math.max(60, Number(flow.expiresIn ?? 900)) * 1000
  /** When this call gives up waiting, without invalidating the code. */
  const waitUntil = Number.isFinite(flow.deadline) ? Math.min(flow.deadline, codeExpiresAt) : codeExpiresAt
  /** How many polls failed on the network rather than on an answer. */
  let transientRetries = 0

  for (;;) {
    if (flow.signal?.aborted === true) return { state: 'cancelled' }
    if (Date.now() >= codeExpiresAt) return { state: 'expired' }
    if (Date.now() >= waitUntil) {
      return { state: 'pending', waitingSeconds: Math.round((Date.now() - started) / 1000) }
    }

    flow.onTick?.({ elapsedSeconds: Math.round((Date.now() - started) / 1000), interval })

    let response
    try {
      response = await postForm(
        url,
        {
          client_id: clientId,
          device_code: flow.deviceCode,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        },
        { signal: flow.signal },
      )
    } catch (error) {
      // A cancellation is an outcome, not a failure: the session survives so the
      // operator can still approve in the browser and resume it.
      if (error?.cancelled === true || flow.signal?.aborted === true) return { state: 'cancelled' }
      /**
       * A transient network failure during a poll is not a failed login. The
       * device code is still alive and GitHub was never asked a question that
       * could have consumed it, so the poll is retried until either clock runs
       * out. Reporting `ECONNRESET` as "the login failed" sent the operator back
       * to a fresh authorisation for no reason.
       */
      if (isTransientLoginError(error)) {
        transientRetries += 1
        flow.onTick?.({ elapsedSeconds: Math.round((Date.now() - started) / 1000), interval, transientRetries })
        const remaining = Math.min(waitUntil, codeExpiresAt) - Date.now()
        if (remaining <= 0) {
          return Date.now() >= codeExpiresAt
            ? { state: 'expired', transientRetries }
            : { state: 'pending', waitingSeconds: Math.round((Date.now() - started) / 1000), transientRetries }
        }
        try {
          await sleep(Math.min(interval * 1000, remaining), flow.signal)
        } catch (sleepError) {
          if (sleepError?.cancelled === true) return { state: 'cancelled' }
          throw sleepError
        }
        continue
      }
      throw error
    }
    const body = response.body

    if (typeof body?.access_token === 'string' && body.access_token !== '') {
      return {
        state: 'approved',
        token: body.access_token,
        tokenType: body.token_type ?? 'bearer',
        scopes: typeof body.scope === 'string' ? body.scope.split(/[\s,]+/).filter(Boolean) : [],
        refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : null,
        expiresIn: typeof body.expires_in === 'number' ? body.expires_in : null,
      }
    }

    const error = String(body?.error ?? '')
    if (PENDING_ERRORS.has(error)) {
      if (error === 'slow_down') interval = Math.max(interval + 5, Number(body?.interval ?? interval + 5))
      // Sleep, but never past either bound: waiting longer than this call allows
      // makes the tool look hung, and waiting past the code's life is pointless.
      const remaining = Math.min(waitUntil, codeExpiresAt) - Date.now()
      if (remaining <= 0) {
        return Date.now() >= codeExpiresAt
          ? { state: 'expired' }
          : { state: 'pending', waitingSeconds: Math.round((Date.now() - started) / 1000) }
      }
      try {
        await sleep(Math.min(interval * 1000, remaining), flow.signal)
      } catch (sleepError) {
        if (sleepError?.cancelled === true) return { state: 'cancelled' }
        throw sleepError
      }
      continue
    }
    if (error === 'expired_token') return { state: 'expired' }
    if (error === 'access_denied') return { state: 'denied' }
    if (error === 'device_flow_disabled') {
      throw new GitHubError('device flow is disabled for this GitHub host or application', {
        status: response.status,
        body: stripCodes(body),
      })
    }
    if (error === 'incorrect_client_credentials' || error === 'unauthorized_client' || error === 'unsupported_grant_type') {
      throw new GitHubError(`GitHub rejected the OAuth application: ${error}`, {
        status: response.status,
        body: stripCodes(body),
      })
    }
    throw new GitHubError(`GitHub login failed: ${error === '' ? 'no error field in the response' : error}`, {
      status: response.status,
      body: stripCodes(body),
    })
  }
}

/**
 * POST an HTML form and parse the JSON answer.
 *
 * Retried on a connection-level failure, because both endpoints it serves are
 * safe to repeat:
 *
 *  - `/login/device/code` issues a fresh code each time; a repeated request leaves
 *    an unused code behind that simply expires, and the code the caller keeps is
 *    from the attempt that answered.
 *  - `/login/oauth/access_token` is a poll. GitHub answers `authorization_pending`
 *    for a code that is not yet approved and a token only once, so a repeat either
 *    gets the same pending answer or the token the first attempt already produced.
 *
 * Node's `fetch` intermittently fails a POST with `UND_ERR_CONNECT_TIMEOUT` while a
 * GET to the same host succeeds — observed on this machine, where `curl` reaches
 * the endpoint at once. Treating that as a fatal login error wasted a valid
 * authorisation, so it is retried.
 */
async function postForm(url, fields, options = {}) {
  const attempts = Math.max(1, Number(options.attempts ?? 3))
  let lastError = null
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await postFormOnce(url, fields, options)
    } catch (error) {
      lastError = error
      const transient =
        error?.cancelled !== true &&
        /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|ECONNREFUSED|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|socket hang up|network error|timed out/i.test(
          String(error?.message ?? ''),
        )
      if (!transient || attempt >= attempts) throw error
      // A short, growing pause. Waiting longer than the caller's own budget is
      // pointless, and a cancelled call must stop immediately.
      await sleep(Math.min(400 * attempt, 1500), options.signal).catch((sleepError) => {
        throw sleepError
      })
    }
  }
  throw lastError ?? new GitHubError('login request failed', { status: null })
}

/** One attempt of a form POST, with its own timeout and abort wiring. */
async function postFormOnce(url, fields, options = {}) {
  const controller = new AbortController()
  const timeoutMs = options.timeoutMs ?? 20_000
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onAbort = () => controller.abort()
  options.signal?.addEventListener?.('abort', onAbort, { once: true })

  try {
    const response = await githubFetch(url, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': 'dsh-github/0.1.0',
      },
      body: new URLSearchParams(fields).toString(),
      signal: controller.signal,
    })
    const text = await response.text()
    let body
    try {
      body = JSON.parse(text)
    } catch {
      body = Object.fromEntries(new URLSearchParams(text))
    }
    return { status: response.status, body, headers: response.headers }
  } catch (error) {
    if (controller.signal.aborted) {
      const cancelled = options.signal?.aborted === true
      const wrapped = new GitHubError(cancelled ? 'cancelled' : `login request timed out after ${timeoutMs}ms`, {
        status: null,
      })
      /**
       * Mark the cancellation structurally. A caller that catches this must be
       * able to tell "the operator cancelled" from "the network timed out"
       * without matching on a message string, which is what made the earlier
       * version escape as an exception instead of a `cancelled` outcome.
       */
      wrapped.cancelled = cancelled
      wrapped.timedOut = !cancelled
      throw wrapped
    }
    throw new GitHubError(`network error during login: ${error?.cause?.code ?? error?.message ?? String(error)}`, {
      status: null,
    })
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener?.('abort', onAbort)
  }
}

/**
 * Whether a login network error is worth retrying.
 *
 * A device-flow poll is a cheap idempotent request, so a connection reset or a
 * DNS hiccup costs nothing to repeat. Treating one as fatal is what made a login
 * fail with `ECONNRESET` while the authorisation was still perfectly alive.
 */
export function isTransientLoginError(error) {
  if (error?.cancelled === true) return false
  if (error instanceof GitHubError && /timed out/i.test(error.message)) return true
  const text = String(error?.message ?? '')
  return /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|ECONNREFUSED|socket hang up|network error/i.test(text)
}

/**
 * Pending device-flow sessions, stored as credential records.
 *
 * Why the store exists: without it, every `github_account_login` call asks GitHub
 * for a *new* device code, so the code the operator is typing in the browser is
 * invalidated by the next call. The operator approves one code, the tool polls a
 * different one, and the login never completes. Persisting the in-flight session
 * is what makes "approve in the browser, then come back" actually work.
 *
 * The `device_code` is stored because it is the credential that exchanges into a
 * token; it is addressed by the same key space as an account grant, under the
 * reserved id `pending` plus a hash of the user code so two concurrent logins
 * cannot collide.
 *
 * Everything this class returns to a caller is code-free: `describe()` yields the
 * user-facing half only, and `session()` is the single internal method that reads
 * the secret back.
 */
export class DeviceFlowStore {
  /**
   * @param {object} credentials the credential provider
   * @param {{now?: () => number}} options
   */
  constructor(credentials, options = {}) {
    if (credentials === undefined || credentials === null) {
      throw new Error('dsh-github requires the credentials service to hold a pending login')
    }
    this.credentials = credentials
    this.now = options.now ?? (() => Date.now())
  }

  /** The credential key for one pending session. */
  static key(pendingId) {
    return credentialKey(CREDENTIAL_SCOPE, `pending-${pendingId}`)
  }

  /** A stable, non-secret id for a session: a hash of the user code. */
  static pendingId(userCode) {
    const clean = String(userCode ?? '').replace(/[^A-Za-z0-9]/g, '').toLowerCase()
    return clean === '' ? 'unknown' : clean.slice(0, 24)
  }

  /**
   * Record a freshly issued device flow.
   *
   * @param {object} flow the result of `startDeviceFlow`
   * @returns {Promise<{pendingId: string, expiresAt: string}>}
   */
  async save(flow) {
    const pendingId = DeviceFlowStore.pendingId(flow.userCode)
    const expiresAt = new Date(this.now() + Math.max(60, Number(flow.expiresIn ?? 900)) * 1000).toISOString()
    const payload = {
      version: 1,
      kind: 'pending-device-flow',
      pendingId,
      deviceCode: flow.deviceCode,
      userCode: flow.userCode,
      verificationUri: flow.verificationUriPlain ?? flow.verificationUri,
      verificationUriComplete: flow.verificationUri ?? null,
      scopeString: flow.scopes,
      host: flow.host ?? 'github.com',
      clientId: flow.clientId ?? FALLBACK_CLIENT_ID,
      interval: Number(flow.interval ?? 5),
      issuedAt: flow.issuedAt ?? new Date(this.now()).toISOString(),
      expiresAt,
      status: 'pending',
    }
    await this.credentials.modifyRecord(DeviceFlowStore.key(pendingId), async () => ({ kind: 'grant', payload }))
    return { pendingId, expiresAt }
  }

  /**
   * Every live pending session, as code-free descriptions.
   *
   * A session past its expiry is reported as `expired` rather than dropped, so a
   * caller can explain what happened instead of silently starting over.
   */
  async list() {
    const entries = await this.credentials.listRecords()
    const out = []
    for (const entry of entries) {
      const id = String(entry.key)
      if (!id.startsWith(`${CREDENTIAL_SCOPE}/pending-`)) continue
      const record = await this.credentials.readRecord(entry.key).catch(() => undefined)
      const payload = record?.kind === 'grant' ? record.payload : null
      if (payload === null || payload?.kind !== 'pending-device-flow') continue
      out.push(this.describe(payload))
    }
    return out.sort((a, b) => {
      // Newest first. Two sessions issued in the same millisecond would otherwise
      // order arbitrarily; the pending id breaks the tie deterministically.
      const byTime = String(b.issuedAt ?? '').localeCompare(String(a.issuedAt ?? ''))
      return byTime !== 0 ? byTime : String(b.pendingId).localeCompare(String(a.pendingId))
    })
  }

  /** The live sessions that have not expired yet. */
  async live() {
    const all = await this.list()
    return all.filter((row) => row.status === 'pending' && Date.parse(row.expiresAt) > this.now())
  }

  /**
   * The internal session, including the device code.
   *
   * This is the only method that returns the secret. It is used by the login tool
   * to continue an approval, and by nothing else.
   */
  async session(pendingId) {
    const record = await this.credentials.readRecord(DeviceFlowStore.key(pendingId)).catch(() => undefined)
    const payload = record?.kind === 'grant' ? record.payload : null
    if (payload === null || payload?.kind !== 'pending-device-flow') return null
    return payload
  }

  /** A code-free description of one stored payload. */
  describe(payload) {
    // A record written by an older version, or corrupted, may carry no parseable
    // expiry. `Date.parse` then returns NaN, and `NaN <= now` is false, so a
    // naive comparison would call a dead session live and poll it forever.
    const parsed = Date.parse(payload.expiresAt)
    const expiresAtMs = Number.isFinite(parsed) ? parsed : 0
    const expired = expiresAtMs <= this.now()
    return {
      pendingId: payload.pendingId,
      userCode: payload.userCode,
      verificationUri: payload.verificationUri,
      verificationUriComplete: payload.verificationUriComplete ?? null,
      scopes: payload.scopeString ?? '',
      host: payload.host ?? 'github.com',
      issuedAt: payload.issuedAt ?? null,
      expiresAt: payload.expiresAt ?? null,
      expiresInSeconds: Math.max(0, Math.round((expiresAtMs - this.now()) / 1000)),
      status: expired ? 'expired' : payload.status ?? 'pending',
      expired,
    }
  }

  /** Mark a session finished so it stops showing up as live. */
  async close(pendingId, status = 'completed') {
    const session = await this.session(pendingId)
    if (session === null) return { ok: false, reason: 'no such pending session' }
    await this.credentials.deleteRecord(DeviceFlowStore.key(pendingId)).catch(() => {})
    return { ok: true, pendingId, status }
  }

  /** Drop every expired session. Returns how many were removed. */
  async prune() {
    const all = await this.list()
    let removed = 0
    for (const row of all) {
      if (row.expired !== true && row.status !== 'pending') {
        await this.credentials.deleteRecord(DeviceFlowStore.key(row.pendingId)).catch(() => {})
        removed += 1
        continue
      }
      if (row.expired === true) {
        await this.credentials.deleteRecord(DeviceFlowStore.key(row.pendingId)).catch(() => {})
        removed += 1
      }
    }
    return { removed, remaining: all.length - removed }
  }
}

/**
 * Account registry over the credential store plus one index file.
 *
 * The index holds no secret: it only records which logins exist, which one is
 * default, and each account's host. The token for an account is read on demand
 * through `load()`, so a revoked token reports as "re-login needed" rather than
 * silently failing deep inside a push.
 */
export class AccountStore {
  /**
   * @param {import('@deepseek-ai/dsh-credentials').CredentialProvider} credentials
   * @param {{indexPath?: string}} options
   */
  constructor(credentials, options = {}) {
    if (credentials === undefined || credentials === null) {
      throw new Error('dsh-github requires the credentials service to store GitHub tokens')
    }
    this.credentials = credentials
    this.indexPath = options.indexPath ?? statePath(INDEX_FILE)
  }

  /** Read the index, defaulting to an empty registry. */
  async index() {
    const raw = await readJson(this.indexPath, null)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { version: 1, defaultLogin: null, accounts: [] }
    }
    return {
      version: 1,
      defaultLogin: typeof raw.defaultLogin === 'string' ? raw.defaultLogin : null,
      accounts: Array.isArray(raw.accounts) ? raw.accounts.filter((row) => typeof row?.login === 'string') : [],
    }
  }

  /** Persist the index. */
  async saveIndex(index) {
    await writeJson(this.indexPath, index)
    return index
  }

  /** Store a freshly authorized token. The token never leaves this method. */
  async store(account) {
    const login = String(account.login)
    const key = accountKey(login)
    const payload = {
      version: 1,
      ...(account.provider === 'gcm' ? {provider: 'gcm'} : {token: account.token}),
      tokenType: account.tokenType ?? 'bearer',
      login,
      host: account.host ?? 'github.com',
      scopes: Array.isArray(account.scopes) ? account.scopes : [],
      userId: account.userId ?? null,
      createdAt: new Date().toISOString(),
    }
    await this.credentials.modifyRecord(key, async () => ({ kind: 'grant', payload }))

    const index = await this.index()
    const entry = {
      login,
      slug: accountSlug(login),
      host: payload.host,
      scopes: payload.scopes,
      userId: payload.userId,
      addedAt: index.accounts.find((row) => row.login === login)?.addedAt ?? payload.createdAt,
    }
    const others = index.accounts.filter((row) => row.login !== login)
    index.accounts = [entry, ...others]
    index.defaultLogin = index.defaultLogin ?? login
    await this.saveIndex(index)
    return this.summary(entry, payload)
  }

  /** Forget one account: delete the secret, then the index row. */
  async forget(login) {
    const index = await this.index()
    await this.credentials.deleteRecord(accountKey(login)).catch(() => {})
    index.accounts = index.accounts.filter((row) => row.login !== login)
    if (index.defaultLogin === login) index.defaultLogin = index.accounts[0]?.login ?? null
    await this.saveIndex(index)
    return { login, defaultLogin: index.defaultLogin, remaining: index.accounts.length }
  }

  /** Make one account the default. */
  async use(login) {
    const index = await this.index()
    const found = index.accounts.find((row) => row.login === login || row.slug === accountSlug(login))
    if (found === undefined) throw new GitHubError(`no stored GitHub account named "${login}"`, { status: null })
    index.defaultLogin = found.login
    await this.saveIndex(index)
    return { defaultLogin: found.login }
  }

  /**
   * Load one account's token, without ever exposing the token.
   * Returns `{login, host, scopes, token}` for internal use only.
   */
  async load(login) {
    const index = await this.index()
    const wanted = login ?? index.defaultLogin ?? index.accounts[0]?.login
    if (wanted === undefined || wanted === null) return null
    const row = index.accounts.find((entry) => entry.login === wanted)
    if (row === undefined) return null
    const record = await this.credentials.readRecord(accountKey(row.login))
    const payload = record?.kind === 'grant' ? record.payload : null
    const provider = payload?.provider === 'gcm' ? 'gcm' : 'device'
    if (provider === 'gcm' && (payload.login !== row.login || payload.host !== 'github.com')) return null
    const token = provider === 'gcm' ? await windowsProvider()?.get(row.login) : payload?.token
    if (typeof token !== 'string' || !token) return null
    return {
      login: row.login,
      slug: row.slug ?? accountSlug(row.login),
      host: payload.host ?? row.host ?? 'github.com',
      scopes: Array.isArray(payload.scopes) ? payload.scopes : row.scopes ?? [],
      tokenType: payload.tokenType ?? 'bearer',
      provider, token,
      createdAt: payload.createdAt ?? row.addedAt ?? null,
    }
  }

  /** Every account as a safe summary. No token is read into the result. */
  async list() {
    const index = await this.index()
    const out = []
    for (const row of index.accounts) {
      out.push({
        login: row.login,
        host: row.host ?? 'github.com',
        scopes: row.scopes ?? [],
        default: row.login === index.defaultLogin,
        addedAt: row.addedAt ?? null,
        stored: await this.present(row.login),
      })
    }
    return { defaultLogin: index.defaultLogin, accounts: out }
  }

  /** Whether a token is still on disk for this login. */
  async present(login) {
    const record = await this.credentials.readRecord(accountKey(login)).catch(() => undefined)
    return record?.kind === 'grant' && (record.payload?.provider === 'gcm' || (typeof record.payload?.token === 'string' && record.payload.token !== ''))
  }

  /** A display-only summary of one stored account. */
  summary(entry, payload) {
    return {
      login: entry.login,
      host: entry.host ?? 'github.com',
      scopes: payload?.scopes ?? entry.scopes ?? [],
      tokenMasked: maskToken(payload?.token),
      createdAt: payload?.createdAt ?? entry.addedAt ?? null,
    }
  }
}

/**
 * Confirm a token works and learn who it belongs to.
 *
 * Uses plain `fetch` through the shared client so a bad token produces one
 * clear message ("token rejected") instead of an arbitrary failing request
 * later in the workflow.
 *
 * @param {import('./http.js').GitHubHttp} http
 */
export async function verifyToken(http) {
  const result = await http.request('GET', '/user')
  const user = result.data
  return {
    login: String(user?.login ?? ''),
    id: user?.id ?? null,
    name: user?.name ?? null,
    type: user?.type ?? null,
    htmlUrl: user?.html_url ?? null,
    quota: result.quota,
    scopes: scopesFrom(result.headers),
  }
}

/** `x-oauth-scopes` header → array. */
export function scopesFrom(headers) {
  const raw = headers?.get?.('x-oauth-scopes')
  if (typeof raw !== 'string' || raw.trim() === '') return []
  return raw.split(',').map((entry) => entry.trim()).filter(Boolean)
}

/**
 * Read the quota endpoint. This works with a token and, on a fresh IP, without
 * one, which is what makes the pre-login status useful.
 *
 * @param {import('./http.js').GitHubHttp} http
 */
export async function readQuota(http) {
  try {
    const result = await http.request('GET', '/rate_limit', { cache: false })
    const resources = result.data?.resources ?? {}
    const pick = (name) => {
      const row = resources[name]
      if (row === undefined || row === null) return null
      const resetAt = typeof row.reset === 'number' ? new Date(row.reset * 1000).toISOString() : null
      return { limit: row.limit ?? null, remaining: row.remaining ?? null, used: row.used ?? null, resetAt }
    }
    return {
      authenticated: http.authenticated,
      core: pick('core'),
      search: pick('search'),
      graphql: pick('graphql'),
      integrationManifest: pick('integration_manifest'),
      raw: result.data ?? null,
      rateLimitHeader: parseRateLimit(result.headers),
    }
  } catch (error) {
    if (error instanceof GitHubError && error.rateLimit !== null) {
      return { authenticated: http.authenticated, core: null, error: error.message, rateLimitHeader: error.rateLimit }
    }
    throw error
  }
}
