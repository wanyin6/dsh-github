import { githubFetch } from './network.js'
/**
 * GitHub transport: one place that knows how to talk to api.github.com.
 *
 * Design rules that the rest of the plugin depends on:
 *  - No `gh` CLI. Everything goes through `fetch`, so a machine without GitHub
 *    CLI (this one) still has full API access.
 *  - No token ever appears in a return value, an error message, or a log line.
 *    `redact()` is applied to every string that leaves this module.
 *  - Rate limits are a normal state, not an exception. A 403 that carries
 *    `x-ratelimit-remaining: 0` resolves to a structured quota error so the
 *    caller can report "quota exhausted until <time>" instead of "403".
 *  - Retries are bounded and only for idempotent methods, so a retried POST can
 *    never create two repositories.
 */

/** REST base for a host; GitHub Enterprise Server uses `/api/v3`. */
export function apiBase(host = 'github.com') {
  return host === 'github.com' || host === 'api.github.com'
    ? 'https://api.github.com'
    : `https://${host}/api/v3`
}

/** GraphQL endpoint for a host. */
export function graphqlBase(host = 'github.com') {
  return host === 'github.com' || host === 'api.github.com'
    ? 'https://api.github.com/graphql'
    : `https://${host}/api/graphql`
}

/** Anything that looks like a credential is masked before it can be echoed. */
export function redact(text) {
  if (typeof text !== 'string') return text
  return text
    .replace(/gh[pousr]_[A-Za-z0-9]{16,}/g, 'gh*_***REDACTED***')
    .replace(/github_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_***REDACTED***')
    .replace(/AKIA[0-9A-Z]{16}/g, 'AKIA***REDACTED***')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '***PRIVATE KEY REDACTED***')
    .replace(/(Authorization:\s*)(\S+)/gi, '$1***REDACTED***')
    .replace(/(token[=:\s]+)([A-Za-z0-9_\-]{20,})/gi, '$1***REDACTED***')
}

/**
 * Apply `redact` to every string in a value, keeping its shape.
 *
 * Needed for response bodies and anything else that is echoed back wholesale: a
 * single top-level `redact` on the JSON text would have to stringify the value
 * and lose its structure, which callers do branch on.
 *
 * @param {unknown} value
 * @param {number} depth guard against a cyclic or absurdly deep structure
 */
export function redactDeep(value, depth = 0) {
  if (depth > 12) return null
  if (typeof value === 'string') return redact(value)
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map((entry) => redactDeep(entry, depth + 1))
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      // A key that names a secret is dropped rather than masked: the name is the
      // hint an attacker needs, and the value is unusable without it.
      if (/^(access_token|refresh_token|device_code|user_code|token|password|secret|authorization)$/i.test(key)) {
        out[key] = '***REDACTED***'
        continue
      }
      out[key] = redactDeep(entry, depth + 1)
    }
    return out
  }
  return null
}

/** Error carrying the HTTP facts the caller branches on. */
export class GitHubError extends Error {
  constructor(message, details = {}) {
    super(redact(message))
    this.name = 'GitHubError'
    this.status = details.status ?? null
    this.docsUrl = redact(details.docsUrl ?? '') || null
    this.rateLimit = details.rateLimit ?? null
    /**
     * The response body is echoed back to callers, and GitHub can echo a rejected
     * credential inside it ("bad credentials for ghp_…"). Redacting the whole
     * structure here is what keeps that from reaching a tool result, a log, or
     * the conversation.
     */
    this.body = redactDeep(details.body ?? null)
    this.method = details.method ?? null
    this.path = redact(details.path ?? '') || null
  }

  /** A quota exhaustion, as opposed to a real refusal. */
  get isRateLimit() {
    return this.rateLimit !== null && this.rateLimit.remaining === 0
  }

  /** Nothing was found at that address. */
  get isNotFound() {
    return this.status === 404
  }
}

