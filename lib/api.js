/**
 * GitHub REST v3 and GraphQL v4 surface used by the tools.
 *
 * Every function here takes a client as its first argument and returns plain
 * data. Nothing in this file decides policy — no confirmation prompts, no
 * logging, no formatting. That separation is what lets the same call serve a
 * tool, a scheduled maintenance run, and a test.
 *
 * Shapes returned are deliberately trimmed: full GitHub payloads carry fields
 * that bloat an agent's context without adding a decision.
 */

import { GitHubError } from './http.js'

/** Encode one path segment. */
function seg(value) {
  return encodeURIComponent(String(value))
}

/** `owner/repo` from either a slug string or an object. */
export function splitSlug(input) {
  if (input !== null && typeof input === 'object') {
    return { owner: String(input.owner ?? ''), repo: String(input.repo ?? input.name ?? '') }
  }
  const text = String(input ?? '').trim()
  const match = /^([^/\s]+)\/([^/\s]+)$/.exec(text)
  if (match === null) throw new Error(`expected "owner/repo", got "${text}"`)
  return { owner: match[1], repo: match[2] }
}

/** Base path for one repository. */
function repoPath(input) {
  const { owner, repo } = splitSlug(input)
  return `/repos/${seg(owner)}/${seg(repo)}`
}

// ───────────────────────────── identity ─────────────────────────────

/** The authenticated user. */
export async function getViewer(http) {
  const { data } = await http.request('GET', '/user')
  return trimUser(data)
}

/** Trim a user payload to what a decision needs. */
function trimUser(user) {
  if (user === null || typeof user !== 'object') return null
  return {
    login: user.login ?? null,
    id: user.id ?? null,
    name: user.name ?? null,
    type: user.type ?? null,
    htmlUrl: user.html_url ?? null,
    avatarUrl: user.avatar_url ?? null,
  }
}

/** Every organization the token can see. */
export async function listOrgs(http) {
  const { items } = await http.paginate('/user/orgs', { query: { per_page: 100 }, maxPages: 5 })
  return items.map((org) => ({ login: org.login, id: org.id, description: org.description ?? null }))
}

// ───────────────────────────── repositories ─────────────────────────────

/** Trim a repository payload. */
export function trimRepo(repo) {
  if (repo === null || typeof repo !== 'object') return null
  return {
    id: repo.id ?? null,
    name: repo.name ?? null,
    fullName: repo.full_name ?? null,
    owner: repo.owner?.login ?? null,
    private: repo.private === true,
    fork: repo.fork === true,
    archived: repo.archived === true,
    disabled: repo.disabled === true,
    defaultBranch: repo.default_branch ?? null,
    description: repo.description ?? null,
    homepage: repo.homepage ?? null,
    language: repo.language ?? null,
    topics: Array.isArray(repo.topics) ? repo.topics : [],
    stars: repo.stargazers_count ?? 0,
    forks: repo.forks_count ?? 0,
    openIssues: repo.open_issues_count ?? 0,
    sizeKb: repo.size ?? 0,
    license: repo.license?.spdx_id ?? null,
    visibility: repo.visibility ?? (repo.private === true ? 'private' : 'public'),
    htmlUrl: repo.html_url ?? null,
    cloneUrl: repo.clone_url ?? null,
    sshUrl: repo.ssh_url ?? null,
    pushedAt: repo.pushed_at ?? null,
    createdAt: repo.created_at ?? null,
    updatedAt: repo.updated_at ?? null,
    permissions: repo.permissions ?? null,
    allowMergeCommit: repo.allow_merge_commit ?? null,
    allowSquashMerge: repo.allow_squash_merge ?? null,
    allowRebaseMerge: repo.allow_rebase_merge ?? null,
    deleteBranchOnMerge: repo.delete_branch_on_merge ?? null,
    hasIssues: repo.has_issues ?? null,
    hasWiki: repo.has_wiki ?? null,
    hasPages: repo.has_pages ?? null,
    hasDiscussions: repo.has_discussions ?? null,
    hasProjects: repo.has_projects ?? null,
    securityAndAnalysis: repo.security_and_analysis ?? null,
  }
}

/** One repository. */
export async function getRepo(http, slug) {
  const { data } = await http.request('GET', repoPath(slug))
  return trimRepo(data)
}

/** List repositories for a user or the authenticated user. */
export async function listRepos(http, options = {}) {
  const who = options.owner ?? options.org
  const path = who === undefined ? '/user/repos' : `/users/${seg(who)}/repos`
  const query = {
    per_page: Math.min(100, Number(options.limit ?? 100)),
    sort: options.sort ?? 'pushed',
    direction: options.direction ?? 'desc',
    type: options.type ?? (who === undefined ? 'all' : undefined),
  }
  const { items, truncated } = await http.paginate(path, { query, maxPages: options.maxPages ?? 3 })
  return { repos: items.map(trimRepo), truncated }
}

/** Create a repository for the authenticated user or an organization. */
export async function createRepo(http, options) {
  const body = {
    name: options.name,
    description: options.description ?? '',
    private: options.private ?? true,
    has_issues: options.hasIssues ?? true,
    has_wiki: options.hasWiki ?? false,
    has_projects: options.hasProjects ?? false,
    has_discussions: options.hasDiscussions ?? false,
    auto_init: options.autoInit ?? false,
    gitignore_template: options.gitignoreTemplate,
    license_template: options.licenseTemplate,
    default_branch: options.defaultBranch ?? 'main',
  }
  for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key]
  if (Array.isArray(options.topics) && options.topics.length > 0) {
    body.topics = options.topics.slice(0, 20)
  }
  const path = options.org === undefined ? '/user/repos' : `/orgs/${seg(options.org)}/repos`
  const { data } = await http.request('POST', path, { body })
  const created = trimRepo(data)
  // `POST /user/repos` accepts topics but organizations historically ignored them.
  if (Array.isArray(options.topics) && options.topics.length > 0 && (created?.topics ?? []).length === 0) {
    await http.request('PUT', `${repoPath(created.fullName)}/topics`, { body: { names: body.topics } }).catch(() => {})
  }
  return created
}

/** Update repository settings. Only the supplied fields are sent. */
export async function updateRepo(http, slug, patch) {
  const map = {
    name: 'name',
    description: 'description',
    homepage: 'homepage',
    private: 'private',
    hasIssues: 'has_issues',
    hasWiki: 'has_wiki',
    hasProjects: 'has_projects',
    hasDiscussions: 'has_discussions',
    defaultBranch: 'default_branch',
    allowSquashMerge: 'allow_squash_merge',
    allowMergeCommit: 'allow_merge_commit',
    allowRebaseMerge: 'allow_rebase_merge',
    deleteBranchOnMerge: 'delete_branch_on_merge',
    allowAutoMerge: 'allow_auto_merge',
    archived: 'archived',
    webCommitSignoffRequired: 'web_commit_signoff_required',
    squashMergeCommitTitle: 'squash_merge_commit_title',
    squashMergeCommitMessage: 'squash_merge_commit_message',
    mergeCommitTitle: 'merge_commit_title',
    mergeCommitMessage: 'merge_commit_message',
  }
  const body = {}
  for (const [key, api] of Object.entries(map)) {
    if (patch[key] !== undefined) body[api] = patch[key]
  }
  if (Object.keys(body).length === 0) return { changed: false, repo: await getRepo(http, slug) }
  const { data } = await http.request('PATCH', repoPath(slug), { body })
  return { changed: true, repo: trimRepo(data) }
}

/** Replace the topic list. */
export async function setTopics(http, slug, names) {
  const clean = (Array.isArray(names) ? names : [])
    .map((name) => String(name).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, ''))
    .filter((name) => name !== '')
    .slice(0, 20)
  const { data } = await http.request('PUT', `${repoPath(slug)}/topics`, { body: { names: clean } })
  return { topics: Array.isArray(data?.names) ? data.names : clean }
}

/** Rename a repository. */
export async function renameRepo(http, slug, newName) {
  const { data } = await http.request('PATCH', repoPath(slug), { body: { name: newName } })
  return trimRepo(data)
}

