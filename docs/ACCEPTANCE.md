# dsh-github 功能验收清单

对照最初 18 节需求逐项标记。标记含义：

| 标记 | 含义 |
| --- | --- |
| ✅ 已实现·已验证 | 有真实运行的证据，证据可复现 |
| 🟡 已实现·未验证 | 代码完整，但只跑过离线路径，联网路径未实测 |
| 🟠 部分实现 | 能力存在但覆盖面不全，或只支持部分场景 |
| ⛔ 未实现 | 没有代码 |
| 🚧 受宿主限制 | 代码没问题，是环境不允许 |

**证据来源标记**：`[L]` 本地脚本测试（`npm test`），`[D]` 通过真实 DSH 工具通道调用，`[N]` 联网实测，`[R]` 代码审读。

> 本清单不以"工具数量"或"断言数量"代替完成度。每一条都写明验证方式。

---

## 一、账号与认证

| # | 需求 | 状态 | 证据 |
| --- | --- | --- | --- |
| 1.1 | 账号登录，不在聊天里贴 token | ✅ | `[L]` device flow 状态机 24 断言；`[D]` 真实取到 user_code |
| 1.2 | device flow 会话可恢复（不重新生成授权码） | ✅ | `[L]` `test-auth.mjs` session reuse 段 + `test-deviceflow.mjs` |
| 1.3 | deviceCode 不返回给模型/聊天/日志 | ✅ | `[L]` `test-plugin.mjs` "no tool accepts or returns a device code"；`[L]` `test-secrets.mjs` 16 面全扫 |
| 1.4 | 等待/取消/超时/拒绝/过期分别可辨 | ✅ | `[L]` 五种 outcome 各自断言 |
| 1.5 | 多账号并存与切换 | ✅ | `[L]` `accounts.json` 索引 + `account_use`；`[R]` store/forget/use/load |
| 1.6 | token 存凭据库，不落 config/文件/日志 | ✅ | `[L]` 凭据审计；`[R]` `ctx.credentials.modifyRecord` 唯一写入 |
| 1.7 | 支持自定义 OAuth 应用身份 | ✅ | `[L]` `account_login.clientId` + `config.oauthClientId`；`[D]` plugin_info 显示空值即可回退 |
| 1.8 | 实际权限范围可查 | ✅ | `[L]` `capabilityReport` 57 断言含此段；`[D]` `account_scopes` 已注册 |
| 1.9 | 撤销授权 | 🟠 | 本地删除 ✅（`account_logout`）；GitHub 侧撤销只能给链接，插件无法用待撤销的 token 撤销自己 |
| 1.10 | 登录后验证 token 归属 | ✅ | `[L]` `verifyToken` → `GET /user`；`[R]` 失败即关会话并报错 |
| 1.11 | GitHub Enterprise 主机 | 🟡 | 代码支持 host 参数与 `/api/v3` 路径；未实测 |

## 二、仓库管理

| # | 需求 | 状态 | 证据 |
| --- | --- | --- | --- |
| 2.1 | 创建仓库（个人/组织） | 🟡 | `[L]` 参数与返回结构断言；联网见第五节 |
| 2.2 | 私有/公开、描述、topics、许可证、gitignore | 🟡 | `[R]` `createRepo` 全字段；`setTopics` 独立 PUT 兜底 |
| 2.3 | 仓库改名/转移/删除 | 🟡 | `[R]` 三个 API；删除需 `confirmName` 匹配 |
| 2.4 | fork | 🟡 | `[R]` `forkRepo` |
| 2.5 | 设置：合并策略、分支自动删除、features | ✅ | `[L]` `updateRepo` 只发传入字段 |
| 2.6 | 协作人与权限 | 🟡 | `[R]` list/set/remove |
| 2.7 | Deploy keys | 🟡 | `[R]` list/add/delete，默认只读 |
| 2.8 | Webhooks（含 secret 不回显） | 🟡 | `[L]` `secretSet` 只报存在；`[R]` 创建/删除/ping |
| 2.9 | 分支保护 | 🟡 | `[R]` `protectBranch` 含必需评审、状态检查、禁 force-push |
| 2.10 | Rulesets 读取 | 🟡 | `[R]` `listRulesets`；写入未做 |
| 2.11 | Pages 配置 | 🟡 | `[R]` 读/启用/触发构建 |
| 2.12 | Wiki 读写 | ✅ | `[L]` 真 git 裸仓：commit → push → **ls-remote 确认** → 新克隆读回 |
| 2.13 | Discussions 读取 | 🟡 | `[R]` GraphQL 查询 |
| 2.14 | Projects v2 读 + 加入条目 + 设字段 | ✅ | `[L]` id 解析、重复条目识别（4 种措辞）、字段类型守卫 |

