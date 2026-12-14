/**
 * Project context: the files that make a repository self-explaining to the next
 * session, the next agent, and the next human.
 *
 * The rule this module enforces: a handoff document is either committed on
 * purpose or explicitly kept out of version control. There is no third state
 * where a private note accidentally lands in a public repository. Every write
 * reports which of the two happened, and `.git/info/exclude` (local-only, never
 * pushed) is what makes "keep it local" real instead of advisory.
 */

import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { g, isRepo, originSlug, repoRoot } from './git.js'
import { ensureDir, readJson, writeJson } from './home.js'

/**
 * Local shorthand: the rest of this file reads `git(args, {cwd})`, which is how
 * a reader expects git to be called. `g()` takes the repository first for its
 * own call sites, so this adapter keeps one spelling per intent.
 */
const git = (args, options = {}) => g(options.cwd ?? process.cwd(), args, options)

/** Where the plugin keeps its own per-project state inside a repository. */
export const PROJECT_DIR = '.dsh'

/** Files this module knows how to write. */
export const CONTEXT_FILES = {
  agents: 'AGENTS.md',
  handoff: 'docs/HANDOFF.md',
  state: '.dsh/project.json',
  gitignore: '.gitignore',
}

/** Per-file policy: `tracked` files belong in git, `local` files never do. */
const DEFAULT_POLICY = {
  agents: 'tracked',
  handoff: 'local',
  state: 'local',
}

/**
 * Ensure a path is invisible to git without touching the repository's
 * `.gitignore`. `info/exclude` is local to this clone: other clones and CI
 * never see it, which is exactly right for a private note.
 */
export async function excludeLocally(root, relative) {
  const gitDir = (await git(['rev-parse', '--git-dir'], { cwd: root })).stdout.trim()
  if (gitDir === '') return { ok: false, error: 'not a git repository' }
  const excludePath = resolvePath(root, gitDir, 'info', 'exclude')
  await ensureDir(dirname(excludePath))
  const existing = await readFile(excludePath, 'utf8').catch(() => '')
  const marker = `# dsh-github: local-only context`
  const lines = existing.split('\n')
  const entry = relative.startsWith('/') ? relative : `/${relative}`
  const hasEntry = lines.some((line) => line.trim() === entry)
  if (hasEntry && existing.includes(marker)) return { ok: true, path: excludePath, alreadyExcluded: true }
  const block = [marker, entry, ''].join('\n')
  const next = `${existing.replace(/\s*$/, '')}\n${existing.trim() === '' ? '' : ''}${block}`.replace(/\n{3,}/g, '\n\n')
  await writeFile(excludePath, next.startsWith('\n') ? next.slice(1) : next, 'utf8')
  return { ok: true, path: excludePath, added: entry }
}

/** Is a path ignored by git (covers `.gitignore`, `info/exclude`, and global)? */
export async function isIgnored(root, relative) {
  const result = await git(['check-ignore', '-q', '--', relative], { cwd: root })
  return result.ok
}

/** Is a path tracked by git right now? */
export async function isTracked(root, relative) {
  const result = await git(['ls-files', '--error-unmatch', '--', relative], { cwd: root })
  return result.ok
}

/**
 * Resolve how one context file should be handled: explicitly requested policy,
 * else the default, plus what git currently thinks.
 */
export async function resolvePolicy(root, kind, requested) {
  const relative = CONTEXT_FILES[kind]
  const policy = requested ?? DEFAULT_POLICY[kind] ?? 'local'
  const tracked = await isTracked(root, relative)
  const ignored = await isIgnored(root, relative)
  return { relative, policy, tracked, ignored }
}

/**
 * Write a context file and make its git status match its policy.
 *
 * @param {string} root repository root
 * @param {'agents'|'handoff'|'state'} kind
 * @param {string} content
 * @param {{policy?: 'tracked'|'local', overwrite?: boolean}} options
 */