/**
 * Parse the rate-limit headers. GitHub sends them on every response, including
 * 200s, which is what lets `github_account_status` report quota for free.
 */
export function parseRateLimit(headers) {
  const number = (name) => {
    const raw = headers.get(name)
    if (raw === null || raw === '') return null
    const value = Number(raw)
    return Number.isFinite(value) ? value : null
  }
  const remaining = number('x-ratelimit-remaining')
  if (remaining === null) return null
  const resetSeconds = number('x-ratelimit-reset')
  const used = number('x-ratelimit-used')
  const limit = number('x-ratelimit-limit')
  return {
    limit,
    remaining,
    used,
    resetAt: resetSeconds === null ? null : new Date(resetSeconds * 1000).toISOString(),
    resetInSeconds: resetSeconds === null ? null : Math.max(0, resetSeconds - Math.floor(Date.now() / 1000)),
    resource: headers.get('x-ratelimit-resource') ?? null,
  }
}

/** `Link: <url>; rel="next"` → `{ next: url }`. */
export function parseLink(header) {
  const out = {}
  if (typeof header !== 'string' || header === '') return out
  for (const part of header.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="([^"]+)"/.exec(part.trim())
    if (match !== null) out[match[2]] = match[1]
  }
  return out
}

/**
 * Sleep that honours an AbortSignal, so a cancelled tool does not hang.
 *
 * The rejection is marked `cancelled: true` rather than only described in its
 * message; a caller that catches it must be able to branch on the fact without
 * string matching, and an unmarked rejection is what made a cancelled login
 * escape the state machine as a thrown error.
 */
