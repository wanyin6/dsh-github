import { connectWindows, windowsProvider } from './lib/windows-login.js'
import { runAcceptance } from './lib/acceptance.js'
/**
 * dsh-github — GitHub project development, release and maintenance for
 * DeepSeek Harness.
 *
 * This is the Host half only: it registers tools and a policy section, and it
 * needs no client half. Everything it does is reachable from a conversation:
 * authorise an account, create and configure a repository, run the full git
 * surface, work an issue into a pull request, watch CI to a real conclusion,
 * publish a release with a verified hash, and keep a project healthy over time.
 *
 * Three constraints run through every tool below, and they are the reason the
 * code is shaped the way it is:
 *
 *  1. No `gh` CLI. The transport is `fetch` against the REST and GraphQL APIs,
 *     so a machine without GitHub CLI still has the full capability, and the
 *     version of `gh` installed here can never change behaviour.
 *  2. No secret is ever returned, logged, or written into a project. A token
 *     lives in the credential store; a tool sees a masked summary.
 *  3. No success is claimed that was not observed. A push is followed by a read
 *     of the remote ref; a build is "passed" only when a completed workflow run
 *     says so; a test is "passed" only when the command ran and exited 0.
 */

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, join, resolve as resolvePath } from 'node:path'

import {
  AccountStore,
  DEFAULT_SCOPES,
  DeviceFlowStore,
  FALLBACK_CLIENT_ID,
  HIGH_RISK_SCOPES,
  SCOPE_PRESETS,
  SCOPE_PRESET_FOR_WORKFLOWS,
  accountSlug,
  capabilityReport,
  checkCapability,
  describeLoginIdentity,
  listWatchers,
  maskToken,
  pollDeviceFlow,
  readQuota,
  resolveScopes,
  startDeviceFlow,
  verifyToken,
  watchPendingLogin,
} from './lib/auth.js'
import { copyToClipboard, describeHost, openInBrowser } from './lib/browser.js'
import { GitHubHttp, clientFor, redact } from './lib/http.js'
import * as api from './lib/api.js'
import * as git from './lib/git.js'
import * as context from './lib/context.js'
import * as scan from './lib/scan.js'
import * as dev from './lib/dev.js'
import * as tasks from './lib/tasks.js'
import * as extra from './lib/extra.js'
import { resolveUnder } from './lib/home.js'

/** Tool names are prefixed so a workspace with several plugins stays readable. */
const PREFIX = 'github'

/** Default configuration. Every value here is a tunable, not a secret. */
const DEFAULTS = {
  defaultAccount: '',
  /** Owner used when a create call names no organization: the authenticated user. */
  defaultOrg: '',
  /** Where a new repository is cloned to. Empty means the session working directory. */
  workRoot: '',
  /** Commit identity. Empty means "read it from git, then fall back to the GitHub account". */
  authorName: '',
  authorEmail: '',
  /** Upper bound for one tool call that runs a project command. */
  commandTimeoutMs: 600_000,
  /** Upper bound for waiting on a workflow run. */
  ciTimeoutMs: 900_000,
  /** Poll interval while waiting on CI. */
  ciPollMs: 10_000,
  /** How many characters of a command output a tool returns. */
  outputTailLines: 80,
  /** Request timeout for GitHub calls. */
  httpTimeoutMs: 30_000,
  /** Retries for idempotent GitHub calls. */
  httpRetries: 3,
  /** Maximum size of a release asset this plugin will upload, in MiB. */
  maxAssetMb: 200,
  /** Default grep-able marker the plugin puts in generated documents. */
  marker: 'dsh-github',
  /**
   * OAuth App client id used for device-flow login. Empty means the public
   * GitHub CLI app id is used, which works with no setup. A caller who registers
   * their own OAuth App should put its client id here so the authorisation
   * belongs to an identity they control.
   */
  oauthClientId: '',
  /** The default scope preset a login uses when a call names none. */
  scopePreset: 'developer',
  /**
   * Extra hosts a login may open in a browser, for GitHub Enterprise.
   * `github.com` is always allowed and is not listed here. A host outside this list
   * is refused before it can reach a browser.
   */
  trustedHosts: [],
  /** Open the authorisation page in the default browser during a login. */
  openBrowser: true,
}

/** Coerce a raw config object into the known shape. */
function normalizeConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const out = { ...DEFAULTS }
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    const value = source[key]
    if (value === undefined || value === null) continue
    if (typeof fallback === 'number') {
      const numeric = Number(value)
      if (Number.isFinite(numeric) && numeric >= 0) out[key] = numeric
      continue
    }
    if (typeof fallback === 'boolean') {
      // A string "false" from a settings surface must not become true.
      out[key] = typeof value === 'string' ? /^(true|1|yes|on)$/i.test(value.trim()) : value === true
      continue
    }
    if (Array.isArray(fallback)) {
      const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
      out[key] = list.map((entry) => String(entry).trim()).filter((entry) => entry !== '')
      continue
    }
    if (typeof fallback === 'string') {
      out[key] = String(value)
    }
  }
  return out
}

/** The section the model reads before it touches a repository. */
function policyText(config) {
  return [
    '# GitHub work in this session',
    '',
    'The `github_*` tools reach a real GitHub account and a real repository. Treat every write as irreversible until it is verified, and never report a result you did not observe.',
    '',
    '## Order of operations',
    '',
    '1. `github_account_status` first. It says whether an account is stored, what scopes it holds, and how much API quota is left. Without a stored account every write fails, so resolve that before planning work.',
    '2. `github_repo_inspect` or `github_context_brief` before changing anything. Read the real default branch, the real test command, and the rules in `AGENTS.md`.',
    '3. Work on a branch. Commit with a message that says why. `github_git_land` verifies, commits, pushes, and then confirms the remote ref — use it instead of separate calls when you want that confirmation.',
    '4. If the repository has CI, `github_actions_wait` the run for the pushed commit. A green run is the only evidence that the remote build passed. A push that returned 0 is not that evidence.',
    '',
    '## What may never be reported',
    '',
    '- "Tests pass" when the test command did not run, or when it exited non-zero, or when it was skipped.',
    '- "Build succeeded" when the workflow run has not reached `completed` with conclusion `success`.',
    '- "Pushed" when `git ls-remote` (which `github_git_land` performs) does not show the commit on the remote.',
    '- "Fixed" when the fix was to weaken, skip, or delete the test.',
    '',
    'If a verification is impossible — no test command, no workflow, no token — say that. An unverified claim is worse than a stated gap.',
    '',
    '## Credentials',
    '',
    'Windows credentials stay in Git Credential Manager, and a provider link or device grant lives in the DSH credential store. Use github_account_login without arguments for normal Windows sign-in. Reuse the linked Windows login; never switch to device mode unless explicitly requested by the user. Never run live acceptance without explicit permission to create a private test repo; the token itself never passes through the conversation. Do not ask for a token to be pasted, and do not write one into any file.',
    '',
    '## Irreversible operations',
    '',
    '`github_repo_delete`, `github_repo_transfer`, a force-push, and deleting a branch or a release are all irreversible. Run them only when the operator asked for that outcome, and afterwards report in one line exactly what changed.',
    '',
    `## Conventions for this installation`,
    '',
    `- Default account: \`${config.defaultAccount === '' ? '(the stored default)' : config.defaultAccount}\``,
    `- Command timeout: ${config.commandTimeoutMs}ms; CI wait timeout: ${config.ciTimeoutMs}ms`,
    `- Generated project documents carry the marker \`${config.marker}\``,
  ].join('\n')
}