export async function writeContextFile(root, kind, content, options = {}) {
  if (!(await isRepo(root))) return { ok: false, error: `${root} is not a git repository` }
  const resolved = await resolvePolicy(root, kind, options.policy)
  const target = join(root, resolved.relative)

  if (existsSync(target) && options.overwrite !== true) {
    const current = await readFile(target, 'utf8')
    if (current === content) {
      return { ok: true, path: target, relative: resolved.relative, unchanged: true, policy: resolved.policy }
    }
    return {
      ok: false,
      exists: true,
      path: target,
      relative: resolved.relative,
      error: `${resolved.relative} already exists and would be replaced; pass overwrite to replace it`,
    }
  }

  await ensureDir(dirname(target))
  await writeFile(target, content.endsWith('\n') ? content : `${content}\n`, 'utf8')

  let exclusion = null
  if (resolved.policy === 'local') {
    exclusion = await excludeLocally(root, resolved.relative)
    if (resolved.tracked) {
      // A file that is already tracked stays tracked until it is removed from the
      // index; `rm --cached` keeps the working copy and stops future commits.
      await git(['rm', '--cached', '--quiet', '--', resolved.relative], { cwd: root })
    }
  }

  return {
    ok: true,
    path: target,
    relative: resolved.relative,
    policy: resolved.policy,
    bytes: Buffer.byteLength(content, 'utf8'),
    excluded: exclusion?.ok === true,
    untracked: !(await isTracked(root, resolved.relative)),
  }
}

/**
 * The per-project state file: which repository this is, which account to use,
 * how to build and test, and what the last verification produced.
 *
 * It is local-only by default because it names the account and the commands a
 * machine uses — useful to the next session on this machine, noise to everyone
 * else.
 */
export async function readProjectState(root) {
  const path = join(root, CONTEXT_FILES.state)
  const raw = await readJson(path, null)
  if (raw === null || typeof raw !== 'object') {
    return {
      version: 1,
      exists: false,
      path,
      state: {
        repository: null,
        account: null,
        defaultBranch: null,
        build: null,
        test: null,
        lint: null,
        notes: null,
        lastVerifiedAt: null,
        lastCommit: null,
      },
    }
  }
  return { version: 1, exists: true, path, state: raw }
}

/** Merge a patch into the project state and write it back. */
export async function writeProjectState(root, patch) {
  const current = await readProjectState(root)
  const next = { ...current.state, ...patch, version: 1, updatedAt: new Date().toISOString() }
  const path = join(root, CONTEXT_FILES.state)
  await writeJson(path, next)
  const exclusion = await excludeLocally(root, CONTEXT_FILES.state)
  return { ok: true, path, state: next, excluded: exclusion.ok === true }
}

/**
 * Build the AGENTS.md a repository should have.
 *
 * This is the file an agent reads first: what the project is, how to run it,
 * what the rules are, and what "done" means. It is generated from observed
 * facts (the real scripts in `package.json`, the real branch name) rather than
 * generic advice, because generic advice in a repository is noise.
 */
export async function generateAgentsDoc(root, facts = {}) {
  const detected = await detectProject(root)
  const origin = await originSlug(root).catch(() => null)
  const slug = facts.slug ?? (origin === null ? null : `${origin.owner}/${origin.name}`)
  const name = slug ?? detected.name ?? 'this project'

  const lines = []
  lines.push(`# AGENTS.md — working rules for ${name}`)
  lines.push('')
  lines.push('This file is the entry point for any agent or contributor touching this repository.')
  lines.push('It is generated from the repository itself, so it describes what actually runs here,')
  lines.push('not what a template assumes.')
  lines.push('')

  lines.push('## What this project is')
  lines.push('')
  if (detected.description !== null) lines.push(detected.description)
  else lines.push('A software project. Describe it here in one or two sentences.')
  lines.push('')
  lines.push(`- Primary language: ${detected.language ?? 'not detected'}`)
  lines.push(`- Package manager: ${detected.packageManager ?? 'not detected'}`)
  lines.push(`- Default branch: ${facts.defaultBranch ?? detected.defaultBranch ?? 'main'}`)
  if (slug !== null) lines.push(`- Repository: https://github.com/${slug}`)
  lines.push('')

  lines.push('## How to work in it')
  lines.push('')
  const steps = []
  if (detected.install !== null) steps.push(`- Install dependencies: \`${detected.install}\``)
  if (detected.build !== null) steps.push(`- Build: \`${detected.build}\``)
  if (detected.test !== null) steps.push(`- Test: \`${detected.test}\``)
  if (detected.lint !== null) steps.push(`- Lint: \`${detected.lint}\``)
  if (detected.typecheck !== null) steps.push(`- Type check: \`${detected.typecheck}\``)
  if (steps.length === 0) steps.push('- No build or test command is defined yet. Add one before claiming a change works.')
  lines.push(...steps)
  lines.push('')

  lines.push('## Rules')
  lines.push('')
  lines.push('1. Read the code before changing it. A change made without reading the surrounding file is a guess.')
  lines.push('2. Never make a change pass by weakening a test, deleting a feature, or swallowing an error. If a test fails, either the code or the test is wrong — decide which, and say which.')
  lines.push('3. A build or CI result is only "real" when it was observed on the remote after the push. A local green run is not a passed pipeline.')
  lines.push('4. Never commit a secret. Tokens, private keys, `.env` files, and credential dumps stay out of the tree and out of the history.')
  lines.push('5. Small, single-purpose commits with a message that says why. `fix: stop the retry loop from doubling the timeout` beats `update`.')
  lines.push('6. Leave the tree clean: no debug prints, no commented-out code, no TODO without an issue number.')
  lines.push('7. When a task is blocked, say what blocked it and what was observed. Do not report a partial result as complete.')
  lines.push('')

  lines.push('## Definition of done')
  lines.push('')
  lines.push('- The change is committed on a branch and pushed.')
  lines.push('- The real test command above ran and passed, with its output recorded.')
  lines.push('- If CI exists, the run for the pushed commit finished green on GitHub — checked, not assumed.')
  lines.push('- The pull request describes what changed and what was verified.')
  lines.push('')

  const existing = await readFile(join(root, CONTEXT_FILES.agents), 'utf8').catch(() => null)
  return { content: lines.join('\n'), detected, existing: existing !== null, slug }
}