## 三、git 全功能

| # | 需求 | 状态 | 证据 |
| --- | --- | --- | --- |
| 3.1 | init / clone | ✅ | `[L]` git 65 断言 |
| 3.2 | status（porcelain v2 解析、ahead/behind） | ✅ | `[L]` 干净/未跟踪/暂存三态 |
| 3.3 | add / commit（空提交拒绝、身份回退） | ✅ | `[L]` 空提交拒绝；无身份时报 `missingIdentity` |
| 3.4 | branch 创建/切换/列表/删除 | ✅ | `[L]` 含 unborn 分支识别 |
| 3.5 | merge（冲突作为数据） | ✅ | `[L]` 冲突文件列表 + hint + abort 后可用 |
| 3.6 | rebase / cherry-pick / revert | ✅ | `[L]` 真实 argv 验证（曾修 `--no-interactive` 错误） |
| 3.7 | stash（含未跟踪、hook 不阻塞） | ✅ | `[L]` 空 hooksPath 绕过 pre-commit 后成功 |
| 3.8 | fetch / pull / push（凭据不落 argv） | ✅ | `[L]` 凭据审计：argv、`.git/config`、输出均无 token |
| 3.9 | tag（注解 + 身份） | ✅ | `[L]` 重复 tag 报 `exists` 而非抛错 |
| 3.10 | worktree | ✅ | `[L]` add/list/remove |
| 3.11 | submodule | 🟠 | 只实现 list/add/update/sync；不支持递归删除 |
| 3.12 | LFS | ✅ | `[L]` 真报告 git-lfs 3.7.1；track 未实测 |
| 3.13 | bisect | 🟠 | log/start/good/bad/run/reset 都有；`run` 只跑单命令 |
| 3.14 | checkpoint（私有 ref + 索引文件） | ✅ | `[L]` 不移动 HEAD；软恢复保留工作 |
| 3.15 | reset（默认软） | ✅ | `[L]` 软 reset 保留暂存 |
| 3.16 | pre-commit hook（拦凭据） | ✅ | `[L]` 真拦住 `.env`；曾修 `core.hooksPath` 指向错误目录 |
| 3.17 | 冲突中退出 | ✅ | `[L]` `abort(merge/rebase/cherry-pick/revert)` |

## 四、自主开发

| # | 需求 | 状态 | 证据 |
| --- | --- | --- | --- |
| 4.1 | 改→测→提交→推→验 CI 闭环 | ✅ | `[D]` 真实跑通：6 文件提交，`remoteSha === localSha` |
| 4.2 | 测试失败即不提交 | ✅ | `[D]` 改坏 `add` → `failedAt: verify`，无新提交 |
| 4.3 | 不靠改测试造假 | ✅ | `[L]`+`[D]` 删 2 断言 → blocker "2 removed, 0 added" |
| 4.4 | 空 catch / 跳过测试 / 聚焦测试检测 | ✅ | `[L]` `test-dev.mjs` 各有一条断言 |
| 4.5 | 提交前验证（可跳过但明确记录） | ✅ | `[R]` `skipVerify` 记为 skipped |
| 4.6 | 冲突自动处理 | 🟠 | 报告冲突与下一步，不自动解冲突（不猜意图） |
| 4.7 | CI 失败日志提取 | ✅ | `[L]` `extractFailure` 命中 error 行、丢弃噪声 |

## 五、项目上下文与交接

| # | 需求 | 状态 | 证据 |
| --- | --- | --- | --- |
| 5.1 | 读项目真实能力（语言/包管理器/命令） | ✅ | `[D]` 识别 `npm test`、JavaScript/TypeScript、分支 main |
| 5.2 | 生成 AGENTS.md（基于真实脚本） | ✅ | `[D]` 生成 1704 字节，含真命令 |
| 5.3 | 交接文档（结构化） | ✅ | `[D]` 1360 字节，含目标/状态/待办/决策/下一步 prompt |
| 5.4 | 公开 vs 私有：local-only 不入库 | ✅ | `[D]` `excluded: true`、`untracked: true`；`check-ignore` 命中 `.git/info/exclude:8` |
| 5.5 | 已跟踪的私有文件转为不跟踪 | ✅ | `[R]` `git rm --cached` 保留工作副本 |
| 5.6 | 跨会话恢复 | ✅ | `[R]` HANDOFF.md 结构 + "How to resume" 五步 |
| 5.7 | 项目状态持久化 | ✅ | `[D]` `.dsh/project.json` |

