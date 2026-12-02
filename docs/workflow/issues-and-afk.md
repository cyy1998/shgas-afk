# 议题、标签与 AFK 交接

本页汇总跨仓库统一的标签语义、AFK 交接剧本、异常回流处置与 GitHub CLI 速查（当前面向 GitHub；后续接入内网 Gitea 时在此扩展）。命令中的 `<owner>/<repo>`、`<repoId>`、`<default-branch>` 替换为目标仓库 `AGENTS.md` 声明的值。

## 标签与 AFK 准入一表清

所有接入仓库默认沿用下表原标签名（与 [`DEFAULT_CONVENTIONS.labels`](../../src/config/repo-manifest.ts) 一致），不得因远端暂时缺标签而静默改名；若个别仓库在 `.sandcastle/repo.yaml` 显式覆写，以其 `AGENTS.md` 为准。

| 类别 | 标签 | 适用对象 | 语义与 `shgas-afk` 行为 |
| :--- | :--- | :--- | :--- |
| Triage | `needs-triage` / `needs-info` / `ready-for-human` / `wontfix` | 任意议题 | 人工评估 / 待补充 / 人工实施 / 不处理；AFK 忽略 |
| Triage | `ready-for-agent` | `Spec` / `Standalone Issue` / `Ticket` | 放行开关；具体准入见下方规则 |
| 类型 | `type:spec` | 父 Spec | 多票需求容器；与 `type:ticket` 互斥 |
| 类型 | `type:ticket` | 子 Ticket | 隶属父 `Spec` 的切片；**永不**被单独拾取 |
| 档位 | `agent:light` / `agent:deep` | `Ticket` / `Standalone Issue` | 指定 `light` / `deep` Role Slot（缺省 `standard`）；两者互斥，同标报错暂停 |
| 控制 | `needs-attention` | `Spec` / `Standalone Issue` / `Ticket` | 顶层标记人工介入暂停（亦可用于主动软停）；标在 `Ticket` 上排除派发并**阻断所属 `Spec` 评审与交付** |
| 探索 | `wayfinder:map` / `research` / `prototype` / `grilling` / `task` | Wayfinder 议题 | 全部 `wayfinder:*` 前缀由 AFK **硬排除** |

**`shgas-afk` 顶层 Work Item 准入判定**（[ADR-0010](../adr/0010-serial-work-item-execution-and-standalone-issues.md)）：

- **`Standalone Issue`**：`open` + `ready-for-agent`，且**不含** `type:spec`、`type:ticket`、`wayfinder:*`、`needs-attention`、父议题、子议题 → 直接拾取执行（有未关闭 `blockedBy` 时自动跳过，不误标 `needs-attention`；漏标 `type:spec` 却挂了子议题则报错暂停）。
- **多票 `Spec`**：`open` + `type:spec` + `ready-for-agent` + 无父议题 + 至少 1 张 `type:ticket` 子票，且**所有 open 子议题均标 `type:ticket`** → 按任务图串行实施（空 `Spec` 或存在漏标 `type:ticket` 的 open 子议题均报错暂停）。
- **硬排除**：带 `type:ticket`、有父议题或带任意 `wayfinder:*` 标签的议题永不作为顶层 Work Item 拾取。

## AFK 交接剧本

### 1. 独立 `Standalone Issue`（3 步）

1. 确认议题正文具备客观可测验收条件与测试边界，且不含 `type:*` / `wayfinder:*` 及父子关系。
2. 如需自定义分支，先绑定并推送（未绑定时 AFK 默认从基线建 `sandcastle/issue-<N>`）：
   ```bash
   # 方式 A：先建关联分支再提交
   gh issue develop <issue> --repo <owner>/<repo> --name feat/<slug> --checkout
   # ... commit ...
   git push -u origin feat/<slug>

   # 方式 B：基于已有已推送远端分支派生
   gh issue develop <issue> --repo <owner>/<repo> --base feat/<existing> --name feat/<linked>
   ```
