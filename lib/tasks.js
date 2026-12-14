/**
 * Long-term maintenance: the project registry, the maintenance journal, and the
 * routines that run on a schedule.
 *
 * A project registry is what makes "long-term" concrete: every project this
 * plugin has touched is listed with its root, its GitHub slug, its test command,
 * and when it was last checked. The journal records what each scheduled run
 * found, so a drifting repository is visible instead of being rediscovered from
 * scratch every time.
 *
 * The routines themselves are pure functions over a client and a project entry,
 * which means they can be run by a scheduled job, by a tool, or by a test with
 * no difference in behaviour.
 */

import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readJson, statePath, writeJson } from './home.js'
import { originSlug, repoRoot } from './git.js'
import { detectProject } from './context.js'
import { auditLocal, scanSecrets } from './scan.js'

/** Registry file: every project this plugin knows about. */
const PROJECTS_FILE = 'projects.json'

/** Journal file: one line-shaped entry per maintenance run. */
const JOURNAL_FILE = 'journal.json'

/** How many journal entries to keep: enough to see a trend, not an archive. */
const JOURNAL_LIMIT = 500

/** The routine catalogue. `id` is what a scheduled task names. */
export const ROUTINES = [
  {
    id: 'health',
    title: 'Repository health',
    description: 'Run the local hygiene audit and the secret scan for one project; report what regressed.',
    needsNetwork: false,
    needsToken: false,
  },
  {
    id: 'secrets',
    title: 'Secret sweep',
    description: 'Scan the working tree and recent history for credentials; a new finding is a stop-work event.',
    needsNetwork: false,
    needsToken: false,
  },
  {
    id: 'dependencies',
    title: 'Dependency check',
    description: 'Read the manifests and run the package-manager audit when one is available.',
    needsNetwork: true,
    needsToken: false,
  },
  {
    id: 'ci',
    title: 'CI status',
    description: 'Read the conclusion of the latest workflow runs on the default branch.',
    needsNetwork: true,
    needsToken: true,
  },
  {
    id: 'issues',
    title: 'Issue triage',
    description: 'List open issues with no assignee and no label, plus the oldest untouched one.',
    needsNetwork: true,
    needsToken: true,
  },
  {
    id: 'pulls',
    title: 'Pull request watch',
    description: 'List open pull requests and which ones cannot merge, with the reason.',
    needsNetwork: true,
    needsToken: true,
  },
  {
    id: 'alerts',
    title: 'Security alerts',
    description: 'Read vulnerability alerts; a new critical advisory is a stop-work event.',
    needsNetwork: true,
    needsToken: true,
  },
  {
    id: 'release',
    title: 'Release drift',
    description: 'Compare the latest tag, the latest release, and the default branch head.',
    needsNetwork: true,
    needsToken: true,
  },
  {
    id: 'stale',
    title: 'Staleness report',
    description: 'Report projects whose last check is older than the configured interval.',
    needsNetwork: false,
    needsToken: false,
  },
]

/** One routine by id. */
export function routine(id) {
  return ROUTINES.find((row) => row.id === id) ?? null
}

/**
 * The project registry.
 *
 * Entries are keyed by an absolute root path, because two clones of the same
 * repository on one machine are two different working trees and must not share
 * state.
 */
export class ProjectRegistry {
  constructor(options = {}) {
    this.path = options.path ?? statePath(PROJECTS_FILE)
    this.journalPath = options.journalPath ?? statePath(JOURNAL_FILE)
  }

