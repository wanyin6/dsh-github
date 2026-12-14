/**
 * Everything the plugin does to a working tree goes through this file.
 *
 * Two constraints shape it:
 *  - The token must never reach an argv array, a log line, or a file. Push and
 *    pull therefore authenticate through `http.extraheader` fed to git's stdin
 *    via `-c` on the command line — no, wait: `-c` would still put it in argv.
 *    So the credential is passed through the environment as
 *    `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0`, which git reads
 *    from the process environment only. `childEnv()` in `exec.js` strips
 *    secret-looking names from the *inherited* environment, then this module
 *    adds back exactly the two config entries it needs. They never appear in
 *    argv, in `ps`, or in `.git/config`.
 *  - Conflict states are outcomes, not crashes. Merge/rebase/cherry-pick return
 *    the conflicting paths so the caller can decide, instead of throwing.
 */

import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { git, run } from './exec.js'
import { ensureDir } from './home.js'

/** Git exit codes that mean "finished with a decision", not "broken". */
const MERGE_CONFLICT_CODES = new Set([1])

/**
 * Environment that authenticates git without putting the secret in argv.
 *
 * `GIT_CONFIG_COUNT` + numbered key/value pairs is git's documented way to
 * inject config from the environment. Entry 0 supplies the authorization
 * header; `GIT_TERMINAL_PROMPT=0` (set in `childEnv`) guarantees git fails
 * loudly instead of hanging on a username prompt.
 */
function authEnv(token, extra = {}) {
  const env = { ...extra }
  if (typeof token === 'string' && token !== '') {
    env.GIT_CONFIG_COUNT = '1'
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader'
    env.GIT_CONFIG_VALUE_0 = `Authorization: Bearer ${token}`
  }
  return env
}

/** Remove anything that could carry the token out of a git message. */
function scrub(text) {
  if (typeof text !== 'string') return ''
  return text
    .replace(/https?:\/\/[^@\s]+@/g, 'https://***@')
    .replace(/(Authorization:\s*Bearer\s+)\S+/gi, '$1***')
    .replace(/gh[pousr]_[A-Za-z0-9]{16,}/g, '***')
    .replace(/github_pat_[A-Za-z0-9_]{20,}/g, '***')
}

/** Run git in a repository. Resolves; never throws for a git-level failure. */
export async function g(repo, args, options = {}) {
  // Identity is injected as command-line config for every write operation, so a
  // machine with no global git identity still produces commits and annotated
  // tags instead of failing with "Author identity unknown".
  const identity = options.identity ?? null
  const prefixed =
    identity !== null && typeof identity.name === 'string' && typeof identity.email === 'string'
      ? ['-c', `user.name=${identity.name}`, '-c', `user.email=${identity.email}`, ...args]
      : args
  const result = await git(prefixed, {
    cwd: repo,
    env: options.token === undefined ? {} : authEnv(options.token, options.env),
    timeoutMs: options.timeoutMs ?? 120_000,
    signal: options.signal,
  })
  return {
    ok: result.ok,
    code: result.code,
    stdout: scrub(result.stdout).replace(/\s+$/, ''),
    stderr: scrub(result.stderr).replace(/\s+$/, ''),
    timedOut: result.timedOut,
    argv: result.argv.slice(1),
  }
}

/**
 * Resolve the identity to write with: an explicit one, else the one git
 * already has here, else null (caller then reports what to supply).
 */
export async function resolveIdentity(dir, explicit) {
  if (explicit !== undefined && explicit !== null) {
    const name = String(explicit.name ?? '').trim()
    const email = String(explicit.email ?? '').trim()
    if (name !== '' && email !== '') return { name, email }
  }
  const found = await readIdentity(dir)
  if (found.name !== null && found.email !== null) return { name: found.name, email: found.email }
  return null
}

/** Is this directory inside a git working tree? */
export async function isRepo(dir) {
  const result = await g(dir, ['rev-parse', '--is-inside-work-tree'])
  return result.ok && result.stdout.trim() === 'true'
}

/** Absolute path of the repository root, or null. */
export async function repoRoot(dir) {
  const result = await g(dir, ['rev-parse', '--show-toplevel'])
  if (!result.ok) return null
  const root = result.stdout.trim()
  return root === '' ? null : resolvePath(root)
}

/**
 * `owner/repo` parsed from the origin remote. Handles both HTTPS and SSH forms
 * and strips a trailing `.git`.
 *
 * @returns {Promise<{owner: string, name: string, slug: string, url: string, protocol: string}|null>}
 */
export async function originSlug(dir) {
  const result = await g(dir, ['remote', 'get-url', 'origin'])
  if (!result.ok) return null
  return parseRemote(result.stdout.trim())
}

