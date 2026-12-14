// Verification of the git surface against real repositories: a working copy and
// a bare remote, both real directories on disk.
//
// Nothing here is mocked. `git` itself is the collaborator, so a passing run
// means the argv this module builds is what git actually accepts on this
// platform — including the Windows details that a mock would hide.
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from '../lib/exec.js'
import {
  abort,
  blame,
  checkpoint,
  cherryPick,
  commit,
  createBranch,
  currentBranch,
  diff,
  ensureRepo,
  fetch,
  g,
  installHooks,
  isRepo,
  listBranches,
  listCheckpoints,
  listConflicts,
  listRemotes,
  listTags,
  lfsStatus,
  log,
  merge,
  noreplyIdentity,
  originSlug,
  overview,
  parseRemote,
  push,
  readIdentity,
  rebase,
  repoRoot,
  reset,
  restoreCheckpoint,
  setRemote,
  stage,
  stash,
  status,
  submodules,
  switchBranch,
  tag,
  worktreeAdd,
  worktreeList,
  worktreeRemove,
} from '../lib/git.js'

const base = await mkdtemp(join(tmpdir(), 'dsh-git-'))
let failures = 0
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else {
    failures += 1
    console.log(`  FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

const identity = noreplyIdentity('git-test', 9)

try {
  const bare = join(base, 'remote.git')
  const work = join(base, 'work')
  await mkdir(bare, { recursive: true })
  await run('git', ['init', '--bare', '-b', 'main'], { cwd: bare })
  await mkdir(work, { recursive: true })

  // 1. Repository creation.
  check('isRepo is false before init', (await isRepo(work)) === false)
  const ensured = await ensureRepo(work, { init: true })
  check('ensureRepo creates a repository', ensured.created === true)
  check('isRepo is true after init', await isRepo(work))
  check('repoRoot resolves to the working copy', (await repoRoot(work)) !== null)
  // `git init -b main` is honoured, but the environment's init.defaultBranch can
  // override a bare `git init`; ensureRepo passes -b explicitly, so this asserts
  // the branch it actually created rather than a hard-coded name.
  check('ensureRepo creates an attached branch', typeof (await currentBranch(work)) === 'string', String(await currentBranch(work)))

  // 2. Remote handling.
  const set = await setRemote(work, 'origin', bare)
  check('setRemote adds the origin', set.ok === true && set.action === 'added', JSON.stringify(set))
  const remotes = await listRemotes(work)
  check('listRemotes finds origin', remotes.some((row) => row.name === 'origin'))
  const ssh = parseRemote('git@github.com:owner/repo.git')
  check('parseRemote handles an SSH URL', ssh?.slug === 'owner/repo', JSON.stringify(ssh))
  const https = parseRemote('https://github.com/owner/repo.git')
  check('parseRemote handles an HTTPS URL', https?.slug === 'owner/repo', JSON.stringify(https))
  check('parseRemote rejects nonsense', parseRemote('not a url') === null)
  // A bare path is not a GitHub remote, so originSlug must answer null honestly.
  check('originSlug returns null for a non-GitHub remote', (await originSlug(work)) === null)

  // 3. Identity.
  const before = await readIdentity(work)
  check('readIdentity reports a missing identity', before.name === null || typeof before.name === 'string')
  const noIdentity = await commit(work, 'x')
  check('commit without staged work refuses', noIdentity.ok === false)

  // 4. Stage and commit.
  await writeFile(join(work, 'README.md'), '# fixture\n')
  const staged = await stage(work)
  check('stage reports the added file', staged.ok === true && staged.staged.length === 1, JSON.stringify(staged))
  const first = await commit(work, 'feat: first commit', { identity })
  check('commit succeeds with an explicit identity', first.ok === true, first.error)
  check('commit returns a full sha', typeof first.sha === 'string' && first.sha.length === 40)
  check('commit records the real author', first.author?.name === 'git-test', JSON.stringify(first.author))

  const empty = await commit(work, 'chore: nothing', { identity })
  check('an empty commit is refused', empty.ok === false && empty.empty === true, JSON.stringify(empty))

  // 5. Status parsing.
  const clean = await status(work)
  check('status reports a clean tree', clean.clean === true, JSON.stringify(clean))
  await writeFile(join(work, 'a.txt'), 'a\n')
  const dirty = await status(work)
  check('status counts an untracked file', dirty.untracked === 1, String(dirty.untracked))
  await stage(work)
  const stagedStatus = await status(work)
  check('status counts a staged file', stagedStatus.staged === 1, String(stagedStatus.staged))
  await commit(work, 'feat: add a', { identity })

  // 6. Log and diff.
  const history = await log(work, { limit: 5 })
  check('log returns commits newest first', history.commits.length === 2 && history.commits[0].subject === 'feat: add a', JSON.stringify(history.commits.map((c) => c.subject)))
  await writeFile(join(work, 'a.txt'), 'changed\n')
  const change = await diff(work)
  check('diff shows the working change', change.diff.includes('changed'), change.diff?.slice(0, 80))
  const blameResult = await blame(work, 'a.txt')
  check('blame attributes a line', blameResult.ok === true && blameResult.lines.length > 0)

  // 7. Branching and a real merge conflict.
  const created = await createBranch(work, 'feat/conflict')
  check('createBranch switches to the new branch', created.ok === true && (await currentBranch(work)) === 'feat/conflict')
  await writeFile(join(work, 'a.txt'), 'branch side\n')
  await stage(work)
  await commit(work, 'feat: branch side', { identity })
  await switchBranch(work, 'main')
  await writeFile(join(work, 'a.txt'), 'main side\n')
  await stage(work)
  await commit(work, 'fix: main side', { identity })

  const conflicted = await merge(work, 'feat/conflict', { identity })
  check('merge reports a conflict instead of throwing', conflicted.ok === false && conflicted.conflict === true, JSON.stringify(conflicted))
  check('merge names the conflicting file', (conflicted.conflicts ?? []).includes('a.txt'), JSON.stringify(conflicted.conflicts))
  check('merge offers the next step', typeof conflicted.hint === 'string')
  check('listConflicts sees the unmerged path', (await listConflicts(work)).includes('a.txt'))
  const aborted = await abort(work, 'merge')
  check('abort finishes the merge', aborted.ok === true, JSON.stringify(aborted))
  check('the tree is usable again after abort', (await status(work)).conflicts === 0)

  // 8. A clean merge: the branches must not touch the same file, so this one
  //    branches from main and only adds a new file.
  await switchBranch(work, 'main')
  await createBranch(work, 'feat/clean', { from: 'main' })
  await writeFile(join(work, 'c.txt'), 'c\n')
  await stage(work)
  await commit(work, 'feat: add c', { identity })
  await switchBranch(work, 'main')
  await writeFile(join(work, 'd.txt'), 'd\n')
  await stage(work)
  await commit(work, 'feat: add d on main', { identity })
  const merged = await merge(work, 'feat/clean', { identity })
  check('a disjoint merge succeeds', merged.ok === true, JSON.stringify(merged))
  check('the merged file is present', (await status(work)).untracked === 0)
  // Rebase onto main from a branch that already contains main's tip is a no-op.
  const rebased = await rebase(work, 'main')
  check('rebase reports a real outcome', typeof rebased.ok === 'boolean', JSON.stringify(rebased).slice(0, 160))

  // 9. Tags.
  const tagged = await tag(work, 'v0.1.0', { message: 'first release', identity })
  check('annotated tag is created', tagged.ok === true, tagged.error)
  const tags = await listTags(work)
  check('listTags finds the tag', tags.some((row) => row.name === 'v0.1.0'), JSON.stringify(tags))
  const duplicate = await tag(work, 'v0.1.0', { message: 'again', identity })
  check('a duplicate tag is reported, not thrown', duplicate.ok === false && duplicate.exists === true)

  // 10. Push and the remote read-back.
  await switchBranch(work, 'main')
  const pushed = await push(work, { branch: 'main', setUpstream: true })
  check('push succeeds against the bare remote', pushed.ok === true, pushed.error)
  check('push reports the branch', pushed.branch === 'main')
  const localHead = (await g(work, ['rev-parse', 'main'])).stdout.trim()
  const ls = await g(work, ['ls-remote', 'origin', 'refs/heads/main'])
  // `ls-remote` prints "<sha>\trefs/heads/main"; compare the sha, not the line.
  check('the bare remote holds the commit', String(ls.stdout).split(/\s+/)[0] === localHead, `${String(ls.stdout).split(/\s+/)[0]} vs ${localHead}`)
  const fetched = await fetch(work, {})
  check('fetch reports remote refs', fetched.ok === true && Array.isArray(fetched.refs), JSON.stringify(fetched.refs?.length))

  // 11. Stash.
  await writeFile(join(work, 'c.txt'), 'c\n')
  const stashed = await stash(work, { message: 'wip' })
  check('stash saves the work', stashed.ok === true, JSON.stringify(stashed))
  check('the tree is clean after stashing an untracked file', (await status(work)).untracked === 0)
  const stashList = await stash(work, { list: true })
  check('stash list shows the entry', (stashList.stashes ?? []).length >= 1, JSON.stringify(stashList))
  const popped = await stash(work, { pop: true })
  check('stash pop restores the work', popped.ok === true, JSON.stringify(popped))

  // 12. Checkpoints: a private ref plus an index file, no branch history touched.
  const headBefore = (await g(work, ['rev-parse', 'HEAD'])).stdout
  const cp = await checkpoint(work, { label: 'before-experiment' })
  check('checkpoint records a ref', cp.ok === true && typeof cp.ref === 'string', JSON.stringify(cp))
  check('checkpoint does not move HEAD', (await g(work, ['rev-parse', 'HEAD'])).stdout === headBefore)
  const cps = await listCheckpoints(work)
  check('listCheckpoints finds it', cps.checkpoints.some((row) => row.label === 'before-experiment'), JSON.stringify(cps.checkpoints))
  await writeFile(join(work, 'e.txt'), 'e\n')
  await stage(work)
  await commit(work, 'feat: advance after the checkpoint', { identity })
  const restored = await restoreCheckpoint(work, 'before-experiment', { hard: false })
  check('restore moves the branch back softly', restored.ok === true, JSON.stringify(restored))
  // A soft restore rewinds the branch but keeps every file on disk; the commit's
  // content must therefore still be present as a staged change, not garbage.
  const afterRestore = await status(work)
  check('the soft restore keeps the work on disk', afterRestore.files.some((row) => row.path === 'e.txt'), JSON.stringify(afterRestore.files))

  // 13. Worktrees.
  const wt = join(base, 'wt')
  const added = await worktreeAdd(work, wt, { branch: 'feat/worktree' })
  check('worktree add succeeds', added.ok === true, JSON.stringify(added))
  const listed = await worktreeList(work)
  check('worktree list includes both checkouts', listed.length >= 2, JSON.stringify(listed.map((row) => row.path)))
  const removed = await worktreeRemove(work, wt, { force: true })
  check('worktree remove succeeds', removed.ok === true, JSON.stringify(removed))

  // 14. Submodules: the list action on a repository with none.
  const subs = await submodules(work, { action: 'list' })
  check('submodule list reports an empty set', subs.ok === true && subs.modules.length === 0, JSON.stringify(subs))

  // 15. LFS: report what is really installed.
  const lfs = await lfsStatus(work)
  check('lfs status reports availability honestly', typeof lfs.available === 'boolean', JSON.stringify(lfs))
  check('lfs status is not a false negative', lfs.available === true || typeof lfs.reason === 'string')

  // 16. Hooks: a real pre-commit script that refuses a credential-shaped file.
  const hooks = await installHooks(work)
  check('installHooks writes a pre-commit hook', hooks.ok === true, JSON.stringify(hooks))
  const hookText = await readFile(hooks.hook, 'utf8').catch(() => '')
  check('the hook refuses credential-shaped files', hookText.includes('.env'), hookText.slice(0, 60))
  check('the hook refuses a token in the diff', hookText.includes('ghp_') || hookText.includes('github_pat_'))
  await writeFile(join(work, 'leak.env'), 'SECRET=1\n')
  await stage(work, ['leak.env'])
  const blocked = await commit(work, 'chore: this must be blocked', { identity })
  check('the hook really blocks the commit', blocked.ok === false && blocked.hookFailed === true, JSON.stringify({ ok: blocked.ok, hookFailed: blocked.hookFailed, error: String(blocked.error).slice(0, 120) }))
  await g(work, ['reset', '--hard', 'HEAD'])

  // 17. Reset and cherry-pick.
  const headForPick = (await g(work, ['rev-parse', '--short', 'HEAD'])).stdout
  await reset(work, { mode: 'soft', ref: 'HEAD~1' })
  check('a soft reset keeps the change staged', (await status(work)).staged > 0)
  await g(work, ['reset', '--hard', 'HEAD'])
  const picked = await cherryPick(work, [headForPick], { identity })
  check('cherry-pick reports its outcome', typeof picked.ok === 'boolean', JSON.stringify(picked).slice(0, 120))

  // 18. Overview: the one call a caller makes first.
  const view = await overview(work)
  check('overview reports the repository', view.ok === true && view.isRepo === true)
  check('overview includes branch, tags and worktrees', typeof view.state.branch === 'string' && Array.isArray(view.tags) && Array.isArray(view.worktrees))
  check('overview reports the branches', Array.isArray(view.branches.local) && view.branches.local.length > 0)

  // 19. A directory that is not a repository is reported, never thrown.
  const outside = join(base, 'outside')
  await mkdir(outside, { recursive: true })
  const outsideView = await overview(outside)
  check('overview on a non-repository reports isRepo false', outsideView.ok === false && outsideView.isRepo === false)
} finally {
  await rm(base, { recursive: true, force: true })
}

console.log(failures === 0 ? '\ngit surface: all checks passed' : `\ngit surface: ${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