/**
 * Wire the whole plugin into one context.
 *
 * Every registration happens inside `ctx.effect`, so disabling the bundle
 * removes every tool and the policy section with it.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const registry = new tasks.ProjectRegistry()

  // The credential store is required: without it there is nowhere safe to keep a
  // token, and the plugin's central promise would be a lie.
  const credentials = ctx.get('credentials')
  if (credentials === undefined) {
    ctx.logger?.warn?.('dsh-github: the credentials service is unavailable, so account tools will report a configuration error')
  }

  const accounts = credentials === undefined ? null : new AccountStore(credentials)

  /**
   * Pending device-flow sessions. Kept separately from `accounts` because a
   * login in flight is not an account yet, and because a stored pending session
   * is what lets a later call continue an approval instead of invalidating it.
   */
  const flows = credentials === undefined ? null : new DeviceFlowStore(credentials)

  /** Build an authenticated client, or explain why there is none. */
  const client = async (options = {}) => {
    if (accounts === null) {
      return { http: null, reason: 'the credentials service is unavailable; a GitHub token cannot be stored safely', account: null }
    }
    const account = await accounts.load(options.account ?? (config.defaultAccount === '' ? undefined : config.defaultAccount))
    if (account === null) {
      return {
        http: new GitHubHttp({ token: null, timeoutMs: config.httpTimeoutMs, maxRetries: config.httpRetries }),
        reason: 'no GitHub account is stored; run github_account_login without arguments and follow the local prompt',
        account: null,
      }
    }
    return {
      http: clientFor(account, { timeoutMs: config.httpTimeoutMs, maxRetries: config.httpRetries }),
      account,
      reason: null,
    }
  };

  /** Build a client and throw when it cannot write. */
  const authed = async (options = {}) => {
    const built = await client(options)
    if (built.account === null) {
      throw new Error(built.reason ?? 'no GitHub account is available for this operation')
    }
    return built
  }

  /** Resolve a directory argument against the session working directory. */
  const dirOf = (value, exec) => {
    const base = exec?.agent?.session?.header?.cwd ?? process.cwd()
    const target = typeof value === 'string' && value.trim() !== '' ? value.trim() : (config.workRoot === '' ? base : config.workRoot)
    return resolveUnder(base, target)
  }

  /** Commit identity: explicit, then config, then git, then the GitHub account. */
  const identityFor = async (dir, account) => {
    if (config.authorName !== '' && config.authorEmail !== '') {
      return { name: config.authorName, email: config.authorEmail }
    }
    const fromGit = await git.readIdentity(dir).catch(() => ({ name: null, email: null }))
    if (fromGit.name !== null && fromGit.email !== null) return { name: fromGit.name, email: fromGit.email }
    if (account !== null) {
      const noreply = git.noreplyIdentity(account.login, account.id ?? null)
      if (noreply !== null) return noreply
    }
    return null
  }

  /** Shared shape for a git-backed tool result. */
  const gitReport = (result) => ({
    ok: result.ok === true,
    ...result,
  })

  ctx.effect(() => {
    const disposers = []

    /** Register one tool with the shared conventions applied. */
    const tool = (definition) => {
      const execute = definition.execute
      disposers.push(
        ctx.tools.register(
          {
            ...definition,
            name: `${PREFIX}_${definition.name}`,
            description: definition.description,
            output: {
              schema: definition.output?.schema ?? { description: 'Tool result' },
              render: definition.output?.render ?? ((_args, value) => [{ type: 'text', text: renderText(value) }]),
              presentationMeta: definition.output?.presentationMeta,
            },
            /**
             * Every tool value crosses a JSON boundary. A function, a `NaN`, or
             * an `undefined` inside an array would be silently dropped or would
             * fail the boundary outright, which is a worse failure than a clear
             * message. Validate here once instead of in each tool.
             */
            async execute(args, exec) {
              const value = await execute(args, exec)
              return toLossless(value, `${PREFIX}_${definition.name}`)
            },
          },
          { name: `${PREFIX}-${definition.name}` },
        ),
      )
    }

    // ───────────────────────── account ─────────────────────────

    tool({
      name: 'account_status',
      description:
        'Report every stored GitHub account, which one is default, the scopes each holds, and the current API quota. Call this before any other GitHub work: it says whether an account exists at all and how many requests remain before the limit resets.',
      parameters: {
        type: 'object',
        properties: {
          account: { type: 'string', description: 'Login to report on. Omit for every stored account.' },
          checkQuota: { type: 'boolean', description: 'Also read /rate_limit from GitHub. Defaults to true.' },
        },
        additionalProperties: false,
      },
      async execute(args) {
        if (accounts === null) {
          return { configured: false, reason: 'the credentials service is unavailable', accounts: [], defaultAccount: null }
        }
        const list = await accounts.list()
        const wanted = typeof args.account === 'string' && args.account !== '' ? args.account : null
        const built = await client({ account: wanted ?? undefined })
        let quota = null
        let viewer = null
        let verifyError = null
        if (args.checkQuota !== false && built.http !== null) {
          quota = await readQuota(built.http).catch((error) => ({ error: error.message }))
          if (built.account !== null) {
            viewer = await verifyToken(built.http).catch((error) => {
              verifyError = error.message
              return null
            })
          }
        }
        const capabilities = built.account === null ? null : capabilityReport(built.account.scopes)
        return {
          configured: list.accounts.length > 0,
          defaultAccount: list.defaultLogin,
          accounts: wanted === null ? list.accounts : list.accounts.filter((row) => row.login === wanted),
          viewer,
          quota,
          verifyError,
          capabilities,
          pendingLogins: flows === null ? [] : await flows.live(),
          reason: built.reason,
          note:
            list.accounts.length === 0
              ? 'no token is stored; run github_account_login without arguments and follow the local prompt'
              : 'tokens are stored in the credential store and are never returned by a tool',
        }
      },
    })

    tool({
      name: 'account_scopes',
      description:
        'Report which capabilities the stored token actually supports, which scopes are missing for a given capability, and how to revoke the authorisation. Answering this before a write is how a caller avoids a permission failure halfway through a workflow.',
      parameters: {
        type: 'object',
        properties: {
          account: { type: 'string', description: 'Login to inspect. Omit for the default account.' },
          capability: {
            type: 'string',
            description: 'Check one capability by name, such as "delete a repository". Omit to list every capability.',
          },
          preset: {
            type: 'string',
            enum: ['read', 'developer', 'ci', 'admin', 'danger'],
            description: 'Also report what a given preset would add, for an upgrade decision.',
          },
        },
        additionalProperties: false,
      },
      async execute(args) {
        if (accounts === null || flows === null) {
          return { ok: false, reason: 'the credentials service is unavailable' }
        }
        const built = await client({ account: typeof args.account === 'string' && args.account !== '' ? args.account : undefined })
        if (built.account === null) {
          return {
            ok: false,
            reason: built.reason ?? 'no GitHub account is stored',
            hint: 'run github_account_login first',
            presets: SCOPE_PRESETS,
          }
        }
        const report = capabilityReport(built.account.scopes)
        const wanted = typeof args.capability === 'string' && args.capability !== '' ? args.capability.trim().toLowerCase() : null
        const selected = wanted === null
          ? report.capabilities
          : report.capabilities.filter((row) => row.capability.toLowerCase().includes(wanted))

        const preset = typeof args.preset === 'string' && SCOPE_PRESETS[args.preset] !== undefined ? args.preset : null
        const upgrade = preset === null
          ? null
          : {
              preset,
              scopes: SCOPE_PRESETS[preset],
              adds: SCOPE_PRESETS[preset].filter((scope) => !report.granted.includes(scope)),
            }

        // The workflow gap is worth naming explicitly: it is the one scope whose
        // absence only shows up when a push touches .github/workflows/.
        const workflowVerdict = checkCapability(report.granted, 'modify a workflow file')

        return {
          ok: true,
          login: built.account.login,
          granted: report.granted,
          identity: built.account.provider === 'gcm' ? {appIdentity:'Git Credential Manager',scopes:report.granted,provider:'gcm'} :
            describeLoginIdentity({ clientId: config.oauthClientId || undefined, scopes: report.granted }),
          capabilities: selected,
          missing: selected.filter((row) => !row.granted).map((row) => row.capability),
          workflowScope: workflowVerdict,
          upgrade,
          revoke: {
            // Revoking is a GitHub-side action; this plugin cannot do it with the
            // token it is trying to revoke, and should not pretend otherwise.
            how: 'https://github.com/settings/connections/applications/<client_id> then remove this app, or delete the personal access token at https://github.com/settings/tokens',
            localOnly: 'github_account_logout removes the stored token from this machine immediately; that is not the same as revoking it at GitHub',
            clientIdHint: 'find the client id under github_plugin_info → config.oauthClientId, or use the GitHub CLI app id 178c6fc778ccc68e1d6a',
          },
        }
      },
    })

    tool({
      name: 'account_login',
      description:
        'Windows defaults to Git Credential Manager. Use no arguments first. It reuses an approved account or opens the browser without a device code. Never retry with device mode without user permission. Device mode only: it opens the authorisation page in the default browser, shows the one-time code, waits in the background for the approval, then verifies the account, stores the token in the credential store, and reports the granted capabilities. No second call and no manual "resume" are needed. If the operator is already logged in with a valid token, this reuses it instead of authorising again. On a host with no desktop session it degrades to showing the URL and code for manual use. Actions: "login" (default), "status", "cancel", "list".',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['login', 'status', 'cancel', 'list'],
            description: 'Default "login". "status" reports the live background watcher. "cancel" drops a pending authorisation. "list" reports pending ones.',
          },
          method: { type: 'string', enum: ['auto','gcm','device'], description: 'Default auto. Windows uses native browser login. Device requires explicit choice on Windows.' },
          login: { type: 'string', description: 'Pick a Windows GitHub account if more than one is available.' },
          pendingId: {
            type: 'string',
            description: 'Which pending authorisation to inspect or cancel. Omit for the most recent live one.',
          },
          preset: {
            type: 'string',
            enum: ['read', 'developer', 'ci', 'admin', 'danger'],
            description:
              'Scope preset. Default "developer" (repo, read:org). Work that pushes .github/workflows/ needs "ci" (repo, workflow, read:org). "admin" adds admin:org. "danger" adds delete_repo. Higher presets are never requested implicitly.',
          },
          scopes: {
            type: 'array',
            items: { type: 'string' },
            description: 'Explicit scope list, overriding preset. Each scope is echoed back so the operator can see what was asked for.',
          },
          host: { type: 'string', description: 'GitHub host for GitHub Enterprise Server. Defaults to github.com; a host that is not github.com must also be listed in trustedHosts.' },
          trustedHosts: {
            type: 'array',
            items: { type: 'string' },
            description: 'Additional hosts this call may open in a browser, for GitHub Enterprise. github.com is always allowed.',
          },
          clientId: {
            type: 'string',
            description: 'OAuth App client id to authorise against. Defaults to this bundle\'s oauthClientId, then to the public GitHub CLI app id. Registering your own app is recommended so the grant belongs to an identity you control.',
          },
          openBrowser: {
            type: 'boolean',
            description: 'Open the authorisation page in the default browser. Default true; set false to only show the URL and code.',
          },
          waitSeconds: {
            type: 'number',
            description: 'How long this call waits for the approval before returning a pending result. Default 120, maximum 900. The background watcher keeps going after that, so approval still completes the login.',
          },
          force: {
            type: 'boolean',
            description: 'Authorise again even when a valid token is already stored. Default false, which reuses the existing login.',
          },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        if (accounts === null || flows === null) {
          throw new Error('the credentials service is unavailable; there is nowhere safe to store a token')
        }

        const action = typeof args.action === 'string' ? args.action : 'login'

        // ── status ──────────────────────────────────────────────────────────
        if (action === 'status') {
          const live = listWatchers()
          const wanted = typeof args.pendingId === 'string' && args.pendingId !== '' ? args.pendingId : null
          const selected = wanted === null ? live : live.filter((row) => row.pendingId === wanted)
          const stored = await accounts.list()
          return {
            ok: true,
            action: 'status',
            loggedIn: stored.accounts.length > 0,
            accounts: stored.accounts,
            defaultAccount: stored.defaultLogin,
            watchers: selected,
            pending: await flows.live(),
            message:
              stored.accounts.length > 0
                ? `signed in as ${stored.defaultLogin ?? stored.accounts[0].login}`
                : live.length > 0
                  ? 'an authorisation is being watched; approve it in the browser'
                  : 'not signed in',
          }
        }

        // ── list ────────────────────────────────────────────────────────────
        if (action === 'list') {
          await flows.prune()
          const pending = await flows.list()
          return {
            ok: true,
            action: 'list',
            pending,
            watchers: listWatchers(),
            message:
              pending.length === 0
                ? 'No authorisation is in flight. Call github_account_login to start one.'
                : `${pending.length} authorisation(s) in flight.`,
          }
        }

        // ── cancel ──────────────────────────────────────────────────────────
        if (action === 'cancel') {
          const wanted = typeof args.pendingId === 'string' && args.pendingId !== '' ? args.pendingId : null
          const targets = wanted === null ? (await flows.list()).map((row) => row.pendingId) : [wanted]
          let dropped = 0
          for (const id of targets) {
            const closed = await flows.close(id, 'cancelled')
            if (closed.ok) dropped += 1
          }
          return { ok: true, action: 'cancel', dropped, message: `dropped ${dropped} pending authorisation(s)` }
        }

        // ── login ───────────────────────────────────────────────────────────
        const resolved = resolveScopes({ scopes: args.scopes, preset: args.preset ?? config.scopePreset })
        const host = String(args.host || 'github.com').trim().toLowerCase()
        const native = args.method === 'gcm' || (process.platform === 'win32' && host === 'github.com' &&
          args.method !== 'device' && !args.clientId && !config.oauthClientId && !args.pendingId)
        const login = args.login || config.defaultAccount || undefined
        const required = args.scopes?.length || args.preset ? resolved.scopes : []
        if (host !== 'github.com' && (!config.trustedHosts.includes(host) || !/^[a-z0-9.-]+$/.test(host)))
          return {ok:false,status:'untrusted-host'}
        if (native && (host !== 'github.com' || args.clientId || ['admin','danger'].includes(args.preset)))
          return {ok:false,status:'unsupported-native-settings'}
        if (args.force !== true && !args.pendingId && !args.clientId) {
          let existing
          try { existing = await accounts.load(login) }
          catch { return {ok:false,status:'local-account-unavailable',reason:'系统账号不可用。确认后使用 method=gcm、force=true 重新网页登录。'} }
          if (existing && existing.host === host && (args.method !== 'gcm' || existing.provider === 'gcm')) {
            try {
              const viewer = await verifyToken(clientFor(existing, {timeoutMs:config.httpTimeoutMs,maxRetries:1}))
              if (viewer.login.toLowerCase() !== existing.login.toLowerCase()) return {ok:false,status:'account-mismatch'}
              const scopes = viewer.scopes
              const missing = required.filter(scope => !scopes.includes(scope))
              if (missing.length) return {ok:false,status:'insufficient-scopes',missing,scopes}
              return {ok:true,status:'reused',reused:true,action:'login',login:viewer.login,host,
                provider:existing.provider,scopes,capabilities:capabilityReport(scopes),
                message:'Already connected. No browser approval needed.'}
            } catch (error) {
              if (error.status !== 401) return {ok:false,status:'verification-unavailable',reason:'验证 GitHub 时网络或服务不可用，保留现有登录，不重复打开浏览器。'}
            }
          }
        }
        if (native) {
          if (args.openBrowser === false || !config.openBrowser) return {ok:false,status:'browser-disabled'}
          return connectWindows({
            provider:windowsProvider(), login, required, force:args.force===true, signal:exec?.signal,
            verify:token=>verifyToken(new GitHubHttp({token,timeoutMs:config.httpTimeoutMs,maxRetries:1})),
            save:async viewer=>{
              await accounts.store({login:viewer.login,userId:viewer.id,provider:'gcm',host:'github.com',scopes:viewer.scopes})
              await accounts.use(viewer.login)
            },
          })
        }
        const identity = describeLoginIdentity({
          clientId:
            typeof args.clientId === 'string' && args.clientId !== ''
              ? args.clientId
              : config.oauthClientId === ''
                ? undefined
                : config.oauthClientId,
          scopes: resolved.scopes,
        })
        const trustedHosts = [
          ...(Array.isArray(config.trustedHosts) ? config.trustedHosts : []),

        ].map((entry) => String(entry).trim().toLowerCase()).filter((entry) => entry !== '')

        // ── continue an existing authorisation instead of starting a new one ─
        let session = null
        const live = await flows.live()
        if (typeof args.pendingId === 'string' && args.pendingId !== '') {
          session = await flows.session(args.pendingId)
          if (!session || session.host !== host || session.clientId !== identity.clientId) return {ok:false,status:'session-mismatch'}
        } else if (live.length > 0) {
          // The most recent live session that asked for the same scopes.
          const wanted = resolved.scopes.join(' ')
          for (const row of live) {
            if (row.scopes !== wanted || row.host !== host) continue
            const candidate = await flows.session(row.pendingId)
            if (candidate?.clientId === identity.clientId) { session = candidate; break }
          }
        }

        let started = false
        if (session === null) {
          const flow = await startDeviceFlow({
            scopes: resolved.scopes,
            host,
            clientId: identity.clientId === FALLBACK_CLIENT_ID ? undefined : identity.clientId,
            signal: exec?.signal,
          })
          const saved = await flows.save(flow)
          session = await flows.session(saved.pendingId)
          started = true
        }
        if (session === null) return { ok: false, action: 'login', reason: 'could not establish an authorisation session' }

        const pendingId = session.pendingId
        const scopeList = String(session.scopeString ?? '').split(/\s+/).filter(Boolean)
        const verificationUrl = session.verificationUriComplete ?? session.verificationUri

        // ── open the browser ────────────────────────────────────────────────
        const hostInfo = describeHost({ trustedHosts })
        const wantBrowser = started && config.openBrowser && args.openBrowser !== false
        const browser = wantBrowser
          ? await openInBrowser(verificationUrl, { trustedHosts })
          : { opened: false, url: verificationUrl, reason: 'openBrowser was false', fallback: 'manual', note: 'the URL is shown for manual opening' }

        const clipboard = wantBrowser ? await copyToClipboard(session.userCode) : {copied:false}

        /**
         * Start the background watcher before returning.
         *
         * This is the difference between "the plugin told me to come back" and "the
         * plugin finishes the login by itself". The watcher holds the session, so
         * the approval lands no matter which tool call is running when it happens.
         */
        const watcher = watchPendingLogin({ store: flows, accounts, pendingId })

        const waitSeconds = wantBrowser ? Math.min(Math.max(10, Number(args.waitSeconds ?? 120)), 900) : 0
        const settled = await watcher.wait(waitSeconds * 1000)

        const publicBase = {
          pendingId,
          action: 'login',
          userCode: session.userCode,
          verificationUri: verificationUrl,
          verificationUriPlain: session.verificationUri,
          scopes: scopeList,
          host: session.host,
          identity,
          hostInfo,
          browser,
          clipboard,
          expiresAt: session.expiresAt,
          expiresInSeconds: Math.max(0, Math.round((Date.parse(session.expiresAt) - Date.now()) / 1000)),
          startedThisCall: started,
          watcher: { phase: settled.phase, polls: settled.polls, lastPollAt: settled.lastPollAt },
        }

        if (settled.phase === 'stored') {
          const stored = settled.account
          return {
            ...publicBase,
            ok: true,
            status: 'stored',
            login: stored.login,
            tokenMasked: stored.tokenMasked,
            grantedScopes: stored.scopes,
            htmlUrl: stored.viewer?.htmlUrl ?? null,
            quota: stored.viewer?.quota ?? null,
            capabilities: stored.capabilities,
            missingCapabilities: (stored.capabilities?.capabilities ?? []).filter((row) => !row.granted).map((row) => row.capability),
            message: `Signed in as ${stored.login}. Granted: ${stored.scopes.join(', ') || '(none)'}. The token is stored in the credential store and will never be shown.`,
          }
        }
        if (settled.phase === 'denied') {
          return { ...publicBase, ok: false, status: 'denied', reason: settled.error?.message ?? 'the authorisation was refused in the browser', hint: 'nothing was stored; call again if that was a mistake' }
        }
        if (settled.phase === 'expired') {
          return { ...publicBase, ok: false, status: 'expired', reason: settled.error?.message ?? 'the code expired', hint: 'call github_account_login again for a fresh code' }
        }
        if (settled.phase === 'failed' || settled.phase === 'missing') {
          return { ...publicBase, ok: false, status: settled.phase, reason: settled.error?.message ?? 'the login failed' }
        }

        // Still watching. The watcher keeps going, so the operator needs to do
        // nothing but approve; the next status call sees the result.
        return {
          ...publicBase,
          ok: true,
          status: 'awaiting-approval',
          reason: null,
          message: [
            browser.opened === true
              ? 'The authorisation page was opened in your browser.'
              : `Open this URL to authorise: ${verificationUrl}`,
            `Enter the code ${session.userCode} if the page asks for it${clipboard.copied ? ' (already copied to the clipboard)' : ''}.`,
            'The login is being watched in the background and will finish on its own once you approve — no further action and no second call are needed.',
            `The code expires in ${Math.round(Math.max(0, Date.parse(session.expiresAt) - Date.now()) / 60000)} minutes.`,
          ].join(' '),
        }
      },
    })

    tool({
      name: 'account_use',
      description: 'Make one stored account the default for every later GitHub call. Use godes when several accounts are stored, for example a personal one and an organization one.',
      parameters: {
        type: 'object',
        properties: { login: { type: 'string', description: 'Login to make default.' } },
        required: ['login'],
        additionalProperties: false,
      },
      async execute(args) {
        if (accounts === null) throw new Error('the credentials service is unavailable')
        const result = await accounts.use(args.login)
        return { ...result, message: `${result.defaultLogin} is now the default GitHub account` }
      },
    })

    tool({
      name: 'account_logout',
      description: 'Remove a stored GitHub account: deletes its token from the credential store and its registry entry. Other accounts are untouched.',
      parameters: {
        type: 'object',
        properties: { login: { type: 'string', description: 'Login to remove. Defaults to the default account.' } },
        additionalProperties: false,
      },
      async execute(args) {
        if (accounts === null) throw new Error('the credentials service is unavailable')
        const list = await accounts.list()
        const target = typeof args.login === 'string' && args.login !== '' ? args.login : list.defaultLogin
        if (target === null) return { ok: false, reason: 'no stored account to remove' }
        const result = await accounts.forget(target)
        return { ok: true, ...result, message: `removed ${target}; default is now ${result.defaultLogin ?? '(none)'}` }
      },
    })

    // ───────────────────────── repositories ─────────────────────────

    tool({
      name: 'repo_create',
      description:
        'Create a GitHub repository, then optionally initialize a local working copy and push the first commit. Returns the real repository URL. Defaults to private with issues enabled, a description placeholder left empty, and no auto-init so the local history is the first history.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Repository name.' },
          org: { type: 'string', description: 'Organization to create it under. Omit for the authenticated account.' },
          private: { type: 'boolean', description: 'Private repository. Defaults to true.' },
          description: { type: 'string', description: 'Repository description.' },
          topics: { type: 'array', items: { type: 'string' }, description: 'Up to 20 topics.' },
          license: { type: 'string', description: 'License template slug, such as mit or apache-2.0. Only applied with autoInit.' },
          gitignore: { type: 'string', description: 'gitignore template, such as Node or Python. Only applied with autoInit.' },
          autoInit: { type: 'boolean', description: 'Let GitHub create the first commit. Defaults to false.' },
          localDir: {
            type: 'string',
            description: 'Local directory to initialize and push from. Relative paths resolve against the session working directory.',
          },
          initialFiles: {
            type: 'array',
            items: { type: 'string' },
            description: 'Paths to commit as the first commit. Defaults to everything in localDir that git does not ignore.',
          },
          firstCommitMessage: { type: 'string', description: 'Message for the first commit. Default "chore: initial commit".' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http, account } = await authed()
        const created = await api.createRepo(http, {
          name: args.name,
          org: typeof args.org === 'string' && args.org !== '' ? args.org : config.defaultOrg === '' ? undefined : config.defaultOrg,
          private: args.private !== false,
          description: args.description,
          topics: args.topics,
          licenseTemplate: args.license,
          gitignoreTemplate: args.gitignore,
          autoInit: args.autoInit === true,
        })

        const result = {
          created: true,
          name: created.name,
          fullName: created.fullName,
          private: created.private,
          htmlUrl: created.htmlUrl,
          cloneUrl: created.cloneUrl,
          defaultBranch: created.defaultBranch,
          pushed: false,
          localDir: null,
        }

        if (typeof args.localDir !== 'string' || args.localDir.trim() === '') {
          return {
            ...result,
            message: `Created ${created.fullName}. To work locally: git clone ${created.cloneUrl}`,
          }
        }

        // Initialize the local copy and push. Every step is reported.
        const dir = dirOf(args.localDir, exec)
        const steps = []
        const ensured = await git.ensureRepo(dir, { init: true, branch: created.defaultBranch ?? 'main' })
        steps.push({ step: 'init', created: ensured.created === true })

        const remoteSet = await git.setRemote(dir, 'origin', created.cloneUrl)
        steps.push({ step: 'remote', ...remoteSet })

        const identity = await identityFor(dir, account)
        const staged = await git.stage(dir, Array.isArray(args.initialFiles) ? args.initialFiles : undefined)
        steps.push({ step: 'stage', ok: staged.ok, files: staged.staged.length })
        if (!staged.ok || staged.staged.length === 0) {
          return {
            ...result,
            localDir: dir,
            steps,
            message: `Created ${created.fullName}, but there was nothing to commit in ${dir}. Add files, then commit and push.`,
          }
        }

        const committed = await git.commit(dir, args.firstCommitMessage ?? 'chore: initial commit', { identity })
        steps.push({ step: 'commit', ok: committed.ok, sha: committed.shortSha ?? null, error: committed.error ?? null })
        if (!committed.ok) {
          return { ...result, localDir: dir, steps, reason: committed.error, message: `Created ${created.fullName}; the first commit failed: ${committed.error}` }
        }

        const pushed = await git.push(dir, { token: account?.token, branch: created.defaultBranch ?? 'main', setUpstream: true })
        steps.push({ step: 'push', ok: pushed.ok, error: pushed.error ?? null })
        if (!pushed.ok) {
          return { ...result, localDir: dir, steps, reason: pushed.error, message: `Created ${created.fullName}; the push failed: ${pushed.error}` }
        }

        const ls = await git.g(dir, ['ls-remote', 'origin', `refs/heads/${created.defaultBranch ?? 'main'}`], { token: account?.token })
        const remoteSha = ls.ok ? String(ls.stdout).split(/\s+/)[0] : null
        const confirmed = remoteSha === committed.sha
        steps.push({ step: 'confirm', ok: confirmed, remoteSha, localSha: committed.sha })

        return {
          ...result,
          pushed: confirmed,
          localDir: dir,
          commit: committed.shortSha,
          steps,
          message: confirmed
            ? `Created ${created.fullName}, initialized ${dir}, and the first commit is on the remote.`
            : `Created ${created.fullName} and pushed, but the remote ref could not be confirmed — do not report this as landed.`,
        }
      },
    })

    tool({
      name: 'repo_inspect',
      description:
        'Read one repository: settings, default branch, features, visibility, licence, and topics. Use this before changing settings so the change is based on the real current state.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string', description: '"owner/repo". Defaults to the origin remote of the current directory.' },
          dir: { type: 'string', description: 'Directory whose origin remote names the repository.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http } = await authed()
        const slug = args.repo ?? (await slugFromDir(dirOf(args.dir, exec), args.repo))
        const repo = await api.getRepo(http, slug)
        const [protection, pages, branches, collaborators] = await Promise.all([
          api.getBranchProtection(http, slug, repo.defaultBranch).catch(() => null),
          api.pagesInfo(http, slug).catch(() => null),
          api.listBranches(http, slug, { maxPages: 1 }).catch(() => ({ branches: [] })),
          api.listCollaborators(http, slug).catch(() => []),
        ])
        return {
          ok: true,
          slug,
          repo,
          protection,
          pages,
          branches: branches.branches.slice(0, 30),
          collaborators,
          htmlUrl: repo.htmlUrl,
        }
      },
    })

    tool({
      name: 'repo_list',
      description: 'List repositories for an account or organization, most recently pushed first.',
      parameters: {
        type: 'object',
        properties: {
          owner: { type: 'string', description: 'User or organization login. Omit for the authenticated account.' },
          limit: { type: 'number', description: 'Maximum repositories to list. Default 50.' },
          sort: { type: 'string', enum: ['pushed', 'updated', 'created', 'full_name'], description: 'Sort key. Default pushed.' },
        },
        additionalProperties: false,
      },
      async execute(args) {
        const { http } = await authed()
        const result = await api.listRepos(http, {
          owner: args.owner,
          limit: Math.min(Number(args.limit ?? 50), 200),
          sort: args.sort,
        })
        return { ok: true, count: result.repos.length, repos: result.repos, truncated: result.truncated }
      },
    })

    tool({
      name: 'repo_update',
      description:
        'Change repository settings. Only the supplied fields are sent, so an omitted setting keeps its current value. Covers description, topics, visibility, merge strategy, branch auto-delete, and feature toggles.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string', description: '"owner/repo".' },
          description: { type: 'string' },
          homepage: { type: 'string' },
          private: { type: 'boolean' },
          topics: { type: 'array', items: { type: 'string' }, description: 'Replaces the topic list.' },
          defaultBranch: { type: 'string' },
          hasIssues: { type: 'boolean' },
          hasWiki: { type: 'boolean' },
          hasProjects: { type: 'boolean' },
          hasDiscussions: { type: 'boolean' },
          allowSquashMerge: { type: 'boolean' },
          allowMergeCommit: { type: 'boolean' },
          allowRebaseMerge: { type: 'boolean' },
          deleteBranchOnMerge: { type: 'boolean' },
          archived: { type: 'boolean' },
        },
        required: ['repo'],
        additionalProperties: false,
      },
      async execute(args) {
        const { http } = await authed()
        const { repo, topics, ...patch } = args
        const updated = await api.updateRepo(http, repo, patch)
        const topicResult = Array.isArray(topics) ? await api.setTopics(http, repo, topics) : null
        return {
          ok: true,
          changed: updated.changed,
          repo: updated.repo,
          topics: topicResult?.topics ?? updated.repo.topics,
          htmlUrl: updated.repo.htmlUrl,
        }
      },
    })

    tool({
      name: 'repo_protect',
      description:
        'Apply branch protection to the default branch: required review, required status checks, no force-push, no deletion, and conversation resolution. This is the setting that prevents an accidental force-push from destroying main.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string', description: '"owner/repo".' },
          branch: { type: 'string', description: 'Branch to protect. Defaults to the repository default branch.' },
          requiredApprovals: { type: 'number', description: 'Approving reviews required. Default 1.' },
          contexts: { type: 'array', items: { type: 'string' }, description: 'Status check names that must pass, such as "ci / test".' },
          strict: { type: 'boolean', description: 'Require the branch to be up to date before merging. Default true.' },
          enforceAdmins: { type: 'boolean', description: 'Apply the rules to administrators too. Default false.' },
          requireCodeOwnerReviews: { type: 'boolean' },
          allowForcePushes: { type: 'boolean', description: 'Allow force-push. Default false; keep it false.' },
          allowDeletions: { type: 'boolean', description: 'Allow branch deletion. Default false.' },
          requiredSignatures: { type: 'boolean', description: 'Require signed commits.' },
        },
        required: ['repo'],
        additionalProperties: false,
      },
      async execute(args) {
        const { http } = await authed()
        const repo = await api.getRepo(http, args.repo)
        const branch = args.branch ?? repo.defaultBranch
        const before = await api.getBranchProtection(http, args.repo, branch)
        const applied = await api.protectBranch(http, args.repo, branch, args)
        return {
          ok: true,
          branch,
          wasProtected: before.protected === true,
          nowProtected: true,
          settings: {
            requiredApprovals: args.requiredApprovals ?? 1,
            statusChecks: Array.isArray(args.contexts) ? args.contexts : [],
            strict: args.strict !== false,
            allowForcePushes: args.allowForcePushes === true,
            allowDeletions: args.allowDeletions === true,
          },
          rules: applied.rules,
          htmlUrl: `${repo.htmlUrl}/settings/branches`,
        }
      },
    })

    tool({
      name: 'repo_delete',
      description:
        'Permanently delete a repository. Irreversible: the code, issues, pull requests, releases, and settings are all destroyed. Requires the token to hold the delete_repo scope. Run only when the operator asked for deletion.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string', description: '"owner/repo".' },
          confirmName: { type: 'string', description: 'Repeat the full "owner/repo" to confirm. A mismatch is refused.' },
        },
        required: ['repo', 'confirmName'],
        additionalProperties: false,
      },
      async execute(args) {
        if (String(args.confirmName).trim().toLowerCase() !== String(args.repo).trim().toLowerCase()) {
          return { ok: false, reason: 'confirmName does not match repo; nothing was deleted' }
        }
        const { http } = await authed()
        const before = await api.getRepo(http, args.repo).catch(() => null)
        const result = await api.deleteRepo(http, args.repo)
        return { ...result, existed: before !== null, message: `deleted ${result.slug}` }
      },
    })

    tool({
      name: 'repo_fork',
      description: 'Fork a repository into the authenticated account or an organization.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string', description: 'Source "owner/repo".' },
          org: { type: 'string', description: 'Organization to fork into.' },
          name: { type: 'string', description: 'Name for the fork.' },
        },
        required: ['repo'],
        additionalProperties: false,
      },
      async execute(args) {
        const { http } = await authed()
        const fork = await api.forkRepo(http, args.repo, { org: args.org, name: args.name })
        return { ok: true, fork, htmlUrl: fork.htmlUrl }
      },
    })

    tool({
      name: 'repo_transfer',
      description: 'Transfer a repository to another user or organization. Irreversible from this side; the old URLs redirect but permissions change.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string', description: '"owner/repo".' },
          newOwner: { type: 'string', description: 'Login to transfer to.' },
        },
        required: ['repo', 'newOwner'],
        additionalProperties: false,
      },
      async execute(args) {
        const { http } = await authed()
        const result = await api.transferRepo(http, args.repo, args.newOwner)
        return { ok: true, ...result, message: `transfer of ${args.repo} to ${args.newOwner} accepted; GitHub completes it asynchronously` }
      },
    })

    tool({
      name: 'repo_keys',
      description:
        'List, add, or delete deploy keys. A deploy key is an SSH key scoped to one repository; read-only by default, which is the safe default for a CI checkout.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string', description: '"owner/repo".' },
          action: { type: 'string', enum: ['list', 'add', 'delete'], description: 'Default list.' },
          title: { type: 'string', description: 'Label for a new key.' },
          key: { type: 'string', description: 'The public key text (ssh-ed25519 AAAA... ) for action add.' },
          readOnly: { type: 'boolean', description: 'Read-only key. Default true.' },
          id: { type: 'number', description: 'Key id for action delete.' },
        },
        required: ['repo'],
        additionalProperties: false,
      },
      async execute(args) {
        const { http } = await authed()
        if (args.action === 'add') {
          if (typeof args.key !== 'string' || args.key.trim() === '') return { ok: false, reason: 'key is required for action add' }
          const added = await api.addDeployKey(http, args.repo, { title: args.title, key: args.key.trim(), readOnly: args.readOnly !== false })
          return { ok: true, added }
        }
        if (args.action === 'delete') {
          if (typeof args.id !== 'number') return { ok: false, reason: 'id is required for action delete' }
          return { ok: true, ...(await api.deleteDeployKey(http, args.repo, args.id)) }
        }
        const keys = await api.listDeployKeys(http, args.repo)
        return { ok: true, count: keys.length, keys }
      },
    })

    tool({
      name: 'repo_hooks',
      description:
        'List, create, delete, or ping webhooks. The secret is sent to GitHub and never returned; only its presence is reported.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string', description: '"owner/repo".' },
          action: { type: 'string', enum: ['list', 'create', 'delete', 'ping'], description: 'Default list.' },
          url: { type: 'string', description: 'Payload URL for action create.' },
          events: { type: 'array', items: { type: 'string' }, description: 'Events to deliver. Default ["push"]. Use ["*"] for all.' },
          secret: { type: 'string', description: 'Shared secret for payload signing. Never echoed back.' },
          contentType: { type: 'string', enum: ['json', 'form'], description: 'Payload content type. Default json.' },
          id: { type: 'number', description: 'Hook id for delete or ping.' },
        },
        required: ['repo'],
        additionalProperties: false,
      },
      async execute(args) {
        const { http } = await authed()
        if (args.action === 'create') {
          if (typeof args.url !== 'string' || args.url.trim() === '') return { ok: false, reason: 'url is required for action create' }
          const hook = await api.createHook(http, args.repo, {
            url: args.url,
            events: args.events,
            secret: args.secret,
            contentType: args.contentType,
          })
          return { ok: true, hook, secretSet: typeof args.secret === 'string' && args.secret !== '' }
        }
        if (args.action === 'delete' || args.action === 'ping') {
          if (typeof args.id !== 'number') return { ok: false, reason: 'id is required' }
          const result = args.action === 'delete' ? await api.deleteHook(http, args.repo, args.id) : await api.pingHook(http, args.repo, args.id)
          return { ok: true, ...result }
        }
        const hooks = await api.listHooks(http, args.repo)
        return { ok: true, count: hooks.length, hooks }
      },
    })

    // ───────────────────────── git ─────────────────────────

    tool({
      name: 'git_status',
      description:
        'Report the state of a working copy: branch, upstream, ahead/behind, staged and unstaged counts, conflicts, tags, worktrees, and the GitHub origin. The first call to make before changing a repository.',
      parameters: {
        type: 'object',
        properties: { dir: { type: 'string', description: 'Working directory. Defaults to the session working directory.' } },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        const overview = await git.overview(dir)
        if (overview.ok !== true) {
          return {
            ok: false,
            dir,
            isRepo: false,
            reason: `${dir} is not a git repository`,
            hint: 'clone a repository first, or pass dir to an existing checkout',
          }
        }
        return {
          ok: true,
          dir: overview.dir,
          slug: overview.origin === null ? null : `${overview.origin.owner}/${overview.origin.name}`,
          branch: overview.state.branch,
          head: overview.state.head,
          upstream: overview.state.upstream,
          ahead: overview.state.ahead,
          behind: overview.state.behind,
          clean: overview.state.clean,
          staged: overview.state.staged,
          unstaged: overview.state.unstaged,
          untracked: overview.state.untracked,
          conflicts: overview.state.conflicts,
          files: overview.state.files.slice(0, 50),
          localBranches: overview.branches.local.slice(0, 30),
          remoteBranches: overview.branches.remote.slice(0, 30),
          tags: overview.tags.slice(0, 10),
          worktrees: overview.worktrees,
          remotes: overview.remotes,
        }
      },
    })

    tool({
      name: 'git_branch',
      description: 'Create, switch to, list, or delete branches. Creating a branch is the first step of every change that will become a pull request.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          action: { type: 'string', enum: ['create', 'switch', 'list', 'delete'], description: 'Default list.' },
          name: { type: 'string', description: 'Branch name for create, switch, or delete.' },
          from: { type: 'string', description: 'Base ref for create. Defaults to the current HEAD.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        if (args.action === 'create') {
          if (typeof args.name !== 'string' || args.name === '') return { ok: false, reason: 'name is required for action create' }
          return gitReport(await git.createBranch(dir, args.name, { from: args.from }))
        }
        if (args.action === 'switch') {
          if (typeof args.name !== 'string' || args.name === '') return { ok: false, reason: 'name is required for action switch' }
          return gitReport(await git.switchBranch(dir, args.name))
        }
        if (args.action === 'delete') {
          if (typeof args.name !== 'string' || args.name === '') return { ok: false, reason: 'name is required for action delete' }
          const result = await git.g(dir, ['branch', '-d', args.name])
          return { ok: result.ok, branch: args.name, error: result.ok ? null : result.stderr || result.stdout }
        }
        const list = await git.listBranches(dir)
        const current = await git.currentBranch(dir)
        return { ok: true, current, ...list }
      },
    })

    tool({
      name: 'git_commit',
      description:
        'Stage and commit. Refuses to commit when nothing is staged, because an empty commit reported as success is a false success. Uses the configured identity, then the repository identity, then the GitHub account noreply address.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          message: { type: 'string', description: 'Commit message. Say why, not just what.' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Paths to stage. Omit to stage everything.' },
          all: { type: 'boolean', description: 'Also stage modifications to tracked files (git commit -a).' },
          authorName: { type: 'string', description: 'Override the commit author name.' },
          authorEmail: { type: 'string', description: 'Override the commit author email.' },
        },
        required: ['message'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        const built = await client()
        const identity =
          typeof args.authorName === 'string' && typeof args.authorEmail === 'string'
            ? { name: args.authorName, email: args.authorEmail }
            : await identityFor(dir, built.account)
        const staged = await git.stage(dir, Array.isArray(args.paths) ? args.paths : undefined)
        if (!staged.ok) return { ok: false, step: 'stage', reason: staged.error }
        const committed = await git.commit(dir, args.message, { identity, all: args.all === true })
        if (!committed.ok) return { ok: false, step: 'commit', reason: committed.error, missingIdentity: committed.missingIdentity === true, empty: committed.empty === true }
        return {
          ok: true,
          sha: committed.sha,
          shortSha: committed.shortSha,
          author: committed.author,
          files: committed.files,
          summary: committed.summary,
        }
      },
    })

    tool({
      name: 'git_sync',
      description:
        'Fetch, pull, and push. Authentication uses a token from the credential store injected through the environment, never through the command line or a config file. Reports whether a rejected push was non-fast-forward, protected, or an auth failure — three different next steps.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          action: { type: 'string', enum: ['fetch', 'pull', 'push'], description: 'Default fetch.' },
          remote: { type: 'string', description: 'Remote name. Default origin.' },
          branch: { type: 'string', description: 'Branch to push. Defaults to the current branch.' },
          rebase: { type: 'boolean', description: 'Pull with --rebase.' },
          force: { type: 'boolean', description: 'Force-push using --force-with-lease. Use only when the operator asked for it.' },
          tags: { type: 'boolean', description: 'Also push tags.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        const built = await client()
        const token = built.account?.token
        if (args.action === 'pull') {
          const pulled = await git.pull(dir, { token, remote: args.remote, branch: args.branch, rebase: args.rebase === true })
          return gitReport(pulled)
        }
        if (args.action === 'push') {
          const pushed = await git.push(dir, { token, remote: args.remote, branch: args.branch, force: args.force === true, tags: args.tags === true, setUpstream: true })
          return gitReport(pushed)
        }
        const fetched = await git.fetch(dir, { token, remote: args.remote, tags: args.tags === true })
        return gitReport(fetched)
      },
    })

    tool({
      name: 'git_merge',
      description:
        'Merge, rebase, or cherry-pick, reporting conflicts as data instead of an exception. A conflict returns the exact file list and the command that finishes the operation, so the next step is a decision rather than a guess.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          action: { type: 'string', enum: ['merge', 'rebase', 'cherry-pick', 'abort'], description: 'Default merge.' },
          ref: { type: 'string', description: 'Ref to merge or rebase onto, or the commit to cherry-pick.' },
          noFf: { type: 'boolean', description: 'Create a merge commit even when a fast-forward is possible.' },
          squash: { type: 'boolean', description: 'Squash the merge.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        const built = await client()
        const identity = await identityFor(dir, built.account)
        if (args.action === 'abort') {
          const kind = typeof args.ref === 'string' && args.ref !== '' ? args.ref : 'merge'
          return gitReport(await git.abort(dir, kind))
        }
        if (typeof args.ref !== 'string' || args.ref === '') return { ok: false, reason: 'ref is required' }
        if (args.action === 'rebase') return gitReport(await git.rebase(dir, args.ref, { identity }))
        if (args.action === 'cherry-pick') return gitReport(await git.cherryPick(dir, args.ref, { identity }))
        return gitReport(await git.merge(dir, args.ref, { identity, noFf: args.noFf === true, squash: args.squash === true }))
      },
    })

    tool({
      name: 'git_land',
      description:
        'The verified landing loop: run the project test command, stage, commit, push, then confirm with git ls-remote that the remote holds the commit. If verification fails nothing is committed. Use this instead of separate commit and push calls whenever the result must be trustworthy.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          message: { type: 'string', description: 'Commit message.' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Paths to stage. Omit to stage everything.' },
          testCommand: { type: 'string', description: 'Verification command. Defaults to the command this project declares.' },
          verifyKind: { type: 'string', enum: ['test', 'build', 'lint', 'typecheck'], description: 'Which declared command to run. Default test.' },
          skipVerify: { type: 'boolean', description: 'Skip verification. The result then records that verification was skipped, so the caller cannot mistake it for a verified landing.' },
          remote: { type: 'string', description: 'Remote name. Default origin.' },
          branch: { type: 'string', description: 'Branch to push. Defaults to the current branch.' },
        },
        required: ['message'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        const built = await client()
        const identity = await identityFor(dir, built.account)
        const landed = await dev.landChange(dir, {
          message: args.message,
          paths: Array.isArray(args.paths) ? args.paths : undefined,
          testCommand: args.testCommand,
          verifyKind: args.verifyKind,
          verifyFirst: args.skipVerify !== true,
          identity,
          token: built.account?.token,
          remote: args.remote,
          branch: args.branch,
          signal: exec?.signal,
          timeoutMs: config.commandTimeoutMs,
        })
        return landed
      },
    })

    tool({
      name: 'git_checkpoint',
      description:
        'Record a checkpoint ref (and optionally stash the working tree) so an experiment can be undone without touching shared history, then list or restore them.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          action: { type: 'string', enum: ['create', 'list', 'restore'], description: 'Default create.' },
          label: { type: 'string', description: 'Name for the checkpoint.' },
          includeWorktree: { type: 'boolean', description: 'Also stash uncommitted changes with the checkpoint.' },
          hard: { type: 'boolean', description: 'Restore with reset --hard. Default soft, which keeps the changes.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        if (args.action === 'list') {
          const list = await git.listCheckpoints(dir)
          return { ok: true, checkpoints: list.checkpoints }
        }
        if (args.action === 'restore') {
          if (typeof args.label !== 'string' || args.label === '') return { ok: false, reason: 'label is required for restore' }
          return gitReport(await git.restoreCheckpoint(dir, args.label, { hard: args.hard === true }))
        }
        return gitReport(await git.checkpoint(dir, { label: args.label, includeWorktree: args.includeWorktree === true }))
      },
    })

    tool({
      name: 'git_worktree',
      description:
        'List, add, or remove git worktrees: parallel checkouts that share one object store. This is how two tasks can run on different branches of the same repository at the same time.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'The main working copy.' },
          action: { type: 'string', enum: ['list', 'add', 'remove'], description: 'Default list.' },
          path: { type: 'string', description: 'Worktree path for add or remove.' },
          branch: { type: 'string', description: 'Branch to check out in the new worktree.' },
          force: { type: 'boolean', description: 'Force removal even with local changes.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        if (args.action === 'add') {
          if (typeof args.path !== 'string' || args.path === '') return { ok: false, reason: 'path is required for add' }
          return gitReport(await git.worktreeAdd(dir, resolveUnder(dirOf(undefined, exec), args.path), { branch: args.branch }))
        }
        if (args.action === 'remove') {
          if (typeof args.path !== 'string' || args.path === '') return { ok: false, reason: 'path is required for remove' }
          return gitReport(await git.worktreeRemove(dir, resolveUnder(dirOf(undefined, exec), args.path), { force: args.force === true }))
        }
        const list = await git.worktreeList(dir)
        return { ok: true, count: list.length, worktrees: list }
      },
    })

    tool({
      name: 'git_inspect',
      description:
        'Read history: log, diff, blame, tags, submodules, LFS status, or bisect state. Use it to understand a change before touching it, and to find which commit introduced a line.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          action: { type: 'string', enum: ['log', 'diff', 'blame', 'tags', 'submodules', 'lfs', 'bisect'], description: 'Default log.' },
          limit: { type: 'number', description: 'Maximum entries. Default 20.' },
          ref: { type: 'string', description: 'Ref or range to inspect.' },
          path: { type: 'string', description: 'File path for diff or blame.' },
          from: { type: 'string', description: 'Diff base ref.' },
          to: { type: 'string', description: 'Diff head ref.' },
          cached: { type: 'boolean', description: 'Diff the index against HEAD.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        if (args.action === 'diff') return gitReport(await git.diff(dir, { from: args.from, to: args.to, path: args.path, cached: args.cached === true }))
        if (args.action === 'blame') {
          if (typeof args.path !== 'string' || args.path === '') return { ok: false, reason: 'path is required for blame' }
          return gitReport(await git.blame(dir, args.path, { rev: args.ref, limit: args.limit }))
        }
        if (args.action === 'tags') return { ok: true, tags: await git.listTags(dir) }
        if (args.action === 'submodules') return gitReport(await git.submodules(dir))
        if (args.action === 'lfs') return gitReport(await git.lfsStatus(dir))
        if (args.action === 'bisect') return { ok: true, ...(await git.bisect(dir, { action: args.ref === undefined ? 'log' : 'log' })) }
        return gitReport(await git.log(dir, { limit: args.limit, ref: args.ref, path: args.path }))
      },
    })

    // ───────────────────────── issues ─────────────────────────

    tool({
      name: 'issue_create',
      description: 'Open an issue with a title, body, labels, assignees, and milestone. Use it to record work that will outlive the session.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string', description: '"owner/repo". Defaults to the current directory origin.' },
          title: { type: 'string' },
          body: { type: 'string', description: 'Markdown body. Say what happens, what was expected, and what was already tried.' },
          labels: { type: 'array', items: { type: 'string' } },
          assignees: { type: 'array', items: { type: 'string' } },
          milestone: { type: 'number' },
        },
        required: ['title'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http } = await authed()
        const slug = args.repo ?? (await slugFromDir(dirOf(undefined, exec)))
        const issue = await api.createIssue(http, slug, args)
        return { ok: true, issue, htmlUrl: issue.htmlUrl, message: `opened #${issue.number}: ${issue.title}` }
      },
    })

    tool({
      name: 'issue_list',
      description: 'List issues with their labels and assignees, and read a single issue with its comments when a number is given.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          number: { type: 'number', description: 'Read one issue instead of listing.' },
          state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'Default open.' },
          labels: { type: 'array', items: { type: 'string' } },
          assignee: { type: 'string' },
          limit: { type: 'number', description: 'Default 30.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http } = await authed()
        const slug = args.repo ?? (await slugFromDir(dirOf(undefined, exec)))
        if (typeof args.number === 'number') {
          const [issue, comments] = await Promise.all([
            api.getIssue(http, slug, args.number),
            api.listIssueComments(http, slug, args.number),
          ])
          return { ok: true, issue, comments, htmlUrl: issue.htmlUrl }
        }
        const result = await api.listIssues(http, slug, {
          state: args.state,
          labels: args.labels,
          assignee: args.assignee,
          limit: args.limit,
        })
        return { ok: true, count: result.issues.length, issues: result.issues, truncated: result.truncated }
      },
    })

    tool({
      name: 'issue_update',
      description: 'Change an issue: title, body, state, labels, assignees, milestone, and comments. Reading the issue first keeps the change honest.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          number: { type: 'number' },
          title: { type: 'string' },
          body: { type: 'string' },
          state: { type: 'string', enum: ['open', 'closed'] },
          stateReason: { type: 'string', enum: ['completed', 'not_planned', 'reopened'] },
          labels: { type: 'array', items: { type: 'string' } },
          assignees: { type: 'array', items: { type: 'string' } },
          milestone: { type: 'number' },
          comment: { type: 'string', description: 'Also post a comment.' },
        },
        required: ['number'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http } = await authed()
        const slug = args.repo ?? (await slugFromDir(dirOf(undefined, exec)))
        const { comment, ...patch } = args
        const updated = await api.updateIssue(http, slug, args.number, patch)
        const posted = typeof comment === 'string' && comment !== '' ? await api.addIssueComment(http, slug, args.number, comment) : null
        return { ok: true, changed: updated.changed, issue: updated.issue, comment: posted, htmlUrl: updated.issue.htmlUrl }
      },
    })

    // ───────────────────────── pull requests ─────────────────────────

    tool({
      name: 'pr_create',
      description:
        'Open a pull request for the current branch. The body is generated from the real commit list and diff stat, so a reviewer sees facts. Pass verification notes to record what was actually checked.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          dir: { type: 'string', description: 'Working copy whose branch becomes the head.' },
          title: { type: 'string', description: 'Defaults to the single commit subject on the branch.' },
          body: { type: 'string', description: 'Extra body text appended before the verification section.' },
          base: { type: 'string', description: 'Base branch. Defaults to the repository default branch.' },
          draft: { type: 'boolean' },
          reviewers: { type: 'array', items: { type: 'string' } },
          verification: { type: 'array', items: { type: 'string' }, description: 'What was verified, such as "npm test exited 0 (312 passing)".' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const built = await authed()
        const dir = dirOf(args.dir, exec)
        const slug = args.repo ?? (await slugFromDir(dir))
        const created = await dev.openPullRequest(built.http, dir, {
          title: args.title,
          body: args.body,
          base: args.base,
          draft: args.draft === true,
          reviewers: args.reviewers,
          verification: args.verification,
          notes: args.body,
        })
        if (created.ok !== true) return created
        if (typeof slug === 'string' && slug !== '') {
          const actual = await api.getRepo(built.http, slug).catch(() => null)
          if (actual !== null && created.htmlUrl === null) {
            return { ...created, htmlUrl: `${actual.htmlUrl}/pull/${created.number}` }
          }
        }
        return created
      },
    })

    tool({
      name: 'pr_inspect',
      description:
        'Read pull requests: one pull with its files, commits, reviews, and review threads; or a list. Also answers whether a pull can merge right now and why not.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          number: { type: 'number', description: 'Read one pull request.' },
          state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'Default open.' },
          limit: { type: 'number', description: 'Default 20.' },
          includePatch: { type: 'boolean', description: 'Include file patches when reading one pull. Default false; patches are large.' },
          readiness: { type: 'boolean', description: 'Also report merge readiness and blockers. Default true when a number is given.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http } = await authed()
        const slug = args.repo ?? (await slugFromDir(dirOf(undefined, exec)))
        if (typeof args.number === 'number') {
          const [pull, files, commits, reviews, threads, readiness] = await Promise.all([
            api.getPull(http, slug, args.number),
            api.pullFiles(http, slug, args.number, { includePatch: args.includePatch === true }),
            api.pullCommits(http, slug, args.number),
            api.listReviews(http, slug, args.number).catch(() => []),
            api.reviewThreads(http, slug, args.number).catch(() => ({ threads: [] })),
            args.readiness === false ? null : api.mergeReadiness(http, slug, args.number).catch(() => null),
          ])
          return { ok: true, pull, files, commits, reviews, threads, readiness, htmlUrl: pull.htmlUrl }
        }
        const result = await api.listPulls(http, slug, { state: args.state, limit: args.limit })
        return { ok: true, count: result.pulls.length, pulls: result.pulls, truncated: result.truncated }
      },
    })

    tool({
      name: 'pr_review',
      description:
        'Review a pull request: approve, request changes, comment, reply in a thread, resolve a thread, or request reviewers. Reviews are written against the real diff.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          number: { type: 'number' },
          action: { type: 'string', enum: ['approve', 'request-changes', 'comment', 'resolve-thread', 'reply', 'request-reviewers'], description: 'Default comment.' },
          body: { type: 'string', description: 'Review body or reply text.' },
          comments: {
            type: 'array',
            items: {
              type: 'object',
              properties: { path: { type: 'string' }, line: { type: 'number' }, body: { type: 'string' } },
              required: ['path', 'body'],
              additionalProperties: false,
            },
            description: 'Inline comments for a review.',
          },
          threadId: { type: 'string', description: 'Review thread id for resolve-thread or reply.' },
          reviewers: { type: 'array', items: { type: 'string' } },
          teams: { type: 'array', items: { type: 'string' } },
        },
        required: ['number'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http } = await authed()
        const slug = args.repo ?? (await slugFromDir(dirOf(undefined, exec)))

        if (args.action === 'request-reviewers') {
          const result = await api.requestReviewers(http, slug, args.number, { reviewers: args.reviewers, teams: args.teams })
          return { ok: true, ...result }
        }
        if (args.action === 'resolve-thread') {
          if (typeof args.threadId !== 'string' || args.threadId === '') return { ok: false, reason: 'threadId is required' }
          const result = await api.resolveReviewThread(http, args.threadId, true)
          return { ok: true, ...result }
        }
        if (args.action === 'reply') {
          if (typeof args.threadId !== 'string' || args.threadId === '' || typeof args.body !== 'string') {
            return { ok: false, reason: 'threadId and body are required for reply' }
          }
          const result = await api.replyToThread(http, args.threadId, args.body)
          return { ok: true, ...result }
        }

        const event = args.action === 'approve' ? 'APPROVE' : args.action === 'request-changes' ? 'REQUEST_CHANGES' : 'COMMENT'
        const review = await api.submitReview(http, slug, args.number, { event, body: args.body ?? '', comments: args.comments })
        return { ok: true, review, event, htmlUrl: review.htmlUrl }
      },
    })

    tool({
      name: 'pr_merge',
      description:
        'Merge a pull request, reporting the real outcome. Refuses when GitHub says the pull cannot merge, so a rejected merge is not reported as a merge. Squash is the default method.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          number: { type: 'number' },
          method: { type: 'string', enum: ['squash', 'merge', 'rebase'], description: 'Default squash.' },
          commitTitle: { type: 'string' },
          commitMessage: { type: 'string' },
          deleteBranch: { type: 'boolean', description: 'Delete the head branch after a successful merge.' },
          force: { type: 'boolean', description: 'Attempt the merge even when readiness reports blockers. The result still reports what GitHub actually did.' },
        },
        required: ['number'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http } = await authed()
        const slug = args.repo ?? (await slugFromDir(dirOf(undefined, exec)))
        const readiness = await api.mergeReadiness(http, slug, args.number).catch(() => null)
        if (args.force !== true && readiness !== null && readiness.mergeable === false) {
          return {
            ok: false,
            merged: false,
            blocked: true,
            reason: 'this pull request cannot merge yet',
            blockers: readiness.blockers,
            checks: readiness.checks,
            readiness,
          }
        }
        const merged = await api.mergePull(http, slug, args.number, {
          method: args.method,
          commitTitle: args.commitTitle,
          commitMessage: args.commitMessage,
          deleteBranch: args.deleteBranch === true,
        })
        const pull = await api.getPull(http, slug, args.number).catch(() => null)
        return {
          ok: merged.merged === true,
          merged: merged.merged,
          sha: merged.sha,
          method: merged.method,
          message: merged.message,
          htmlUrl: pull?.htmlUrl ?? null,
          state: pull?.state ?? null,
          readinessBefore: readiness,
        }
      },
    })

    tool({
      name: 'pr_report',
      description:
        'Record the observed verification result on a pull request as a single comment that is updated in place rather than appended. The CI column is filled only from a completed run; "pending", "not run" and "no workflow" are stated rather than rendered as a pass. Nothing is reported as verified that the caller did not observe.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          number: { type: 'number', description: 'Pull request number.' },
          dir: { type: 'string', description: 'Working copy to run the local verification in. Omit to skip the local column.' },
          kind: { type: 'string', enum: ['test', 'build', 'lint', 'typecheck'], description: 'Which declared command to run locally. Default test.' },
          runLocal: { type: 'boolean', description: 'Run the local command and record its real result. Default true when dir is given.' },
          checkRemote: { type: 'boolean', description: 'Read the workflow result for the head commit. Default true.' },
          sha: { type: 'string', description: 'Commit sha to check. Defaults to the pull request head.' },
          notes: { type: 'array', items: { type: 'string' }, description: 'Extra observations to record.' },
        },
        required: ['number'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http } = await authed()
        const slug = args.repo ?? (await slugFromDir(dirOf(args.dir ?? undefined, exec)))

        let local = null
        if (args.runLocal !== false && typeof args.dir === 'string' && args.dir !== '') {
          const dir = dirOf(args.dir, exec)
          const verification = await dev.verify(dir, {
            kind: args.kind ?? 'test',
            timeoutMs: config.commandTimeoutMs,
            signal: exec?.signal,
            tailLines: 20,
          })
          local = {
            ok: verification.ok,
            ran: verification.ran,
            command: verification.command,
            exitCode: verification.exitCode ?? null,
            durationMs: verification.durationMs ?? null,
          }
        }

        let remote = null
        if (args.checkRemote !== false) {
          const pull = await api.getPull(http, slug, args.number)
          const sha = args.sha ?? pull?.headSha
          if (typeof sha === 'string' && sha !== '') {
            remote = await dev.verifyRemote(http, slug, sha, {
              timeoutMs: config.ciTimeoutMs,
              pollMs: config.ciPollMs,
              signal: exec?.signal,
              discoverTimeoutMs: 30_000,
            })
          }
        }

        return dev.reportVerification(http, slug, args.number, { local, remote, notes: args.notes })
      },
    })

    // ───────────────────────── actions / CI ─────────────────────────

    tool({
      name: 'actions_list',
      description: 'List workflows, recent runs, one run with its jobs, artifacts, or Actions secret names. Use this to find the run id before waiting on it.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          action: { type: 'string', enum: ['workflows', 'runs', 'run', 'artifacts', 'secrets'], description: 'Default runs.' },
          runId: { type: 'number', description: 'Run id for action run or artifacts.' },
          branch: { type: 'string' },
          status: { type: 'string', description: 'Filter runs by status or conclusion.' },
          limit: { type: 'number', description: 'Default 20.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http } = await authed()
        const slug = args.repo ?? (await slugFromDir(dirOf(undefined, exec)))
        if (args.action === 'workflows') {
          const workflows = await api.listWorkflows(http, slug)
          return { ok: true, count: workflows.length, workflows }
        }
        if (args.action === 'run') {
          if (typeof args.runId !== 'number') return { ok: false, reason: 'runId is required for action run' }
          const detail = await api.getWorkflowRun(http, slug, args.runId)
          return { ok: true, ...detail, htmlUrl: detail.run.htmlUrl }
        }
        if (args.action === 'artifacts') {
          if (typeof args.runId !== 'number') return { ok: false, reason: 'runId is required for action artifacts' }
          const artifacts = await api.listArtifacts(http, slug, args.runId)
          return { ok: true, count: artifacts.length, artifacts }
        }
        if (args.action === 'secrets') {
          const secrets = await api.listSecrets(http, slug)
          return { ok: true, ...secrets, note: 'GitHub never returns a secret value, only its name and update time' }
        }
        const runs = await api.listWorkflowRuns(http, slug, { branch: args.branch, status: args.status, limit: args.limit })
        const checks = {}
        if (runs.runs.length > 0 && runs.runs[0].headSha !== null) {
          checks.latest = await api.combinedChecks(http, slug, runs.runs[0].headSha).catch(() => null)
        }
        return { ok: true, count: runs.runs.length, runs: runs.runs, checks, truncated: runs.truncated }
      },
    })

    tool({
      name: 'actions_wait',
      description:
        'Wait for a workflow run to reach a conclusion and report it. This is the only tool whose answer counts as evidence that the remote build passed: a timeout reports the last observed state, never success. Given a commit sha it finds the run for that commit first.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          runId: { type: 'number', description: 'Run id to wait on.' },
          sha: { type: 'string', description: 'Commit sha to find the run for instead of a run id.' },
          branch: { type: 'string', description: 'Narrow the sha search to a branch.' },
          timeoutSeconds: { type: 'number', description: `Maximum wait. Default ${Math.round(DEFAULTS.ciTimeoutMs / 1000)}.` },
          withLogs: { type: 'boolean', description: 'Also fetch the failing job logs when the run failed. Default true.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http } = await authed()
        const slug = args.repo ?? (await slugFromDir(dirOf(undefined, exec)))
        const timeoutMs = Math.min(Number(args.timeoutSeconds ?? config.ciTimeoutMs / 1000) * 1000, 3_600_000)

        let runId = args.runId
        if (typeof runId !== 'number') {
          if (typeof args.sha !== 'string' || args.sha === '') return { ok: false, reason: 'pass runId or sha' }
          const listed = await api.listWorkflowRuns(http, slug, { branch: args.branch, limit: 50 })
          const match = listed.runs.find((run) => run.headSha === args.sha)
          if (match === undefined) {
            return {
              ok: false,
              state: 'noWorkflow',
              sha: args.sha,
              reason: `no workflow run exists for commit ${args.sha.slice(0, 7)}`,
              note: 'without a workflow there is no remote build result to report',
            }
          }
          runId = match.id
        }

        const waited = await api.waitForRun(http, slug, runId, {
          timeoutMs,
          intervalMs: config.ciPollMs,
          signal: exec?.signal,
        })

        const result = {
          ok: waited.success === true,
          state: waited.completed ? waited.conclusion : waited.timedOut ? 'timed-out' : 'cancelled',
          completed: waited.completed,
          success: waited.success === true,
          run: waited.run,
          failingJobs: waited.failingJobs ?? [],
          elapsedMs: waited.elapsedMs,
          polls: waited.polls,
          htmlUrl: waited.run?.htmlUrl ?? null,
          note: waited.note ?? null,
        }

        if (waited.success !== true && args.withLogs !== false && (waited.failingJobs ?? []).length > 0) {
          result.logs = await dev.failureLog(http, slug, { failingJobs: waited.failingJobs, limit: 2 })
        }

        result.verdict =
          waited.success === true
            ? `workflow run ${runId} completed with conclusion success`
            : waited.completed === true
              ? `workflow run ${runId} completed with conclusion ${waited.conclusion} — this is a real failure`
              : `the outcome of run ${runId} is unknown; it did not complete within ${timeoutMs}ms`
        return result
      },
    })

    tool({
      name: 'actions_run',
      description: 'Re-run, cancel, or dispatch a workflow. A re-run reports the new run id so it can be waited on.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          action: { type: 'string', enum: ['rerun', 'rerun-failed', 'cancel', 'dispatch'], description: 'Default rerun-failed.' },
          runId: { type: 'number', description: 'Run id for rerun or cancel.' },
          workflowId: { type: 'string', description: 'Workflow id or file name for dispatch, such as ci.yml.' },
          ref: { type: 'string', description: 'Git ref for dispatch. Default the default branch.' },
          inputs: { type: 'object', description: 'workflow_dispatch inputs.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http } = await authed()
        const slug = args.repo ?? (await slugFromDir(dirOf(undefined, exec)))
        if (args.action === 'cancel') {
          if (typeof args.runId !== 'number') return { ok: false, reason: 'runId is required for cancel' }
          return { ok: true, ...(await api.cancelWorkflow(http, slug, args.runId)) }
        }
        if (args.action === 'dispatch') {
          if (typeof args.workflowId !== 'string' || args.workflowId === '') return { ok: false, reason: 'workflowId is required for dispatch' }
          const repo = await api.getRepo(http, slug)
          const result = await api.dispatchWorkflow(http, slug, args.workflowId, { ref: args.ref ?? repo.defaultBranch, inputs: args.inputs })
          return { ok: true, ...result, note: 'the run appears a few seconds later; find it with actions_list and then wait on it' }
        }
        if (typeof args.runId !== 'number') return { ok: false, reason: 'runId is required for rerun' }
        const failedOnly = args.action !== 'rerun'
        await api.rerunWorkflow(http, slug, args.runId, { failedOnly })
        const after = await api.listWorkflowRuns(http, slug, { limit: 20 })
        const rerun = after.runs.find((run) => run.headSha !== null && run.id !== args.runId && run.attempt > 1)
        return { ok: true, rerun: true, failedOnly, runId: args.runId, newRunId: rerun?.id ?? null, note: 'wait on this run to get a real conclusion' }
      },
    })

    // ───────────────────────── releases ─────────────────────────

    tool({
      name: 'release_publish',
      description:
        'Publish a release: create the tag (if needed), create the GitHub release, upload assets, and compute SHA-256 for each asset. Every asset hash is calculated from the real bytes before upload. Returns the release URL.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          dir: { type: 'string', description: 'Working copy that holds the tag. Omit to publish from the remote state only.' },
          tag: { type: 'string', description: 'Tag name, such as v1.2.0.' },
          name: { type: 'string', description: 'Release title. Defaults to the tag.' },
          body: { type: 'string', description: 'Release notes in Markdown.' },
          generateNotes: { type: 'boolean', description: 'Ask GitHub to generate the notes from commits.' },
          draft: { type: 'boolean' },
          prerelease: { type: 'boolean' },
          target: { type: 'string', description: 'Commitish to tag when the tag does not exist.' },
          pushTag: { type: 'boolean', description: 'Push a locally created tag to origin. Default true when dir is given.' },
          assets: { type: 'array', items: { type: 'string' }, description: 'Local file paths to upload as release assets.' },
        },
        required: ['tag'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http, account } = await authed()
        const dir = typeof args.dir === 'string' && args.dir !== '' ? dirOf(args.dir, exec) : null
        const slug = args.repo ?? (slugFromDir(dir ?? dirOf(undefined, exec)))
        const resolvedSlug = typeof slug === 'string' ? slug : await slug

        const steps = []
        // 1. Tag locally and push it, when there is a working copy.
        if (dir !== null) {
          const existing = await git.g(dir, ['rev-parse', '--verify', `refs/tags/${args.tag}`])
          if (!existing.ok) {
            const identity = await identityFor(dir, account)
            const tagged = await git.tag(dir, args.tag, { message: args.name ?? args.tag, identity })
            steps.push({ step: 'tag', ok: tagged.ok, error: tagged.error ?? null })
          } else {
            steps.push({ step: 'tag', ok: true, existing: true })
          }
          if (args.pushTag !== false) {
            const pushed = await git.push(dir, { token: account?.token, branch: args.tag, remote: 'origin' })
            steps.push({ step: 'push-tag', ok: pushed.ok, error: pushed.error ?? null })
          }
        }

        // 2. Hash every asset from its real bytes, before uploading.
        const hashed = []
        for (const assetPath of Array.isArray(args.assets) ? args.assets : []) {
          const absolute = resolveUnder(dir ?? process.cwd(), assetPath)
          if (!existsSync(absolute)) {
            hashed.push({ path: assetPath, error: 'file does not exist' })
            continue
          }
          const bytes = await readFile(absolute)
          const sizeMb = bytes.length / 1048576
          if (sizeMb > config.maxAssetMb) {
            hashed.push({ path: assetPath, error: `file is ${sizeMb.toFixed(1)} MiB, over the ${config.maxAssetMb} MiB limit` })
            continue
          }
          hashed.push({
            path: assetPath,
            name: basename(absolute),
            absolute,
            sizeBytes: bytes.length,
            sha256: createHash('sha256').update(bytes).digest('hex'),
            bytes,
          })
        }

        // 3. Create the release.
        const release = await api.createRelease(http, resolvedSlug, {
          tagName: args.tag,
          name: args.name,
          body: args.body,
          target: args.target,
          draft: args.draft === true,
          prerelease: args.prerelease === true,
          generateNotes: args.generateNotes === true,
        })
        steps.push({ step: 'release', ok: true, id: release.id })

        // 4. Upload the assets whose bytes were read successfully.
        const uploaded = []
        for (const asset of hashed) {
          if (asset.error !== undefined) {
            uploaded.push({ path: asset.path, error: asset.error })
            continue
          }
          try {
            const stored = await api.uploadReleaseAsset(http, resolvedSlug, release.id, {
              name: asset.name,
              body: asset.bytes,
              contentType: contentTypeFor(asset.name),
              signal: exec?.signal,
            })
            uploaded.push({
              name: stored.name,
              sizeBytes: stored.sizeBytes ?? asset.sizeBytes,
              sha256: asset.sha256,
              downloadUrl: stored.downloadUrl,
            })
          } catch (error) {
            uploaded.push({ path: asset.path, sha256: asset.sha256, error: error.message })
          }
        }
        if (uploaded.length > 0) steps.push({ step: 'assets', ok: uploaded.every((row) => row.error === undefined), count: uploaded.length })

        // 5. Confirm the release is visible at its real URL.
        const confirmed = await api.getReleaseByTag(http, resolvedSlug, args.tag).catch(() => null)

        return {
          ok: confirmed !== null,
          tag: args.tag,
          id: release.id,
          htmlUrl: confirmed?.htmlUrl ?? release.htmlUrl,
          draft: confirmed?.draft ?? release.draft,
          prerelease: confirmed?.prerelease ?? release.prerelease,
          assets: uploaded,
          steps,
          message:
            confirmed === null
              ? 'the release was created but could not be read back; do not report the URL as confirmed'
              : `published ${args.tag} at ${confirmed.htmlUrl}`,
        }
      },
    })

    tool({
      name: 'release_list',
      description: 'List releases, or read one by tag, with its assets, sizes, and download URLs.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          tag: { type: 'string', description: 'Read one release by tag.' },
          limit: { type: 'number', description: 'Default 10.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http } = await authed()
        const slug = args.repo ?? (await slugFromDir(dirOf(undefined, exec)))
        if (typeof args.tag === 'string' && args.tag !== '') {
          const release = await api.getReleaseByTag(http, slug, args.tag)
          return { ok: true, release }
        }
        const result = await api.listReleases(http, slug, { limit: args.limit })
        return { ok: true, count: result.releases.length, releases: result.releases, truncated: result.truncated }
      },
    })

    tool({
      name: 'release_verify',
      description:
        'Download a release asset and verify its SHA-256 against an expected value, or compute it when no expectation is given. This is how a published artifact is proven to be the artifact that was built.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          tag: { type: 'string', description: 'Release tag.' },
          asset: { type: 'string', description: 'Asset name to verify.' },
          expectedSha256: { type: 'string', description: 'Expected hash. Omit to just compute it.' },
        },
        required: ['tag', 'asset'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http } = await authed()
        const slug = args.repo ?? (await slugFromDir(dirOf(undefined, exec)))
        const release = await api.getReleaseByTag(http, slug, args.tag)
        const target = release.assets.find((row) => row.name === args.asset)
        if (target === undefined) {
          return { ok: false, reason: `release ${args.tag} has no asset named ${args.asset}`, available: release.assets.map((row) => row.name) }
        }
        const response = await http.fetchOnce(target.downloadUrl, 'GET', http.headers(), { signal: exec?.signal })
        if (!response.ok) return { ok: false, reason: `download failed with HTTP ${response.status}` }
        const bytes = Buffer.from(await response.arrayBuffer())
        const sha256 = createHash('sha256').update(bytes).digest('hex')
        const expected = typeof args.expectedSha256 === 'string' ? args.expectedSha256.trim().toLowerCase() : null
        return {
          ok: expected === null ? true : sha256 === expected,
          asset: target.name,
          sizeBytes: bytes.length,
          sha256,
          expected,
          match: expected === null ? null : sha256 === expected,
          note: expected === null ? 'no expected hash was supplied, so this is the computed value' : sha256 === expected ? 'the published artifact matches the expected hash' : 'the published artifact does NOT match the expected hash',
        }
      },
    })

    // ───────────────────────── project context ─────────────────────────

    tool({
      name: 'context_brief',
      description:
        'Read what a project needs before work starts: the detected language, the real build and test commands, the rules in AGENTS.md, the current branch, and whether the tree is clean. This is the first call in any repository you have not worked in before.',
      parameters: {
        type: 'object',
        properties: { dir: { type: 'string', description: 'Project root. Defaults to the session working directory.' } },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        return dev.briefProject(dir)
      },
    })

    tool({
      name: 'context_write',
      description:
        'Write AGENTS.md, the handoff document, or the local project state. A tracked file is committed; a local-only file is added to .git/info/exclude so it can never be committed, and its git status is verified afterwards. This is the tool that makes a handoff both durable and safe.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          file: { type: 'string', enum: ['agents', 'handoff', 'state'], description: 'Which document to write. AGENTS.md is tracked by default; handoff and state are local-only.' },
          policy: { type: 'string', enum: ['tracked', 'local'], description: 'Override the default policy for this file.' },
          overwrite: { type: 'boolean', description: 'Replace an existing file. Without this a differing file is refused, so a document written by a human is never silently replaced.' },
          content: { type: 'string', description: 'Full text for AGENTS.md or the handoff document.' },
          handoff: {
            type: 'object',
            description: 'Structured handoff content, used when file is handoff and content is omitted.',
            properties: {
              goal: { type: 'string' },
              summary: { type: 'string' },
              completed: { type: 'array', items: { type: 'string' } },
              remaining: { type: 'array', items: { type: 'string' } },
              decisions: { type: 'array', items: { type: 'string' } },
              files: { type: 'array', items: { type: 'string' } },
              verification: { type: 'array', items: { type: 'string' } },
              limits: { type: 'array', items: { type: 'string' } },
              nextPrompt: { type: 'string' },
            },
            additionalProperties: false,
          },
          patch: { type: 'object', description: 'Fields to merge into the local project state, such as test, build, account, or notes.' },
        },
        required: ['file'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)

        if (args.file === 'state') {
          const patch = args.patch !== null && typeof args.patch === 'object' ? args.patch : {}
          const written = await context.writeProjectState(dir, patch)
          return { ok: true, file: '.dsh/project.json', ...written, localOnly: true }
        }

        let text = args.content
        if (args.file === 'agents' && (text === undefined || text.trim() === '')) {
          const grown = await context.generateAgentsDoc(dir)
          text = grown.content
        }
        if (args.file === 'handoff' && (text === undefined || text.trim() === '')) {
          const info = args.handoff !== null && typeof args.handoff === 'object' ? args.handoff : {}
          const origin = await git.originSlug(dir).catch(() => null)
          const state = await git.status(dir).catch(() => null)
          text = context.generateHandoffDoc({
            title: info.goal ?? origin?.name ?? 'project',
            slug: origin === null ? null : `${origin.owner}/${origin.name}`,
            repository: origin === null ? null : `${origin.owner}/${origin.name}`,
            branch: state?.branch ?? null,
            head: state?.head ?? null,
            ...info,
          })
        }
        if (typeof text !== 'string' || text.trim() === '') {
          return { ok: false, reason: 'nothing to write: pass content, or a handoff object, or omit both for a generated document' }
        }

        const written = await context.writeContextFile(dir, args.file, text, {
          policy: args.policy,
          overwrite: args.overwrite === true,
        })
        return written
      },
    })

    // ───────────────────────── audit, dependencies, secrets ─────────────────────────

    tool({
      name: 'audit_repo',
      description:
        'Score a repository against the hygiene checklist: README, licence, gitignore, AGENTS.md, CI, security policy, templates, CODEOWNERS, automation, tests, committed secrets, branch protection, vulnerability alerts. Local checks run with no network; remote checks need a token. A remote check that could not run is reported as unknown, never as passed.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          remote: { type: 'boolean', description: 'Also evaluate the remote checks. Default true when an account is stored.' },
          full: { type: 'boolean', description: 'Return every check instead of only the failures.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        const built = await client()
        const wantRemote = args.remote !== false && built.account !== null
        const audit = await scan.auditRepository(dir, wantRemote ? built.http : null, null)
        if (audit.ok !== true) return audit
        return {
          ok: audit.score >= 70,
          score: audit.score,
          passed: audit.passed,
          total: audit.total,
          slug: audit.slug,
          failing: audit.failed,
          unknown: audit.unknown,
          remoteAvailable: audit.remote.available === true,
          remoteReason: audit.remote.error ?? null,
          checks: (args.full === true ? [...audit.checks, ...audit.remoteChecks] : [...audit.checks, ...audit.remoteChecks].filter((row) => row.passed !== true)).map((row) => ({
            id: row.id,
            title: row.title,
            why: row.why,
            scope: row.scope,
            passed: row.passed,
            detail: row.detail,
          })),
          nextActions: [...audit.checks, ...audit.remoteChecks]
            .filter((row) => row.passed === false)
            .slice(0, 8)
            .map((row) => `${row.title} — ${row.detail}`),
        }
      },
    })

    tool({
      name: 'audit_secrets',
      description:
        'Scan the working tree and the commit history for credentials. Returns file, line, and a masked excerpt — never the secret itself. A hit in history means the value must be rotated, not just deleted, because the commit still holds it.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          history: { type: 'boolean', description: 'Also scan recent commits. Default true.' },
          maxCommits: { type: 'number', description: 'How many commits to walk. Default 100.' },
          maxFiles: { type: 'number', description: 'How many files to read. Default 3000.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        const tree = await scan.scanSecrets(dir, { maxFiles: Number(args.maxFiles ?? 3000) })
        const history = args.history !== false ? await scan.scanHistory(dir, { maxCommits: Number(args.maxCommits ?? 100) }) : null
        const clean = tree.clean === true && (history === null || history.hits.length === 0)
        return {
          ok: clean,
          clean,
          tree: { scannedFiles: tree.scannedFiles, findings: tree.findings, bySeverity: tree.bySeverity },
          history: history === null ? { skipped: true } : { commitsScanned: history.commitsScanned, hits: history.hits },
          verdict: clean
            ? 'no credential pattern found in the tree or the scanned history'
            : 'credential material found — remove it, rotate the value, and rewrite history if it was pushed',
        }
      },
    })

    tool({
      name: 'deps_audit',
      description:
        'Inventory dependencies and run the package manager audit when one is available. Reports which tool ran, so an empty result from a tool that never ran is not mistaken for a clean bill of health.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          includeAlerts: { type: 'boolean', description: 'Also read GitHub vulnerability alerts. Default true when a token is stored.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        const deps = await scan.auditDependencies(dir, { timeoutMs: config.commandTimeoutMs })
        let alerts = null
        if (args.includeAlerts !== false) {
          const built = await client()
          const slug = await slugFromDir(dir)
          if (built.account !== null && slug !== null) {
            alerts = await api.dependabotAlerts(built.http, slug, { state: 'open' }).catch((error) => ({ available: false, reason: error.message, alerts: [] }))
          }
        }
        return { ok: true, ...deps, alerts }
      },
    })

    // ───────────────────────── autonomous workflow ─────────────────────────

    tool({
      name: 'verify_local',
      description:
        'Run the project test, build, lint, or typecheck command and report the command, its exit code, and the tail of its output. Use it before claiming any change works. A project with no declared command returns a failure with the reason, not a pass.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          kind: { type: 'string', enum: ['test', 'build', 'lint', 'typecheck'], description: 'Which declared command to run. Default test.' },
          command: { type: 'string', description: 'Override the command entirely.' },
          timeoutSeconds: { type: 'number', description: 'Default 600.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        const verification = await dev.verify(dir, {
          kind: args.kind ?? 'test',
          command: args.command,
          timeoutMs: (Number(args.timeoutSeconds ?? config.commandTimeoutMs / 1000) * 1000),
          signal: exec?.signal,
          tailLines: config.outputTailLines,
        })
        return verification
      },
    })

    tool({
      name: 'verify_remote',
      description:
        'Confirm what actually happened on GitHub for a pushed commit: find the workflow run for that sha, wait for it to complete, and report its conclusion. Without a workflow it says so; it never reports a push as a passed build.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          sha: { type: 'string', description: 'Commit sha that was pushed. Defaults to the current HEAD of dir.' },
          dir: { type: 'string' },
          timeoutSeconds: { type: 'number', description: 'Maximum wait for the run. Default 900.' },
          withLogs: { type: 'boolean', description: 'Fetch failing job logs. Default true.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http } = await authed()
        const dir = dirOf(args.dir, exec)
        const slug = args.repo ?? (await slugFromDir(dir))
        let sha = args.sha
        if (typeof sha !== 'string' || sha === '') {
          const head = await git.g(dir, ['rev-parse', 'HEAD'])
          sha = head.stdout.trim()
        }
        const verified = await dev.verifyRemote(http, slug, sha, {
          timeoutMs: (Number(args.timeoutSeconds ?? config.ciTimeoutMs / 1000) * 1000),
          pollMs: config.ciPollMs,
          signal: exec?.signal,
        })
        const result = { ...verified, slug, sha }
        if (verified.ok !== true && args.withLogs !== false && (verified.failingJobs ?? []).length > 0) {
          result.logs = await dev.failureLog(http, slug, { failingJobs: verified.failingJobs, limit: 2 })
        }
        result.verdict = verified.ok === true
          ? `the workflow for ${String(sha).slice(0, 7)} completed green on GitHub`
          : verified.state === 'noWorkflow'
            ? 'no workflow run exists for this commit, so there is no remote build result'
            : `the remote result for ${String(sha).slice(0, 7)} is ${verified.state}`;
        return result
      },
    })

    tool({
      name: 'code_review',
      description:
        'Read the pending or committed diff and report what a reviewer must check: removed assertions, skipped tests, focused tests, swallowed errors, debug output, secrets, CI changes, dependency changes. It reports observations with file references, not a verdict about correctness.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          from: { type: 'string', description: 'Base ref for a range review.' },
          to: { type: 'string', description: 'Head ref for a range review.' },
          cached: { type: 'boolean', description: 'Review only the staged changes.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        return dev.reviewDiff(dir, { from: args.from, to: args.to, cached: args.cached === true })
      },
    })

    tool({
      name: 'preflight',
      description:
        'Check that a repository can be worked on and pushed before starting a long task: git present, remote configured, branch attached, test command declared. Answering this first is what stops a long run from failing at the push.',
      parameters: {
        type: 'object',
        properties: { dir: { type: 'string' } },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        return dev.preflight(dir)
      },
    })

    // ───────────────────────── long-term maintenance ─────────────────────────

    tool({
      name: 'task_register',
      description:
        'Register a project for long-term maintenance: its root, its GitHub repository, which routines to run, and how often. The entry records the real test command and language it found, so later runs do not have to rediscover them.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'Project root. Defaults to the session working directory.' },
          repo: { type: 'string', description: '"owner/repo". Defaults to the origin remote.' },
          routines: {
            type: 'array',
            items: { type: 'string', enum: tasks.ROUTINES.map((row) => row.id) },
            description: 'Which routines to run. Default ["health", "secrets"].',
          },
          intervalHours: { type: 'number', description: 'How often the project is due for a check. Default 24.' },
          account: { type: 'string', description: 'GitHub account to use for this project.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        const slug = args.repo ?? (await slugFromDir(dir).catch(() => null))
        const entry = await registry.add(dir, {
          slug: slug ?? undefined,
          routines: args.routines,
          intervalHours: args.intervalHours,
          account: args.account,
        })
        return { ok: true, project: entry, message: `registered ${entry.slug ?? entry.name} for ${(entry.routines ?? []).join(', ') || 'no routines'} every ${entry.intervalHours}h` }
      },
    })

    tool({
      name: 'task_run',
      description:
        'Run the maintenance routines for registered projects and record the outcome in the journal. `dueOnly` runs only the projects whose interval has elapsed, which is what a scheduled task should use.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'Run routines for one project only.' },
          dueOnly: { type: 'boolean', description: 'Skip projects that were checked recently. Default true.' },
          routines: { type: 'array', items: { type: 'string' }, description: 'Override the routines for this run.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const built = await client()
        const http = built.account === null ? null : built.http

        if (typeof args.dir === 'string' && args.dir !== '') {
          const dir = dirOf(args.dir, exec)
          const entry = (await registry.get(dir)) ?? (await registry.add(dir))
          const project = Array.isArray(args.routines) ? { ...entry, routines: args.routines } : entry
          const result = await tasks.runProject(project, { registry, http, now: Date.now() })
          return { ok: result.status !== 'failed', ...result, account: built.account?.login ?? null }
        }

        const result = await tasks.runDueProjects({ registry, http, dueOnly: args.dueOnly !== false })
        return { ...result, account: built.account?.login ?? null }
      },
    })

    tool({
      name: 'task_list',
      description: 'List registered projects with their routines, intervals, and last check, plus the maintenance journal and which projects are overdue.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'Report one project.' },
          journalLimit: { type: 'number', description: 'How many journal entries to return. Default 10.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        if (typeof args.dir === 'string' && args.dir !== '') {
          const dir = dirOf(args.dir, exec)
          const entry = await registry.get(dir)
          const journal = await registry.journal({ root: dir, limit: Number(args.journalLimit ?? 10) })
          return { ok: entry !== null, project: entry, journal: journal.entries, reason: entry === null ? 'this project is not registered' : null }
        }
        const list = await registry.list()
        const stale = await registry.stale()
        const journal = await registry.journal({ limit: Number(args.journalLimit ?? 10) })
        return {
          ok: true,
          count: list.projects.length,
          projects: list.projects,
          stale: stale.stale,
          journal: journal.entries,
          routines: tasks.ROUTINES,
        }
      },
    })

    tool({
      name: 'task_unregister',
      description: 'Stop maintaining a project: removes its registry entry. Files on disk and GitHub are untouched.',
      parameters: {
        type: 'object',
        properties: { dir: { type: 'string', description: 'Project root. Defaults to the session working directory.' } },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        const result = await registry.remove(dir)
        return { ok: result.removed === 1, ...result, reason: result.removed === 0 ? `${dir} was not registered` : null }
      },
    })

    tool({
      name: 'task_prompt',
      description: 'Build the instruction to give a scheduled maintenance session, with the real project list and which ones are due already filled in. Use it to create or refresh the recurring task.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        const prompt = await tasks.maintenancePrompt({ registry })
        return { ok: true, prompt }
      },
    })

    // ───────────────────────── wiki, projects, signing, environment ─────────────────────────

    tool({
      name: 'wiki',
      description:
        'Read, list, or write a repository wiki. A wiki is a separate git repository with no REST write endpoint, so a write here is a real commit pushed to the wiki remote and confirmed against it. A page is a Markdown file named after its title, with spaces replaced by dashes.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string', description: '"owner/repo". Defaults to the current directory origin.' },
          action: { type: 'string', enum: ['list', 'read', 'write'], description: 'Default list.' },
          page: { type: 'string', description: 'Page title, such as "Home" or "Getting Started".' },
          content: { type: 'string', description: 'Markdown content for action write.' },
          message: { type: 'string', description: 'Commit message for action write.' },
          overwrite: { type: 'boolean', description: 'Replace an existing page. Without it a differing page is refused.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http, account } = await authed()
        const slug = args.repo ?? (await slugFromDir(dirOf(undefined, exec)))
        const token = account?.token

        if (args.action === 'read') {
          if (typeof args.page !== 'string' || args.page === '') return { ok: false, reason: 'page is required for action read' }
          const page = await extra.readWikiPage(slug, args.page, { token, mode: 'clone' })
          return { ok: page.found === true, ...page, url: extra.wikiPageUrl(slug, args.page) }
        }
        if (args.action === 'write') {
          if (typeof args.page !== 'string' || args.page === '') return { ok: false, reason: 'page is required for action write' }
          if (typeof args.content !== 'string') return { ok: false, reason: 'content is required for action write' }
          const identity = await identityFor(dirOf(undefined, exec), account)
          const written = await extra.writeWikiPage(slug, args.page, args.content, {
            token,
            overwrite: args.overwrite === true,
            message: args.message,
            identity,
            login: account?.login,
            userId: account?.id,
            createIfMissing: true,
          })
          return written
        }

        try {
          const listed = await extra.listWikiPages(slug, { token })
          return { ok: true, slug, ...listed }
        } catch (error) {
          // No wiki repository yet is a state to report, not a failure to hide.
          return { ok: false, slug, exists: false, reason: error.message, hint: 'create the first page in the browser, then this works' }
        }
      },
    })

    tool({
      name: 'projects',
      description:
        'Read a repository\'s Projects v2, or add an issue or pull request to one and set a field on it. Every id used by a mutation is resolved by a query first, and adding an item that is already present is reported as such rather than as an error.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          action: { type: 'string', enum: ['list', 'add-item', 'set-field'], description: 'Default list.' },
          projectId: { type: 'string', description: 'Project node id, from action list.' },
          number: { type: 'number', description: 'Issue or pull request number to add.' },
          kind: { type: 'string', enum: ['issue', 'pull'], description: 'Whether the number names an issue or a pull request. Default issue.' },
          itemId: { type: 'string', description: 'Project item id, for action set-field.' },
          fieldId: { type: 'string', description: 'Field id, for action set-field.' },
          fieldValue: { type: 'string', description: 'Value: an option id for a single-select field, or the text/number/date itself.' },
          dataType: { type: 'string', description: 'Field data type: single-select (default), text, number, date, iteration.' },
          projectNumber: { type: 'number', description: 'Resolve projectId from this project number instead of passing it.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { http } = await authed()
        const slug = args.repo ?? (await slugFromDir(dirOf(undefined, exec)))

        if (args.action === 'add-item') {
          if (typeof args.number !== 'number') return { ok: false, reason: 'number is required for action add-item' }
          const projectId = args.projectId ?? (await resolveProjectId(http, slug, args.projectNumber))
          if (projectId === null) return { ok: false, reason: 'projectId or projectNumber is required' }
          const content = await extra.contentNodeId(http, slug, args.number, args.kind ?? 'issue')
          const added = await extra.addItemToProject(http, projectId, content.id)
          return { ...added, content: { number: content.number, title: content.title } }
        }
        if (args.action === 'set-field') {
          return extra.setProjectItemField(http, {
            projectId: args.projectId ?? (await resolveProjectId(http, slug, args.projectNumber)),
            itemId: args.itemId,
            fieldId: args.fieldId,
            value: args.fieldValue,
            dataType: args.dataType,
          })
        }
        const listed = await extra.listProjectsV2(http, slug)
        return { ...listed, slug }
      },
    })

    tool({
      name: 'signing_status',
      description:
        'Report whether this repository signs commits and whether a usable signing key exists on this machine, plus what to configure if not. The plugin never generates or holds a signing key: a key in its hands could sign anything it was asked to.',
      parameters: {
        type: 'object',
        properties: { dir: { type: 'string' } },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const dir = dirOf(args.dir, exec)
        return extra.signingStatus(dir)
      },
    })

    tool({
      name: 'environment_status',
      description:
        'Report whether this machine can reach GitHub and through what: a proxy in the environment, git URL rewrites, ssh public keys, the git and ssh versions, and whether the API actually answers. Answering this before a long run is what stops it from failing at the push.',
      parameters: {
        type: 'object',
        properties: { checkNetwork: { type: 'boolean', description: 'Also probe the GitHub API. Default true.' } },
        additionalProperties: false,
      },
      async execute(args) {
        return extra.environmentStatus({ checkNetwork: args.checkNetwork !== false })
      },
    })

    tool({
      name: 'credentials_handoff',
      description: 'Status by default. Only after explicit approval, action run creates a NEW private test repository with a CI workflow, issue, PR and release. No token file. Never run as part of ordinary login.',
      parameters: {type:'object',properties:{
        action:{type:'string',enum:['status','run']},
        account:{type:'string'},
        confirmAccount:{type:'string',description:'For run only, repeat the authorized account name.'}
      },additionalProperties:false},
      async execute(args,exec) {
        if (args.action !== 'run') return {ok:true,mode:'private-pipe',writesTokenFile:false}
        if (!args.account || args.confirmAccount !== args.account) return {ok:false,status:'confirmation-required'}
        const {account} = await authed({account:args.account})
        if (account.host !== 'github.com' || account.login !== args.account) return {ok:false,status:'account-mismatch'}
        return runAcceptance(account,exec?.signal)
      },
    })

    // ───────────────────────── plugin self-management ─────────────────────────

    tool({
      name: 'plugin_upgrade',
      description:
        'Report how this bundle is installed, whether a newer version exists, and the exact steps to upgrade or roll back. It never rewrites the profile itself: the profile manifest is owned by the plugin manager, and a hand-written edit is what breaks a DSH boot.',
      parameters: {
        type: 'object',
        properties: {
          checkRemote: { type: 'boolean', description: 'Also ask npm for the latest published version. Default false.' },
        },
        additionalProperties: false,
      },
      async execute(args) {
        const manifest = await readFile(new URL('./package.json', import.meta.url), 'utf8')
          .then((text) => JSON.parse(text))
          .catch(() => null)
        const own = {
          name: manifest?.name ?? 'dsh-github',
          version: manifest?.version ?? 'unknown',
          engines: manifest?.engines ?? null,
          private: manifest?.private === true,
        }

        // Where this copy actually came from, read from the installed path.
        let installPath = null
        try {
          installPath = new URL('.', import.meta.url).pathname
          if (process.platform === 'win32') installPath = installPath.replace(/^\//, '')
        } catch {
          installPath = null
        }

        let remote = null
        if (args.checkRemote === true && own.private !== true) {
          try {
            const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(own.name)}/latest`, {
              headers: { accept: 'application/json' },
              signal: AbortSignal.timeout(15_000),
            })
            if (response.ok) {
              const payload = await response.json()
              remote = { latest: payload.version ?? null, publishedAt: payload.time ?? null }
            } else {
              remote = { error: `registry answered HTTP ${response.status}` }
            }
          } catch (error) {
            remote = { error: error?.cause?.code ?? error?.message ?? String(error) }
          }
        }

        return {
          ok: true,
          installed: own,
          installPath,
          remote,
          upgrade:
            remote?.latest !== undefined && remote?.latest !== null && remote.latest !== own.version
              ? {
                  available: true,
                  from: own.version,
                  to: remote.latest,
                  steps: [
                    `plugin_manager action: install_bundle target: ${own.name}@${remote.latest}`,
                    `plugin_manager action: set_plugin target: include:${own.name} enabled: false`,
                    `plugin_manager action: set_plugin target: include:${own.name} enabled: true`,
                    `github_plugin_info   # confirm the new version is live`,
                  ],
                }
              : { available: false, note: 'this is the newest version this check can see' },
          localDevelopment: {
            steps: [
              'edit the source in the linked directory',
              'call plugin_manager set_plugin on this entry twice (disable then enable) to reload the Host half',
              'github_plugin_info to confirm the version and configuration the running Host sees',
            ],
            note: 'a bundle installed from a directory is linked, so the running Host reads the edited files after a reload',
          },
          rollback: {
            steps: [
              'plugin_manager action: install_bundle target: <the previous version spec>',
              'or plugin_manager action: set_plugin enabled: false to disable without removing',
            ],
            note: 'never edit the profile package.json or cordis.patch.yml by hand; a bad edit is what prevents DSH from starting',
          },
          tests: {
            all: 'npm test',
            note: 'run these in the source directory before reporting an upgrade as working',
          },
        }
      },
    })

    tool({
      name: 'plugin_info',
      description:
        'Report this plugin\'s state: version, configuration, whether an account is stored, which routines are declared, and how many tools it registered. Use it to answer "is the plugin working" without guessing.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        const manifest = await readFile(new URL('./package.json', import.meta.url), 'utf8').then((text) => JSON.parse(text)).catch(() => null)
        const list = accounts === null ? { accounts: [], defaultLogin: null } : await accounts.list()
        return {
          ok: true,
          name: manifest?.name ?? 'dsh-github',
          version: manifest?.version ?? 'unknown',
          description: manifest?.description ?? null,
          config: { ...config, defaultAccount: config.defaultAccount === '' ? null : config.defaultAccount },
          credentialsAvailable: accounts !== null,
          accounts: list.accounts.map((row) => ({ login: row.login, host: row.host, scopes: row.scopes, default: row.default })),
          defaultAccount: list.defaultLogin,
          routines: tasks.ROUTINES.map((row) => ({ id: row.id, title: row.title, needsToken: row.needsToken })),
          registeredProjects: (await registry.list()).projects.length,
          toolPrefix: PREFIX,
          transport: 'GitHub REST v3 and GraphQL v4 over fetch; VCS through the git CLI',
          storage: 'Windows: GCM reference only. Device: DSH credential store.',
          defaultLoginMethod: process.platform === 'win32' && !config.oauthClientId ? 'gcm' : 'device',
          gcmAvailable: windowsProvider() !== null,
          /**
           * Which OAuth application a new login would authorise, and what a login
           * with the configured default preset would receive. Answering this from
           * `plugin_info` means the question can be asked without starting a flow.
           */
          loginIdentity: {
            method: "device",
            ...describeLoginIdentity({
              clientId: config.oauthClientId === '' ? undefined : config.oauthClientId,
              scopes: SCOPE_PRESETS[config.scopePreset] ?? DEFAULT_SCOPES,
            }),
            preset: config.scopePreset,
            workflowPresetNeeded: SCOPE_PRESET_FOR_WORKFLOWS,
          },
        }
      },
    })

    disposers.push(ctx.systemPrompt.section({ name: 'dsh-github-policy', order: 120, text: () => policyText(config) }))

    return () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose?.()
        } catch (error) {
          ctx.logger?.warn?.('dsh-github: a registration failed to dispose: %s', String(error))
        }
      }
    }
  })
}