/** Transfer a repository to another owner. */
export async function transferRepo(http, slug, newOwner) {
  const { data } = await http.request('POST', `${repoPath(slug)}/transfer`, { body: { new_owner: newOwner } })
  return { transferred: true, repository: trimRepo(data) }
}

/** Delete a repository. Irreversible. */
export async function deleteRepo(http, slug) {
  await http.request('DELETE', repoPath(slug))
  return { deleted: true, slug: typeof slug === 'string' ? slug : `${slug.owner}/${slug.repo}` }
}

/** Fork a repository into the authenticated account or an organization. */
export async function forkRepo(http, slug, options = {}) {
  const body = options.org === undefined ? {} : { organization: options.org }
  if (options.name !== undefined) body.name = options.name
  const { data } = await http.request('POST', `${repoPath(slug)}/forks`, { body })
  return trimRepo(data)
}

/** Collaborators with their permission level. */
export async function listCollaborators(http, slug) {
  const { data } = await http.request('GET', `${repoPath(slug)}/collaborators`, {
    query: { per_page: 100, affiliation: 'all' },
  })
  const users = Array.isArray(data) ? data : []
  return users.map((entry) => ({
    login: entry.login,
    id: entry.id,
    type: entry.type,
    permissions: entry.permissions ?? null,
    roleName: entry.role_name ?? null,
  }))
}

/** Add or update a collaborator's permission. */
export async function setCollaborator(http, slug, login, permission = 'push') {
  await http.request('PUT', `${repoPath(slug)}/collaborators/${seg(login)}`, {
    body: { permission },
  })
  return { ok: true, login, permission }
}

/** Remove a collaborator. */
export async function removeCollaborator(http, slug, login) {
  await http.request('DELETE', `${repoPath(slug)}/collaborators/${seg(login)}`)
  return { removed: true, login }
}

/** Deploy keys. */
export async function listDeployKeys(http, slug) {
  const { items } = await http.paginate(`${repoPath(slug)}/keys`, { maxPages: 3 })
  return items.map((key) => ({
    id: key.id,
    title: key.title,
    readOnly: key.read_only === true,
    verified: key.verified === true,
    createdAt: key.created_at ?? null,
    keyPreview: typeof key.key === 'string' ? `${key.key.slice(0, 24)}…` : null,
  }))
}

/** Add a deploy key. `key` is the public half of an SSH key. */
export async function addDeployKey(http, slug, options) {
  const { data } = await http.request('POST', `${repoPath(slug)}/keys`, {
    body: { title: options.title ?? 'dsh-github deploy key', key: options.key, read_only: options.readOnly !== false },
  })
  return { id: data?.id ?? null, title: data?.title ?? null, readOnly: data?.read_only === true }
}

/** Delete a deploy key. */
export async function deleteDeployKey(http, slug, id) {
  await http.request('DELETE', `${repoPath(slug)}/keys/${seg(id)}`)
  return { deleted: true, id }
}

/** Webhooks. */
export async function listHooks(http, slug) {
  const { items } = await http.paginate(`${repoPath(slug)}/hooks`, { maxPages: 3 })
  return items.map((hook) => ({
    id: hook.id,
    name: hook.name,
    active: hook.active === true,
    events: Array.isArray(hook.events) ? hook.events : [],
    url: hook.config?.url ?? null,
    contentType: hook.config?.content_type ?? null,
    insecureSsl: hook.config?.insecure_ssl ?? null,
    createdAt: hook.created_at ?? null,
    lastResponse: hook.last_response
      ? { status: hook.last_response.status ?? null, message: hook.last_response.message ?? null }
      : null,
  }))
}

/** Create a webhook. The secret is passed straight through and never returned. */
export async function createHook(http, slug, options) {
  const body = {
    name: options.name ?? 'web',
    active: options.active !== false,
    events: Array.isArray(options.events) && options.events.length > 0 ? options.events : ['push'],
    config: {
      url: options.url,
      content_type: options.contentType ?? 'json',
      insecure_ssl: options.insecureSsl === true ? '1' : '0',
    },
  }
  if (typeof options.secret === 'string' && options.secret !== '') body.config.secret = options.secret
  const { data } = await http.request('POST', `${repoPath(slug)}/hooks`, { body })
  return { id: data?.id ?? null, active: data?.active === true, events: data?.events ?? [], url: data?.config?.url ?? null }
}

/** Delete a webhook. */
export async function deleteHook(http, slug, id) {
  await http.request('DELETE', `${repoPath(slug)}/hooks/${seg(id)}`)
  return { deleted: true, id }
}

/** Ping a webhook so its delivery can be inspected. */
export async function pingHook(http, slug, id) {
  await http.request('POST', `${repoPath(slug)}/hooks/${seg(id)}/pings`)
  return { pinged: true, id }
}

// ───────────────────────────── branches and protection ─────────────────────────────

/** List branches. */
export async function listBranches(http, slug, options = {}) {
  const { items, truncated } = await http.paginate(`${repoPath(slug)}/branches`, {
    query: { per_page: 100, protected: options.protected },
    maxPages: options.maxPages ?? 3,
  })
  return {
    branches: items.map((branch) => ({
      name: branch.name,
      sha: branch.commit?.sha ?? null,
      protected: branch.protected === true,
    })),
    truncated,
  }
}

/** One branch. */
export async function getBranch(http, slug, name) {
  const { data } = await http.request('GET', `${repoPath(slug)}/branches/${seg(name)}`)
  return {
    name: data?.name ?? name,
    sha: data?.commit?.sha ?? null,
    protected: data?.protected === true,
    protection: data?.protection ?? null,
  }
}

/** Read branch protection. A 404 means "not protected". */
export async function getBranchProtection(http, slug, branch) {
  try {
    const { data } = await http.request('GET', `${repoPath(slug)}/branches/${seg(branch)}/protection`)
    return { protected: true, rules: data }
  } catch (error) {
    if (error instanceof GitHubError && error.isNotFound) return { protected: false, rules: null }
    throw error
  }
}

/** Apply the recommended protection to a branch. */
export async function protectBranch(http, slug, branch, options = {}) {
  const body = {
    required_status_checks:
      options.statusChecks === false
        ? null
        : {
            strict: options.strict !== false,
            contexts: Array.isArray(options.contexts) ? options.contexts : [],
          },
    enforce_admins: options.enforceAdmins === true,
    required_pull_request_reviews:
      options.requireReviews === false
        ? null
        : {
            dismiss_stale_reviews: true,
            require_code_owner_reviews: options.requireCodeOwnerReviews === true,
            required_approving_review_count: Number(options.requiredApprovals ?? 1),
          },
    restrictions: null,
    required_conversation_resolution: options.requireConversationResolution !== false,
    allow_force_pushes: options.allowForcePushes === true,
    allow_deletions: options.allowDeletions === true,
  }
  if (options.requiredSignatures === true) body.required_signatures = { enabled: true }
  const { data } = await http.request('PUT', `${repoPath(slug)}/branches/${seg(branch)}/protection`, { body })
  return { protected: true, branch, rules: data }
}

/** Remove branch protection. */
export async function unprotectBranch(http, slug, branch) {
  await http.request('DELETE', `${repoPath(slug)}/branches/${seg(branch)}/protection`)
  return { protected: false, branch }
}

/** Repository rulesets (the newer mechanism). */
export async function listRulesets(http, slug) {
  const { items } = await http.paginate(`${repoPath(slug)}/rulesets`, { maxPages: 2 })
  return items.map((set) => ({
    id: set.id,
    name: set.name,
    target: set.target,
    enforcement: set.enforcement,
    source_type: set.source_type,
  }))
}

// ───────────────────────────── issues ─────────────────────────────

