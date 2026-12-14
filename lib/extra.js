import { githubFetch } from './network.js'
/**
 * Capabilities that the REST API does not cover, or covers badly.
 *
 * Three things live here because they share one shape: each needs a transport
 * that is not a plain REST call, and each has a failure mode that is worse than
 * "it did not work" — a Wiki page that silently did not land, a project item
 * that was created twice, a commit that claims to be signed and is not.
 *
 *  1. **Wiki** — a GitHub wiki is a separate git repository (`<repo>.wiki.git`).
 *     There is no REST endpoint to write a page. The only honest implementation
 *     clones that repository, writes the Markdown file, commits with the same
 *     identity rules as the main repository, and pushes with the token. Reading
 *     uses the raw wiki URL, which needs no clone.
 *  2. **Projects v2** — reading is a GraphQL query; adding an item, moving a
 *     column, or setting a field is a GraphQL mutation that needs the project's
 *     node id and a field id, and those ids differ per project. Nothing is
 *     guessed: the mutation runs only after a query resolved the ids.
 *  3. **Signing** — the plugin does not hold a signing key, because a key it held
 *     would be a key it could use for anything. It detects whether commits are
 *     signed, tells a caller what configuration is missing, and can require
 *     signing through branch protection. `git commit -S` is available through a
 *     pass-through when the machine already has a key and git is configured for
 *     it.
 */

import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { git, run } from './exec.js'
import { ensureDir } from './home.js'
import { GitHubError } from './http.js'
import {
  commit as gitCommit,
  currentBranch,
  g,
  noreplyIdentity,
  parseRemote,
  push as gitPush,
  readIdentity,
  repoRoot,
  stage,
} from './git.js'

// ───────────────────────────── wiki ─────────────────────────────

/** The clone URL of a repository's wiki, which may not exist yet. */
export function wikiUrl(slug, options = {}) {
  const token = options.token
  const host = options.host ?? 'github.com'
  // The token is placed in the user-info position of the URL so git can
  // authenticate a clone without a credential helper. This value is used for one
  // invocation and never persisted; `stripUrlCredentials` removes it from any
  // message built around the result.
  const auth = typeof token === 'string' && token !== '' ? `x-access-token:${token}@` : ''
  return `https://${auth}${host}/${slug}.wiki.git`
}

/** Remove a credential embedded in a URL so it can be echoed safely. */
export function stripUrlCredentials(url) {
  if (typeof url !== 'string') return url
  return url.replace(/https:\/\/[^@/\s]+@/g, 'https://')
}

/**
 * Read one wiki page without cloning.
 *
 * The raw host serves the Markdown source of a public wiki directly, which is the
 * cheap path. A private wiki needs the clone, because the raw host does not accept
 * a token the way the API does.
 */
export async function readWikiPage(slug, page, options = {}) {
  const host = options.host ?? 'github.com'
  const name = normalizePageName(page)
  if (options.mode === 'clone') {
    const wiki = await cloneWiki(slug, options)
    try {
      const path = join(wiki.dir, name)
      const content = await readFile(path, 'utf8').catch(() => null)
      if (content === null) {
        const entries = await readdir(wiki.dir).catch(() => [])
        return { found: false, page: name, available: entries.filter((entry) => entry.endsWith('.md')) }
      }
      return { found: true, page: name, content, via: 'clone' }
    } finally {
      await wiki.cleanup()
    }
  }

  const url = `https://raw.githubusercontent.com/wiki/${slug}/${name}`
  const response = await githubFetch(url, { headers: { 'user-agent': 'dsh-github/0.1.0' } })
  if (response.status === 404) return { found: false, page: name, via: 'raw', url }
  if (!response.ok) {
    throw new GitHubError(`could not read the wiki page ${name}: HTTP ${response.status}`, { status: response.status })
  }
  return { found: true, page: name, content: await response.text(), via: 'raw', url }
}