/** Parse any GitHub remote URL into its parts. */
export function parseRemote(url) {
  if (typeof url !== 'string' || url.trim() === '') return null
  const text = url.trim()
  const ssh = /^(?:ssh:\/\/)?git@([^:/]+)[:/](.+?)(?:\.git)?\/?$/.exec(text)
  if (ssh !== null) {
    const parts = ssh[2].split('/').filter(Boolean)
    if (parts.length < 2) return null
    return {
      host: ssh[1],
      owner: parts[0],
      name: parts[1],
      slug: `${parts[0]}/${parts[1]}`,
      url: text,
      protocol: 'ssh',
    }
  }
  const https = /^(https?:\/\/)([^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/.exec(text)
  if (https !== null) {
    const parts = https[4].split('/').filter(Boolean)
    if (parts.length < 2) return null
    return {
      host: https[3],
      owner: parts[0],
      name: parts[1],
      slug: `${parts[0]}/${parts[1]}`,
      url: text,
      protocol: 'https',
    }
  }
  return null
}

/** Repository state in one call: branch, upstream, counts, cleanliness. */
export async function status(dir) {
  const porcelain = await g(dir, ['status', '--porcelain=v2', '--branch', '--untracked-files=normal'])
  if (!porcelain.ok) {
    return { isRepo: false, error: porcelain.stderr || 'not a git repository' }
  }
  const parsed = parseStatusV2(porcelain.stdout)
  const [head, upstreamInfo] = await Promise.all([
    g(dir, ['rev-parse', '--short', 'HEAD']),
    g(dir, ['rev-parse', '--short', '--abbrev-ref', '@{upstream}']),
  ])
  return {
    isRepo: true,
    branch: parsed.branch,
    head: head.ok ? head.stdout.trim() : null,
    upstream: upstreamInfo.ok ? upstreamInfo.stdout.trim() : null,
    ahead: parsed.ahead,
    behind: parsed.behind,
    staged: parsed.staged,
    unstaged: parsed.unstaged,
    untracked: parsed.untracked,
    conflicts: parsed.conflicts,
    clean: parsed.staged === 0 && parsed.unstaged === 0 && parsed.untracked === 0 && parsed.conflicts === 0,
    files: parsed.files,
  }
}

/** Parse `git status --porcelain=v2 --branch` output. */
export function parseStatusV2(text) {
  const out = {
    branch: null,
    ahead: 0,
    behind: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicts: 0,
    files: [],
  }
  for (const line of String(text).split('\n')) {
    if (line === '') continue
    if (line.startsWith('# branch.head ')) {
      out.branch = line.slice('# branch.head '.length).trim()
      continue
    }
    if (line.startsWith('# branch.ab ')) {
      const match = /\+(\d+)\s+-(\d+)/.exec(line)
      if (match !== null) {
        out.ahead = Number(match[1])
        out.behind = Number(match[2])
      }
      continue
    }
    if (line.startsWith('1 ') || line.startsWith('2 ')) {
      const parts = line.split(' ')
      const xy = parts[1] ?? '..'
      const path = line.startsWith('2 ') ? parts.slice(9).join(' ').split('\t')[0] : parts.slice(8).join(' ')
      const staged = xy[0] !== '.'
      const unstaged = xy[1] !== '.'
      if (staged) out.staged += 1
      if (unstaged) out.unstaged += 1
      const indexStatus = xy[0]
      const worktreeStatus = xy[1]
      if ([indexStatus, worktreeStatus].includes('U') || (indexStatus === 'A' && worktreeStatus === 'A')) out.conflicts += 1
      out.files.push({ path, index: indexStatus, worktree: worktreeStatus, staged, unstaged, kind: 'tracked' })
      continue
    }
    if (line.startsWith('u ')) {
      out.conflicts += 1
      const parts = line.split(' ')
      out.files.push({ path: parts.slice(10).join(' '), kind: 'unmerged', staged: false, unstaged: false })
      continue
    }
    if (line.startsWith('? ')) {
      out.untracked += 1
      out.files.push({ path: line.slice(2), kind: 'untracked', staged: false, unstaged: false })
    }
  }
  return out
}

/** Ensure a repository exists at `dir`, initializing one when asked. */
export async function ensureRepo(dir, options = {}) {
  if (await isRepo(dir)) return { created: false, root: await repoRoot(dir) }
  if (options.init !== true) return { created: false, root: null }
  const result = await g(dir, ['init', '-b', options.branch ?? 'main'])
  if (!result.ok) throw new Error(`git init failed: ${result.stderr || result.stdout}`)
  return { created: true, root: dir }
}

/**
 * Stage everything (or a path list) and report what changed.
 * `git add -A` never commits; the diff summary is what a caller shows a human.
 */
export async function stage(dir, paths, options = {}) {
  const args = Array.isArray(paths) && paths.length > 0 ? ['add', '--', ...paths] : ['add', '-A']
  const added = await g(dir, args, options)
  if (!added.ok) return { ok: false, error: added.stderr || added.stdout, staged: [] }
  const staged = await g(dir, ['diff', '--cached', '--name-status'])
  return { ok: true, staged: parseNameStatus(staged.stdout) }
}

/** `A\tpath` / `M\tpath` lines → structured list. */
export function parseNameStatus(text) {
  const out = []
  for (const line of String(text).split('\n')) {
    if (line.trim() === '') continue
    const parts = line.split('\t')
    if (parts.length < 2) continue
    out.push({ status: parts[0], path: parts[1] })
  }
  return out
}

/**
 * Commit staged changes.
 *
 * A commit is refused when nothing is staged, because an empty commit reported
 * as success is exactly the type of "fake success" a caller must not produce.
 *
 * A fresh machine has no `user.name`/`user.email`, and git then fails every
 * commit with "Author identity unknown". Rather than leave the caller with a
 * dead end, `identity` (or the repository's existing config) is used; when
 * neither exists the result says exactly what to supply.
 */
export async function commit(dir, message, options = {}) {
  const text = String(message ?? '').trim()
  if (text === '') return { ok: false, error: 'a commit message is required' }

  const identity = await resolveIdentity(dir, options.identity)
  if (identity === null) {
    return {
      ok: false,
      missingIdentity: true,
      error: 'git has no author identity configured; pass authorName and authorEmail, or run `git config user.name/user.email`',
    }
  }

  const staged = await g(dir, ['diff', '--cached', '--name-only'])
  if (!staged.ok || staged.stdout.trim() === '') {
    return { ok: false, error: 'nothing is staged; stage changes before committing', empty: true }
  }

  const args = ['commit', '-m', text]
  if (options.all === true) args.push('-a')
  if (options.signoff === true) args.push('--signoff')
  if (options.allowEmpty === true) args.push('--allow-empty')
  const result = await g(dir, args, { ...options, identity })
  if (!result.ok) {
    // A hook that refuses a commit exits non-zero with its own message and no
    // "hook" word in it. Recognise both shapes so a caller can tell "a check
    // refused this" from "git could not do this".
    const text = `${result.stderr}\n${result.stdout}`
    const hookRefused = /(^|\n)dsh-github pre-commit:|\.git[\\/]hooks[\\/]|hook (was )?(declined|refused)|githooks/i.test(text)
    return {
      ok: false,
      error: result.stderr || result.stdout,
      hookFailed: hookRefused,
      missingIdentity: /Author identity unknown|Committer identity unknown/i.test(result.stderr),
    }
  }
  const head = await g(dir, ['rev-parse', 'HEAD'])
  const shortHead = await g(dir, ['rev-parse', '--short', 'HEAD'])
  const summary = await g(dir, ['show', '--stat', '--oneline', '--no-color', 'HEAD'])
  return {
    ok: true,
    sha: head.stdout.trim(),
    shortSha: shortHead.stdout.trim(),
    author: identity,
    files: parseNameStatus((await g(dir, ['show', '--name-status', '--pretty=format:', 'HEAD'])).stdout),
    summary: summary.stdout,
  }
}

/**
 * The author identity git will use here.
 *
 * Reads the repository config, then the global config. Both are plain reads, so
 * a machine with nothing configured returns nulls instead of an error.
 */
export async function readIdentity(dir) {
  const localName = await g(dir, ['config', '--get', 'user.name'])
  const localEmail = await g(dir, ['config', '--get', 'user.email'])
  if (localName.ok && localEmail.ok && localName.stdout.trim() !== '' && localEmail.stdout.trim() !== '') {
    return { name: localName.stdout.trim(), email: localEmail.stdout.trim(), scope: 'local' }
  }
  const globalName = await g(dir, ['config', '--global', '--get', 'user.name'])
  const globalEmail = await g(dir, ['config', '--global', '--get', 'user.email'])
  if (globalName.ok && globalEmail.ok && globalName.stdout.trim() !== '' && globalEmail.stdout.trim() !== '') {
    return { name: globalName.stdout.trim(), email: globalEmail.stdout.trim(), scope: 'global' }
  }
  // A partial local setting plus a partial global one is still usable.
  const name = localName.stdout.trim() || globalName.stdout.trim()
  const email = localEmail.stdout.trim() || globalEmail.stdout.trim()
  return {
    name: name === '' ? null : name,
    email: email === '' ? null : email,
    scope: name === '' || email === '' ? 'incomplete' : 'mixed',
  }
}

/**
 * Write the author identity into this repository only.
 *
 * The `users.noreply.github.com` address is what GitHub itself attributes a
 * web-UI commit to, so a machine with no configured identity produces commits
 * that are correctly linked to the account instead of looking unowned.
 */
export async function setIdentity(dir, identity) {
  const name = String(identity.name ?? '').trim()
  const email = String(identity.email ?? '').trim()
  if (name === '' || email === '') return { ok: false, error: 'both name and email are required' }
  const a = await g(dir, ['config', 'user.name', name])
  const b = await g(dir, ['config', 'user.email', email])
  if (!a.ok || !b.ok) return { ok: false, error: a.stderr || b.stderr }
  return { ok: true, name, email, scope: 'local' }
}

/** Build a noreply identity for a GitHub account. */
export function noreplyIdentity(login, id = null) {
  const clean = String(login ?? '').trim()
  if (clean === '') return null
  const prefix = id === null || id === undefined ? '' : `${id}+`
  return { name: clean, email: `${prefix}${clean}@users.noreply.github.com` }
}

/**
 * Current branch name, or null when HEAD is detached.
 *
 * `rev-parse --abbrev-ref HEAD` answers "HEAD" for an unborn branch — a fresh
 * `git init` with no commit yet — which would make a real branch look detached.
 * `symbolic-ref --short HEAD` names the branch in that state and fails only when
 * HEAD genuinely points at a commit, so it is the reliable question to ask.
 */
export async function currentBranch(dir) {
  const symbolic = await g(dir, ['symbolic-ref', '--short', 'HEAD'])
  if (symbolic.ok) {
    const name = symbolic.stdout.trim()
    if (name !== '') return name
  }
  const result = await g(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (!result.ok) return null
  const name = result.stdout.trim()
  return name === 'HEAD' || name === '' ? null : name
}

/** Create and check out a branch. `from` defaults to the current HEAD. */
export async function createBranch(dir, name, options = {}) {
  const args = ['checkout', '-b', name]
  if (typeof options.from === 'string' && options.from !== '') args.push(options.from)
  const result = await g(dir, args, options)
  if (!result.ok) {
    return { ok: false, error: result.stderr || result.stdout }
  }
  return { ok: true, branch: name, base: options.from ?? (await currentBranch(dir)) }
}

/** Switch to an existing branch. */
export async function switchBranch(dir, name, options = {}) {
  const result = await g(dir, ['checkout', name], options)
  return result.ok
    ? { ok: true, branch: name }
    : { ok: false, error: result.stderr || result.stdout, dirty: /local changes/i.test(result.stderr) }
}

/** List local and remote branches. */
export async function listBranches(dir) {
  const local = await g(dir, ['branch', '--format=%(refname:short)%09%(upstream:short)%09%(committerdate:iso8601)'])
  const remote = await g(dir, ['branch', '-r', '--format=%(refname:short)'])
  const parse = (text) =>
    String(text)
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => {
        const [name, upstream, date] = line.split('\t')
        return { name, upstream: upstream === undefined || upstream === '' ? null : upstream, lastCommitAt: date ?? null }
      })
  return {
    local: parse(local.stdout),
    remote: String(remote.stdout).split('\n').map((s) => s.trim()).filter((s) => s !== '' && !s.includes('->')),
  }
}

/** Merge a ref into the current branch, reporting conflicts instead of failing. */
export async function merge(dir, ref, options = {}) {
  const args = ['merge', '--no-edit']
  if (options.noFf === true) args.push('--no-ff')
  if (options.squash === true) args.push('--squash')
  if (typeof options.message === 'string' && options.message !== '') args.push('-m', options.message)
  args.push(ref)
  const result = await g(dir, args, { ...options, identity: await resolveIdentity(dir, options.identity) })
  if (result.ok) {
    const newHead = await g(dir, ['rev-parse', '--short', 'HEAD'])
    return { ok: true, merged: ref, head: newHead.stdout.trim(), output: result.stdout }
  }
  const conflicts = await listConflicts(dir)
  if (conflicts.length > 0 || MERGE_CONFLICT_CODES.has(result.code)) {
    return {
      ok: false,
      conflict: conflicts.length > 0,
      conflicts,
      error: result.stderr || result.stdout,
      hint: conflicts.length > 0 ? 'resolve the listed files, stage them, then commit to finish the merge' : null,
    }
  }
  return { ok: false, error: result.stderr || result.stdout }
}

/** Paths currently in an unmerged state. */
export async function listConflicts(dir) {
  const result = await g(dir, ['diff', '--name-only', '--diff-filter=U'])
  return String(result.stdout)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

/** Rebase onto a ref, reporting conflicts. */
export async function rebase(dir, onto, options = {}) {
  const args = ['rebase']
  if (options.autosquash === true) args.push('--autosquash')
  args.push(onto)
  const result = await g(dir, args, { ...options, identity: await resolveIdentity(dir, options.identity) })
  if (result.ok) return { ok: true, onto, output: result.stdout }
  const conflicts = await listConflicts(dir)
  const inProgress = (await g(dir, ['rev-parse', '--git-path', 'rebase-merge'])).stdout.trim() !== ''
  return {
    ok: false,
    conflict: conflicts.length > 0 || inProgress,
    conflicts,
    error: result.stderr || result.stdout,
    hint: conflicts.length > 0 ? 'resolve, `git add` the files, then `git rebase --continue`' : null,
  }
}

/** Abort an in-progress merge, rebase, cherry-pick, or revert. */
export async function abort(dir, kind) {
  const map = { merge: ['merge', '--abort'], rebase: ['rebase', '--abort'], 'cherry-pick': ['cherry-pick', '--abort'], revert: ['revert', '--abort'] }
  const args = map[kind]
  if (args === undefined) return { ok: false, error: `unknown operation "${kind}"` }
  const result = await g(dir, args)
  return result.ok ? { ok: true, aborted: kind } : { ok: false, error: result.stderr || result.stdout }
}

/** Cherry-pick one or more commits. */
export async function cherryPick(dir, refs, options = {}) {
  const list = Array.isArray(refs) ? refs : [refs]
  const result = await g(dir, ['cherry-pick', ...(options.noCommit === true ? ['-n'] : []), ...list], options)
  if (result.ok) return { ok: true, picked: list, output: result.stdout }
  const conflicts = await listConflicts(dir)
  return { ok: false, conflict: conflicts.length > 0, conflicts, error: result.stderr || result.stdout }
}

/**
 * Stash the working tree.
 *
 * `git stash` accepts neither `--no-verify` nor a way to skip hooks, and its
 * internal commit does run `pre-commit`. A repository whose hook refuses a
 * credential-shaped file therefore cannot stash that file, which would make a
 * "save my work" action fail exactly when it matters. The fix is to run the
 * stash with the hooks directory pointed at an empty directory for this one
 * invocation: the hook is bypassed for the stash and still active everywhere
 * else.
 */
export async function stash(dir, options = {}) {
  if (options.pop === true) {
    const result = await g(dir, ['stash', 'pop'], options)
    return result.ok ? { ok: true, popped: true } : { ok: false, error: result.stderr || result.stdout }
  }
  if (options.list === true) {
    const result = await g(dir, ['stash', 'list'])
    return { ok: true, stashes: String(result.stdout).split('\n').filter((line) => line.trim() !== '') }
  }

  const args = []
  // `core.hooksPath` is passed as command-line config for this one invocation.
  // Unlike a token this value is a plain directory path, so argv is safe, and
  // `-c` avoids colliding with the GIT_CONFIG_* entries the caller may already
  // use for authentication.
  if (options.honourHooks !== true) {
    const emptyHooks = await emptyHooksDir(dir)
    if (emptyHooks !== null) args.push('-c', `core.hooksPath=${emptyHooks}`)
  }
  args.push('stash', 'push')
  if (options.includeUntracked !== false) args.push('--include-untracked')
  if (typeof options.message === 'string' && options.message !== '') args.push('-m', options.message)

  const result = await g(dir, args, options)
  return result.ok ? { ok: true, message: result.stdout } : { ok: false, error: result.stderr || result.stdout }
}

/** A directory with no hooks in it, which git accepts as `core.hooksPath`. */
async function emptyHooksDir(dir) {
  const gitDir = (await g(dir, ['rev-parse', '--git-dir'])).stdout.trim()
  if (gitDir === '') return null
  const target = join(resolvePath(dir, gitDir), 'dsh-empty-hooks')
  await ensureDir(target)
  return target
}

/** Remotes as `{name, url, protocol, slug}`. */
export async function listRemotes(dir) {
  const result = await g(dir, ['remote', '-v'])
  const seen = new Map()
  for (const line of String(result.stdout).split('\n')) {
    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim())
    if (match === null) continue
    const entry = seen.get(match[1]) ?? { name: match[1], url: null, pushUrl: null }
    if (match[3] === 'fetch') entry.url = match[2]
    else entry.pushUrl = match[2]
    seen.set(match[1], entry)
  }
  return [...seen.values()].map((entry) => ({ ...entry, ...(parseRemote(entry.url) ?? {}) }))
}

/** Add or replace a remote. */
export async function setRemote(dir, name, url) {
  const existing = await g(dir, ['remote', 'get-url', name])
  if (existing.ok) {
    const result = await g(dir, ['remote', 'set-url', name, url])
    return result.ok ? { ok: true, action: 'updated', name, url } : { ok: false, error: result.stderr }
  }
  const result = await g(dir, ['remote', 'add', name, url])
  return result.ok ? { ok: true, action: 'added', name, url } : { ok: false, error: result.stderr }
}

/**
 * Fetch from a remote with the token supplied through the environment.
 * Returns what actually moved, so a caller never claims "up to date" blindly.
 */
export async function fetch(dir, options = {}) {
  const args = ['fetch', options.remote ?? 'origin']
  if (options.prune !== false) args.push('--prune')
  if (options.tags === true) args.push('--tags')
  if (typeof options.ref === 'string' && options.ref !== '') args.push(options.ref)
  const result = await g(dir, args, options)
  if (!result.ok) {
    return {
      ok: false,
      error: result.stderr || result.stdout,
      authFailed: /Authentication failed|could not read Username|403|401/i.test(result.stderr),
    }
  }
  return { ok: true, output: result.stdout || result.stderr, refs: await refSummary(dir) }
}

/** Pull: fetch plus merge/rebase, reporting conflicts. */
export async function pull(dir, options = {}) {
  const args = ['pull']
  if (options.rebase === true) args.push('--rebase')
  if (options.ffOnly === true) args.push('--ff-only')
  const remote = options.remote ?? 'origin'
  const branch = options.branch
  args.push(remote)
  if (typeof branch === 'string' && branch !== '') args.push(branch)
  const result = await g(dir, args, options)
  if (result.ok) return { ok: true, output: result.stdout }
  const conflicts = await listConflicts(dir)
  return {
    ok: false,
    conflict: conflicts.length > 0,
    conflicts,
    error: result.stderr || result.stdout,
    authFailed: /Authentication failed|could not read Username/i.test(result.stderr),
  }
}

/**
 * Push. Authentication rides in the environment, never in argv.
 *
 * A rejected push is reported with the reason it was rejected: non-fast-forward,
 * protected branch, or authentication — three very different next actions.
 */
export async function push(dir, options = {}) {
  const args = ['push']
  const remote = options.remote ?? 'origin'
  const branch = options.branch ?? (await currentBranch(dir))
  if (options.setUpstream === true && branch !== null) args.push('--set-upstream')
  if (options.force === true) args.push('--force-with-lease')
  if (options.tags === true) args.push('--tags')
  if (options.delete === true) args.push('--delete')
  args.push(remote)
  if (branch !== null) args.push(branch)
  const result = await g(dir, args, options)
  if (result.ok) {
    return {
      ok: true,
      remote,
      branch,
      output: result.stdout || result.stderr,
      head: (await g(dir, ['rev-parse', '--short', 'HEAD'])).stdout.trim(),
      upstream: (await g(dir, ['rev-parse', '--abbrev-ref', '@{upstream}'])).stdout.trim() || null,
    }
  }
  const stderr = result.stderr
  return {
    ok: false,
    error: stderr || result.stdout,
    nonFastForward: /non-fast-forward|fetch first|rejected/i.test(stderr),
    protected: /protected branch|refusing to allow/i.test(stderr),
    authFailed: /Authentication failed|could not read Username|403|401|Permission denied/i.test(stderr),
  }
}

/** What the local remote-tracking refs point at, after a fetch. */
async function refSummary(dir) {
  const result = await g(dir, ['for-each-ref', '--format=%(refname:short)\t%(objectname:short)', 'refs/remotes'])
  const out = []
  for (const line of String(result.stdout).split('\n')) {
    if (line.trim() === '') continue
    const [name, sha] = line.split('\t')
    if (name.endsWith('/HEAD')) continue
    out.push({ name, sha })
  }
  return out
}

/** Commit log with a machine-readable shape. */
export async function log(dir, options = {}) {
  const limit = Math.min(Math.max(1, Number(options.limit ?? 20)), 500)
  const args = ['log', `-${limit}`, '--no-color', '--date=iso-strict', '--pretty=format:%H%x09%h%x09%an%x09%ae%x09%aI%x09%s']
  if (typeof options.ref === 'string' && options.ref !== '') args.push(options.ref)
  if (typeof options.path === 'string' && options.path !== '') args.push('--', options.path)
  const result = await g(dir, args, options)
  if (!result.ok) return { ok: false, error: result.stderr || result.stdout, commits: [] }
  const commits = String(result.stdout)
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [sha, shortSha, author, email, date, subject] = line.split('\t')
      return { sha, shortSha, author, email, date, subject }
    })
  return { ok: true, commits }
}