/** Trim an issue payload. */
export function trimIssue(issue) {
  if (issue === null || typeof issue !== 'object') return null
  return {
    number: issue.number ?? null,
    title: issue.title ?? null,
    state: issue.state ?? null,
    stateReason: issue.state_reason ?? null,
    body: issue.body ?? '',
    user: issue.user?.login ?? null,
    labels: Array.isArray(issue.labels)
      ? issue.labels.map((label) => (typeof label === 'string' ? label : label?.name)).filter(Boolean)
      : [],
    assignees: Array.isArray(issue.assignees) ? issue.assignees.map((person) => person.login) : [],
    milestone: issue.milestone?.title ?? null,
    comments: issue.comments ?? 0,
    isPullRequest: issue.pull_request !== undefined,
    htmlUrl: issue.html_url ?? null,
    createdAt: issue.created_at ?? null,
    updatedAt: issue.updated_at ?? null,
    closedAt: issue.closed_at ?? null,
  }
}

/** Create an issue. */
export async function createIssue(http, slug, options) {
  const body = { title: options.title }
  if (options.body !== undefined) body.body = options.body
  if (Array.isArray(options.labels) && options.labels.length > 0) body.labels = options.labels
  if (Array.isArray(options.assignees) && options.assignees.length > 0) body.assignees = options.assignees
  if (options.milestone !== undefined) body.milestone = options.milestone
  const { data } = await http.request('POST', `${repoPath(slug)}/issues`, { body })
  return trimIssue(data)
}

/** One issue. */
export async function getIssue(http, slug, number) {
  const { data } = await http.request('GET', `${repoPath(slug)}/issues/${seg(number)}`)
  return trimIssue(data)
}

/** List issues. Pull requests are excluded by default. */
export async function listIssues(http, slug, options = {}) {
  const query = {
    state: options.state ?? 'open',
    per_page: Math.min(100, Number(options.limit ?? 50)),
    sort: options.sort ?? 'updated',
    direction: options.direction ?? 'desc',
    labels: Array.isArray(options.labels) ? options.labels.join(',') : options.labels,
    assignee: options.assignee,
    milestone: options.milestone,
    since: options.since,
  }
  const { items, truncated } = await http.paginate(`${repoPath(slug)}/issues`, { query, maxPages: options.maxPages ?? 3 })
  const issues = items.map(trimIssue).filter((issue) => options.includePullRequests === true || issue?.isPullRequest !== true)
  return { issues, truncated }
}

/** Update an issue: title, body, state, labels, assignees, milestone. */
export async function updateIssue(http, slug, number, patch) {
  const body = {}
  if (patch.title !== undefined) body.title = patch.title
  if (patch.body !== undefined) body.body = patch.body
  if (patch.state !== undefined) body.state = patch.state
  if (patch.stateReason !== undefined) body.state_reason = patch.stateReason
  if (patch.labels !== undefined) body.labels = patch.labels
  if (patch.assignees !== undefined) body.assignees = patch.assignees
  if (patch.milestone !== undefined) body.milestone = patch.milestone
  if (Object.keys(body).length === 0) return { changed: false, issue: await getIssue(http, slug, number) }
  const { data } = await http.request('PATCH', `${repoPath(slug)}/issues/${seg(number)}`, { body })
  return { changed: true, issue: trimIssue(data) }
}

/** Add a comment to an issue or pull request. */
export async function addIssueComment(http, slug, number, body) {
  const { data } = await http.request('POST', `${repoPath(slug)}/issues/${seg(number)}/comments`, { body: { body } })
  return { id: data?.id ?? null, htmlUrl: data?.html_url ?? null, createdAt: data?.created_at ?? null }
}

/** Update one existing comment. */
export async function updateIssueComment(http, slug, commentId, body) {
  const { data } = await http.request('PATCH', `${repoPath(slug)}/issues/comments/${seg(commentId)}`, { body: { body } })
  return { id: data?.id ?? null, htmlUrl: data?.html_url ?? null, updatedAt: data?.updated_at ?? null }
}

/**
 * Write a verification comment on a pull request, updating the previous one
 * instead of piling up a new comment on every run.
 *
 * A verification comment that repeats every CI run is noise a reviewer learns to
 * skip, so the comment is found by a hidden marker and edited in place. When the
 * marker is absent a new comment is created once.
 *
 * @param {{marker?: string, body: string}} options
 */
export async function upsertVerificationComment(http, slug, number, options = {}) {
  const marker = options.marker ?? '<!-- dsh-github:verification -->'
  const body = `${marker}\n${options.body}`
  const comments = await listIssueComments(http, slug, number, { maxPages: 5 })
  const existing = [...comments].reverse().find((comment) => String(comment.body ?? '').includes(marker))
  if (existing !== undefined) {
    const updated = await updateIssueComment(http, slug, existing.id, body)
    return { created: false, id: updated.id, htmlUrl: updated.htmlUrl ?? existing.htmlUrl }
  }
  const created = await addIssueComment(http, slug, number, body)
  return { created: true, id: created.id, htmlUrl: created.htmlUrl }
}

/** Comments on an issue or pull request. */
export async function listIssueComments(http, slug, number, options = {}) {
  const { items } = await http.paginate(`${repoPath(slug)}/issues/${seg(number)}/comments`, {
    query: { per_page: 100 },
    maxPages: options.maxPages ?? 3,
  })
  return items.map((comment) => ({
    id: comment.id,
    user: comment.user?.login ?? null,
    body: comment.body ?? '',
    createdAt: comment.created_at ?? null,
    htmlUrl: comment.html_url ?? null,
  }))
}

/** Labels, milestones, and issue templates in one call: the metadata a triage needs. */
export async function issueMeta(http, slug) {
  const [labels, milestones] = await Promise.all([
    http.paginate(`${repoPath(slug)}/labels`, { query: { per_page: 100 }, maxPages: 2 }),
    http.paginate(`${repoPath(slug)}/milestones`, { query: { per_page: 100, state: 'open' }, maxPages: 2 }),
  ])
  return {
    labels: labels.items.map((label) => ({ name: label.name, color: label.color, description: label.description ?? null })),
    milestones: milestones.items.map((ms) => ({ number: ms.number, title: ms.title, open: ms.open_issues ?? 0, closed: ms.closed_issues ?? 0 })),
  }
}

/** Ensure a label exists, creating it when missing. */
export async function ensureLabel(http, slug, name, color = '0e8a16', description = '') {
  try {
    const { data } = await http.request('GET', `${repoPath(slug)}/labels/${seg(name)}`)
    return { created: false, label: { name: data?.name ?? name, color: data?.color ?? color } }
  } catch (error) {
    if (!(error instanceof GitHubError) || !error.isNotFound) throw error
  }
  const { data } = await http.request('POST', `${repoPath(slug)}/labels`, { body: { name, color, description } })
  return { created: true, label: { name: data?.name ?? name, color: data?.color ?? color } }
}

// ───────────────────────────── pull requests ─────────────────────────────

/** Trim a pull request payload. */
export function trimPull(pull) {
  if (pull === null || typeof pull !== 'object') return null
  return {
    number: pull.number ?? null,
    title: pull.title ?? null,
    state: pull.state ?? null,
    draft: pull.draft === true,
    merged: pull.merged === true,
    mergeable: pull.mergeable ?? null,
    mergeableState: pull.mergeable_state ?? null,
    user: pull.user?.login ?? null,
    head: pull.head?.ref ?? null,
    headSha: pull.head?.sha ?? null,
    base: pull.base?.ref ?? null,
    baseSha: pull.base?.sha ?? null,
    additions: pull.additions ?? null,
    deletions: pull.deletions ?? null,
    changedFiles: pull.changed_files ?? null,
    commits: pull.commits ?? null,
    body: pull.body ?? '',
    labels: Array.isArray(pull.labels) ? pull.labels.map((label) => label.name) : [],
    requestedReviewers: Array.isArray(pull.requested_reviewers) ? pull.requested_reviewers.map((person) => person.login) : [],
    htmlUrl: pull.html_url ?? null,
    createdAt: pull.created_at ?? null,
    mergedAt: pull.merged_at ?? null,
  }
}

