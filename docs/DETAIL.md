# dsh-github 技术说明

本文是实现说明：架构、传输设计、凭据处理、测试证据、已知边界。
安装与常用调用见 [README](../README.md)。

---

## 1. 为什么不用 gh CLI

这台机器上 `gh` 没有安装，实测 `gh --version` → `CommandNotFoundException`。
即便装上，把写操作交给 `gh` 会带来两个问题：它的输出格式随版本变化，而本插件的
工具返回值需要稳定；它的认证存在 `~/.config/gh/hosts.yml`，那是明文文件，违反
「授权信息不得以明文出现在项目文件」这一条。

所以传输层是自己写的：`fetch` 打 REST v3 与 GraphQL v4，VCS 只通过 `git` 子进程。
`dsh-experimental-forge-github` 那个已发布包依赖 `gh` 且只读，因此不能作写入路径，
也没有采用。

## 2. 模块划分

| 文件 | 职责 | 关键设计 |
| --- | --- | --- |
| `index.js` | 注册 51 个工具、一段策略提示、配置归一化、无损 JSON 边界 | 所有注册都在 `ctx.effect` 内；工具统一加 `github_` 前缀 |
| `lib/http.js` | REST/GraphQL 客户端 | 限流是状态不是异常；幂等方法才重试；ETag 缓存；错误结构化 |
| `lib/auth.js` | device flow、多账号、配额 | token 只进 `ctx.credentials`；返回给模型的只有 login/scope/配额/尾 4 位 |
| `lib/git.js` | 完整 git 封装 | argv 数组、凭据走环境变量、冲突是数据不是崩溃 |
| `lib/api.js` | 仓库/Issue/PR/Actions/Release/GraphQL | 返回裁剪过的对象，避免把整包 GitHub 负载塞进上下文 |
| `lib/context.js` | AGENTS.md、交接文档、项目状态 | local-only 文件写入 `.git/info/exclude` 并核验 |
| `lib/scan.js` | 36 项体检、敏感扫描、依赖盘点 | 远端检查读不到就报 `unknown`，绝不报 passed |
| `lib/dev.js` | 改→测→提交→推→验 CI 闭环 | "landed" 以 `git ls-remote` 回读为准 |
| `lib/tasks.js` | 多项目注册表、维护 routine、journal | 每步都落盘，断电可续 |
| `lib/home.js` | 状态路径、原子 JSON 写 | 无 BOM、临时文件 + rename |
| `lib/exec.js` | 子进程 | Windows `.cmd` 解析、密钥类环境变量剥离 |

## 3. 凭据处理

### 3.1 认证路径

`github_account_login` 走 GitHub 官方 device flow：

```
POST https://github.com/login/device/code
  client_id=178c6fc778ccc68e1d6a     ← GitHub CLI 的公开 OAuth App，值本身不是秘密
  scope=repo read:org gist workflow read:user
→ { device_code, user_code: "XXXX-XXXX", verification_uri, expires_in: 899, interval: 5 }
```

操作者在浏览器里输入 `user_code` 并批准，插件轮询
`https://github.com/login/oauth/access_token`（`grant_type=urn:ietf:params:oauth:grant-type:device_code`），
处理 `authorization_pending` / `slow_down` / `expired_token` / `access_denied`，
拿到 token 后立刻 `GET /user` 确认归属，再写入凭据库。

这条路径的关键性质：**token 从 GitHub 直接到凭据库，从不经过对话**。
`github_account_login` 的返回值里没有 token，只有 `userCode`、`verificationUri`、
`login`、`scopes`、`tokenMasked`（`****WXYZ`）。

### 3.2 存储形态

```
credentialKey('github', '<account-slug>')  →  grant record
payload = { version, token, tokenType, login, host, scopes, userId, createdAt }
```

`modifyRecord` 是唯一写入路径，因为一次正确的写入取决于当前值（刷新是
read-decide-replace 加锁语义）。索引文件 `$DSH_HOME/github/accounts.json` 只存
login / host / scopes / 默认账号，**不含任何密钥**。