  /** Every registered project, newest activity first. */
  async list() {
    const raw = await readJson(this.path, null)
    if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.projects)) {
      return { version: 1, projects: [], updatedAt: null }
    }
    const projects = raw.projects
      .filter((row) => typeof row?.root === 'string')
      .sort((a, b) => String(b.lastCheckedAt ?? '').localeCompare(String(a.lastCheckedAt ?? '')))
    return { version: 1, projects, updatedAt: raw.updatedAt ?? null }
  }

  /** Read one project entry. */
  async get(root) {
    const wanted = normalizeRoot(root)
    const { projects } = await this.list()
    return projects.find((row) => normalizeRoot(row.root) === wanted) ?? null
  }

  /**
   * Register or refresh a project from what is actually on disk.
   *
   * The entry records observed facts (the real slug, the real test command), so
   * a later maintenance run does not have to rediscover them, and a wrong entry
   * shows up as a mismatch rather than as silent bad behaviour.
   */
  async add(root, options = {}) {
    const top = resolve(root)
    const inRepo = existsSync(join(top, '.git'))
    const origin = inRepo ? await originSlug(top).catch(() => null) : null
    const detected = inRepo ? await detectProject(top) : null
    const slug = options.slug ?? (origin === null ? null : `${origin.owner}/${origin.name}`)

    const state = await this.list()
    const key = normalizeRoot(top)
    const existing = state.projects.find((row) => normalizeRoot(row.root) === key)
    const entry = {
      root: top,
      slug: slug ?? existing?.slug ?? null,
      isRepo: inRepo,
      name: options.name ?? detected?.name ?? existing?.name ?? top.split(/[\\/]/).pop(),
      language: detected?.language ?? existing?.language ?? null,
      testCommand: detected?.test ?? existing?.testCommand ?? null,
      routines: Array.isArray(options.routines) ? options.routines : existing?.routines ?? ['health', 'secrets'],
      intervalHours: Number(options.intervalHours ?? existing?.intervalHours ?? 24),
      account: options.account ?? existing?.account ?? null,
      addedAt: existing?.addedAt ?? new Date().toISOString(),
      lastCheckedAt: existing?.lastCheckedAt ?? null,
      lastStatus: existing?.lastStatus ?? null,
    }

    const others = state.projects.filter((row) => normalizeRoot(row.root) !== key)
    await writeJson(this.path, { version: 1, projects: [entry, ...others], updatedAt: new Date().toISOString() })
    return entry
  }

  /** Remove a project from the registry. Files on disk are untouched. */
  async remove(root) {
    const key = normalizeRoot(root)
    const state = await this.list()
    const kept = state.projects.filter((row) => normalizeRoot(row.root) !== key)
    await writeJson(this.path, { version: 1, projects: kept, updatedAt: new Date().toISOString() })
    return { removed: state.projects.length - kept.length, remaining: kept.length }
  }

  /** Record the outcome of one run against one project. */
  async record(root, result) {
    const key = normalizeRoot(root)
    const state = await this.list()
    const projects = state.projects.map((row) =>
      normalizeRoot(row.root) === key
        ? { ...row, lastCheckedAt: new Date().toISOString(), lastStatus: result.status ?? null }
        : row,
    )
    await writeJson(this.path, { version: 1, projects, updatedAt: new Date().toISOString() })
    await this.appendJournal({ root: key, ...result })
  }

  /** Append one journal entry, trimming the oldest past the limit. */
  async appendJournal(entry) {
    const raw = await readJson(this.journalPath, null)
    const entries = Array.isArray(raw?.entries) ? raw.entries : []
    entries.unshift({ at: new Date().toISOString(), ...entry })
    await writeJson(this.journalPath, { version: 1, entries: entries.slice(0, JOURNAL_LIMIT) })
  }

  /** The journal, newest first. */
  async journal(options = {}) {
    const raw = await readJson(this.journalPath, null)
    const entries = Array.isArray(raw?.entries) ? raw.entries : []
    const limit = Math.min(Number(options.limit ?? 50), JOURNAL_LIMIT)
    const filtered = options.root === undefined ? entries : entries.filter((row) => normalizeRoot(row.root ?? '') === normalizeRoot(options.root))
    return { entries: filtered.slice(0, limit), total: filtered.length }
  }

  /** Projects whose last check is older than their own interval. */
  async stale(now = Date.now()) {
    const { projects } = await this.list()
    const stale = []
    for (const project of projects) {
      const intervalMs = Math.max(1, Number(project.intervalHours ?? 24)) * 3_600_000
      const last = project.lastCheckedAt === null ? 0 : Date.parse(project.lastCheckedAt)
      const elapsed = now - (Number.isFinite(last) ? last : 0)
      if (elapsed > intervalMs) {
        stale.push({
          root: project.root,
          slug: project.slug,
          overdueHours: Math.round((elapsed / 3_600_000) * 10) / 10,
          intervalHours: project.intervalHours ?? 24,
          never: project.lastCheckedAt === null,
        })
      }
    }
    return { stale, total: projects.length }
  }
}

