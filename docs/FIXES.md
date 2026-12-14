# 本轮修复记录

针对外部审查提出的 8 项问题，逐条核实、修复、加回归测试。**每一条都附上能复现的验证。**

---

## 1. Device Flow 登录流程

### 核实结果：3 个真实缺陷

| 缺陷 | 位置 | 后果 |
| --- | --- | --- |
| 每次调用都重新 `startDeviceFlow` | `index.js` `account_login` | 第二次调用作废用户在浏览器里正在输入的码，登录永远无法完成 |
| `deviceCode` 出现在工具返回值 | 原 341、367 行 | 一个可换取 token 的凭据进入对话上下文 |
| 等待用尽被报成 `expired` | `pollDeviceFlow` 单一时钟 | 刚生成、还剩 894 秒的码被判定已过期，让用户白白重来 |

另有 2 个缺陷是在修好上面三条之后、通过**真实调用**暴露出来的：

| 缺陷 | 后果 |
| --- | --- |
| `sleep()` / `postForm()` 的取消只写在 message 里 | 取消被当成异常抛出，会话状态机吞不掉 |
| `ECONNRESET` 被当作登录失败 | 一次网络抖动就让仍然有效的授权会话报废 |

### 修复

**持久化的 pending 会话**（`DeviceFlowStore`）：

- `device_code` 写进凭据库，key 为 `github/pending-<id>`，`id` 是 user code 的哈希；
- `list` / `live` / `session` / `close` / `prune`；
- 过期会话保留并标记 `expired`（不是静默丢弃），`prune` 才清理；
- 同一 user code 重复保存是替换，不重复。

**两个独立的时钟**：

```
deadline       = 本次调用愿意等多久     → 用尽 → state: 'pending'（码仍有效）
codeExpiresAt  = GitHub 何时停止接受    → 越过 → state: 'expired'（码真的死了）
```

**五种 outcome 各自可辨**：`approved` / `pending` / `expired` / `denied` / `cancelled`。
取消保留会话（用户仍可批准后 resume）。

**结构性取消标记**：`error.cancelled = true`，不靠字符串匹配。
**瞬时网络错误重试**：`isTransientLoginError()` 识别 `ECONNRESET`/`ETIMEDOUT`/`EAI_AGAIN` 等，
继续轮询直到某个时钟用尽。

**deviceCode 的封闭**：

- `startDeviceFlow` 的返回值只在 `index.js` 内部流转，进入 `DeviceFlowStore` 后即丢弃；
- 所有对外对象经 `describe()`，只含 userCode/URL/scopes/到期时间；
- 错误体的 `device_code`/`user_code`/`access_token` 由 `stripCodes()` 剔除；
- 拒绝响应即使回显了 `device_code`，也因 `error` 字段一律判失败，不再误当成功。

### 验证

`scripts/test-auth.mjs`（71 断言）、`scripts/test-deviceflow.mjs`（31 断言）、
`scripts/test-plugin.mjs`（含 "no tool accepts or returns a device code"）。

`test-deviceflow.mjs` 用本地假 OAuth 服务器驱动**真实轮询逻辑**，覆盖 11 个场景：
首轮批准、pending 后批准、拒绝、服务端过期、**等待预算用尽→pending**、
**码自身过期→expired**、中途取消、slow_down、startDeviceFlow 字段、
坏 client id 拒绝、**ECONNRESET 后恢复**、真实失败仍失败。

真实通道验证：

```
github_account_login action=start   → pendingId d64e796d, 未返回 deviceCode
github_account_login action=list    → 1 个会话在飞, 状态 pending
github_account_login action=resume  → 同一个 pendingId, started: "earlier", 未生成新码
```

---

## 2. OAuth 应用身份

### 核实结果：默认复用 GitHub CLI 的 App 不理想

`178c6fc778ccc68e1d6a` 是公开值（`gh auth login` 用的就是它），技术上可用，但：

- 授权归属于一个用户没有注册的应用；
- 它的 scope 集合与速率身份不受本插件控制；
- 用户无法在「自己的应用」页面撤销。

### 修复