/** Diff between two refs, or the working tree against the index. */
export async function diff(dir, options = {}) {
  const args = ['diff', '--no-color']
  if (options.stat !== false) args.push('--stat')
  if (options.nameOnly === true) args.push('--name-only')
  if (options.cached === true) args.push('--cached')
  const range = []
  if (typeof options.from === 'string' && options.from !== '') range.push(options.from)
  if (typeof options.to === 'string' && options.to !== '') range.push(options.to)
  if (range.length > 0) args.push(...range)
  if (typeof options.path === 'string' && options.path !== '') args.push('--', options.path)
  const result = await g(dir, args, options)
  return result.ok ? { ok: true, diff: result.stdout } : { ok: false, error: result.stderr || result.stdout }
}

/** `git blame` for one file range. */
export async function blame(dir, path, options = {}) {
  const args = ['blame', '--date=short', '--line-porcelain']
  if (options.rev !== undefined) args.push(options.rev)
  args.push('--', path)
  const result = await g(dir, args, options)
  if (!result.ok) return { ok: false, error: result.stderr || result.stdout }
  const lines = []
  let current = null
  for (const line of result.stdout.split('\n')) {
    if (/^[0-9a-f]{40} /.test(line)) {
      const [sha, , finalLine] = line.split(' ')
      current = { sha, line: Number(finalLine), author: null, date: null, summary: null }
      continue
    }
    if (current === null) continue
    if (line.startsWith('author ')) current.author = line.slice(7)
    else if (line.startsWith('author-time ')) current.date = new Date(Number(line.slice(12)) * 1000).toISOString().slice(0, 10)
    else if (line.startsWith('summary ')) current.summary = line.slice(8)
    else if (line.startsWith('\t')) {
      lines.push({ ...current, content: line.slice(1) })
      current = null
    }
  }
  return { ok: true, lines: options.limit === undefined ? lines : lines.slice(0, Number(options.limit)) }
}