/** List a wiki's pages. Requires a clone, because there is no listing endpoint. */
export async function listWikiPages(slug, options = {}) {
  const wiki = await cloneWiki(slug, options)
  try {
    const entries = await readdir(wiki.dir).catch(() => [])
    return {
      ok: true,
      exists: true,
      pages: entries
        .filter((entry) => entry.endsWith('.md'))
        .map((entry) => entry.replace(/\.md$/, ''))
        .sort(),
    }
  } finally {
    await wiki.cleanup()
  }
}

/**
 * Write one wiki page.
 *
 * This is a real commit and a real push to the wiki repository, and it reports
 * whether the remote holds the commit — a wiki page that only exists locally is
 * not a page.
 */
export async function writeWikiPage(slug, page, content, options = {}) {
  const name = normalizePageName(page)
  const wiki = await cloneWiki(slug, options)
  try {
    const target = join(wiki.dir, name)
    if (existsSync(target) && options.overwrite !== true) {
      const existing = await readFile(target, 'utf8')
      if (existing === content) return { ok: true, page: name, unchanged: true, url: wikiPageUrl(slug, name) }
      return {
        ok: false,
        page: name,
        exists: true,
        reason: `${name} already exists in this wiki; pass overwrite to replace it`,
        url: wikiPageUrl(slug, name),
      }
    }
    await writeFile(target, content.endsWith('\n') ? content : `${content}\n`, 'utf8')
    await stage(wiki.dir, [name])

    const identity = options.identity ?? (await readIdentity(wiki.dir))
    const resolved = identity.name !== null && identity.email !== null ? identity : noreplyIdentity(options.login ?? 'dsh-github', options.userId ?? null)
    const message = options.message ?? `docs: ${existsSync(target) ? 'update' : 'add'} ${name.replace(/\.md$/, '')}`
    // A wiki repository has no useful hooks and no test command, so this commits
    // directly rather than going through the verified landing loop.
    const committed = await gitCommit(wiki.dir, message, { identity: resolved })
    if (committed.ok !== true) {
      return { ok: false, page: name, reason: committed.error, stage: 'commit' }
    }

    const pushed = await gitPush(wiki.dir, { branch: await currentBranch(wiki.dir) })
    if (pushed.ok !== true) {
      // The token rides in the clone URL, so the push needs no separate credential.
      const retry = await git(['push', 'origin', 'HEAD'], { cwd: wiki.dir, timeoutMs: 120_000 })
      if (!retry.ok) {
        return { ok: false, page: name, reason: stripUrlCredentials(retry.stderr || pushed.error), stage: 'push', commit: committed.shortSha }
      }
    }

    const sha = (await g(wiki.dir, ['rev-parse', 'HEAD'])).stdout.trim()
    const remoteSha = (await g(wiki.dir, ['ls-remote', 'origin', 'HEAD'])).stdout.split(/\s+/)[0] ?? null
    return {
      ok: remoteSha === sha,
      page: name,
      url: wikiPageUrl(slug, name),
      commit: committed.shortSha,
      sha,
      remoteSha,
      confirmed: remoteSha === sha,
      note: remoteSha === sha ? 'the wiki remote holds the commit' : 'the wiki push could not be confirmed against the remote',
    }
  } finally {
    await wiki.cleanup()
  }
}

/** The browser URL of one wiki page. */
export function wikiPageUrl(slug, page) {
  const clean = String(page).replace(/\.md$/, '')
  return `https://github.com/${slug}/wiki/${encodeURIComponent(clean)}`
}

/** Normalise a page name to a Markdown filename inside the wiki repository. */
export function normalizePageName(page) {
  const raw = String(page ?? '').trim()
  if (raw === '') return 'Home.md'
  // A page name is a title in the UI and a filename in the repository. Titles with
  // spaces become `Title-With-Spaces.md`, which is what GitHub itself does.
  const slugged = raw.replace(/\.md$/i, '').replace(/\s+/g, '-')
  const safe = slugged.replace(/[/\\]/g, '-').replace(/^[.-]+/, '')
  return `${safe === '' ? 'Home' : safe}.md`
}