/** Create a pull request. */
export async function createPull(http, slug, options) {
  const body = {
    title: options.title,
    head: options.head,
    base: options.base,
    body: options.body ?? '',
    draft: options.draft === true,
  }
  if (options.maintainerCanModify === false) body.maintainer_can_modify = false
  const { data } = await http.request('POST', `${repoPath(slug)}/pulls`, { body })
  return trimPull(data)
}

/** One pull request. */
export async function getPull(http, slug, number) {
  const { data } = await http.request('GET', `${repoPath(slug)}/pulls/${seg(number)}`)
  return trimPull(data)
}

/** List pull requests. */
export async function listPulls(http, slug, options = {}) {
  const query = {
    state: options.state ?? 'open',
    per_page: Math.min(100, Number(options.limit ?? 50)),
    sort: options.sort ?? 'updated',
    direction: options.direction ?? 'desc',
    head: options.head,
    base: options.base,
  }
  const { items, truncated } = await http.paginate(`${repoPath(slug)}/pulls`, { query, maxPages: options.maxPages ?? 3 })
  return { pulls: items.map(trimPull), truncated }
}

/** Update a pull request: title, body, state, base. */
export async function updatePull(http, slug, number, patch) {
  const body = {}
  if (patch.title !== undefined) body.title = patch.title
  if (patch.body !== undefined) body.body = patch.body
  if (patch.state !== undefined) body.state = patch.state
  if (patch.base !== undefined) body.base = patch.base
  if (Object.keys(body).length === 0) return { changed: false, pull: await getPull(http, slug, number) }
  const { data } = await http.request('PATCH', `${repoPath(slug)}/pulls/${seg(number)}`, { body })
  return { changed: true, pull: trimPull(data) }
}

/** Files changed by a pull request, with patches. */
export async function pullFiles(http, slug, number, options = {}) {
  const { items, truncated } = await http.paginate(`${repoPath(slug)}/pulls/${seg(number)}/files`, {
    query: { per_page: 100 },
    maxPages: options.maxPages ?? 5,
  })
  return {
    files: items.map((file) => ({
      filename: file.filename,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      changes: file.changes,
      patch: options.includePatch === false ? undefined : file.patch ?? null,
    })),
    truncated,
  }
}

/** Commits on a pull request. */
export async function pullCommits(http, slug, number, options = {}) {
  const { items } = await http.paginate(`${repoPath(slug)}/pulls/${seg(number)}/commits`, {
    query: { per_page: 100 },
    maxPages: options.maxPages ?? 3,
  })
  return items.map((commit) => ({
    sha: commit.sha,
    shortSha: String(commit.sha ?? '').slice(0, 7),
    message: commit.commit?.message ?? '',
    author: commit.commit?.author?.name ?? commit.author?.login ?? null,
    date: commit.commit?.author?.date ?? null,
  }))
}

/** Mark a draft pull request ready for review. */
export async function markReady(http, slug, number) {
  // GraphQL is the only documented way to flip draft on an existing pull request.
  const data = await http.graphql(
    `mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { number isDraft } } }`,
    { id: await pullNodeId(http, slug, number) },
  )
  return { ready: true, number, draft: data?.markPullRequestReadyForReview?.pullRequest?.isDraft ?? false }
}

/** The GraphQL node id of a pull request. */
export async function pullNodeId(http, slug, number) {
  const { owner, repo } = splitSlug(slug)
  const data = await http.graphql(
    `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } } }`,
    { owner, name: repo, number: Number(number) },
  )
  const id = data?.repository?.pullRequest?.id
  if (typeof id !== 'string' || id === '') throw new Error(`pull request #${number} not found in ${owner}/${repo}`)
  return id
}

/**
 * The merge readiness verdict: is this pull request safe to merge right now.
 *
 * This deliberately returns *why* it cannot merge, because "mergeable: false"
 * alone sends a caller into guessing.
 */
export async function mergeReadiness(http, slug, number) {
  const pull = await getPull(http, slug, number)
  const checks = await combinedChecks(http, slug, pull?.headSha).catch(() => null)
  const reviews = await listReviews(http, slug, number).catch(() => [])
  const blockers = []
  if (pull?.merged === true) blockers.push('already merged')
  if (pull?.state === 'closed' && pull?.merged !== true) blockers.push('closed without merging')
  if (pull?.draft === true) blockers.push('still a draft')
  if (pull?.mergeable === false) blockers.push('a merge conflict exists')
  if (pull?.mergeableState === 'blocked') blockers.push('branch protection is blocking the merge')
  if (pull?.mergeableState === 'behind') blockers.push('the head branch is behind the base branch')
  if (checks !== null && checks.state !== 'success' && checks.total > 0) blockers.push(`checks are ${checks.state}`)
  const approvals = reviews.filter((review) => review.state === 'APPROVED').length
  const changesRequested = reviews.filter((review) => review.state === 'CHANGES_REQUESTED').length
  if (changesRequested > 0) blockers.push(`${changesRequested} review(s) requested changes`)
  return {
    number: Number(number),
    mergeable: blockers.length === 0,
    blockers,
    approvals,
    changesRequested,
    checks: checks === null ? null : { state: checks.state, total: checks.total, failing: checks.failing },
    mergeableState: pull?.mergeableState ?? null,
  }
}

/** Merge a pull request. */
export async function mergePull(http, slug, number, options = {}) {
  const method = options.method ?? 'squash'
  const body = { merge_method: method }
  if (options.commitTitle !== undefined) body.commit_title = options.commitTitle
  if (options.commitMessage !== undefined) body.commit_message = options.commitMessage
  if (options.sha !== undefined) body.sha = options.sha
  if (options.deleteBranch === true) {
    const pull = await getPull(http, slug, number)
    if (pull?.head !== null && pull?.head !== undefined) {
      // Deleting after the merge is a branch operation, not part of the merge call.
      setTimeout(() => {
        http.request('DELETE', `${repoPath(slug)}/git/refs/heads/${seg(pull.head)}`).catch(() => {})
      }, 1500)
    }
  }
  const { data } = await http.request('PUT', `${repoPath(slug)}/pulls/${seg(number)}/merge`, { body })
  return {
    merged: data?.merged === true,
    sha: data?.sha ?? null,
    message: data?.message ?? null,
    method,
  }
}

/** Reviews on a pull request. */
export async function listReviews(http, slug, number, options = {}) {
  const { items } = await http.paginate(`${repoPath(slug)}/pulls/${seg(number)}/reviews`, {
    query: { per_page: 100 },
    maxPages: options.maxPages ?? 3,
  })
  return items.map((review) => ({
    id: review.id,
    user: review.user?.login ?? null,
    state: review.state,
    body: review.body ?? '',
    submittedAt: review.submitted_at ?? null,
    htmlUrl: review.html_url ?? null,
  }))
}

/** Submit a review. `event` is APPROVE, REQUEST_CHANGES, or COMMENT. */
export async function submitReview(http, slug, number, options) {
  const body = { event: options.event, body: options.body ?? '' }
  if (Array.isArray(options.comments) && options.comments.length > 0) {
    body.comments = options.comments.map((comment) => ({
      path: comment.path,
      body: comment.body,
      line: comment.line,
      side: comment.side ?? 'RIGHT',
    }))
  }
  if (options.commitId !== undefined) body.commit_id = options.commitId
  const { data } = await http.request('POST', `${repoPath(slug)}/pulls/${seg(number)}/reviews`, { body })
  return { id: data?.id ?? null, state: data?.state ?? options.event, htmlUrl: data?.html_url ?? null }
}

/** Ask people to review. */
export async function requestReviewers(http, slug, number, options) {
  const body = {}
  if (Array.isArray(options.reviewers) && options.reviewers.length > 0) body.reviewers = options.reviewers
  if (Array.isArray(options.teams) && options.teams.length > 0) body.team_reviewers = options.teams
  const { data } = await http.request('POST', `${repoPath(slug)}/pulls/${seg(number)}/requested_reviewers`, { body })
  return {
    requested: Array.isArray(data?.requested_reviewers) ? data.requested_reviewers.map((person) => person.login) : [],
  }
}