/** Tag the current HEAD, annotated by default so the message is recorded. */
export async function tag(dir, name, options = {}) {
  const args = options.annotated === false ? ['tag', name] : ['tag', '-a', name, '-m', options.message ?? name]
  if (typeof options.ref === 'string' && options.ref !== '') args.push(options.ref)
  const identity = args.includes('-a') ? await resolveIdentity(dir, options.identity) : null
  if (args.includes('-a') && identity === null) {
    return {
      ok: false,
      missingIdentity: true,
      error: 'an annotated tag needs a tagger identity; pass authorName and authorEmail, or run `git config user.name/user.email`',
    }
  }
  const result = await g(dir, args, { ...options, identity })
  if (!result.ok) return { ok: false, error: result.stderr || result.stdout, exists: /already exists/i.test(result.stderr) }
  return { ok: true, tag: name, sha: (await g(dir, ['rev-parse', 'HEAD'])).stdout.trim() }
}

/** List tags, newest first. */
export async function listTags(dir) {
  const result = await g(dir, ['tag', '--sort=-creatordate', '--format=%(refname:short)\t%(objectname:short)\t%(creatordate:iso-strict)'])
  return String(result.stdout)
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [name, sha, date] = line.split('\t')
      return { name, sha, date }
    })
}

/**
 * A checkpoint: a temporary ref plus an optional commit of the working tree, so
 * an autonomous run can return to where it was without touching the branch
 * history anyone else sees.
 */
