# dsh-github

GitHub project development, release and maintenance for DeepSeek Harness.

A Host-only DSH bundle. It adds 59 `github_*` tools and one policy section, so a
conversation can authorise an account, create and configure a repository, run the
whole git surface, take an issue through a pull request, watch CI to a real
conclusion, publish a release with verified hashes, and keep projects healthy on
a schedule. It needs no client half and no GitHub CLI.

## 中文快速上手

这是为 DeepSeek Harness 开发的非官方社区插件。支持 Git、Issue、PR、Actions 和版本发布。仅限非商业用途，详见 [许可协议](LICENSE)。

1. 安装 Git，将本仓库克隆到本地。也可以下载 ZIP 并解压。
2. 在 DSH 中执行下方安装指令，将示例路径替换为包含 package.json 的实际目录，然后重启 DSH。
3. 调用 github_plugin_info 检查插件。Windows 用户可安装 Git Credential Manager，直接调用 github_account_login，核对账号和权限后再确认。该账号可能具有私有仓库写入权限。

## Install

Unofficial community plugin for noncommercial use. See [LICENSE](LICENSE).
Clone this repository or extract the ZIP, then replace the example path below with the actual plugin directory.

```text
plugin_manager action: install_bundle target: E:\DSH\github-plugin
```

Then reload the entry so the running Host picks up the code:

```text
plugin_manager action: set_plugin target: include:dsh-github enabled: false
plugin_manager action: set_plugin target: include:dsh-github enabled: true
```

Verify:

```text
github_plugin_info
```

It reports the version, the configuration, whether an account is stored, and the
registered routine list. If the tool is missing from the tool list, the bundle is
not active.

## Windows 登录与复用

在 DSH 运行 `github_account_login`，无需参数。Windows GitHub.com 默认通过 Git Credential Manager (GCM) 连接。

- 电脑已登录一个账号时，首次连接在系统提示框核对账号并选择“是”。多个账号请加 login 指定用户名。GCM 权限由已有 GitHub 授权决定，可能包含私有仓库和工作流写入。只连接可信的 DSH 主机。
- 没有账号时调用 GCM 的浏览器登录，按 GitHub 提示完成授权、登录或两步验证。不会自动点击同意，也不会自动退回设备码。GCM 必须来自 Git for Windows，支持 github login --browser。
- 成功后只在 DSH 凭据库记录 Windows 账号引用。再次登录复用已有连接。退出插件账号不注销系统 Git。强制重新网页登录使用 method=gcm、force=true。
- 明确要使用设备码时选择 method=device。自定义 OAuth App、无桌面的远程主机请按实际情况选择设备流程。设备码流程支持 action=status、list、cancel，授权由后台会话完成。下方预设仅控制设备流程申请的权限，无法收窄 GCM 已有授权。
- 登录本身不创建仓库。仅在明确同意创建私有测试仓库后才调用 github_credentials_handoff，指定 action=run，account 和 confirmAccount 均为授权的用户名。它通过专用管道传递当前登录，不落盘，不读取其他账户。会在 GitHub 创建并保留一个随机测试仓，可能使用 Actions 配额。

### Scope presets

The default is the smallest set that does the documented work. A larger set has
to be named.

| Preset | Scopes | What it adds |
| --- | --- | --- |
| `read` | `read:org` | public data only; cannot push |
| `developer` | `repo`, `read:org` | **the default**: read, push, issues, pull requests, releases, CI runs |
| `ci` | `repo`, `workflow`, `read:org` | modify workflow files, which `repo` alone does not grant |
| `admin` | + `admin:org` | organization administration |
| `danger` | + `delete_repo` | repository deletion, which is irreversible |

`delete_repo` and `admin:org` are never requested implicitly. Gist and
`read:user` are not requested at all, because this plugin has no Gist tool and
`GET /user` works without that scope.

### Checking and revoking

```text
github_account_scopes                                  # every capability and what it needs
github_account_scopes  capability: "delete a repository"
github_account_scopes  preset: danger                  # what an upgrade would add
github_account_logout  login: <login>                  # remove the stored token here
```

`github_account_logout` removes the token from this machine immediately. That is
not the same as revoking it at GitHub; `github_account_scopes` returns the
revocation link for the application that holds the grant.

### Using your own OAuth App

The default client id is the public GitHub CLI app. That works with no setup, but
the authorisation then belongs to an application you did not register. To use
your own:

1. GitHub → Settings → Developer settings → OAuth Apps → **New OAuth App**.
2. Homepage URL: anything you control. **Authorization callback URL**:
   `http://127.0.0.1/callback` (unused by the device flow, but the form requires it).
3. After creating it, tick **Enable Device Flow**.
4. Put its client id in this bundle's `oauthClientId` setting, or pass `clientId`
   to `github_account_login`.

```text
plugin_manager action: list_configs name: dsh-github      # find the entry
# then set oauthClientId through the configuration editor
github_account_login  clientId: <your client id>
```

`clientIdSource` in the login result says which identity was used, so a grant is
never ambiguous about whose application it belongs to.

When several accounts are stored:

```text
github_account_use   login: work-account
github_account_status
github_account_logout login: old-account
```

## The rule the plugin is built around

No success is claimed that was not observed.

- `github_git_land` runs the real test command, commits, pushes, then reads the
  remote ref back with `git ls-remote`. `ok: true` means the remote holds the
  commit. A push that GitHub accepted but that cannot be confirmed reports
  `failedAt: "confirm"` instead.
- `github_actions_wait` and `github_verify_remote` poll a workflow run until it
  reports `completed` and then return its conclusion. A timeout returns the last
  observed state. A repository with no workflow returns `state: "noWorkflow"`,
  which is a different answer from "passed".
- `github_verify_local` returns the command, its exit code, and the tail of its
  output. A project with no declared test command fails with the reason rather
  than passing.
- `github_code_review` reports a blocking observation when a diff removes more
  assertions than it adds, skips a test, focuses a test, or swallows an error.

## Tool families

| Family | Tools |
| --- | --- |
| Account | `github_account_status`, `github_account_login`, `github_account_scopes`, `github_account_use`, `github_account_logout` |
| Repository | `github_repo_create`, `github_repo_inspect`, `github_repo_list`, `github_repo_update`, `github_repo_protect`, `github_repo_delete`, `github_repo_fork`, `github_repo_transfer`, `github_repo_keys`, `github_repo_hooks` |
| Git | `github_git_status`, `github_git_branch`, `github_git_commit`, `github_git_sync`, `github_git_merge`, `github_git_land`, `github_git_checkpoint`, `github_git_worktree`, `github_git_inspect` |
| Issue | `github_issue_create`, `github_issue_list`, `github_issue_update` |
| Pull request | `github_pr_create`, `github_pr_inspect`, `github_pr_review`, `github_pr_merge`, `github_pr_report` |
| Actions and CI | `github_actions_list`, `github_actions_wait`, `github_actions_run` |
| Release | `github_release_publish`, `github_release_list`, `github_release_verify` |
| Wiki and projects | `github_wiki`, `github_projects` |
| Project context | `github_context_brief`, `github_context_write` |
| Audit | `github_audit_repo`, `github_audit_secrets`, `github_deps_audit` |
| Development | `github_verify_local`, `github_verify_remote`, `github_code_review`, `github_preflight`, `github_signing_status` |
| Maintenance | `github_task_register`, `github_task_run`, `github_task_list`, `github_task_unregister`, `github_task_prompt` |
| Self | `github_plugin_info`, `github_plugin_upgrade`, `github_environment_status` |

59 tools in total.

## A normal session

```text
github_account_status
github_repo_create   name: myproject  private: true  localDir: E:\work\myproject  topics: ["cli"]
github_context_brief  dir: E:\work\myproject
github_context_write  file: agents  dir: E:\work\myproject
# ... write code ...
github_verify_local   dir: E:\work\myproject
github_git_land       dir: E:\work\myproject  message: "feat: add the parser"
github_actions_wait   repo: me/myproject  sha: <sha from git_land>
```

For a change that needs review:

```text
github_git_branch  action: create  name: feat/parser
github_git_land    dir: ...  message: "feat: add the parser"
github_pr_create   dir: ...  verification: ["npm test exited 0 (312 passing)"]
github_pr_review   number: 7  action: comment  body: "..."
github_pr_merge    number: 7  method: squash
```

For a release:

```text
github_release_publish  repo: me/myproject  tag: v1.2.0  assets: ["dist/app.zip"]
github_release_verify   repo: me/myproject  tag: v1.2.0  asset: app.zip  expectedSha256: <hash from the publish result>
```

## Configuration

Every setting is a tunable, never a secret. Secrets belong in the credential
store.