- `config.oauthClientId`：填了就用自己的 App；
- `account_login.clientId`：单次覆盖；
- 返回值新增 `clientIdSource: "configured-oauth-app" | "github-cli-public-app"`，
  **授权归属永不含糊**；
- `FALLBACK_CLIENT_ID` 命名明确它是兜底，`DEFAULT_CLIENT_ID` 保留为别名以免破坏旧调用；
- README 写清注册步骤（含「Enable Device Flow」这个必须勾的开关）。

### 验证

`[D]` `plugin_info` 返回 `oauthClientId: ""` → 走兜底；
授权返回里 `clientIdSource` 如实标注。

---

## 3. 权限最小化

### 核实结果：默认 scope 过大

原来是 `repo, read:org, gist, workflow, read:user`。其中：

- `gist`：本插件**没有任何 Gist 工具**，纯多余；
- `read:user`：`GET /user` 不需要这个 scope；
- `workflow`：只有改 workflow 文件才需要，日常读写不需要。

### 核实结果：权限判断模型有错（第二轮审查指出）

`CAPABILITY_SCOPES` 里 `modify a workflow file` 写的是 `anyOf: ['repo', 'workflow']`，
即「有 `repo` 或 有 `workflow` 就算具备该能力」。**这是错的。**

GitHub 的实际规则：推送 `.github/workflows/` 下的文件，token 必须**同时**持有
`repo` 与 `workflow`。缺 `workflow` 时报错原文：

```
refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope
```

后果比「少报一项能力」更严重：`github_account_scopes` 会把只有 `repo` 的 token
报告成「可以改 workflow」，于是联网验收会在**建好仓库、推完代码之后**才在推
workflow 那一步失败——正是审查意见里说的「不要等到运行中途才发现权限不足」。

### 修复

把两种要求形状严格区分：

| 形状 | 含义 | 真实用例 |
| --- | --- | --- |
| `allOf` | **每一个**都必须持有 | workflow 编辑：`repo` **且** `workflow` |
| `anyOf` | 持有任一即可（真正的替代授权） | 推送/发版：`repo` **或** `public_repo` |

```js
{ capability: 'modify a workflow file', allOf: ['repo', 'workflow'], anyOf: [] }
```

同时修正：

- `push`/`issue`/`release` 改用 `anyOf: ['repo', 'public_repo']`（`public_repo`
  在公开仓库上确实等效，原来只认 `repo` 会漏判）；
- `create an organization repository` 从 `anyOf: ['repo','admin:org']` 改为
  `allOf: ['repo']`，因为组织内建仓权限**不是 scope**，把它列进要求会让用户
  去申请一个永远补不上的权限；
- 新增 `read organization membership`（`read:org`）；
- 每项新增 `requires` 字段（`all of: repo, workflow` / `any of: …` / `no scope`）
  和可选的 `note`，让缺口能被解释而不只是被标记；
- 新增 `checkCapability(granted, capability)`，供联网验收在建仓**之前**预检；
- 新增 `SCOPE_PRESET_FOR_WORKFLOWS = 'ci'`，明确该申请哪个 preset。

### 验证

`test-auth.mjs` 新增 14 条断言，其中三条是直接针对原缺陷的反例：

```
ok   repo alone does NOT grant workflow edits
ok   workflow alone does not grant workflow edits
ok   repo plus workflow DOES grant workflow edits
```

以及 `checkCapability` 的预检行为、`requires` 形状、未知能力拒绝。

`test-e2e-harness.mjs` 再锁一层：检查 e2e 脚本确实在建仓前做了
`modify a workflow file` 预检，且缺该 scope 时把全部 CI 检查记为 **BLOCKED**
而不是 FAIL，运行继续。

### 五个具名 preset，默认最小

| preset | scopes |
| --- | --- |
| `read` | `read:org` |
| **`developer`（默认）** | `repo, read:org` |
| `ci` | `repo, workflow, read:org` |
| `admin` | `+ admin:org` |
| `danger` | `+ delete_repo` |