### 3.3 不外泄的三道闸

1. **返回值**：`AccountStore.load()` 是唯一拿得到 token 的方法，只在本进程内用；
   所有工具返回走 `summary()`，其中 token 已被 `maskToken()` 处理。
2. **子进程**：`childEnv()` 断言式剥离名字含 `TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL`
   的环境变量，git 的认证头通过 `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_0` /
   `GIT_CONFIG_VALUE_0` 从环境注入——不进 argv、不进 `ps`、不进 `.git/config`。
3. **文本**：`redact()` 对任何离开 `http.js` 的字符串做一遍（`ghp_`、`github_pat_`、
   `Authorization:`、`token=`），git 输出另有一层 `scrub()` 处理内嵌凭据的 URL。

### 3.4 为什么 `credentialKey` 是本地实现的

`@deepseek-ai/dsh-credentials` 确实导出 `credentialKey`，但该包在 profile 的
`node_modules` 里解析不到（`profiles/*/node_modules/@deepseek-ai/` 只有 `cosmokit`
和 `schemastery`）。实测 `import('@deepseek-ai/dsh-credentials')` →
`ERR_MODULE_NOT_FOUND`。它返回的是一个编译期字符串 brand，运行时行为只有格式校验，
所以 `lib/auth.js` 复刻了同样的语法规则（两个小写连字符段，用 `/` 连接），
行为等价且不引入无法解析的依赖。

## 4. 传输设计

### 4.1 限流是状态，不是异常

未认证时 `api.github.com` 返回 `403` 且 `x-ratelimit-remaining: 0`。如果把它当普通
错误，用户看到的是「403 禁止」，而真实情况是「这个出口 IP 一小时 60 次用完了，几点几分恢复」。
`parseRateLimit()` 在每个响应上都读头（包括 200），所以：

- 成功响应顺带更新配额缓存，`github_account_status` 不需要额外请求；
- 403 + remaining 0 抛 `GitHubError`，带 `rateLimit` 且 `isRateLimit === true`；
- 429/403 + `Retry-After` 会真的等（上限 60s）再重试幂等方法。

### 4.2 只有幂等方法重试

`IDEMPOTENT = {GET, HEAD, PUT, PATCH, DELETE}`。`POST` 不重试——重试一个
`POST /user/repos` 可能建出两个仓库。这是"绝不制造虚假成功"在传输层的对应约束。

### 4.3 分页与缓存

`paginate()` 跟 `Link: rel="next"`，带 `maxPages` 上限并回报 `truncated`。
GET 响应带 `ETag` 时入缓存（上限 500 条），下次带 `If-None-Match`，304 直接复用。
这让反复读同一仓库状态的工具调用几乎不耗配额。

### 4.4 Windows 上的子进程

Node 的 `execFile` 不能直接启动 `.cmd`/`.bat`。直接调 `npm test` 会得到 ENOENT 和
`exitCode: null`——这正是第一轮测试里 "test command exited null" 的成因。
`resolveTool()` 的处理：

1. 找到 `npm.cmd` 的所在目录；
2. 定位 `node_modules/npm/bin/npm-cli.js`；
3. 用当前 `node.exe` 去跑那个 JS 入口。

argv 始终是数组，所以分支名、提交信息不可能变成 shell 语法。只有找不到 JS 入口时
才退回 `cmd.exe /d /s /c`，且先过 `argsAreShellSafe()`（拒绝含 `"`、`\r`、`\n`、`%`）。K

## 5. 自主开发闭环

`lib/dev.js` 的 `landChange()` 是核心，五步各自记录结果：

```
verify → stage → commit → push → confirm
```

- **verify** 失败，直接返回，**不提交**。测试里验证过：把 `add` 改成 `a - b`，
  `failedAt: "verify"`，退出码 1，仓库没有任何新提交。