/** Inline review comments and their threads. */
export async function reviewThreads(http, slug, number, options = {}) {
  const { owner, repo } = splitSlug(slug)
  const data = await http.graphql(
    `query($owner: String!, $name: String!, $number: Int!, $first: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          reviewThreads(first: $first) {
            totalCount
            nodes {
              id
              isResolved
              isOutdated
              path
              line
              comments(first: 20) {
                totalCount
                nodes { id author { login } body createdAt }
              }
            }
          }
        }
      }
    }`,
    { owner, name: repo, number: Number(number), first: Math.min(100, Number(options.limit ?? 50)) },
  )
  const threads = data?.repository?.pullRequest?.reviewThreads
  return {
    total: threads?.totalCount ?? 0,
    threads: (threads?.nodes ?? []).map((thread) => ({
      id: thread.id,
      resolved: thread.isResolved === true,
      outdated: thread.isOutdated === true,
      path: thread.path ?? null,
      line: thread.line ?? null,
      comments: (thread.comments?.nodes ?? []).map((comment) => ({
        id: comment.id,
        author: comment.author?.login ?? null,
        body: comment.body ?? '',
        createdAt: comment.createdAt ?? null,
      })),
    })),
  }
}

/** Resolve or unresolve one review thread. */
export async function resolveReviewThread(http, threadId, resolved = true) {
  const mutation = resolved ? 'resolveReviewThread' : 'unresolveReviewThread'
  const data = await http.graphql(
    `mutation($id: ID!) { ${mutation}(input: { threadId: $id }) { thread { id isResolved } } }`,
    { id: threadId },
  )
  return { id: threadId, resolved: data?.[mutation]?.thread?.isResolved ?? resolved }
}

/** Add a reply to an existing review thread. */
export async function replyToThread(http, threadId, body) {
  const data = await http.graphql(
    `mutation($id: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $id, body: $body }) { comment { id body } } }`,
    { id: threadId, body },
  )
  return { commentId: data?.addPullRequestReviewThreadReply?.comment?.id ?? null }
}

// ───────────────────────────── checks, statuses, actions ─────────────────────────────

/**
 * Combined check state for a commit: GitHub's own summary plus the exact list of
 * failing contexts. A caller uses `failing` to open the right log.
 */
export async function combinedChecks(http, slug, ref) {
  const { data } = await http.request('GET', `${repoPath(slug)}/commits/${seg(ref)}/check-runs`, {
    query: { per_page: 100 },
  })
  const runs = Array.isArray(data?.check_runs) ? data.check_runs : []
  const statuses = await http
    .request('GET', `${repoPath(slug)}/commits/${seg(ref)}/status`)
    .then((result) => (Array.isArray(result.data?.statuses) ? result.data.statuses : []))
    .catch(() => [])
  const failing = []
  const pending = []
  for (const run of runs) {
    const state = run.conclusion ?? run.status
    if (run.conclusion === 'failure' || run.conclusion === 'timed_out' || run.conclusion === 'cancelled') {
      failing.push({ name: run.name, conclusion: run.conclusion, id: run.id, htmlUrl: run.html_url ?? null, kind: 'check-run' })
    } else if (run.status !== 'completed') {
      pending.push({ name: run.name, status: run.status, id: run.id, kind: 'check-run' })
    }
    if (state === undefined) continue
  }
  for (const status of statuses) {
    if (status.state === 'failure' || status.state === 'error') {
      failing.push({ name: status.context, conclusion: status.state, id: status.id ?? null, targetUrl: status.target_url ?? null, kind: 'status' })
    } else if (status.state === 'pending') {
      pending.push({ name: status.context, status: 'pending', id: status.id ?? null, kind: 'status' })
    }
  }
  const total = runs.length + statuses.length
  let state = 'success'
  if (failing.length > 0) state = 'failure'
  else if (pending.length > 0) state = 'pending'
  else if (total === 0) state = 'none'
  return {
    ref,
    state,
    total,
    failing,
    pending,
    runs: runs.map((run) => ({
      id: run.id,
      name: run.name,
      status: run.status,
      conclusion: run.conclusion ?? null,
      startedAt: run.started_at ?? null,
      completedAt: run.completed_at ?? null,
      htmlUrl: run.html_url ?? null,
    })),
    statuses: statuses.map((status) => ({
      context: status.context,
      state: status.state,
      description: status.description ?? null,
      targetUrl: status.target_url ?? null,
    })),
  }
}

/** Workflows defined in a repository. */
export async function listWorkflows(http, slug) {
  const { items } = await http.paginate(`${repoPath(slug)}/actions/workflows`, { query: { per_page: 100 }, maxPages: 2 })
  return items.map((workflow) => ({
    id: workflow.id,
    name: workflow.name,
    path: workflow.path,
    state: workflow.state,
    htmlUrl: workflow.html_url ?? null,
  }))
}

/** Recent workflow runs, newest first. */
export async function listWorkflowRuns(http, slug, options = {}) {
  const query = {
    per_page: Math.min(100, Number(options.limit ?? 20)),
    branch: options.branch,
    status: options.status,
    event: options.event,
    actor: options.actor,
  }
  const path =
    options.workflowId === undefined
      ? `${repoPath(slug)}/actions/runs`
      : `${repoPath(slug)}/actions/workflows/${seg(options.workflowId)}/runs`
  const { items, truncated } = await http.paginate(path, { query, maxPages: options.maxPages ?? 2 })
  const runs = options.workflowId === undefined ? items.flatMap((page) => page.workflow_runs ?? []) : items
  const seen = new Set()
  return {
    runs: runs
      .filter((run) => {
        if (seen.has(run.id)) return false
        seen.add(run.id)
        return true
      })
      .map(trimRun),
    truncated,
  }
}

/** Trim a workflow run. */
export function trimRun(run) {
  return {
    id: run.id,
    name: run.name ?? null,
    workflowId: run.workflow_id ?? null,
    event: run.event ?? null,
    status: run.status ?? null,
    conclusion: run.conclusion ?? null,
    branch: run.head_branch ?? null,
    headSha: run.head_sha ?? null,
    attempt: run.run_attempt ?? 1,
    createdAt: run.created_at ?? null,
    updatedAt: run.updated_at ?? null,
    htmlUrl: run.html_url ?? null,
    actor: run.actor?.login ?? null,
  }
}

/** One workflow run with its jobs. */
export async function getWorkflowRun(http, slug, runId) {
  const [run, jobs] = await Promise.all([
    http.request('GET', `${repoPath(slug)}/actions/runs/${seg(runId)}`),
    http.paginate(`${repoPath(slug)}/actions/runs/${seg(runId)}/jobs`, { query: { per_page: 100 }, maxPages: 2 }),
  ])
  return {
    run: trimRun(run.data),
    jobs: jobs.items.map((job) => ({
      id: job.id,
      name: job.name,
      status: job.status,
      conclusion: job.conclusion ?? null,
      startedAt: job.started_at ?? null,
      completedAt: job.completed_at ?? null,
      steps: Array.isArray(job.steps)
        ? job.steps.map((step) => ({ number: step.number, name: step.name, status: step.status, conclusion: step.conclusion ?? null }))
        : [],
      htmlUrl: job.html_url ?? null,
    })),
  }
}

/**
 * Download a job's log as text.
 *
 * The endpoint answers with a redirect to a pre-signed URL, so the raw body is
 * requested and `fetch` follows the redirect itself.
 */
export async function jobLog(http, slug, jobId, options = {}) {
  const url = http.url(`${repoPath(slug)}/actions/jobs/${seg(jobId)}/logs`)
  const response = await http.fetchOnce(url, 'GET', http.headers({ accept: 'application/vnd.github+json' }), { signal: options.signal })
  if (!response.ok) {
    throw new GitHubError(`could not download log for job ${jobId}: HTTP ${response.status}`, { status: response.status })
  }
  const text = await response.text()
  const limit = options.maxChars ?? 40_000
  const truncated = text.length > limit
  return {
    jobId: Number(jobId),
    bytes: text.length,
    truncated,
    text: truncated ? `${text.slice(0, limit)}\n… (${text.length - limit} more characters truncated)` : text,
  }
}