/**
 * The handoff document. This is what makes a later session able to continue
 * without re-discovering everything.
 */
export function generateHandoffDoc(options = {}) {
  const now = new Date().toISOString()
  const sections = []
  sections.push(`# Handoff — ${options.title ?? options.slug ?? 'project'}`)
  sections.push('')
  sections.push(`Written ${now}${options.sessionId === undefined ? '' : ` from session \`${options.sessionId}\``}.`)
  sections.push('Read this first; it is the shortest path back into the work.')
  sections.push('')

  const block = (heading, body) => {
    if (body === undefined || body === null) return
    const list = Array.isArray(body) ? body.filter((entry) => entry !== null && entry !== undefined && String(entry).trim() !== '') : null
    if (list !== null) {
      if (list.length === 0) return
      sections.push(`## ${heading}`)
      sections.push('')
      for (const entry of list) sections.push(`- ${entry}`)
      sections.push('')
      return
    }
    const text = String(body).trim()
    if (text === '') return
    sections.push(`## ${heading}`)
    sections.push('')
    sections.push(text)
    sections.push('')
  }

  block('Goal', options.goal)
  block('Current state', options.summary)
  block('Completed', options.completed)
  block('Remaining, in order', options.remaining)
  block('Decisions and constraints', options.decisions)
  block('Key files', options.files)
  block('Verification', options.verification)
  block('Known limits', options.limits)

  if (options.repository !== undefined && options.repository !== null) {
    sections.push('## Repository')
    sections.push('')
    sections.push(`- https://github.com/${options.repository}`)
    if (options.branch !== undefined) sections.push(`- Working branch: \`${options.branch}\``)
    if (options.head !== undefined) sections.push(`- Last commit: \`${options.head}\``)
    sections.push('')
  }

  sections.push('## How to resume')
  sections.push('')
  sections.push('1. Read this file, then the rules in `AGENTS.md`.')
  sections.push('2. Check the working tree: `git status`, and the branch you are on.')
  sections.push('3. Take the first item from "Remaining, in order" and finish it.')
  sections.push('4. Before reporting done: run the real test command and paste its result.')
  sections.push('')

  if (typeof options.nextPrompt === 'string' && options.nextPrompt.trim() !== '') {
    sections.push('## Continuation prompt')
    sections.push('')
    sections.push('```text')
    sections.push(options.nextPrompt.trim())
    sections.push('```')
    sections.push('')
  }

  return sections.join('\n')
}

/**
 * Detect what this project actually is: scripts, language, manager.
 * Reading real `package.json` scripts is what keeps the generated AGENTS.md
 * truthful; a project whose test command does not exist is worse than one with
 * no test command, because it makes "tests pass" meaningless.
 */