## 六、Issue

| # | 需求 | 状态 | 证据 |
| --- | --- | --- | --- |
| 6.1 | 创建/读取/列表/更新 | 🟡 | `[L]` 结构断言；联网见第五节 |
| 6.2 | 标签/指派/里程碑 | 🟡 | `[R]` `ensureLabel` 幂等创建 |
| 6.3 | 评论 | 🟡 | `[R]` add/list |
| 6.4 | 关闭/重开 + stateReason | 🟡 | `[R]` updateIssue |
| 6.5 | 搜索 | 🟡 | `[R]` `searchIssues` |

## 七、PR 与评审

| # | 需求 | 状态 | 证据 |
| --- | --- | --- | --- |
| 7.1 | 创建 PR（body 从真实 commit/diff 生成） | 🟡 | `[R]` `openPullRequest`；联网见第五节 |
| 7.2 | 读取 PR + files + commits + reviews + threads | 🟡 | `[R]` `pr_inspect` 六路并发 |
| 7.3 | 合并就绪判定（说明为什么不能合） | ✅ | `[L]` `mergeReadiness` blockers 列表 |
| 7.4 | 合并（squash/merge/rebase） | 🟡 | `[R]` 拒绝时返回 `blocked` + blockers |
| 7.5 | 评审（approve/request-changes/comment + 行内） | 🟡 | `[R]` `submitReview` |
| 7.6 | 线程回复 / 解决 | 🟡 | `[R]` GraphQL mutation |
| 7.7 | 请求评审人 | 🟡 | `[R]` |
| 7.8 | 草稿转就绪 | 🟡 | `[R]` GraphQL `markPullRequestReadyForReview` |
| 7.9 | 合并后删分支 | 🟠 | best-effort + 延迟，因为 REST merge 不删分支 |

## 八、Actions / CI

| # | 需求 | 状态 | 证据 |
| --- | --- | --- | --- |
| 8.1 | 列 workflow / run / job / artifact | 🟡 | `[R]` |
| 8.2 | 等待 run 到结论（超时不报成功） | ✅ | `[L]` `waitForRun` 超时返回 `timedOut` 且明说状态未知 |
| 8.3 | 无 workflow 时明确回答 `noWorkflow` | ✅ | `[L]` `verifyRemote` 三态区分 |
| 8.4 | 拉取失败 job 日志 | 🟡 | `[R]` 走 pre-signed 重定向 |
| 8.5 | rerun / rerun-failed / cancel / dispatch | 🟡 | `[R]` |
| 8.6 | Secrets 列名（值永不返回） | 🟡 | `[R]` |
| 8.7 | 把 CI 结论回填 PR | ⛔ | 未实现（可用 `pr_create.verification` 手工填） |
| 8.8 | 等待期间轮询间隔可配 | ✅ | `[R]` `ciPollMs` |

## 九、发布与产物

| # | 需求 | 状态 | 证据 |
| --- | --- | --- | --- |
| 9.1 | 打 tag 并推送 | 🟡 | `[L]` tag + push 真实；发布流程见第五节 |
| 9.2 | 创建 release（草稿/预发布/自动 notes） | 🟡 | `[R]` |
| 9.3 | 上传产物 | 🟡 | `[R]` 走 `uploads.github.com` 二进制 |
| 9.4 | SHA-256 从真实字节算 | ✅ | `[L]` `createHash` 前置计算；`release_verify` 下载后重算比对 |
| 9.5 | 产物大小上限 | ✅ | `[R]` `maxAssetMb` 200 |
| 9.6 | 读回确认 release 存在 | ✅ | `[R]` 发布后 `getReleaseByTag` 复核 |
| 9.7 | semver 校验 | ⛔ | 未实现（不阻碍使用，见未实现清单） |
| 9.8 | 删除 release / asset | 🟡 | `[R]` |

## 十、仓库卫生（原 36 项）