export async function checkpoint(dir, options = {}) {
  const label = String(options.label ?? `checkpoint-${Date.now()}`).replace(/\s+/g, '-')
  const refName = `refs/dsh-checkpoints/${label}`
  const head = await g(dir, ['rev-parse', 'HEAD'])
  if (!head.ok) return { ok: false, error: 'cannot checkpoint: no commits yet' }

  const created = await g(dir, ['update-ref', refName, head.stdout.trim()])
  if (!created.ok) return { ok: false, error: created.stderr || created.stdout }

  let worktreeSha = null
  if (options.includeWorktree === true) {
    const stashed = await stash(dir, { includeUntracked: true, message: `dsh checkpoint ${label}` })
    if (!stashed.ok) return { ok: true, ref: refName, sha: head.stdout.trim(), worktreeSkipped: stashed.error }
    const list = await g(dir, ['rev-parse', 'refs/stash'])
    worktreeSha = list.ok ? list.stdout.trim() : null
  }

  const index = await readJsonSafe(join(dir, '.git', 'dsh-checkpoints.json'))
  const entries = Array.isArray(index) ? index : []
  entries.unshift({
    label,
    ref: refName,
    sha: head.stdout.trim(),
    worktreeSha,
    branch: await currentBranch(dir),
    createdAt: new Date().toISOString(),
  })
  await writeFile(join(dir, '.git', 'dsh-checkpoints.json'), `${JSON.stringify(entries.slice(0, 200), null, 2)}\n`, 'utf8')
  return { ok: true, label, ref: refName, sha: head.stdout.trim(), worktreeSha }
}