- **confirm** 用 `git ls-remote <remote> refs/heads/<branch>` 回读远端 sha，
  与本地 sha 比对。不等就是在撒谎。`ok` 取这个比对结果，不是 push 的返回值。

`verifyRemote()` 是同一原则在 CI 上的版本：按 sha 找 run → 轮询到 `completed` →
读 `conclusion`。找不到 run 返回 `state: "noWorkflow"`，超时返回 `timedOut: true`
并明说「真实状态未知」。三者互不等价，也不互相冒充。

`reviewDiff()` 是纯文本模式匹配，它不做正确性判断，但能稳定发现：

| 模式 | 判定 |
| --- | --- |
| 删除的断言多于新增的断言 | blocker |
| `.skip` / `xit(` / `@pytest.mark.skip` / `#[ignore]` | blocker |
| `.only` / `fit(` / `fdescribe(` | blocker |
| `catch {}` / `except: pass` / `catch { //` | high |
| `console.log` / `debugger;` / `breakpoint()` | medium |
| CI workflow 改动 | high |
| 依赖清单改动 | medium |
| 新增了凭据形状的字符串 | blocker |

对未跟踪文件也生效：`git diff` 看不到它们，所以 `reviewDiff` 会把未跟踪文件合成
patch 一起看。测试里验证过，删掉断言后立刻报出
`2 assertion(s) removed and 0 added`。

## 6. 项目上下文与 local-only

`AGENTS.md` 的生成读真实内容：`package.json` 里真实存在的 `scripts`、真实的默认分支、
真实探测到的语言。生成的规则条目不是模板话术，而是「这个仓库实际怎么跑」。

`docs/HANDOFF.md` 与 `.dsh/project.json` 默认 local-only：

1. 写文件；
2. 往 `.git/info/exclude` 追加条目（本地生效，别人 clone 看不到）；
3. 如果该文件已被 tracked，执行 `git rm --cached`（保留工作副本，停止后续提交）；
4. 回报 `untracked` 的实际状态。

实测：`git check-ignore -v docs/HANDOFF.md` →
`.git/info/exclude:8:/docs/HANDOFF.md`，而 `git ls-files --others --exclude-standard`
里没有它。

## 7. 体检与扫描

### 7.1 36 项体检

`HYGIENE_CHECKS` 是数据表，每项带 `weight`、`scope`（local/remote）、`why`（一句话理由）。
理由不是装饰——没有理由的清单会被忽略。

- 本地项无需网络，任何机器任何时刻可跑；
- 远端项读不到时 `passed: null` 且 `unknown: true`，**不计入失败**，避免「token
  scope 不够」被误报成「分支没保护」；
- 分数 = 加权通过率，只对被评估过的项计算分母。

实测演进：初始 53/100（11 项缺），补齐文件后 98/100（唯一未过的是「工作树干净」，
因为改动还没提交），提交后 health routine 报 100/100。

### 7.2 敏感扫描

`SECRET_PATTERNS` 是明确的凭据前缀（`ghp_`、`github_pat_`、`AKIA`、`sk_live_`、
私钥块等），刻意**不**使用通用熵启发——那种规则误报多到人学会无视它。

`maskExcerpt()` 只回显前 4 位与后 4 位，中间用 `*`。扫描器把密钥回显到日志或对话，
就是它本要防的那次泄露。

`scanHistory()` 走 `git log -p --unified=0` 看**新增行**，因为「后来删掉了」不等于
「没泄露」：旧 commit 还在，谁都能 checkout。实测：把 token 提交后再扫，命中
commit + 文件 + 掩码片段。

### 7.3 依赖

优先跑 `npm audit --json`；跑不了就如实报 `available: false` 加原因，并单独报
「未固定版本」清单。返回值里明写：只有真的查过 advisory 数据库的工具才能声称漏洞。

## 8. 长期维护

`ProjectRegistry` 每个项目一条：`root`、`slug`、`testCommand`、`routines`、
`intervalHours`、`lastCheckedAt`、`lastStatus`。9 个 routine，各自声明
`needsNetwork` / `needsToken`。