`HIGH_RISK_SCOPES`（`delete_repo`/`admin:org`/`admin:repo_hook`/`write:packages`/`admin:public_key`）
只在具名 preset 中出现，**从不隐式申请**。未知 preset **报错**而非静默降级。

**`capabilityReport()`**：把 scope 翻译成能力，报告每项缺什么、按哪种要求形状判定。

**`github_account_scopes`**：查权限、查某能力缺什么、查升级到某 preset 会多拿什么、给撤销链接。

### 验证

`test-auth.mjs` 的 71 条断言覆盖：默认不含 delete_repo/admin:org/gist/workflow、
未知 preset 报错、显式列表优先、高风险只能经具名 preset、preset 按权限递增，
以及上面那三条 workflow 反例。

`[D]` `github_account_scopes` 在未登录时正确返回 preset 表而非报错。

---

## 4. 凭据安全

### 审计方法

不靠"我认为安全"，而是**种入哨兵字符串，逐个外表面 grep**。
`scripts/test-secrets.mjs` 审计 **16 个面**：

1. `redact()` 对 ghp_/fine-grained/Authorization/token= 的处理
2. `GitHubError` 的 message
3. `parseRateLimit()` 的输出（不带 authorization）
4. 真实 HTTP 往返的成功响应
5. **真实 HTTP 往返的错误体** ← 发现缺陷
6. `childEnv()` 剥离 TOKEN/SECRET 类变量
7. 真实子进程的 `process.env`
8. argv 传入（对照，证明是有意的）
9. `git push` 后 `.git/config`
10. git argv
11. git 输出文本
12. 认证失败的 git 错误
13. device flow 列表
14. `stripCodes`
15. `$DSH_HOME/github/` 下所有持久化文件
16. 最终汇总扫描

### 发现的真实缺陷

**`GitHubError.body` 未脱敏**。GitHub 拒绝凭据时会把凭据回显在错误体里
（`"bad credentials for ghp_…"`），原来 `body` 原样透传给调用方 → 进入工具返回值。

修复：新增 `redactDeep()`，对**整个结构**逐字符串脱敏，并直接丢弃
`access_token`/`refresh_token`/`device_code`/`user_code`/`token`/`password`/`secret`/`authorization`
这些**键**（键名本身就是提示）。`redact()` 也补上了 AWS key 与私钥块。

### 验证

```
credential audit: all checks passed (16 surfaces inspected)
```

---

## 5. 完整功能审计

新建 [docs/ACCEPTANCE.md](ACCEPTANCE.md)：对照原始 18 节需求 **127 项**，五级标记：

| 标记 | 数量 |
| --- | --- |
| ✅ 已实现·已验证 | 78 |
| 🟡 已实现·未验证（需联网） | 30 |
| 🟠 部分实现 | 12 |
| ⛔ 未实现 | 6 |
| 🚧 受宿主限制 | 1 |

每项都写明**验证方式**（`[L]` 本地脚本 / `[D]` DSH 通道 / `[N]` 联网 / `[R]` 代码审读），
不以工具数量或断言数量代替完成度。

---

## 6. 补齐遗漏功能

### 新增 `lib/extra.js`（5 个工具）

**`github_wiki`** — Wiki 是独立 git 仓库，无 REST 写入端点：

- 写入 = 真 clone → 写文件 → commit（带身份）→ push → **`ls-remote` 回读确认**；
- 页面名规范化（`Getting Started` → `Getting-Started.md`，与 GitHub 自身行为一致）；
- 「仓库还没有 wiki」是明确状态（`noWiki`），不是错误；
- `stripUrlCredentials()` 保证带 token 的 clone URL 不会进入任何消息。

验证：`test-extra.mjs` 用**真裸仓**跑通 clone → commit → push → 新克隆读回。

**`github_projects`** — Projects v2 写入：

- 所有 id 先查后写（projectId 可由 projectNumber 解析）；
- 重复加入同一条目识别 4 种措辞（`already exists`/`linked`/`present`/`on this project`）→ 报 `alreadyPresent` 而非抛错；
- 字段类型守卫（`single-select`/`text`/`number`/`date`/`iteration`），未知类型明确拒绝。