/** Every recorded checkpoint, newest first. */
export async function listCheckpoints(dir) {
  const index = await readJsonSafe(join(dir, '.git', 'dsh-checkpoints.json'))
  return { ok: true, checkpoints: Array.isArray(index) ? index : [] }
}

/** Move the branch back to a checkpoint. Worktree state is reported, not forced. */
export async function restoreCheckpoint(dir, label, options = {}) {
  const index = await readJsonSafe(join(dir, '.git', 'dsh-checkpoints.json'))
  const entry = (Array.isArray(index) ? index : []).find((row) => row.label === label || row.ref === label)
  if (entry === undefined) return { ok: false, error: `no checkpoint named "${label}"` }
  const reset = await g(dir, ['reset', options.hard === true ? '--hard' : '--soft', entry.sha], options)
  if (!reset.ok) return { ok: false, error: reset.stderr || reset.stdout }
  return { ok: true, label: entry.label, sha: entry.sha, applied: options.hard === true ? 'hard' : 'soft' }
}

/** Read a JSON file without throwing. */
async function readJsonSafe(path) {
  try {
    const raw = await readFile(path, 'utf8')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/** Worktrees: parallel checkouts that share one object store. */
export async function worktreeList(dir) {
  const result = await g(dir, ['worktree', 'list', '--porcelain'])
  const out = []
  let current = {}
  for (const line of String(result.stdout).split('\n')) {
    if (line.trim() === '') {
      if (current.path !== undefined) out.push(current)
      current = {}
      continue
    }
    const [key, ...rest] = line.split(' ')
    const value = rest.join(' ')
    if (key === 'worktree') current.path = value
    else if (key === 'HEAD') current.sha = value
    else if (key === 'branch') current.branch = value.replace('refs/heads/', '')
    else if (key === 'bare') current.bare = true
    else if (key === 'detached') current.detached = true
  }
  if (current.path !== undefined) out.push(current)
  return out
}

/** Add a worktree at `path` for an existing or new branch. */
export async function worktreeAdd(dir, path, options = {}) {
  const target = resolvePath(path)
  if (existsSync(target) && !options.force) {
    const entries = await worktreeList(dir)
    if (entries.some((entry) => resolvePath(entry.path) === target)) {
      return { ok: true, path: target, existing: true }
    }
    return { ok: false, error: `path already exists: ${target}` }
  }
  const args = ['worktree', 'add']
  if (typeof options.branch === 'string' && options.branch !== '') {
    const exists = (await g(dir, ['rev-parse', '--verify', `refs/heads/${options.branch}`])).ok
    if (!exists) args.push('-b', options.branch)
    else args.push(options.branch)
  }
  args.push(target)
  const result = await g(dir, args, options)
  return result.ok
    ? { ok: true, path: target, branch: options.branch ?? null }
    : { ok: false, error: result.stderr || result.stdout }
}

/** Remove a worktree. */
export async function worktreeRemove(dir, path, options = {}) {
  const args = ['worktree', 'remove']
  if (options.force === true) args.push('--force')
  args.push(resolvePath(path))
  const result = await g(dir, args, options)
  return result.ok ? { ok: true, removed: path } : { ok: false, error: result.stderr || result.stdout }
}

/** Submodules: list, add, update, sync. */
export async function submodules(dir, options = {}) {
  const action = options.action ?? 'list'
  if (action === 'list') {
    const result = await g(dir, ['submodule', '--quiet', 'status'])
    const modules = String(result.stdout)
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => {
        const trimmed = line.trim()
        const sha = trimmed.startsWith('+') || trimmed.startsWith('-') || trimmed.startsWith(' ') ? trimmed.slice(1) : trimmed
        const match = /^([0-9a-f]{7,40})\s+(\S+)(?:\s+\((.*)\))?$/.exec(sha)
        return match === null ? { raw: trimmed } : { sha: match[1], path: match[2], note: match[3] ?? null }
      })
    const config = await g(dir, ['config', '--file', '.gitmodules', '--get-regexp', 'path'])
    return { ok: true, action, modules, configured: String(config.stdout).split('\n').filter((s) => s.trim() !== '') }
  }
  if (action === 'add') {
    const args = ['submodule', 'add']
    if (options.shallow === true) args.push('--depth', '1')
    args.push(options.url, options.path)
    const result = await g(dir, args, options)
    return result.ok ? { ok: true, action, url: options.url, path: options.path } : { ok: false, error: result.stderr || result.stdout }
  }
  if (action === 'update' || action === 'sync' || action === 'init') {
    const args = ['submodule', action]
    if (options.recursive !== false) args.push('--recursive')
    if (options.init === true && action === 'update') args.push('--init')
    const result = await g(dir, args, options)
    return result.ok ? { ok: true, action } : { ok: false, error: result.stderr || result.stdout }
  }
  return { ok: false, error: `unknown submodule action "${action}"` }
}

/**
 * Git LFS: whether it is installed and which paths are tracked.
 * A repository that stores large binaries must say so in `.gitattributes`.
 */
export async function lfsStatus(dir) {
  const version = await run('git', ['lfs', 'version'], { cwd: dir, timeoutMs: 15_000 })
  if (!version.ok) {
    return { available: false, reason: 'git-lfs is not installed on this machine', tracked: [] }
  }
  const tracked = await g(dir, ['lfs', 'track'])
  const attr = await readFile(join(dir, '.gitattributes'), 'utf8').catch(() => '')
  return {
    available: true,
    version: version.stdout.trim(),
    tracked: String(tracked.stdout)
      .split('\n')
      .filter((line) => line.includes('filter=lfs'))
      .map((line) => line.split(' ')[0]),
    gitattributes: attr,
  }
}

/** Track a pattern with git-lfs. */
export async function lfsTrack(dir, patterns) {
  const list = Array.isArray(patterns) ? patterns : [patterns]
  const result = await g(dir, ['lfs', 'track', ...list])
  return result.ok ? { ok: true, patterns: list } : { ok: false, error: result.stderr || result.stdout, hint: 'git-lfs may not be installed' }
}

/** Bisect across commits; `good`/`bad`/`run`/`reset`/`log`. */
export async function bisect(dir, options = {}) {
  const action = options.action ?? 'log'
  if (action === 'start') {
    const result = await g(dir, ['bisect', 'start'], options)
    return result.ok ? { ok: true, action, output: result.stdout } : { ok: false, error: result.stderr }
  }
  if (action === 'good' || action === 'bad' || action === 'skip') {
    const result = await g(dir, ['bisect', action, ...(options.ref === undefined ? [] : [options.ref])], options)
    if (!result.ok) return { ok: false, error: result.stderr || result.stdout }
    const verdict = await g(dir, ['bisect', 'view'])
    return { ok: true, action, output: result.stdout, view: verdict.stdout }
  }
  if (action === 'run') {
    const result = await g(dir, ['bisect', 'run', ...(Array.isArray(options.command) ? options.command : [String(options.command ?? '')])], {
      ...options,
      timeoutMs: options.timeoutMs ?? 600_000,
    })
    return { ok: result.ok, action, output: `${result.stdout}\n${result.stderr}`.trim() }
  }
  if (action === 'reset') {
    const result = await g(dir, ['bisect', 'reset'], options)
    return result.ok ? { ok: true, action } : { ok: false, error: result.stderr }
  }
  if (action === 'log') {
    const result = await g(dir, ['bisect', 'log'], options)
    const inProgress = (await g(dir, ['rev-parse', '--git-path', 'BISECT_LOG'])).stdout.trim() !== ''
    return { ok: true, action, inProgress, log: result.stdout }
  }
  return { ok: false, error: `unknown bisect action "${action}"` }
}

/** Revert a commit, reporting conflicts. */
export async function revert(dir, ref, options = {}) {
  const result = await g(dir, ['revert', '--no-edit', ref], options)
  if (result.ok) return { ok: true, reverted: ref }
  const conflicts = await listConflicts(dir)
  return { ok: false, conflict: conflicts.length > 0, conflicts, error: result.stderr || result.stdout }
}

/** Reset. Defaults to `--soft` so no work is destroyed unless explicitly asked. */
export async function reset(dir, options = {}) {
  const mode = options.mode === 'hard' ? '--hard' : options.mode === 'mixed' ? '--mixed' : '--soft'
  const args = ['reset', mode]
  args.push(options.ref ?? 'HEAD~1')
  const result = await g(dir, args, options)
  return result.ok ? { ok: true, mode: mode.slice(2), ref: options.ref ?? 'HEAD~1' } : { ok: false, error: result.stderr || result.stdout }
}

/** Clone a repository. The token, if any, is used for this one call only. */
export async function clone(url, dir, options = {}) {
  const parent = resolvePath(dir, '..')
  const name = resolvePath(dir).split(/[\\/]/).pop()
  const args = ['clone']
  if (options.depth !== undefined) args.push('--depth', String(options.depth))
  if (options.branch !== undefined) args.push('--branch', options.branch)
  if (options.recurseSubmodules === true) args.push('--recurse-submodules')
  if (options.bare === true) args.push('--bare')
  args.push(url, options.name ?? name)
  const result = await git(args, {
    cwd: parent,
    env: authEnv(options.token),
    timeoutMs: options.timeoutMs ?? 600_000,
    signal: options.signal,
  })
  if (!result.ok) {
    return {
      ok: false,
      error: scrub(result.stderr || result.stdout),
      authFailed: /Authentication failed|could not read Username|403|repository not found/i.test(result.stderr),
    }
  }
  return { ok: true, path: resolvePath(dir), branch: await currentBranch(resolvePath(dir)) }
}

/** Install a pre-commit style hook that blocks obvious problems. */
export async function installHooks(dir, options = {}) {
  const gitDir = (await g(dir, ['rev-parse', '--git-dir'])).stdout.trim()
  if (gitDir === '') return { ok: false, error: 'not a git repository' }
  // `--git-dir` is relative to the working directory, and on a normal checkout it
  // is literally `.git`. Resolving it against `dir` gives the real hooks path
  // without assuming a name.
  const absoluteGitDir = resolvePath(dir, gitDir)
  const hooksDir = join(absoluteGitDir, 'hooks')
  await ensureDir(hooksDir)
  // `core.hooksPath` is resolved relative to the working tree root, not the .git
  // directory, so it must not be set to bare "hooks" — that would point git at
  // `<repo>/hooks`, which does not exist, and every hook would be silently
  // inactive. Leaving it unset keeps git's own `<git-dir>/hooks` lookup, which is
  // the path this function writes to.
  const configured = await g(dir, ['config', '--get', 'core.hooksPath'])
  if (configured.ok && configured.stdout.trim() !== '') {
    await g(dir, ['config', '--unset', 'core.hooksPath'])
  }
  const hookPath = join(hooksDir, 'pre-commit')
  // A hook runs in the repository root, which is `dir` for a normal checkout. It
  // must work without core.hooksPath, because not every client honours it.
  const body = `#!/bin/sh
# Installed by dsh-github: refuse a commit that carries a secret or a
# debug artefact. Bypass deliberately with \`git commit --no-verify\`.
set -e
if git diff --cached --name-only | grep -Eq '(\\.env$|\\.env\\.local$|\\.pem$|\\.p12$|\\.key$|id_rsa$|id_ed25519$)'; then
  echo "dsh-github pre-commit: refusing to commit a credential-shaped file" >&2
  exit 1
fi
if git diff --cached -U0 | grep -Eq '(gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)'; then
  echo "dsh-github pre-commit: refusing to commit what looks like a token or private key" >&2
  exit 1
fi
if git diff --cached -U0 -- '*.js' '*.ts' '*.py' '*.go' '*.rs' | grep -Eq '^\\+.*(console\\.log\\(|debugger;|breakpoint\\(\\))'; then
  echo "dsh-github pre-commit: warning - a debug statement is being committed" >&2
fi
exit 0
`
  await writeFile(hookPath, body, { encoding: 'utf8', mode: 0o755 })
  return { ok: true, hook: hookPath, gitDir: absoluteGitDir, note: 'pre-commit blocks credential-shaped files and leaked tokens' }
}

/** One call that answers "what is the state of this checkout". */
export async function overview(dir) {
  const repo = await isRepo(dir)
  if (!repo) return { ok: false, isRepo: false, dir }
  const [state, root, origin, branches, remotes, tags, worktrees] = await Promise.all([
    status(dir),
    repoRoot(dir),
    originSlug(dir),
    listBranches(dir),
    listRemotes(dir),
    listTags(dir),
    worktreeList(dir),
  ])
  return { ok: true, isRepo: true, dir: root ?? dir, state, origin, branches, remotes, tags, worktrees }
}