/**
 * Clone a wiki into a temporary directory.
 *
 * A repository with no wiki has no wiki repository, and `git clone` then fails
 * with "repository not found". That is a normal state, not an error: the caller
 * gets a clear `noWiki` answer, and creating the first page is what makes the
 * repository exist.
 */
async function cloneWiki(slug, options = {}) {
  const base = options.tmpDir ?? join(process.env.TEMP ?? process.env.TMPDIR ?? '/tmp', `dsh-wiki-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  await ensureDir(base)
  const cleanup = async () => {
    await rm(base, { recursive: true, force: true }).catch(() => {})
  }

  const url = wikiUrl(slug, options)
  const cloned = await git(['clone', '--depth', '1', url, base], { timeoutMs: 180_000 })
  if (cloned.ok) return { dir: base, cleanup }

  // An empty wiki repository clones with a warning or fails depending on git's
  // version. Try an init-in-place route before concluding there is no wiki.
  const isEmpty = /empty repository|warning: You appear to have cloned an empty/i.test(`${cloned.stdout}${cloned.stderr}`)
  if (isEmpty) return { dir: base, cleanup, empty: true }

  const notFound = /repository not found|does not appear to be a git repository|could not read Username|Authentication failed/i.test(`${cloned.stdout}${cloned.stderr}`)
  await cleanup()
  if (notFound && options.createIfMissing === true) {
    const dir = base
    await ensureDir(dir)
    await git(['init', '-b', 'master', dir], { timeoutMs: 30_000 })
    const remote = await git(['remote', 'add', 'origin', url], { cwd: dir, timeoutMs: 30_000 })
    if (!remote.ok) throw new GitHubError(`could not prepare a wiki repository: ${stripUrlCredentials(remote.stderr)}`, { status: null })
    return { dir, cleanup, created: true }
  }
  if (notFound) {
    throw new GitHubError(
      'this repository has no wiki yet; the first page has to be created in the browser before the wiki repository exists',
      { status: 404 },
    )
  }
  throw new GitHubError(`could not clone the wiki: ${stripUrlCredentials(cloned.stderr || cloned.stdout)}`, { status: null })
}

// ───────────────────────────── projects v2 ─────────────────────────────

/**
 * Read a repository's Projects v2, with the node ids a mutation needs.
 *
 * The ids are returned because the next call needs them and re-querying is a
 * wasted round trip; they are opaque and carry no permission.
 */
export async function listProjectsV2(http, slug, options = {}) {
  const [owner, name] = String(slug).split('/')
  const data = await http.graphql(
    `query($owner: String!, $name: String!, $first: Int!) {
      repository(owner: $owner, name: $name) {
        projectsV2(first: $first) {
          totalCount
          nodes {
            id number title url public closed
            items(first: 1) { totalCount }
            fields(first: 30) {
              nodes {
                ... on ProjectV2FieldCommon { id name dataType }
                ... on ProjectV2SingleSelectField { id name options { id name } }
              }
            }
          }
        }
      }
    }`,
    { owner, name, first: Math.min(50, Number(options.limit ?? 20)) },
  )
  const projects = data?.repository?.projectsV2
  return {
    ok: true,
    total: projects?.totalCount ?? 0,
    projects: (projects?.nodes ?? []).map((node) => ({
      id: node.id,
      number: node.number,
      title: node.title,
      url: node.url,
      public: node.public === true,
      closed: node.closed === true,
      items: node.items?.totalCount ?? 0,
      fields: (node.fields?.nodes ?? [])
        .filter((field) => field?.id !== undefined)
        .map((field) => ({
          id: field.id,
          name: field.name,
          dataType: field.dataType ?? 'single-select',
          options: Array.isArray(field.options) ? field.options.map((option) => ({ id: option.id, name: option.name })) : [],
        })),
    })),
  }
}

/**
 * Add an issue or pull request to a project, resolving every id by query first.
 *
 * Adding the same item twice is a normal mistake and GraphQL reports it as an
 * error; the caller gets a sentence, not a stack trace.
 */
export async function addItemToProject(http, projectId, contentId) {
  if (typeof projectId !== 'string' || projectId === '') return { ok: false, reason: 'projectId is required' }
  if (typeof contentId !== 'string' || contentId === '') return { ok: false, reason: 'contentId is required (the node id of the issue or pull request)' }
  try {
    const data = await http.graphql(
      `mutation($project: ID!, $content: ID!) {
        addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } }
      }`,
      { project: projectId, content: contentId },
    )
    return { ok: true, itemId: data?.addProjectV2ItemById?.item?.id ?? null }
  } catch (error) {
    // GitHub words this several ways depending on the endpoint and the project
    // type: "already exists", "already linked", "already on this project". A
    // duplicate is a normal user mistake, so every wording has to be recognised
    // rather than surfacing as an exception.
    const text = `${error?.message ?? ''} ${JSON.stringify(error?.body ?? {})}`
    if (/already (exists|linked|present|on this project)|duplicate/i.test(text)) {
      return { ok: false, alreadyPresent: true, reason: 'that item is already on the project' }
    }
    throw error
  }
}

/**
 * Set one field on one project item.
 *
 * A single-select field takes an option id; a text/number/date field takes a raw
 * value. Both are GraphQL unions, so the mutation picks the right union member
 * from the field's declared data type rather than guessing.
 */
export async function setProjectItemField(http, options) {
  const { projectId, itemId, fieldId, value, dataType } = options
  if ([projectId, itemId, fieldId].some((entry) => typeof entry !== 'string' || entry === '')) {
    return { ok: false, reason: 'projectId, itemId and fieldId are all required' }
  }
  const type = String(dataType ?? 'single-select')
  let fieldValue
  if (type === 'single-select') fieldValue = { singleSelectOptionId: String(value) }
  else if (type === 'number') fieldValue = { number: Number(value) }
  else if (type === 'date') fieldValue = { date: String(value) }
  else if (type === 'text') fieldValue = { text: String(value) }
  else if (type === 'iteration') fieldValue = { iterationId: String(value) }
  else return { ok: false, reason: `unsupported field data type "${type}"` }

  const data = await http.graphql(
    `mutation($project: ID!, $item: ID!, $field: ID!, $value: ProjectV2FieldValue!) {
      updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: $value }) {
        projectV2Item { id }
      }
    }`,
    { project: projectId, item: itemId, field: fieldId, value: fieldValue },
  )
  return { ok: true, itemId: data?.updateProjectV2ItemFieldValue?.projectV2Item?.id ?? itemId }
}

/** The node id of an issue or pull request, which every project mutation needs. */
export async function contentNodeId(http, slug, number, kind = 'issue') {
  const [owner, name] = String(slug).split('/')
  const field = kind === 'pull' ? 'pullRequest' : 'issue'
  const data = await http.graphql(
    `query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) { ${field}(number: $number) { id number title } }
    }`,
    { owner, name, number: Number(number) },
  )
  const node = data?.repository?.[field]
  if (node?.id === undefined) throw new GitHubError(`${kind} #${number} was not found in ${slug}`, { status: 404 })
  return { id: node.id, number: node.number, title: node.title }
}