/** Re-run a workflow run, optionally only its failed jobs. */
export async function rerunWorkflow(http, slug, runId, options = {}) {
  const path =
    options.failedOnly === true
      ? `${repoPath(slug)}/actions/runs/${seg(runId)}/rerun-failed-jobs`
      : `${repoPath(slug)}/actions/runs/${seg(runId)}/rerun`
  await http.request('POST', path, { body: options.failedOnly === true ? { enable_debug_logging: options.debug === true } : {} })
  return { rerun: true, runId: Number(runId), failedOnly: options.failedOnly === true }
}

/** Cancel a workflow run. */
export async function cancelWorkflow(http, slug, runId) {
  await http.request('POST', `${repoPath(slug)}/actions/runs/${seg(runId)}/cancel`)
  return { cancelRequested: true, runId: Number(runId) }
}

/** Trigger a workflow_dispatch run. */
export async function dispatchWorkflow(http, slug, workflowId, options = {}) {
  const body = { ref: options.ref ?? 'main' }
  if (options.inputs !== undefined) body.inputs = options.inputs
  await http.request('POST', `${repoPath(slug)}/actions/workflows/${seg(workflowId)}/dispatches`, { body })
  return { dispatched: true, workflowId, ref: body.ref }
}

/** Repository Actions secrets, names only — GitHub never returns their values. */
export async function listSecrets(http, slug) {
  const [repoSecrets, orgSecrets, variables] = await Promise.all([
    http.request('GET', `${repoPath(slug)}/actions/secrets`).then((r) => r.data?.secrets ?? []).catch(() => []),
    http.request('GET', `${repoPath(slug)}/actions/organization-secrets`).then((r) => r.data?.secrets ?? []).catch(() => []),
    http.request('GET', `${repoPath(slug)}/actions/variables`).then((r) => r.data?.variables ?? []).catch(() => []),
  ])
  return {
    repositorySecrets: repoSecrets.map((secret) => ({ name: secret.name, updatedAt: secret.updated_at ?? null })),
    organizationSecrets: orgSecrets.map((secret) => ({ name: secret.name, updatedAt: secret.updated_at ?? null })),
    variables: variables.map((variable) => ({ name: variable.name, updatedAt: variable.updated_at ?? null })),
  }
}

/** Artifacts produced by a run. */
export async function listArtifacts(http, slug, runId) {
  const { items } = await http.paginate(`${repoPath(slug)}/actions/runs/${seg(runId)}/artifacts`, {
    query: { per_page: 100 },
    maxPages: 2,
  })
  return items.map((artifact) => ({
    id: artifact.id,
    name: artifact.name,
    sizeBytes: artifact.size_in_bytes ?? 0,
    expired: artifact.expired === true,
    createdAt: artifact.created_at ?? null,
    archiveDownloadUrl: artifact.archive_download_url ?? null,
  }))
}

/**
 * Wait for a run to reach a conclusion.
 *
 * This is the method that makes "the build passed" an observed fact instead of
 * an assumption: it polls until the run reports `completed`, then returns the
 * conclusion. A timeout returns the last observed state, never a success.
 */
export async function waitForRun(http, slug, runId, options = {}) {
  const timeoutMs = Math.min(Math.max(10_000, Number(options.timeoutMs ?? 600_000)), 3_600_000)
  const intervalMs = Math.min(Math.max(2_000, Number(options.intervalMs ?? 10_000)), 60_000)
  const started = Date.now()
  let last = null
  const history = []
  for (;;) {
    const current = await getWorkflowRun(http, slug, runId)
    last = current.run
    history.push({ at: new Date().toISOString(), status: last.status, conclusion: last.conclusion })
    if (last.status === 'completed') {
      const failingJobs = current.jobs.filter((job) => job.conclusion === 'failure' || job.conclusion === 'timed_out')
      return {
        completed: true,
        conclusion: last.conclusion,
        success: last.conclusion === 'success',
        run: last,
        jobs: current.jobs,
        failingJobs: failingJobs.map((job) => ({
          id: job.id,
          name: job.name,
          failedSteps: job.steps.filter((step) => step.conclusion === 'failure').map((step) => step.name),
        })),
        elapsedMs: Date.now() - started,
        polls: history.length,
      }
    }
    if (options.signal?.aborted === true) {
      return { completed: false, cancelled: true, run: last, elapsedMs: Date.now() - started, polls: history.length }
    }
    if (Date.now() - started > timeoutMs) {
      return {
        completed: false,
        timedOut: true,
        run: last,
        elapsedMs: Date.now() - started,
        polls: history.length,
        note: 'the run did not finish within the timeout; its real state is unknown',
      }
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, intervalMs)
      options.signal?.addEventListener?.('abort', () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
    })
  }
}

// ───────────────────────────── releases ─────────────────────────────

/** Trim a release payload. */
export function trimRelease(release) {
  if (release === null || typeof release !== 'object') return null
  return {
    id: release.id ?? null,
    tagName: release.tag_name ?? null,
    name: release.name ?? null,
    draft: release.draft === true,
    prerelease: release.prerelease === true,
    targetCommitish: release.target_commitish ?? null,
    body: release.body ?? '',
    htmlUrl: release.html_url ?? null,
    tarballUrl: release.tarball_url ?? null,
    zipballUrl: release.zipball_url ?? null,
    createdAt: release.created_at ?? null,
    publishedAt: release.published_at ?? null,
    author: release.author?.login ?? null,
    assets: Array.isArray(release.assets)
      ? release.assets.map((asset) => ({
          id: asset.id,
          name: asset.name,
          sizeBytes: asset.size ?? 0,
          contentType: asset.content_type ?? null,
          downloadCount: asset.download_count ?? 0,
          downloadUrl: asset.browser_download_url ?? null,
          createdAt: asset.created_at ?? null,
          digest: asset.digest ?? null,
        }))
      : [],
  }
}

/** Create a release. */
export async function createRelease(http, slug, options) {
  const body = {
    tag_name: options.tagName,
    target_commitish: options.target ?? undefined,
    name: options.name ?? options.tagName,
    body: options.body ?? '',
    draft: options.draft === true,
    prerelease: options.prerelease === true,
    generate_release_notes: options.generateNotes === true,
  }
  for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key]
  const { data } = await http.request('POST', `${repoPath(slug)}/releases`, { body })
  return trimRelease(data)
}

/** Update a release by id or tag. */
export async function updateRelease(http, slug, id, patch) {
  const body = {}
  if (patch.tagName !== undefined) body.tag_name = patch.tagName
  if (patch.name !== undefined) body.name = patch.name
  if (patch.body !== undefined) body.body = patch.body
  if (patch.draft !== undefined) body.draft = patch.draft
  if (patch.prerelease !== undefined) body.prerelease = patch.prerelease
  const { data } = await http.request('PATCH', `${repoPath(slug)}/releases/${seg(id)}`, { body })
  return trimRelease(data)
}

/** Get a release by tag. */
export async function getReleaseByTag(http, slug, tag) {
  const { data } = await http.request('GET', `${repoPath(slug)}/releases/tags/${seg(tag)}`)
  return trimRelease(data)
}

/** List releases. */
export async function listReleases(http, slug, options = {}) {
  const { items, truncated } = await http.paginate(`${repoPath(slug)}/releases`, {
    query: { per_page: Math.min(100, Number(options.limit ?? 30)) },
    maxPages: options.maxPages ?? 2,
  })
  return { releases: items.map(trimRelease), truncated }
}

/** Delete a release; the tag is left in place unless `deleteTag` is set. */
export async function deleteRelease(http, slug, id, options = {}) {
  await http.request('DELETE', `${repoPath(slug)}/releases/${seg(id)}`)
  if (options.deleteTag === true && typeof options.tagName === 'string') {
    await http.request('DELETE', `${repoPath(slug)}/git/refs/tags/${seg(options.tagName)}`).catch(() => {})
  }
  return { deleted: true, id }
}

/**
 * Upload a release asset.
 *
 * Assets go to `uploads.github.com` with a binary body, which is a different
 * host from the REST API, so this method builds its own URL.
 */