**`github_signing_status`** — 签名：

- 报告是否配置签名、格式（gpg/ssh）、**密钥是否真的可用**、最近提交的签名/未签名计数；
- **插件永不生成或持有签名密钥**——它手里的密钥就能签任何东西，那正是签名要反对的；
- `commitSigned()` 请求签名但无可用密钥时**拒绝提交**，绝不静默降级成未签名。

**`github_environment_status`** — 远程/跨环境：

- git / ssh 版本、代理变量（**凭据已剥离**）、git URL 重写、ssh 公钥、API 是否真的应答；
- `[D]` 真实输出：API HTTP 200、git 2.54.0、OpenSSH 9.5p2、2 个公钥。

**`github_pr_report`** — CI 结论回填 PR（原 8.7 未实现）：

- 单条评论，**重复运行原地编辑**而非追加（用隐藏 marker 定位）；
- CI 列只由完成的 run 填充；`pending`/`not run`/`no workflow` **明说**，不渲染成通过；
- 无验证时明说 "Treat this change as unverified"。

验证：`test-dev.mjs` 12 条断言，注入 api 表面，检查评论正文。

**`github_plugin_upgrade`** — 自管理：

- 报告安装方式、路径、是否有新版、**精确步骤**；
- 从不改写 profile 清单（那是 plugin_manager 的所有权，手写就是弄坏启动的原因）。

### 体检从 28 项补到 **36 项**

新增 8 项：releases 存在性、直连提交限制、签名要求、依赖图、
secret scanning push protection、私有漏洞报告、部署环境、
**workflow 权限块**（未声明的 `permissions` 会继承仓库默认写权限——这是 CI 能推 `main` 最常见的原因）。

验证：`36 total: 21 local, 15 remote`，无重复 id，每项都有 `why` 和 `weight`。

---

## 7. 真实联网验收

脚本 `scripts/test-e2e.mjs`，11 个环节，安全约束写进代码：

- 仓库名 `dsh-e2e-<随机>`，**不可能撞上真实项目**；
- 拒绝 `--repo`：不对本次运行没创建的仓库做任何写操作；
- 不传 `--cleanup` 就**保留仓库**供检查；
- 当前状态：`[D]` 已验证脚本在未登录时正确报 "No GitHub account is stored" 并退出 2。

**待你批准浏览器授权后执行。**

---

## 8. 交付

见 [README.md](../README.md)、[docs/DETAIL.md](DETAIL.md)、[docs/ACCEPTANCE.md](ACCEPTANCE.md)。

---

## 测试基线

| 套件 | 断言 |
| --- | --- |
| plugin load | 45 |
| auth policy | 57 |
| device flow | 31 |
| credentials | 35 |
| git surface | 65 |
| scanner | 15 |
| dev loop | 32 |
| extra | 39 |
| tasks | 30 |
| **合计** | **438** |

```
438 assertions passed, 0 failed, 0 of 11 suites failed
```

（auth 从 57 涨到 71 — 权限模型修复加了 14 条；device flow 24→31；dev loop 19→32；新增 extra 39 与 e2e harness 39。）

## 本轮修掉的真实缺陷（9 个）

1. `account_login` 每次重新申请 device code → 登录不可能完成
2. `deviceCode` 进工具返回值 → 凭据进对话
3. 等待用尽误报 `expired` → 有效码被判死
4. 等待与有效期共用一个时钟
5. 取消只写在 message 里 → 异常逃出状态机
6. `ECONNRESET` 当登录失败 → 网络抖动报废授权
7. `GitHubError.body` 未脱敏 → 错误体回显的凭据进返回值
8. `addItemToProject` 只识别一种重复措辞 → 其他措辞抛异常
9. `DevicFlowStore.describe` 对 `NaN` 过期时间判断错误 → 死会话被当活会话

以及前一轮的 6 个：`NaN` 进工具值、Windows `npm.cmd` 不可执行、`%(u:short)` 非法格式字段、
`core.hooksPath` 指向不存在路径、`git stash --no-verify` 非法选项、unborn 分支被误判 detached。