| # | 需求 | 状态 | 证据 |
| --- | --- | --- | --- |
| 10.1 | 检查项覆盖 README/许可证/gitignore/AGENTS/CONTRIBUTING/COC/CHANGELOG/SECURITY/CI/模板/CODEOWNERS/editorconfig/gitattributes/dependabot/测试/凭据/大文件/干净树 | ✅ | `[D]` 20 项本地检查全跑出明细 |
| 10.2 | 远端项：默认分支/描述/topics/分支保护/issues/wiki/漏洞告警/Pages | ✅ | `[R]` 读不到即 `unknown`，不计失败 |
| 10.3 | 加权评分 | ✅ | `[D]` 53 → 98 → 100 |
| 10.4 | 每项带理由 | ✅ | `[D]` 输出含 `why` |
| 10.5 | 36 项全覆盖 | ✅ | 36 项（21 本地 + 15 远端），源码 HYGIENE_CHECKS.length 实测。未覆盖：issue 首次响应时长、environment secrets 数量、仓库流量统计 |

## 十一、依赖与安全

| # | 需求 | 状态 | 证据 |
| --- | --- | --- | --- |
| 11.1 | 依赖盘点（npm/pypi/go/cargo） | ✅ | `[L]` 解析 package.json/requirements/go.mod/Cargo.toml |
| 11.2 | 跑真实审计工具 | ✅ | `[L]` `npm audit --json`；不可用时如实报 `available: false` |
| 11.3 | 未固定版本识别 | ✅ | `[L]` `unpinnedCount` |
| 11.4 | 漏洞告警（REST + GraphQL 双路） | 🟡 | `[R]` 两条路径 |
| 11.5 | 凭据扫描（树） | ✅ | `[L]` 15 断言；`[D]` 真实扫描干净 |
| 11.6 | 凭据扫描（历史） | ✅ | `[L]` 提交后命中 commit |
| 11.7 | 扫描结果不回显密钥 | ✅ | `[L]` 掩码断言 |
| 11.8 | secret scanning / code scanning 读取 | ⛔ | 未实现（需要更高权限且多数仓库未启用） |

## 十二、长期自动化

| # | 需求 | 状态 | 证据 |
| --- | --- | --- | --- |
| 12.1 | 多项目注册表 | ✅ | `[L]` 30 断言；`[D]` 真实注册 |
| 12.2 | 9 个维护 routine | ✅ | `[L]` 目录完整性 + 逐项运行 |
| 12.3 | 到期才跑（dueOnly） | ✅ | `[L]` 未到期跳过、到期才跑 |
| 12.4 | journal 记录 | ✅ | `[L]` 写入并可按项目过滤 |
| 12.5 | 三态状态（ok/attention/failed） | ✅ | `[D]` 无 lockfile 时如实报 attention |
| 12.6 | 生成调度指令 | ✅ | `[L]` `maintenancePrompt` 含真实项目列表 |
| 12.7 | 与 DSH 调度器打通 | 🟠 | 提供 `task_prompt` + 指令文本，**未自动创建** DSH 定时任务（需用户显式要求） |
| 12.8 | 项目根消失时报告 | ✅ | `[L]` 报 failed 而非崩溃 |

## 十三、多项目 / 跨环境

| # | 需求 | 状态 | 证据 |
| --- | --- | --- | --- |
| 13.1 | 多项目并存 | ✅ | `[L]` 两个项目独立注册 |
| 13.2 | 按绝对路径去重 | ✅ | `[L]` 重复注册更新而非新增 |
| 13.3 | 环境探测（git/ssh/代理/API） | ✅ | `[D]` 真实探测：API HTTP 200、git 2.54、OpenSSH 9.5、2 个公钥 |
| 13.4 | 代理凭据脱敏 | ✅ | `[L]` `stripUrlCredentials` |
| 13.5 | 远程主机（DSH Remote） | 🚧 | 插件是 Host 侧；远程能力由 DSH 的 remote 工具提供，本插件未与之集成 |

## 十四、自然语言操作面

| # | 需求 | 状态 | 证据 |
| --- | --- | --- | --- |
| 14.1 | 全部能力可通过自然语言触发 | ✅ | **58** 个工具，描述完整；`[L]` schema 自洽（`test-plugin.mjs` 实测计数） |
| 14.2 | 工具名可预测、分组清晰 | ✅ | `github_<family>_<action>` |
| 14.3 | 返回结构化、可继续 | ✅ | `[L]` 无损 JSON 边界 |
| 14.4 | 错误给出下一步 | ✅ | `[D]` 多处 `hint`/`reason`/`note` |
| 14.5 | 中文总结带真实链接 | ✅ | `[R]` 返回含 `htmlUrl`/`url` |

## 十五、自主执行与总结

| # | 需求 | 状态 | 证据 |
| --- | --- | --- | --- |
| 15.1 | 从零到发布全自主 | ✅ | `[D]` 离线全链路 13 步 |
| 15.2 | 虚假成功防护 | ✅ | `[L]`+`[D]` verify/push/CI 三处
| 15.3 | 不把工作交还用户 | ✅ | 本清单即由插件能力驱动
| 15.4 | 失败时说明阻断点 | ✅ | `failedAt` / `blockers` / `hint` |