/**
 * Make a tool value survive the JSON boundary.
 *
 * A `NaN` or an infinity becomes `null` with a companion note, an `undefined`
 * object member is dropped, an `undefined` array member becomes `null`, and a
 * function or symbol becomes a string. The result is always lossless JSON, so a
 * tool can never fail with "value is not lossless JSON" after doing real work.
 *
 * @param {unknown} value
 * @param {string} toolName for the warning path
 * @param {number} depth guard against a cyclic structure
 */
function toLossless(value, toolName, depth = 0) {
  if (depth > 24) return null
  if (value === null || value === undefined) return value === undefined ? null : null
  const kind = typeof value
  if (kind === 'string' || kind === 'boolean') return value
  if (kind === 'number') return Number.isFinite(value) ? value : null
  if (kind === 'bigint') return String(value)
  if (kind === 'function' || kind === 'symbol') return String(value)
  if (Array.isArray(value)) return value.map((entry) => toLossless(entry, toolName, depth + 1))
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Error) return { error: redact(value.message), name: value.name }

  const out = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue
    out[key] = toLossless(entry, toolName, depth + 1)
  }
  return out
}

/**
 * Resolve a Projects v2 node id from a project number, or return null.
 *
 * A project number is what a human reads in the URL; a node id is what a mutation
 * needs. Asking for the id rather than making the caller copy it is the
 * difference between a usable tool and one that requires a GraphQL explorer.
 */