export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const abortWith = () => {
      const error = new GitHubError('cancelled', { status: null })
      error.cancelled = true
      reject(error)
    }
    if (signal?.aborted === true) {
      abortWith()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      abortWith()
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/** Methods safe to retry without risking a duplicate side effect. */
const IDEMPOTENT = new Set(['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'])

/**
 * A GitHub client bound to one token and one host.
 *
 * One instance per operation: `resolve()` reads the credential at each call, so
 * a re-login in another window reaches the next tool call without a restart.
 */
export class GitHubHttp {
  /**
   * @param {{token: string|null, host?: string, userAgent?: string,
   *          timeoutMs?: number, maxRetries?: number, etagCache?: Map,
   *          onQuota?: (quota: object) => void, baseUrl?: string}} options
   */
  constructor(options = {}) {
    this.token = options.token ?? null
    this.host = options.host ?? 'github.com'
    this.userAgent = options.userAgent ?? 'dsh-github/0.1.0'
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.maxRetries = options.maxRetries ?? 3
    this.etagCache = options.etagCache ?? new Map()
    this.onQuota = options.onQuota ?? null
    this.baseUrl = options.baseUrl ?? apiBase(this.host)
    /** Last quota seen, updated on every response. */
    this.quota = null
  }

  /** Whether this client can make authenticated calls. */
  get authenticated() {
    return typeof this.token === 'string' && this.token !== ''
  }

  /** Headers for one request. The token is attached here and nowhere else. */
  headers(extra = {}) {
    const headers = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': this.userAgent,
      ...extra,
    }
    if (this.authenticated) headers.authorization = `Bearer ${this.token}`
    return headers
  }

  /**
   * Perform one request with retries, quota detection, and conditional caching.
   *
   * @param {'GET'|'POST'|'PUT'|'PATCH'|'DELETE'|'HEAD'} method
   * @param {string} path absolute URL or `/`-rooted API path
   * @param {{query?: Record<string, string|number|boolean|undefined>,
   *          body?: unknown, signal?: AbortSignal, headers?: Record<string,string>,
   *          raw?: boolean, cache?: boolean}} options
   * @returns {Promise<{data: any, status: number, headers: Headers, quota: object|null, fromCache: boolean}>}
   */
  async request(method, path, options = {}) {
    const url = this.url(path, options.query)
    if (this.authenticated) {
      const origin = new URL(url).origin
      const base = new URL(this.baseUrl).origin
      if (origin !== base && !(base === 'https://api.github.com' && origin === 'https://uploads.github.com')) {
        throw new GitHubError('Refusing cross-origin authenticated request', {status:null})
      }
    }
    // ETag cache is honoured for GET only; a stale read is better than a 304 loop.
    const cached = method === 'GET' && options.cache !== false ? this.etagCache.get(url) : undefined
    const headers = this.headers(options.headers)
    if (cached !== undefined) headers['if-none-match'] = cached.etag

    let attempt = 0
    let lastError = null
    const retryable = IDEMPOTENT.has(method)

    while (attempt <= this.maxRetries) {
      attempt += 1
      let response
      try {
        response = await this.fetchOnce(url, method, headers, options)
      } catch (error) {
        lastError = error
        if (!retryable || attempt > this.maxRetries) throw error
        await sleep(backoff(attempt), options.signal)
        continue
      }

      const quota = parseRateLimit(response.headers)
      if (quota !== null) {
        this.quota = quota
        this.onQuota?.(quota)
      }

      if (response.status === 304 && cached !== undefined) {
        return { data: cached.data, status: 304, headers: response.headers, quota, fromCache: true }
      }

      if (response.ok) {
        const data = options.raw === true ? response : await readBody(response)
        if (method === 'GET' && response.headers.get('etag') !== null && options.raw !== true) {
          this.etagCache.set(url, { etag: response.headers.get('etag'), data })
          if (this.etagCache.size > 500) this.etagCache.delete(this.etagCache.keys().next().value)
        }
        return { data, status: response.status, headers: response.headers, quota, fromCache: false }
      }

      const body = await readBody(response, true)

      // 403 + zero remaining is a quota wall, not a permission problem.
      if (response.status === 403 && quota !== null && quota.remaining === 0) {
        throw new GitHubError(quotaMessage(quota), {
          status: 403,
          rateLimit: quota,
          body,
          method,
          path: url,
        })
      }

      // Secondary rate limit / abuse detection: GitHub asks for a wait.
      const retryAfter = Number(response.headers.get('retry-after') ?? '')
      if ((response.status === 429 || response.status === 403) && Number.isFinite(retryAfter) && retryAfter > 0) {
        if (retryable && attempt <= this.maxRetries) {
          await sleep(Math.min(retryAfter, 60) * 1000, options.signal)
          continue
        }
      }

      if (response.status >= 500 && retryable && attempt <= this.maxRetries) {
        await sleep(backoff(attempt), options.signal)
        continue
      }

      throw new GitHubError(apiMessage(response.status, body, method, url), {
        status: response.status,
        docsUrl: typeof body?.documentation_url === 'string' ? body.documentation_url : null,
        rateLimit: quota,
        body,
        method,
        path: url,
      })
    }

    throw lastError ?? new GitHubError('request failed after retries', { method, path: url })
  }

  /** One fetch, with timeout and abort wiring. */
  async fetchOnce(url, method, headers, options) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    const onAbort = () => controller.abort()
    options.signal?.addEventListener?.('abort', onAbort, { once: true })

    const init = { method, headers, signal: controller.signal, redirect: 'follow' }
    if (options.body !== undefined) {
      const binary = options.body instanceof Uint8Array
      init.body = binary || typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
      if (!binary && typeof options.body !== 'string') headers['content-type'] = 'application/json'
    }

    try {
      const response = await githubFetch(url, init)
      return response
    } catch (error) {
      if (controller.signal.aborted) {
        throw new GitHubError(
          options.signal?.aborted === true ? 'cancelled' : `request timed out after ${this.timeoutMs}ms`,
          { method, path: url },
        )
      }
      throw new GitHubError(`network error: ${describeNetworkError(error)}`, { method, path: url })
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener?.('abort', onAbort)
    }
  }

  /** Build an absolute URL from a path and a query object. */
  url(path, query) {
    const base = /^https?:\/\//i.test(path) ? path : `${this.baseUrl}${path.startsWith('/') ? '' : '/'}${path}`
    if (query === undefined) return base
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue
      search.set(key, String(value))
    }
    const text = search.toString()
    return text === '' ? base : `${base}${base.includes('?') ? '&' : '?'}${text}`
  }

  /** GET that follows `Link: rel="next"` up to `maxPages`. */
  async paginate(path, options = {}) {
    const maxPages = options.maxPages ?? 10
    const items = []
    let next = this.url(path, options.query)
    let pages = 0
    const meta = []
    while (typeof next === 'string' && next !== '' && pages < maxPages) {
      const result = await this.request('GET', next, options)
      pages += 1
      const data = result.data
      if (Array.isArray(data)) items.push(...data)
      else if (data !== null && typeof data === 'object') items.push(data)
      meta.push({ status: result.status, quota: result.quota })
      next = parseLink(result.headers.get('link')).next
    }
    return { items, pages, meta, truncated: typeof next === 'string' && next !== '' }
  }

  /** GraphQL v4. Errors come back in a 200 body, so they are unwrapped here. */
  async graphql(query, variables = {}, options = {}) {
    const result = await this.request('POST', graphqlBase(this.host), {
      body: { query, variables },
      signal: options.signal,
    })
    const payload = result.data
    if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
      const first = payload.errors[0]
      throw new GitHubError(`GraphQL: ${String(first?.message ?? 'unknown error')}`, {
        status: 200,
        body: payload,
        rateLimit: result.quota,
      })
    }
    return payload?.data ?? {}
  }
}