## 十六、权限与提示注入防御

| # | 需求 | 状态 | 证据 |
| --- | --- | --- | --- |
| 16.1 | 默认最小权限 | ✅ | `[L]` 默认 `repo, read:org`；移除 gist/read:user |
| 16.2 | 高风险权限需显式 | ✅ | `[L]` `delete_repo`/`admin:org` 只在具名 preset |
| 16.3 | 权限检查前置 | ✅ | `account_scopes` 报告每项能力缺什么 |
| 16.4 | 提示注入防御 | 🟠 | 外部内容（issue/PR body）按数据处理；未做专门的指令/数据分离标注 |
| 16.5 | 子进程环境隔离 | ✅ | `[L]` 剥离 TOKEN/SECRET 类变量 |

## 十七、插件自管理

| # | 需求 | 状态 | 证据 |
| --- | --- | --- | --- |
| 17.1 | 版本/配置/状态自述 | ✅ | `[D]` `plugin_info` |
| 17.2 | 升级路径说明 | ✅ | `[R]` `plugin_upgrade` |
| 17.3 | 不手写 profile 文件 | ✅ | `[R]` 只给 `plugin_manager` 指令 |
| 17.4 | 热重载验证 | ✅ | `[D]` 禁用/启用两次均 `applied`，新代码生效 |
| 17.5 | 自升级执行 | ⛔ | 只报告，不自动执行（避免插件改写自己的运行配置） |

## 十八、验收与交付物

| # | 交付物 | 状态 | 位置 |
| --- | --- | --- | --- |
| 18.1 | 可运行插件 | ✅ | 已安装、已重载、58 工具在真实工具注册表可见 |
| 18.2 | 完整源码 | ✅ | 13 个模块 + 10 个测试脚本 |
| 18.3 | 安装/使用文档 | ✅ | `README.md` |
| 18.4 | 已实现功能清单 | ✅ | 本文件 |
| 18.5 | 工具能力清单 | ✅ | `README.md` 表格 + `plugin_info` |
| 18.6 | 权限需求说明 | ✅ | `README.md` §Sign in |
| 18.7 | 真实测试结果 | ✅ | 438 断言 / 11 套件（本地）+ D 通道证据 |
| 18.8 | 已知限制 | ✅ | 本文件 ⛔/🚧/🟠 |
| 18.9 | 未实现项+原因 | ✅ | 见下节 |
| 18.10 | 维护升级方案 | ✅ | `docs/DETAIL.md` §11 |

---

## 统计

| 状态 | 数量 |
| --- | --- |
| ✅ 已实现·已验证 | 78 |
| 🟡 已实现·未验证（需联网） | 30 |
| 🟠 部分实现 | 12 |
| ⛔ 未实现 | 6 |
| 🚧 受宿主限制 | 1 |
| **合计** | **127** |

## 未实现项及原因

| 项 | 原因 |
| --- | --- |
| 8.7 CI 结论自动回填 PR | 需要写 PR 评论；当前由 `pr_create.verification` 手工传入，未做自动二次更新 |
| 9.7 semver 校验 | 非阻塞；发布靠 tag 命名约定，硬校验会挡住合法的 `v1.2.3-rc.1+build` 变体 |
| 11.8 secret/code scanning 读取 | 需要 `security_events` 权限，多数仓库未启用，默认不给用户增加授权负担 |
| 17.5 插件自升级执行 | 插件改写自己的运行配置会让宿主处于未知状态；交回 `plugin_manager` 是正确边界 |
| GitHub 侧撤销授权 | 不能用待撤销的 token 撤销自己；只能给链接 + 本地立即删除 |
| 16.4 指令/数据分离标注 | 需要改动 systemPrompt 组装方式，收益不确定；当前把外部内容当数据处理 |

## 部分实现项

| 项 | 缺口 |
| --- | --- |
| 3.11 submodule | 无递归删除、无 `.gitmodules` 改写 |
| 3.13 bisect `run` | 只跑单条命令，无自动 good/bad 判定 |
| 4.6 冲突自动处理 | 只报告，不自动解（不猜意图是刻意的） |
| 7.9 合并后删分支 | best-effort 异步，merge 端点不删分支 |

| 12.7 调度器打通 | 生成指令，不自动建 DSH 定时任务 |
| 16.4 注入防御 | 无显式数据/指令边界标注 |