| Key | Default | Meaning |
| --- | --- | --- |
| `defaultAccount` | empty | Account used when a tool names none |
| `defaultOrg` | empty | Organization used when a create names none |
| `workRoot` | empty | Where a new repository is cloned |
| `authorName`, `authorEmail` | empty | Commit identity; empty falls back to git, then to the account noreply address |
| `commandTimeoutMs` | `600000` | Upper bound for one project command |
| `ciTimeoutMs` | `900000` | Upper bound for waiting on a run |
| `ciPollMs` | `10000` | Poll interval while waiting |
| `outputTailLines` | `80` | Lines of command output a tool returns |
| `httpTimeoutMs` | `30000` | GitHub request timeout |
| `httpRetries` | `3` | Retries for idempotent calls |
| `maxAssetMb` | `200` | Largest release asset this plugin uploads |
| `marker` | `dsh-github` | Marker in generated documents |
| `oauthClientId` | empty | OAuth App client id for device-flow login; empty uses the public GitHub CLI app |
| `scopePreset` | `developer` | Default preset a login uses when a call names none |

## Where state lives

- Tokens: the DSH credential store, under `github/<account-slug>` grant records.
- **Pending logins**: the same credential store, under `github/pending-<id>`. The
  device code lives there because it is what exchanges into a token. A session is
  deleted the moment it completes, is cancelled, or expires.
- Registry, journal, account index: `$DSH_HOME/github/`.
- Checkpoints: `refs/dsh-checkpoints/*` in the repository, plus
  `.git/dsh-checkpoints.json`.
- `AGENTS.md`: tracked, because it is meant to be shared.
- `.dsh/project.json` and `docs/HANDOFF.md`: local-only. They are added to
  `.git/info/exclude` and their untracked status is verified after every write,
  so a private note cannot be committed to a public repository by accident.

## Wiki, projects, signing

```text
github_wiki  action: write  page: "Getting Started"  content: "# ..."
github_wiki  action: list
github_projects  action: list
github_projects  action: add-item  projectNumber: 3  number: 12
github_signing_status
```

A wiki is a separate git repository with no REST write endpoint, so a write here
is a real commit pushed to the wiki remote and confirmed against it. Projects v2
ids are resolved by a query before any mutation runs. `github_signing_status`
reports whether this machine can sign and what is missing; the plugin never
generates or holds a signing key, because a key it held could sign anything it was
asked to.

## Verification report on a pull request

```text
github_pr_report  number: 7  dir: E:\work\myproject
```

Writes a single comment stating what was actually run and what GitHub said, and
edits it in place on a re-run instead of appending. The CI column is filled only
from a completed workflow run; `pending`, `not run`, and `no workflow` are said
out loud rather than rendered as a pass.

## Verification

```text
npm test              # every suite below
npm run test:plugin   # tool registration and schema validity
npm run test:auth     # scope minimality, capability report, pending-session store
npm run test:deviceflow  # the five login outcomes against a fake OAuth server
npm run test:secrets  # a token cannot leave by any observable route
npm run test:git      # the git surface against real repositories
npm run test:scan     # secret detection, hygiene audit, dependency inventory
npm run test:dev      # verify, commit, push, remote confirmation, diff review
npm run test:extra    # wiki clone-write-push, signing status, projects guards
npm run test:tasks    # registry, routines, journal, staleness
```

These run with no token and no network. `npm run test:e2e` exercises the GitHub
API paths using DSH_GITHUB_E2E_TOKEN, GITHUB_TOKEN or GH_TOKEN from the CLI environment. The DSH acceptance tool uses a private stdin pipe instead.

Current baseline: **521 assertions, 0 failures, 14 suites**.

## Limits worth knowing

- GraphQL requires an authenticated request; unauthenticated GraphQL is refused
  by GitHub itself, so organization-level reads need a token.
- Unauthenticated REST is limited to 60 requests per hour per IP. The plugin
  reports the quota it actually observed instead of retrying blindly.
- Deleting a branch after a merge is best-effort and slightly asynchronous,
  because the REST merge endpoint does not delete it.
- Release asset uploads go to `uploads.github.com` and are capped by
  `maxAssetMb`.
- The plugin drives `git` and the API; it does not vendor a git implementation,
  so the local git version must be recent enough for the subcommands it uses
  (`worktree`, `stash --include-untracked`, `--force-with-lease`).

See [docs/DETAIL.md](docs/DETAIL.md) for the architecture, the transport design,
the secret-handling rules, and the test evidence.