/** Human sentence for a quota wall. */
export function quotaMessage(quota) {
  if (quota === null) return 'GitHub rate limit exhausted'
  const when = quota.resetAt === null ? 'later' : `${quota.resetAt} (in ${quota.resetInSeconds}s)`
  return `GitHub API quota exhausted: 0 of ${quota.limit ?? '?'} requests left for ${quota.resource ?? 'core'}; resets at ${when}`
}

/** Turn a response body into a readable API error message. */
function apiMessage(status, body, method, url) {
  const detail = typeof body?.message === 'string' ? body.message : ''
  const errors = Array.isArray(body?.errors)
    ? body.errors.map((entry) => (typeof entry === 'string' ? entry : entry?.message ?? JSON.stringify(entry))).join('; ')
    : ''
  const suffix = errors === '' ? '' : ` — ${errors}`
  return `GitHub ${method} ${url} → HTTP ${status}${detail === '' ? '' : `: ${detail}`}${suffix}`
}

/** Read a response body as JSON when possible, text otherwise. */
async function readBody(response, tolerateEmpty = false) {
  if (response.status === 204) return null
  let text
  try {
    text = await response.text()
  } catch {
    return null
  }
  if (text.trim() === '') return tolerateEmpty ? null : null
  try {
    return JSON.parse(text)
  } catch {
    return tolerateEmpty && response.ok !== true ? { message: redact(text.slice(0, 500)) } : text
  }
}

/** Exponential backoff with jitter, capped at 8s. */
function backoff(attempt) {
  const base = Math.min(8000, 400 * 2 ** (attempt - 1))
  return Math.round(base * (0.7 + Math.random() * 0.6))
}

/** Node fetch wraps the real reason in `cause`; unwrap it for the message. */
function describeNetworkError(error) {
  const cause = error?.cause
  const code = cause?.code ?? error?.code
  const message = cause?.message ?? error?.message ?? String(error)
  return code === undefined ? message : `${code} ${message}`
}

/**
 * Build a client from a resolved account. Kept here so every module goes
 * through the same construction path and the same quota reporter.
 */
export function clientFor(account, options = {}) {
  return new GitHubHttp({
    token: account?.token ?? null,
    host: account?.host ?? 'github.com',
    timeoutMs: options.timeoutMs,
    maxRetries: options.maxRetries,
    onQuota: options.onQuota,
  })
}