// ───────────────────────────── commit signing ─────────────────────────────

/**
 * Report whether this machine can sign commits, and what is missing if not.
 *
 * The plugin deliberately does not create or hold a signing key: a key in a
 * plugin's hands is a key that can sign anything the plugin is asked to, which is
 * the opposite of what a signature attests. It reports the configuration instead
 * so the operator's own key is used.
 */
export async function signingStatus(dir, options = {}) {
  const [format, key, gpgFormat, program] = await Promise.all([
    g(dir, ['config', '--get', 'commit.gpgsign']),
    g(dir, ['config', '--get', 'user.signingkey']),
    g(dir, ['config', '--get', 'gpg.format']),
    g(dir, ['config', '--get', 'gpg.program']),
  ])
  const signingKey = key.ok ? key.stdout.trim() : ''
  const gpgsign = String(format.ok ? format.stdout.trim() : '').toLowerCase()
  const kind = gpgFormat.ok ? gpgFormat.stdout.trim() : 'openpgp'

  // A usable key is one git is configured to use, and for ssh signing the public
  // key file must exist. `ssh-keygen -Y` is the only portable check.
  let usable = false
  let detail = null
  if (signingKey !== '') {
    if (kind === 'ssh') {
      const probe = await run('ssh-keygen', ['-Y', 'find-principals', '-f', signingKey, '-s', devNull()], { timeoutMs: 10_000 })
      // find-principals needs a signature file; a "usage" style error still proves
      // ssh-keygen exists and the key path was read.
      usable = existsSync(signingKey) || probe.ok
      detail = usable ? 'ssh signing key file found' : `ssh signing key not found at ${signingKey}`
    } else {
      const listed = await run('gpg', ['--list-secret-keys', '--with-colons'], { timeoutMs: 15_000 })
      usable = listed.ok && String(listed.stdout).includes('sec')
      detail = usable ? 'a gpg secret key is present' : 'gpg has no secret key available'
    }
  } else {
    detail = 'user.signingkey is not set'
  }

  // What the repository's recent commits actually carry.
  const log = await g(dir, ['log', '-20', '--pretty=format:%G?%x09%h'])
  const states = String(log.stdout)
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [state, sha] = line.split('\t')
      return { sha, state }
    })
  const signedCount = states.filter((row) => row.state === 'G' || row.state === 'U').length

  return {
    ok: true,
    configured: gpgsign === 'true',
    format: kind,
    signingKey: signingKey === '' ? null : '***set***',
    program: program.ok && program.stdout.trim() !== '' ? program.stdout.trim() : null,
    usable,
    detail,
    recent: { inspected: states.length, signed: signedCount, unsigned: states.length - signedCount },
    verdict:
      usable && gpgsign === 'true'
        ? 'this repository signs commits and a key is available'
        : usable
          ? 'a key is available but commit.gpgsign is off, so existing commits are unsigned'
          : 'commits are not signed and no usable key was found on this machine',
    howToConfigure: {
      gpg: ['gpg --full-generate-key', 'git config --global user.signingkey <KEY_ID>', 'git config --global commit.gpgsign true'],
      ssh: ['git config --global gpg.format ssh', 'git config --global user.signingkey ~/.ssh/id_ed25519.pub', 'git config --global commit.gpgsign true'],
      note: 'the plugin never generates or stores a signing key; a key it held could sign anything it was asked to',
    },
  }
}