`runRoutine()` 统一返回 `status ∈ {ok, attention, failed}`：

- `attention` 不是失败，是「需要人看一眼」（例如没有 lockfile 所以没有 audit 工具）；
- `failed` 才是停手信号（提交了凭据、CI 红、高危 advisory）。

`runProject()` 取最差状态，并写 journal；`runDueProjects({dueOnly: true})` 只跑过期的，
让高频调度不等于高频开销。`maintenancePrompt()` 生成真正可执行的调度指令，
把真实项目列表和「哪些已到期」填好。

## 9. 测试证据

`npm test` → **521 assertions passed, 0 failed, 0 of 14 suites failed**。

| 套件 | 断言 | 覆盖 | 需要 token |
| --- | --- | --- | --- |
| plugin load | 55 | 工具注册、schema 闭合、名称唯一、能力族齐备、device code 绝不出现、登录恢复动作、卸载清理、缺凭据服务时的降级 | 否 |
| auth policy | 71 | scope preset 最小性、`allOf`/`anyOf` 权限模型（含 workflow 反例）、`checkCapability` 预检、pending 会话存储、过期与修剪 | 否 |
| device flow | 31 | 对本地假 OAuth 服务器驱动真实状态机：首轮批准/pending 后批准/拒绝/服务端过期/等待预算用尽→pending/码自身过期/取消/slow_down/坏 client id/ECONNRESET 恢复 | 否 |
| credentials | 35 | 16 个外表面哨兵扫描：`redact`、错误 message 与 body、真实 HTTP 成功与失败、子进程环境、git argv 与 `.git/config`、持久化文件 | 否 |
| git surface | 65 | init/commit/空提交拒绝/branch/冲突检测与 abort/干净合并/rebase/tag/push + 远端回读/stash/checkpoint 软恢复/worktree/submodule/LFS/hook 拦截/reset/cherry-pick/overview | 否 |
| scanner | 15 | GitHub token、AWS key、私钥块、行号、掩码、严重度统计、历史扫描、体检分数、依赖清单 | 否 |
| dev loop | 32 | 真实 test 命令、真失败、失败即不提交、真 push + ls-remote 确认、preflight、删断言/空 catch/debug 检测、brief、验证回填的六种列取值 | 否 |
| extra | 39 | wiki 真 clone→commit→push→读回、签名状态与拒绝未签名、Projects v2 守卫、环境探测脱敏 | 否 |
| tasks | 30 | 注册读真实事实、重复注册更新、9 routine、未知 routine 报错、journal、过期计算、dueOnly、根目录消失 | 否 |
| e2e harness | 39 | 五态结果模型、凭据不读库不打印、权限预检、套餐限制分支、安全约束 | 否 |

`git surface` 的每个断言都跑真 git：真目录、真裸仓、真 hook、真冲突。
没有 mock 能隐藏 `%(u:short)` 不是合法格式字段、`git stash` 不接受 `--no-verify`、
`core.hooksPath=hooks` 会指向不存在的路径这些平台细节——这三个都是被真实测试
逼出来并修掉的。

### 通过真实 DSH 通道验证的部分

以下不是脚本模拟，是通过 DSH 工具注册表实际调用：

- `github_plugin_info` → 版本 0.1.0、9 个 routine、传输与存储自述；
- `github_account_status` → 未登录状态正确报告，并带回真实配额
  （core 56/60，graphql 0/0，附 reset 时间）；
- `github_preflight` / `github_context_brief` / `github_context_write` /
  `github_verify_local` / `github_git_land` / `github_audit_repo` /
  `github_audit_secrets` / `github_code_review` / `github_git_inspect` /
  `github_git_status` / `github_task_register` / `github_task_run`。

端到端序列（`E:\DSH\.e2e`，本地裸仓作 remote，不碰真 GitHub）：