async function resolveProjectId(http, slug, projectNumber) {
  if (typeof projectNumber !== 'number') return null
  const listed = await extra.listProjectsV2(http, slug, { limit: 50 })
  const found = listed.projects.find((project) => project.number === projectNumber)
  return found?.id ?? null
}

/** Resolve the GitHub slug for a directory, or throw with a usable message. */
async function slugFromDir(dir) {
  if (typeof dir !== 'string' || dir === '') {
    throw new Error('no repository was named and no working directory was given')
  }
  const origin = await git.originSlug(dir).catch(() => null)
  if (origin === null) {
    throw new Error(`no GitHub origin remote found in ${dir}; pass repo as "owner/repo"`)
  }
  return `${origin.owner}/${origin.name}`
}

/** Content type for a release asset, by extension. */
function contentTypeFor(name) {
  const ext = String(name).toLowerCase().slice(String(name).lastIndexOf('.'))
  const map = {
    '.zip': 'application/zip',
    '.tar': 'application/x-tar',
    '.gz': 'application/gzip',
    '.tgz': 'application/gzip',
    '.bz2': 'application/x-bzip2',
    '.xz': 'application/x-xz',
    '.7z': 'application/x-7z-compressed',
    '.exe': 'application/vnd.microsoft.portable-executable',
    '.msi': 'application/x-msi',
    '.dmg': 'application/x-apple-diskimage',
    '.deb': 'application/vnd.debian.binary-package',
    '.rpm': 'application/x-rpm',
    '.apk': 'application/vnd.android.package-archive',
    '.jar': 'application/java-archive',
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.json': 'application/json',
    '.sha256': 'text/plain',
    '.sig': 'application/pgp-signature',
  }
  return map[ext] ?? 'application/octet-stream'
}

/**
 * Turn any tool value into readable text.
 *
 * The default renderer: a string is returned as-is, everything else is
 * pretty-printed JSON. Tools that return a `message` get that message first, so
 * the model reads the conclusion before the detail.
 */
function renderText(value) {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return '(no result)'
  const head = typeof value.message === 'string' && value.message !== '' ? `${value.message}\n\n` : ''
  try {
    return `${head}${JSON.stringify(value, null, 2)}`
  } catch {
    return `${head}${String(value)}`
  }
}

export const name = 'dsh-github'

/**
 * Declared services. `credentials` and `tools` are required: without them the
 * plugin cannot store a token or register a tool, and starting a half-working
 * entry is worse than reporting the dependency.
 */
export const inject = ['tools', 'credentials', 'systemPrompt']

export { normalizeConfig, policyText, DEFAULTS }