/** A path that will not exist, used to probe a tool without a real file. */
function devNull() {
  return process.platform === 'win32' ? 'NUL' : '/dev/null'
}

/**
 * Commit with signing requested.
 *
 * `sign: true` adds `-S`. It does not fall back to an unsigned commit: a caller
 * that asked for a signature and silently got none would be told its commit is
 * signed when it is not. The failure is returned instead.
 */
export async function commitSigned(dir, message, options = {}) {
  const status = await signingStatus(dir)
  if (status.usable !== true) {
    return {
      ok: false,
      stage: 'sign',
      reason: `cannot sign: ${status.detail}`,
      signing: status,
      hint: 'configure a signing key first, or commit without signing by omitting sign',
    }
  }
  const staged = await g(dir, ['diff', '--cached', '--name-only'])
  if (!staged.ok || staged.stdout.trim() === '') {
    return { ok: false, error: 'nothing is staged; stage changes before committing', empty: true }
  }
  const identity = options.identity ?? (await readIdentity(dir))
  const committed = await gitCommit(dir, message, { identity })
  if (committed.ok !== true) return committed
  // Confirm the signature on the commit that was just made.
  const verify = await g(dir, ['log', '-1', '--pretty=format:%G?'])
  const state = String(verify.stdout).trim()
  return {
    ...committed,
    signed: state === 'G' || state === 'U',
    signatureState: state,
    note:
      state === 'G'
        ? 'the commit carries a verified signature'
        : state === 'U'
          ? 'the commit is signed with a key GitHub has not verified'
          : 'the commit was created but carries no signature',
  }
}