3. 添加 `ready-for-agent`（按需加 `agent:light` 或 `agent:deep`）放行。

### 2. 完整多票 `Spec`（4 步，严格按序）

> 覆盖上游 `/to-spec`、`/to-tickets` 建完即贴 `ready-for-agent` 的默认行为——任务图与设计分支就绪前**不得提前给父 `Spec` 打 `ready-for-agent`**，防止常驻 `Daemon` 抢跑。

1. **先建图（不打 `ready-for-agent`）**：
   - `/to-spec` 创建父 `Spec`，仅打 `type:spec`；
   - `/to-tickets` 按 blockers-first 顺序创建子 `Ticket`，仅打 `type:ticket`（按需加 `agent:light` / `agent:deep`），用原生 `--parent` 与 `--blocked-by` 建边（**`shgas-afk` 仅认原生父子与阻塞关系**，正文引用仅供阅读；原生 API 不可用时立即报阻塞）。
2. **绑定设计分支并推送**（无需设计提交时跳过，AFK 默认建 `sandcastle/spec-<N>`）：
   ```bash
   # 推荐：建完父 Spec 后直接创建关联分支并落盘设计产物
   gh issue develop <spec> --repo <owner>/<repo> --name feat/<slug> --checkout
   # ... 提交 ADR / GLOSSARY / 设计文档 ...
   git push -u origin feat/<slug>

   # 已有已推送设计分支时派生关联分支（或先提 PR 合入默认分支）
   gh issue develop <spec> --repo <owner>/<repo> --base feat/<design> --name feat/<integration>
   ```
   关联多个分支、关联主基线分支或未推送远端均会报错暂停。若实现依赖改动受信任基线资产（`.sandcastle/repo.yaml`、`Dockerfile`、`prompts/`、`.codex/agents/`），须先合入远端基线分支。
3. **交接前核对**：每张 `Ticket` 验收条件可测、原生依赖完整无环、前置设计文档已推送。
4. **原子放行**：先给**全部子 `Ticket`** 打 `ready-for-agent`，**最后一步**再给父 `Spec` 打 `ready-for-agent`。

### 3. 授权与交付边界

维护者在 `shgas-afk` 启用仓库或显式触发（`shgas-afk ctl trigger --repo <repoId> [--issue <N>]` / Web 控制台 / `shgas-afk run`）即授权：处理 `ready-for-agent` 队列、非强制推送精确分支 SHA、幂等创建或复用 PR（仅补齐缺失 `Closes #<number>`，不覆盖既有正文）并维护 `ready-for-agent` / `needs-attention` 标签；**不包含**合入 PR、手动关票或部署。AFK 推完 PR 即收尾，合入资格由远端 CI 与分支保护裁定（架构细节见 [ADR-0005](../adr/0005-unprivileged-single-container-sandbox-and-pr-delivery-boundary.md)）。

## `needs-attention` 异常回流

`shgas-afk` 在独立 `Managed Clone` 运行，不触碰开发者本地目录。暂停时会保留托管分支、打 `needs-attention` 并在议题评论失败原因（含可能回收的未盖章提交 SHA）。切回交互会话按两步处理：

1. 阅读暂停评论，将托管分支导出到本地核查 `git log --first-parent`：
   ```bash
   shgas-afk export-branch --repo <repoId> --issue <N> --to <local-repo>
   ```