export async function detectProject(root) {
  const out = {
    name: null,
    description: null,
    language: null,
    packageManager: null,
    defaultBranch: null,
    install: null,
    build: null,
    test: null,
    lint: null,
    typecheck: null,
    scripts: {},
    files: [],
  }

  const head = await git(['symbolic-ref', '--short', 'HEAD'], { cwd: root })
  if (head.ok && head.stdout.trim() !== '') out.defaultBranch = head.stdout.trim()

  const listing = await readFile(join(root, 'package.json'), 'utf8').catch(() => null)
  if (listing !== null) {
    out.language = 'JavaScript/TypeScript'
    try {
      const pkg = JSON.parse(listing)
      out.name = pkg.name ?? null
      out.description = pkg.description ?? null
      out.scripts = pkg.scripts ?? {}
      const manager = existsSync(join(root, 'pnpm-lock.yaml'))
        ? 'pnpm'
        : existsSync(join(root, 'yarn.lock'))
          ? 'yarn'
          : existsSync(join(root, 'bun.lockb'))
            ? 'bun'
            : 'npm'
      out.packageManager = manager
      out.install = manager === 'npm' ? 'npm install' : `${manager} install`
      const run = manager === 'npm' ? 'npm run' : manager
      if (out.scripts.build !== undefined) out.build = `${run} build`
      if (out.scripts.test !== undefined) out.test = manager === 'npm' ? 'npm test' : `${manager} test`
      if (out.scripts.lint !== undefined) out.lint = `${run} lint`
      if (out.scripts.typecheck !== undefined) out.typecheck = `${run} typecheck`
    } catch {
      out.name = out.name ?? null
    }
    out.files.push('package.json')
  }

  for (const [file, language] of [
    ['pyproject.toml', 'Python'],
    ['setup.py', 'Python'],
    ['Cargo.toml', 'Rust'],
    ['go.mod', 'Go'],
    ['pom.xml', 'Java'],
    ['build.gradle', 'Java/Kotlin'],
    ['Gemfile', 'Ruby'],
    ['composer.json', 'PHP'],
  ]) {
    if (existsSync(join(root, file))) {
      out.language = out.language ?? language
      out.files.push(file)
    }
  }

  if (existsSync(join(root, 'Makefile'))) {
    out.files.push('Makefile')
    if (out.test === null) out.test = 'make test'
    if (out.build === null) out.build = 'make'
  }

  for (const [file, kind] of [
    ['.github/workflows', 'ci'],
    ['README.md', 'readme'],
    ['LICENSE', 'license'],
    ['SECURITY.md', 'security'],
    ['CONTRIBUTING.md', 'contributing'],
    ['CODEOWNERS', 'codeowners'],
    ['.github/CODEOWNERS', 'codeowners'],
    ['CHANGELOG.md', 'changelog'],
    ['Dockerfile', 'docker'],
  ]) {
    if (existsSync(join(root, file))) out.files.push(file)
  }

  return out
}

/**
 * The whole context picture for a project in one call: what exists, what is
 * missing, what the state file says, and whether a local-only file is at risk
 * of being committed.
 */
export async function projectContext(root) {
  const inRepo = await isRepo(root)
  const resolvedRoot = inRepo ? await repoRoot(root) : resolvePath(root)
  const detected = await detectProject(resolvedRoot)
  const origin = inRepo ? await originSlug(resolvedRoot).catch(() => null) : null
  const state = await readProjectState(resolvedRoot)

  const present = {}
  const risk = []
  for (const [kind, relative] of Object.entries(CONTEXT_FILES)) {
    const exists = existsSync(join(resolvedRoot, relative))
    const tracked = inRepo ? await isTracked(resolvedRoot, relative) : false
    const ignored = inRepo ? await isIgnored(resolvedRoot, relative) : false
    present[kind] = { relative, exists, tracked, ignored, policy: DEFAULT_POLICY[kind] ?? 'local' }
    // A local-only file that is tracked is a disclosure waiting to happen.
    if (present[kind].policy === 'local' && tracked) {
      risk.push({
        file: relative,
        issue: 'this file is meant to stay local but git is tracking it',
        fix: `git rm --cached ${relative}  (keeps the working copy, stops future commits)`,
      })
    }
  }

  const dirty = await git(['status', '--porcelain', '--untracked-files=normal'], { cwd: resolvedRoot })

  return {
    ok: true,
    root: resolvedRoot,
    isRepo: inRepo,
    slug: origin === null ? null : `${origin.owner}/${origin.name}`,
    remote: origin,
    detected,
    files: present,
    state: state.state,
    stateExists: state.exists,
    dirty: String(dirty.stdout).split('\n').filter((line) => line.trim() !== ''),
    risks: risk,
    missing: Object.entries({
      'AGENTS.md': present.agents.exists,
      'README.md': existsSync(join(resolvedRoot, 'README.md')),
      LICENSE: existsSync(join(resolvedRoot, 'LICENSE')),
      '.gitignore': existsSync(join(resolvedRoot, '.gitignore')),
      'CI workflow': existsSync(join(resolvedRoot, '.github', 'workflows')),
    })
      .filter(([, exists]) => !exists)
      .map(([name]) => name),
  }
}