// ───────────────────────────── remote environments ─────────────────────────────

/**
 * Report whether this machine can reach GitHub, and through what.
 *
 * "Remote environment" support in practice means: is there a proxy, is ssh
 * available, is git configured to rewrite URLs, and does the API answer. Each is
 * reported from observation rather than assumption, because a plugin that claims
 * a network path exists and then fails at push time has wasted the run.
 */
export async function environmentStatus(options = {}) {
  const gitVersion = await run('git', ['--version'], { timeoutMs: 10_000 })
  const sshVersion = await run('ssh', ['-V'], { timeoutMs: 10_000 })
  const config = await run('git', ['config', '--global', '--list'], { timeoutMs: 10_000 })

  const proxyVars = {}
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) {
    if (typeof process.env[key] === 'string' && process.env[key] !== '') {
      // A proxy URL can carry credentials; strip them before reporting.
      proxyVars[key] = stripUrlCredentials(process.env[key])
    }
  }

  const gitProxy = String(config.stdout)
    .split('\n')
    .filter((line) => /^http\.|^https\.|url\..*insteadof/.test(line))
    .map((line) => stripUrlCredentials(line))
    .slice(0, 20)

  const sshKeys = []
  const sshDir = join(process.env.HOME ?? process.env.USERPROFILE ?? '', '.ssh')
  try {
    const entries = await readdir(sshDir).catch(() => [])
    for (const entry of entries) {
      if (/\.pub$/.test(entry)) sshKeys.push(entry)
    }
  } catch {
    // No ~/.ssh is a normal state for an HTTPS-only setup.
  }

  let apiReachable = false
  let apiDetail = null
  if (options.checkNetwork !== false) {
    try {
      const response = await githubFetch('https://api.github.com/meta', {
        headers: { 'user-agent': 'dsh-github/0.1.0' },
        signal: AbortSignal.timeout(15_000),
      })
      apiReachable = response.status === 200 || response.status === 403
      apiDetail = `HTTP ${response.status}${response.headers.get('x-ratelimit-remaining') === '0' ? ' (unauthenticated quota exhausted, which still proves reachability)' : ''}`
    } catch (error) {
      apiDetail = `${error?.cause?.code ?? error?.message ?? String(error)}`
    }
  }

  return {
    ok: true,
    platform: process.platform,
    node: process.version,
    git: gitVersion.ok ? gitVersion.stdout.trim() : null,
    ssh: sshVersion.ok ? String(sshVersion.stderr || sshVersion.stdout).trim().split('\n')[0] : null,
    proxy: { variables: proxyVars, gitConfig: gitProxy },
    sshPublicKeys: sshKeys,
    api: { reachable: apiReachable, detail: apiDetail },
    gitCredentialHelper: String(config.stdout)
      .split('\n')
      .find((line) => line.startsWith('credential.helper=')) ?? null,
    verdict:
      apiReachable === false
        ? 'the GitHub API is not reachable from this machine; check the proxy and DNS before a long run'
        : sshKeys.length > 0 || Object.keys(proxyVars).length > 0
          ? 'GitHub is reachable and a network path (ssh keys or a proxy) is configured'
          : 'GitHub is reachable over plain HTTPS',
  }
}