2. 按修复方式分流：
   - **只改 Issue / Ticket / 标签（不向分支推新提交）**：解除阻塞并移除 `needs-attention` 后由 `Daemon` 自动续跑（或用 `shgas-afk ctl trigger --repo <repoId> --issue <N>` 触发）。若移出或关闭了已有未盖章提交的 `Ticket`，须先核查并清理分支上对应的未盖章提交。
   - **需要在本地改代码并提交**：因 `Managed Clone` 不会自动快进已有本地分支（直接推远端续跑会触发分歧暂停），经用户确认后在当前会话按 [手动 PR 交付](README.md#手动-pr-交付) 收尾（或显式同步 `Managed Clone` 后再移除 `needs-attention` 续跑）。

## GitHub CLI 速查与坑点

- **靶标安全**：所有 `gh` 命令必须显式带 `--repo <owner>/<repo>`，严禁误发至上游仓库；首次写入前如有疑虑先执行 `gh repo view --json nameWithOwner`。
- **正文安全**：多行 Markdown 优先用 `--body-file <path>` 或 heredoc，避免 shell 转义破坏格式。
- **关闭前先评论**：先 `gh issue comment`，再 `gh issue close`（对已关议题用 `close --comment` 会静默丢评论且退出码为 `0`）。
- **跨会话外置记忆**：Spec 正文存范围/设计/验收边界，Ticket 存切片与测试 seam；评论只追加关键决策、验证摘要、评审结论和下一步，不复制全文。
- **读取议题（fetch the relevant ticket）**：`gh issue view <n> --repo <owner>/<repo> --comments`，同步读取其父 `Spec`、blocker 与标签。
- **原生父子与阻塞边**：
  ```bash
  # 创建时关联（gh 2.94+）
  gh issue create --repo <owner>/<repo> --title "..." --body-file <path> --parent <spec> --blocked-by <n>,<n>
  # 事后补充
  gh issue edit <spec> --repo <owner>/<repo> --add-sub-issue <child>
  gh issue edit <child> --repo <owner>/<repo> --add-blocked-by <blocker>
  # 旧版 gh 走 REST API 时须传 numeric database id（非 #number 或 node_id）
  db_id=$(gh api repos/<owner>/<repo>/issues/<blocker> --jq .id)
  gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id="$db_id"
  ```
- **统计未关闭 blocker**（`gh issue view --json blockedBy` 包含已关闭项，勿直接数长度）：
  ```bash
  gh api repos/<owner>/<repo>/issues/<n> --jq .issue_dependencies_summary.blocked_by  # 0 表示可启动
  ```
- **裸 `#42` 消歧与外部 PR Triage**：GitHub Issue 与 PR 共用编号，遇裸 `#42` 先查 `gh pr view 42 --repo <owner>/<repo>`，非 PR 再查 `gh issue view`。仅当目标仓库声明 `PRs as a request surface: yes` 时，才对 `authorAssociation` 为 `CONTRIBUTOR` / `FIRST_TIME_CONTRIBUTOR` / `NONE` 的外部 PR 执行 `gh pr` triage。

### Wayfinding Operations（供 `/wayfinder`）

- **Map**：`gh issue create --repo <owner>/<repo> --label wayfinder:map ...`，正文维护 `Notes`、`Decisions so far`、`Fog`。
- **Child**：通过 `--parent <map>` 挂载并打 `wayfinder:<research|prototype|grilling|task>`（无原生 sub-issues 时加入 map task list 并在首行写 `Part of #<map>`）。
- **Blocking & Frontier**：复用原生阻塞边；按 map 顺序取首个 `open`、无未关闭 blocker（`blocked_by == 0`）且无 assignee 的 child 为前沿。
- **Claim & Resolve**：认领用 `gh issue edit <n> --repo <owner>/<repo> --add-assignee '@me'`（首次写操作）；解决时先评论结论、再关闭 child，最后在 map 的 `Decisions so far` 追加摘要与链接。

### T3 Code 工具分工

- **Issue 任务图**：原生 `--parent` / `--blocked-by` 及 REST 查询用 `gh` CLI；接手或新建议题后补调 `link_issue` 绑定当前线程。
- **PR 与 CI**：优先使用 `pull_request_*`、`ci_logs`、`ci_rerun` 内置工具。
- **Worktree 基线**：独立工作用 `baseRef: "origin/<default-branch>"`（`startFromOrigin: true`）；基于本地未推送提交或堆叠分支时用本地基线并设 `startFromOrigin: false`。