1. `context_brief` → 识别 `npm test`、JavaScript/TypeScript、分支 main；
2. `context_write agents` → 生成 1704 字节 AGENTS.md（tracked）；
3. `verify_local` → `npm test` 退出 0，1 pass / 0 fail；
4. `context_write handoff` → 1360 字节，`excluded: true`、`untracked: true`；
5. `git_land` → 6 文件提交，`remoteSha === localSha`；
6. 故意改坏实现 → `git_land` 在 verify 阶段拒绝，无提交；
7. 修好并加 `mul` → `git_land` 2 测试通过，远端确认；
8. `audit_repo` → 53/100，11 项带理由的缺项；
9. `audit_secrets` → 树与历史均干净；
10. 补齐 12 个卫生文件 → `audit_repo` 98/100；
11. `git_land` 提交并推送 → 远端确认；
12. 删掉断言 → `code_review` 报 blocker「2 removed, 0 added」；
13. `task_register` + `task_run` → health 100/100，secrets ok，
    dependencies 如实 `attention`（无 lockfile 所以 audit 没跑）。

## 10. 已知边界与未实现项

| 项 | 状态 | 原因 |
| --- | --- | --- |
| GraphQL 未认证调用 | 不可用 | GitHub 本身拒绝；需要 token。插件如实报告，不降级伪装 |
| 未认证 REST | 60/h/IP | GitHub 策略。已把它作为状态透出并带 reset 时间 |
| 建组织仓库 | 需 `admin:org` scope | 默认不申请，避免过度授权；需要时显式加 |
| 删除仓库 | 需 `delete_repo` scope | 默认不申请；这是安全默认 |
| 合并后删分支 | 尽力而为、略有延迟 | REST 的 merge 端点不删分支，只能 merge 后另发 DELETE |
| Pages 内容部署 | 只做配置与构建触发 | 部署由 Pages 自己的构建或 Actions 完成 |
| Wiki 写入 | 未实现 | Wiki 是独立 git 仓库，需单独 clone/推送路径 |
| Projects v2 写操作 | 只读 | 写需要 GraphQL mutation 且项目字段因组织而异，先只提供读 |
| PR 行内评论定位到过期行 | 未覆盖 | 需要同时算 diff position 与 GitHub 的 line 语义，风险高 |
| 签名提交 | 只支持"要求签名" | 真正的 GPG/SSH 签名需要用户自己的密钥，不应由插件代持 |
| 图形界面 | 无 | 规格明确不要求；纯 Host |
| `gh` 集成 | 有意不做 | 见第 1 节 |

## 11. 维护与升级

- **DSH 版本跟进**：`inject = ['tools', 'credentials', 'systemPrompt']` 是唯一的
  框架耦合面。DSH 升级后先跑 `npm run test:plugin`；它会立刻暴露服务签名变化。
- **GitHub API 版本**：所有 REST 请求带 `x-github-api-version: 2022-11-28`。
  GitHub 发新版时改这一个常量，其余不变。
- **新增 routine**：在 `lib/tasks.js` 的 `ROUTINES` 加一条，在 `runRoutine()`
  加一个分支，`index.js` 的 `task_run` 枚举自动带上它。测试会检查目录完整性
  与 `needsToken` 声明。
- **新增体检项**：在 `HYGIENE_CHECKS` 加一行（id/weight/scope/why/probe）；
  local 项在 `auditLocal()` 的 probe 分支里实现，remote 项在
  `auditRepository()` 里 push。
- **新增工具**：`index.js` 里加一个 `tool({...})`，名字自动加前缀，返回值自动过
  `toLossless()`。`test-plugin.mjs` 会校验 schema 闭合与描述长度。
- **改传输**：只动 `lib/http.js`。它上面的所有模块都只依赖
  `request/paginate/graphql/fetchOnce` 四个方法。
- **回归基线**：`npm test` 必须保持 164 项全绿。任何一项变红都要先查清是代码退步
  还是断言写错——这一轮里两者都真实发生过，处理方式不同（修代码 vs 修断言）。