export async function uploadReleaseAsset(http, slug, releaseId, options) {
  const { owner, repo } = splitSlug(slug)
  const name = options.name ?? 'asset'
  const base =
    http.host === 'github.com' || http.host === 'api.github.com'
      ? 'https://uploads.github.com'
      : `https://${http.host}/api/uploads`
  const url = `${base}/repos/${seg(owner)}/${seg(repo)}/releases/${seg(releaseId)}/assets?name=${seg(name)}`
  const response = await http.fetchOnce(
    url,
    'POST',
    http.headers({ 'content-type': options.contentType ?? 'application/octet-stream' }),
    { body: options.body, signal: options.signal },
  )
  const text = await response.text()
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {
    payload = { message: text.slice(0, 300) }
  }
  if (!response.ok) {
    throw new GitHubError(`asset upload failed: HTTP ${response.status} ${payload?.message ?? ''}`, {
      status: response.status,
      body: payload,
    })
  }
  return {
    id: payload?.id ?? null,
    name: payload?.name ?? name,
    sizeBytes: payload?.size ?? null,
    downloadUrl: payload?.browser_download_url ?? null,
    digest: payload?.digest ?? null,
  }
}

/** Delete one release asset. */
export async function deleteReleaseAsset(http, slug, assetId) {
  await http.request('DELETE', `${repoPath(slug)}/releases/assets/${seg(assetId)}`)
  return { deleted: true, assetId }
}

// ───────────────────────────── commit status ─────────────────────────────

/** Post a commit status. */
export async function createStatus(http, slug, sha, options) {
  const { data } = await http.request('POST', `${repoPath(slug)}/statuses/${seg(sha)}`, {
    body: {
      state: options.state,
      context: options.context ?? 'dsh-github',
      description: options.description ?? '',
      target_url: options.targetUrl,
    },
  })
  return { id: data?.id ?? null, state: data?.state ?? options.state }
}

// ───────────────────────────── search ─────────────────────────────

/** Search repositories. */
export async function searchRepos(http, query, options = {}) {
  const { data } = await http.request('GET', '/search/repositories', {
    query: { q: query, per_page: Math.min(100, Number(options.limit ?? 20)), sort: options.sort },
  })
  return {
    total: data?.total_count ?? 0,
    repos: (data?.items ?? []).map(trimRepo),
  }
}

/** Search issues and pull requests. */
export async function searchIssues(http, query, options = {}) {
  const { data } = await http.request('GET', '/search/issues', {
    query: { q: query, per_page: Math.min(100, Number(options.limit ?? 20)), sort: options.sort, order: options.order },
  })
  return { total: data?.total_count ?? 0, issues: (data?.items ?? []).map(trimIssue) }
}

/** Search code. Requires the `code` scope in practice. */
export async function searchCode(http, query, options = {}) {
  const { data } = await http.request('GET', '/search/code', {
    query: { q: query, per_page: Math.min(100, Number(options.limit ?? 20)) },
  })
  return {
    total: data?.total_count ?? 0,
    hits: (data?.items ?? []).map((item) => ({
      path: item.path,
      repo: item.repository?.full_name ?? null,
      htmlUrl: item.html_url ?? null,
      sha: item.sha ?? null,
    })),
  }
}

// ───────────────────────────── GraphQL extras ─────────────────────────────

/**
 * Vulnerability alerts through GraphQL.
 *
 * Used instead of the REST Dependabot endpoints because the GraphQL field is
 * available wherever the REST alert APIs are gated differently, and both are
 * tried by the caller.
 */
export async function vulnerabilityAlerts(http, slug, options = {}) {
  const { owner, repo } = splitSlug(slug)
  const data = await http.graphql(
    `query($owner: String!, $name: String!, $first: Int!) {
      repository(owner: $owner, name: $name) {
        vulnerabilityAlerts(first: $first) {
          totalCount
          nodes {
            createdAt
            dismissedAt
            securityVulnerability {
              severity
              advisory { ghsaId summary permalink }
              package { name ecosystem }
              vulnerableVersionRange
              firstPatchedVersion { identifier }
            }
          }
        }
      }
    }`,
    { owner, name: repo, first: Math.min(100, Number(options.limit ?? 100)) },
  )
  const alerts = data?.repository?.vulnerabilityAlerts
  return {
    total: alerts?.totalCount ?? 0,
    alerts: (alerts?.nodes ?? []).map((node) => ({
      severity: node.securityVulnerability?.severity ?? null,
      advisory: node.securityVulnerability?.advisory?.ghsaId ?? null,
      summary: node.securityVulnerability?.advisory?.summary ?? null,
      permalink: node.securityVulnerability?.advisory?.permalink ?? null,
      package: node.securityVulnerability?.package?.name ?? null,
      ecosystem: node.securityVulnerability?.package?.ecosystem ?? null,
      vulnerableRange: node.securityVulnerability?.vulnerableVersionRange ?? null,
      firstPatched: node.securityVulnerability?.firstPatchedVersion?.identifier ?? null,
      dismissed: node.dismissedAt !== null && node.dismissedAt !== undefined,
    })),
  }
}

/** Dependabot alerts through REST, as the fallback path. */
export async function dependabotAlerts(http, slug, options = {}) {
  try {
    const { items } = await http.paginate(`${repoPath(slug)}/dependabot/alerts`, {
      query: { per_page: 100, state: options.state ?? 'open' },
      maxPages: 2,
    })
    return {
      available: true,
      alerts: items.map((alert) => ({
        number: alert.number,
        state: alert.state,
        severity: alert.security_advisory?.severity ?? alert.security_vulnerability?.severity ?? null,
        summary: alert.security_advisory?.summary ?? null,
        package: alert.dependency?.package?.name ?? null,
        ecosystem: alert.dependency?.package?.ecosystem ?? null,
        manifestPath: alert.dependency?.manifest_path ?? null,
        vulnerableRange: alert.security_vulnerability?.vulnerable_version_range ?? null,
        firstPatched: alert.security_vulnerability?.first_patched_version?.identifier ?? null,
        htmlUrl: alert.html_url ?? null,
        createdAt: alert.created_at ?? null,
      })),
    }
  } catch (error) {
    if (error instanceof GitHubError && (error.status === 403 || error.status === 404)) {
      return { available: false, reason: `Dependabot alerts unavailable: ${error.message}`, alerts: [] }
    }
    throw error
  }
}

/** Repository health fields only GraphQL exposes cheaply. */
export async function repoInsights(http, slug) {
  const { owner, repo } = splitSlug(slug)
  const data = await http.graphql(
    `query($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) {
        nameWithOwner
        isPrivate
        isArchived
        defaultBranchRef { name }
        licenseInfo { spdxId name }
        stargazerCount
        forkCount
        watchers { totalCount }
        issues(states: OPEN) { totalCount }
        pullRequests(states: OPEN) { totalCount }
        hasIssuesEnabled
        hasWikiEnabled
        hasDiscussionsEnabled
        hasProjectsEnabled
        securityPolicyUrl
        codeOfConduct { name }
        object(expression: "HEAD:README.md") { ... on Blob { byteSize } }
      }
    }`,
    { owner, name: repo },
  )
  const r = data?.repository
  return {
    nameWithOwner: r?.nameWithOwner ?? null,
    private: r?.isPrivate ?? null,
    archived: r?.isArchived ?? null,
    defaultBranch: r?.defaultBranchRef?.name ?? null,
    license: r?.licenseInfo?.spdxId ?? null,
    stars: r?.stargazerCount ?? null,
    forks: r?.forkCount ?? null,
    watchers: r?.watchers?.totalCount ?? null,
    openIssues: r?.issues?.totalCount ?? null,
    openPulls: r?.pullRequests?.totalCount ?? null,
    features: {
      issues: r?.hasIssuesEnabled ?? null,
      wiki: r?.hasWikiEnabled ?? null,
      discussions: r?.hasDiscussionsEnabled ?? null,
      projects: r?.hasProjectsEnabled ?? null,
    },
    securityPolicyUrl: r?.securityPolicyUrl ?? null,
    codeOfConduct: r?.codeOfConduct?.name ?? null,
    readmeBytes: r?.object?.byteSize ?? null,
  }
}