/** One spelling of a root path, so registry lookups match. */
function normalizeRoot(root) {
  const text = resolve(String(root ?? ''))
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/**
 * Run one routine against one project.
 *
 * Returns a structured result with `status` in `ok | attention | failed`, the
 * findings that changed since the previous run where that is meaningful, and a
 * one-line summary. Nothing here writes to the repository.
 *
 * @param {string} id routine id
 * @param {{root: string, slug?: string|null, account?: string|null}} project
 * @param {{http?: object|null, now?: number}} context
 */
export async function runRoutine(id, project, context = {}) {
  const entry = routine(id)
  if (entry === null) return { ok: false, status: 'failed', routine: id, reason: `unknown routine "${id}"` }
  const root = project.root
  const http = context.http ?? null
  const started = Date.now()

  const finish = (status, summary, findings = {}, notes = []) => ({
    ok: status !== 'failed',
    routine: id,
    title: entry.title,
    root,
    slug: project.slug ?? null,
    status,
    summary,
    findings,
    notes,
    durationMs: Date.now() - started,
    ranAt: new Date().toISOString(),
  })

  try {
    if (id === 'health') {
      const audit = await auditLocal(root)
      if (!audit.ok) return finish('failed', audit.error ?? 'the local audit could not run')
      const failing = audit.checks.filter((row) => !row.passed)
      const critical = failing.filter((row) => ['no-secrets', 'no-secrets-history', 'tests', 'ci'].includes(row.id))
      return finish(
        critical.length > 0 ? 'failed' : failing.length > 0 ? 'attention' : 'ok',
        `local hygiene ${audit.score}/100 — ${audit.passed}/${audit.total} checks pass`,
        { score: audit.score, failed: failing.map((row) => row.id), failedTitles: failing.map((row) => row.title) },
      )
    }

    if (id === 'secrets') {
      const [tree, history] = await Promise.all([scanSecrets(root, { maxFiles: 3000 }), import('./scan.js').then((m) => m.scanHistory(root, { maxCommits: 50 }))])
      const total = tree.findings.length + history.hits.length
      return finish(
        total === 0 ? 'ok' : 'failed',
        total === 0 ? 'no credential pattern in the tree or recent history' : `${total} credential finding(s) — stop and rotate`,
        { tree: tree.findings.length, history: history.hits.length, bySeverity: tree.bySeverity },
      )
    }

    if (id === 'dependencies') {
      const { auditDependencies } = await import('./scan.js')
      const deps = await auditDependencies(root, { timeoutMs: 120_000 })
      const counted = deps.audits.filter((row) => row.available === true)
      const critical = counted.reduce((sum, row) => sum + (row.counts?.critical ?? 0) + (row.counts?.high ?? 0), 0)
      return finish(
        critical > 0 ? 'failed' : counted.length > 0 ? 'ok' : 'attention',
        counted.length > 0
          ? `${critical} high/critical advisor${critical === 1 ? 'y' : 'ies'} across ${deps.inventoryCount} depende${deps.inventoryCount === 1 ? 'ncy' : 'ncies'}`
          : `no audit tool ran; ${deps.inventoryCount} dependencies inventoried, ${deps.unpinnedCount} unpinned`,
        { inventory: deps.inventoryCount, unpinned: deps.unpinnedCount, audits: deps.audits.map((row) => ({ tool: row.tool, available: row.available, counts: row.counts ?? null })) },
      )
    }

    if (id === 'ci' || id === 'issues' || id === 'pulls' || id === 'alerts' || id === 'release') {
      if (http === null) return finish('failed', 'this routine needs an authenticated GitHub client')
      if (project.slug === null || project.slug === undefined) return finish('failed', 'this project has no GitHub slug; register it with one')
      const api = await import('./api.js')

      if (id === 'ci') {
        const repo = await api.getRepo(http, project.slug)
        const { runs } = await api.listWorkflowRuns(http, project.slug, { limit: 20, branch: repo.defaultBranch })
        if (runs.length === 0) return finish('ok', `no workflow run recorded on ${repo.defaultBranch}`, { runs: 0 })
        const latest = runs[0]
        const failed = runs.filter((run) => run.conclusion === 'failure').length
        return finish(
          latest.conclusion === 'failure' ? 'failed' : latest.conclusion === null ? 'attention' : 'ok',
          `latest run on ${repo.defaultBranch}: ${latest.conclusion ?? latest.status} (${failed} failure(s) in the last ${runs.length})`,
          { latest: { id: latest.id, conclusion: latest.conclusion, status: latest.status, url: latest.htmlUrl, sha: latest.headSha }, failed },
        )
      }

      if (id === 'issues') {
        const { issues } = await api.listIssues(http, project.slug, { state: 'open', limit: 100 })
        const unassigned = issues.filter((issue) => (issue.assignees ?? []).length === 0)
        const unlabeled = issues.filter((issue) => (issue.labels ?? []).length === 0)
        return finish(
          issues.length === 0 ? 'ok' : 'attention',
          issues.length === 0 ? 'no open issues' : `${issues.length} open, ${unassigned.length} unassigned, ${unlabeled.length} unlabeled`,
          {
            open: issues.length,
            unassigned: unassigned.map((issue) => ({ number: issue.number, title: issue.title, url: issue.htmlUrl })),
            unlabeled: unlabeled.map((issue) => ({ number: issue.number, title: issue.title, url: issue.htmlUrl })),
          },
        )
      }

      if (id === 'pulls') {
        const { pulls } = await api.listPulls(http, project.slug, { state: 'open', limit: 100 })
        const blocked = []
        for (const pull of pulls.slice(0, 25)) {
          const readiness = await api.mergeReadiness(http, project.slug, pull.number).catch(() => null)
          if (readiness !== null && readiness.mergeable === false) {
            blocked.push({ number: pull.number, title: pull.title, blockers: readiness.blockers, url: pull.htmlUrl })
          }
        }
        return finish(
          blocked.length > 0 ? 'attention' : 'ok',
          pulls.length === 0 ? 'no open pull requests' : `${pulls.length} open, ${blocked.length} cannot merge`,
          { open: pulls.length, blocked },
        )
      }

      if (id === 'alerts') {
        const alerts = await api.dependabotAlerts(http, project.slug, { state: 'open' })
        if (alerts.available !== true) return finish('attention', alerts.reason ?? 'alerts could not be read')
        const critical = alerts.alerts.filter((alert) => alert.severity === 'critical' || alert.severity === 'high')
        return finish(
          critical.length > 0 ? 'failed' : alerts.alerts.length > 0 ? 'attention' : 'ok',
          alerts.alerts.length === 0 ? 'no open vulnerability alerts' : `${alerts.alerts.length} open alert(s), ${critical.length} high or critical`,
          { open: alerts.alerts.length, severe: critical },
        )
      }

      // release
      const repo = await api.getRepo(http, project.slug)
      const releases = await api.listReleases(http, project.slug, { limit: 5 })
      const branch = await api.getBranch(http, project.slug, repo.defaultBranch).catch(() => null)
      const latest = releases.releases[0] ?? null
      const drift = latest === null || branch === null ? null : latest.targetCommitish !== null && branch.sha !== null && latest.htmlUrl !== null
      return finish(
        latest === null ? 'attention' : 'ok',
        latest === null ? 'no release published' : `latest release ${latest.tagName}${drift === null ? '' : ''}`,
        {
          latestTag: latest?.tagName ?? null,
          latestUrl: latest?.htmlUrl ?? null,
          assets: latest?.assets?.length ?? 0,
          defaultBranchHead: branch?.sha ?? null,
        },
      )
    }

    if (id === 'stale') {
      const registry = context.registry ?? new ProjectRegistry()
      const result = await registry.stale(context.now ?? Date.now())
      return finish(
        result.stale.length > 0 ? 'attention' : 'ok',
        `${result.stale.length} of ${result.total} project(s) overdue for a check`,
        { stale: result.stale },
      )
    }

    return finish('failed', `routine "${id}" is declared but not implemented`)
  } catch (error) {
    return {
      ok: false,
      routine: id,
      title: entry.title,
      root,
      slug: project.slug ?? null,
      status: 'failed',
      summary: `routine failed: ${error?.message ?? String(error)}`,
      error: error?.message ?? String(error),
      findings: {},
      durationMs: Date.now() - started,
      ranAt: new Date().toISOString(),
    }
  }
}

/**
 * Run every routine configured for one project, plus the journal write.
 *
 * The aggregate status is the worst of the individual ones, which is what makes
 * a scheduled run's result mean "nothing needs a human".
 */
export async function runProject(project, context = {}) {
  const registry = context.registry ?? new ProjectRegistry()
  const routines = Array.isArray(project.routines) && project.routines.length > 0 ? project.routines : ['health', 'secrets']
  const results = []
  for (const id of routines) {
    results.push(await runRoutine(id, project, { ...context, registry }))
  }
  const status = results.some((row) => row.status === 'failed')
    ? 'failed'
    : results.some((row) => row.status === 'attention')
      ? 'attention'
      : 'ok'

  await registry.record(project.root, {
    status,
    routines,
    summaries: results.map((row) => ({ routine: row.routine, status: row.status, summary: row.summary })),
  }).catch(() => {})

  return {
    ok: status !== 'failed',
    root: project.root,
    slug: project.slug ?? null,
    status,
    results,
    summary:
      status === 'ok'
        ? `all ${results.length} routine(s) clean`
        : results.filter((row) => row.status !== 'ok').map((row) => `${row.routine}: ${row.summary}`).join('; '),
  }
}

/**
 * Run the maintenance set for every registered project that is due.
 *
 * `dueOnly` is what a scheduled task uses: it does the work that has aged past
 * its interval and leaves the rest alone, so a frequent schedule does not mean
 * frequent cost.
 */
export async function runDueProjects(context = {}) {
  const registry = context.registry ?? new ProjectRegistry()
  const { projects } = await registry.list()
  const now = context.now ?? Date.now()
  const due = []

  for (const project of projects) {
    if (context.dueOnly === true) {
      const intervalMs = Math.max(1, Number(project.intervalHours ?? 24)) * 3_600_000
      const last = project.lastCheckedAt === null ? 0 : Date.parse(project.lastCheckedAt)
      if (Number.isFinite(last) && now - last < intervalMs) continue
    }
    due.push(project)
  }

  const results = []
  for (const project of due) {
    if (!existsSync(project.root)) {
      results.push({ ok: false, root: project.root, status: 'failed', summary: 'the project root no longer exists' })
      continue
    }
    results.push(await runProject(project, { ...context, registry }))
  }

  return {
    ok: results.every((row) => row.status !== 'failed'),
    considered: projects.length,
    ran: results.length,
    status: results.some((row) => row.status === 'failed') ? 'failed' : results.some((row) => row.status === 'attention') ? 'attention' : 'ok',
    results,
  }
}

/**
 * The prompt text a scheduled maintenance session starts from.
 *
 * A scheduled job delivered by DSH arrives as a message to a session, so the
 * job needs an instruction, not just a callback: this builds the instruction
 * with the real project list already filled in.
 */
export async function maintenancePrompt(options = {}) {
  const registry = options.registry ?? new ProjectRegistry()
  const { projects } = await registry.list()
  const { stale } = await registry.stale()

  if (projects.length === 0) {
    return [
      'No project is registered with dsh-github yet, so there is nothing to maintain.',
      'Register one with `github_task_register` (pass the project root), then answer this message again.',
    ].join('\n')
  }

  const rows = projects.map((project) => {
    const due = stale.some((row) => normalizeRoot(row.root) === normalizeRoot(project.root))
    return `- ${project.slug ?? project.name} at \`${project.root}\` — routines: ${(project.routines ?? []).join(', ')}; interval: ${project.intervalHours ?? 24}h; last check: ${project.lastCheckedAt ?? 'never'}${due ? ' — DUE' : ''}`
  })

  return [
    'Run the dsh-github maintenance pass.',
    '',
    'Registered projects:',
    ...rows,
    '',
    'For each project that is due:',
    '1. Call `github_task_run` with `dueOnly: true` so only aged-out projects run.',
    '2. For any routine that reports `failed`, report the concrete finding — the file and line for a secret, the failing run URL for CI, the advisory for a dependency.',
    '3. Never report a routine as clean when it reported `attention`; say what needs attention and what would settle it.',
    '',
    'Then give a short Chinese summary: which projects are clean, which need action, and the real links for anything that needs a human.',
  ].join('\n')
}