/** Count contributors, the cheapest signal that a project is maintained. */
export async function contributorCount(http, slug) {
  try {
    const { items } = await http.paginate(`${repoPath(slug)}/contributors`, { query: { per_page: 1, anon: 'false' }, maxPages: 1 })
    return { known: items.length, note: 'paged with per_page=1; GitHub reports the rest through the Link header' }
  } catch {
    return { known: null, note: 'contributors unavailable' }
  }
}

/** Delete a branch ref. */
export async function deleteBranch(http, slug, branch) {
  await http.request('DELETE', `${repoPath(slug)}/git/refs/heads/${seg(branch)}`)
  return { deleted: true, branch }
}

/** Create a branch ref from a sha. */
export async function createBranchRef(http, slug, branch, sha) {
  const { data } = await http.request('POST', `${repoPath(slug)}/git/refs`, {
    body: { ref: `refs/heads/${branch}`, sha },
  })
  return { created: true, branch, sha: data?.object?.sha ?? sha }
}

/** Compare two refs, giving the commit list a review needs. */
export async function compare(http, slug, base, head) {
  const { data } = await http.request('GET', `${repoPath(slug)}/compare/${seg(base)}...${seg(head)}`)
  return {
    status: data?.status ?? null,
    aheadBy: data?.ahead_by ?? 0,
    behindBy: data?.behind_by ?? 0,
    totalCommits: data?.total_commits ?? 0,
    commits: (data?.commits ?? []).map((commit) => ({
      sha: commit.sha,
      shortSha: String(commit.sha ?? '').slice(0, 7),
      message: commit.commit?.message ?? '',
    })),
    files: (data?.files ?? []).map((file) => ({
      filename: file.filename,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
    })),
  }
}

/** The tree of a ref, one level by default. */
export async function tree(http, slug, ref, options = {}) {
  const { data } = await http.request('GET', `${repoPath(slug)}/git/trees/${seg(ref)}`, {
    query: { recursive: options.recursive === true ? '1' : undefined },
  })
  const entries = Array.isArray(data?.tree) ? data.tree : []
  return {
    sha: data?.sha ?? null,
    truncated: data?.truncated === true,
    entries: entries
      .filter((entry) => options.recursive !== true || entry.type === 'blob')
      .slice(0, options.limit ?? 500)
      .map((entry) => ({ path: entry.path, type: entry.type, size: entry.size ?? null, sha: entry.sha })),
  }
}

/** Read one file's text at a ref. */
export async function readFile(http, slug, path, options = {}) {
  const { data } = await http.request('GET', `${repoPath(slug)}/contents/${path.split('/').map(seg).join('/')}`, {
    query: { ref: options.ref },
  })
  if (data?.type !== 'file') return { found: false, type: data?.type ?? null }
  const content = typeof data.content === 'string' ? Buffer.from(data.content, data.encoding ?? 'base64').toString('utf8') : ''
  return { found: true, path: data.path, sha: data.sha, size: data.size, content, htmlUrl: data.html_url ?? null }
}

/** Write one file through the contents API, creating or updating as needed. */
export async function writeFile(http, slug, path, options) {
  const body = {
    message: options.message,
    content: Buffer.from(options.content, 'utf8').toString('base64'),
    branch: options.branch,
  }
  if (options.sha !== undefined) body.sha = options.sha
  const { data } = await http.request('PUT', `${repoPath(slug)}/contents/${path.split('/').map(seg).join('/')}`, { body })
  return { ok: true, path, commit: data?.commit?.sha ?? null, htmlUrl: data?.content?.html_url ?? null }
}

/** Pages configuration. A 404 means Pages is not enabled. */
export async function pagesInfo(http, slug) {
  try {
    const { data } = await http.request('GET', `${repoPath(slug)}/pages`)
    return {
      enabled: true,
      status: data?.status ?? null,
      htmlUrl: data?.html_url ?? null,
      cname: data?.cname ?? null,
      buildType: data?.build_type ?? null,
      source: data?.source ?? null,
    }
  } catch (error) {
    if (error instanceof GitHubError && error.isNotFound) return { enabled: false }
    throw error
  }
}

/** Enable Pages from a branch directory. */
export async function enablePages(http, slug, options = {}) {
  const source = { branch: options.branch ?? 'gh-pages', path: options.path ?? '/' }
  const body = options.buildType === undefined ? { source } : { build_type: options.buildType }
  const { data } = await http.request('POST', `${repoPath(slug)}/pages`, { body })
  return { enabled: true, htmlUrl: data?.html_url ?? null, status: data?.status ?? null }
}

/** Request a Pages build. */
export async function buildPages(http, slug) {
  await http.request('POST', `${repoPath(slug)}/pages/builds`)
  return { buildRequested: true }
}

/** Wiki: whether it exists, by probing a page. */
export async function wikiInfo(http, slug) {
  const repo = await getRepo(http, slug)
  let accessible = false
  try {
    const response = await http.fetchOnce(
      `https://github.com/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/wiki`,
      'GET',
      http.headers(),
      {},
    )
    accessible = response.status === 200
  } catch {
    accessible = false
  }
  return { enabled: repo.hasWiki === true, accessible }
}

/** Discussions: count and latest, through GraphQL. */
export async function discussions(http, slug, options = {}) {
  const { owner, repo } = splitSlug(slug)
  const data = await http.graphql(
    `query($owner: String!, $name: String!, $first: Int!) {
      repository(owner: $owner, name: $name) {
        hasDiscussionsEnabled
        discussions(first: $first, orderBy: { field: UPDATED_AT, direction: DESC }) {
          totalCount
          nodes { number title isAnswered updatedAt category { name } url }
        }
      }
    }`,
    { owner, name: repo, first: Math.min(50, Number(options.limit ?? 20)) },
  )
  const d = data?.repository
  return {
    enabled: d?.hasDiscussionsEnabled === true,
    total: d?.discussions?.totalCount ?? 0,
    items: (d?.discussions?.nodes ?? []).map((node) => ({
      number: node.number,
      title: node.title,
      answered: node.isAnswered === true,
      category: node.category?.name ?? null,
      updatedAt: node.updatedAt ?? null,
      url: node.url ?? null,
    })),
  }
}

/** Projects v2 attached to a repository. */
export async function projects(http, slug, options = {}) {
  const { owner, repo } = splitSlug(slug)
  const data = await http.graphql(
    `query($owner: String!, $name: String!, $first: Int!) {
      repository(owner: $owner, name: $name) {
        projectsV2(first: $first) {
          totalCount
          nodes { id number title url public closed }
        }
      }
    }`,
    { owner, name: repo, first: Math.min(50, Number(options.limit ?? 20)) },
  )
  const p = data?.repository?.projectsV2
  return {
    total: p?.totalCount ?? 0,
    projects: (p?.nodes ?? []).map((node) => ({
      id: node.id,
      number: node.number,
      title: node.title,
      url: node.url,
      public: node.public === true,
      closed: node.closed === true,
    })),
  }
}

/** Organization info. */
export async function getOrg(http, login) {
  const { data } = await http.request('GET', `/orgs/${seg(login)}`)
  return {
    login: data?.login ?? null,
    id: data?.id ?? null,
    name: data?.name ?? null,
    description: data?.description ?? null,
    plan: data?.plan?.name ?? null,
    publicRepos: data?.public_repos ?? null,
    privateRepos: data?.total_private_repos ?? null,
    members: data?.members_url !== undefined,
    htmlUrl: data?.html_url ?? null,
  }
}

/** Members of an organization. */
export async function orgMembers(http, login, options = {}) {
  const { items } = await http.paginate(`/orgs/${seg(login)}/members`, {
    query: { per_page: 100, role: options.role },
    maxPages: 2,
  })
  return items.map((user) => ({ login: user.login, id: user.id, htmlUrl: user.html_url ?? null }))
}
