# 议题、标签与 AFK 交接

本页定义跨仓库统一的标签语义、AFK 交接步骤、异常回流路径与 GitHub CLI 易踩坑点。文中 `<owner>/<repo>`、`<repoId>`、`<default-branch>` 取自目标仓库 `AGENTS.md`。

## 标签与 AFK 拾取规则

所有接入仓库默认使用下表标签名，与 [`DEFAULT_CONVENTIONS.labels`](../../src/config/repo-manifest.ts) 一致。个别仓库在 `.sandcastle/repo.yaml` 显式覆写时，以该仓库 `AGENTS.md` 为准。

| 标签 | 适用对象 | 含义与 AFK 行为 |
| :--- | :--- | :--- |
| `needs-triage` / `needs-info` / `ready-for-human` / `wontfix` | 任意议题 | 人工 triage 状态，AFK 忽略 |
| `ready-for-agent` | `Spec` / `Standalone Issue` / `Ticket` | 放行开关 |
| `type:spec` | 父 `Spec` | 多票需求容器，与 `type:ticket` 互斥 |
| `type:ticket` | 子 `Ticket` | 隶属父 `Spec` 的执行切片，永不单独拾取 |
| `agent:light` / `agent:deep` | `Ticket` / `Standalone Issue` | 覆盖 `Role Slot` 档位，缺省 `standard`，两者互斥 |
| `needs-attention` | `Spec` / `Standalone Issue` / `Ticket` | 暂停标记；标在 `Ticket` 上会阻断所属 `Spec` 进入评审与交付 |
| `wayfinder:*` | Wayfinder 议题 | 探索与决策议题，AFK 硬排除 |

**`shgas-afk` 顶层 Work Item 判定**（详见 [ADR-0010](../adr/0010-serial-work-item-execution-and-standalone-issues.md)）：

- **`Standalone Issue`**：状态为 `open` 且带 `ready-for-agent`，不含 `type:spec`、`type:ticket`、`wayfinder:*`、`needs-attention`，且无父议题、无子议题。存在未关闭 `blockedBy` 时自动跳过，不标 `needs-attention`。
- **多票 `Spec`**：状态为 `open`，带 `type:spec` 与 `ready-for-agent`，无父议题，至少挂 1 张 `type:ticket` 子票，且所有 open 子议题均标 `type:ticket`。
- **硬排除**：带 `type:ticket`、有父议题或带任意 `wayfinder:*` 标签的议题，永远不会作为顶层 Work Item 拾取。

**会触发报错并打 `needs-attention` 的误标情况**：

- 同时标了 `agent:light` 与 `agent:deep`；
- 带 `type:spec` 却没有子票，或存在漏标 `type:ticket` 的 open 子议题；
- 缺少 `type:spec` 却挂载了子议题。

## 绑定自定义分支（可选）

未绑定自定义分支时，`shgas-afk` 默认从远端基线创建 `sandcastle/issue-<N>` 或 `sandcastle/spec-<N>`。需要复用包含设计产物或前置提交的分支时，在打 `ready-for-agent` 前按二选一绑定：

```bash
# 方式 A：先建关联分支，再提交并推送
gh issue develop <issue-or-spec> --repo <owner>/<repo> --name feat/<slug> --checkout
# ... 提交产物 ...
git push -u origin feat/<slug>

# 方式 B：基于已推送远端分支派生关联分支
gh issue develop <issue-or-spec> --repo <owner>/<repo> --base feat/<existing> --name feat/<linked>
```

关联多个分支、关联主基线分支，或关联分支未推送到远端，都会触发暂停。若实现依赖改动受信任基线资产（`.sandcastle/repo.yaml`、`Dockerfile`、`prompts/`、`.codex/agents/`），先将这些改动合入远端基线分支。

## AFK 交接步骤

### Standalone Issue

1. 确认议题不含 `type:*`、`wayfinder:*` 及父子关系，验收条件客观可测。
2. 如需自定义分支，按上节绑定并推送。
3. 添加 `ready-for-agent`（按需加 `agent:light` 或 `agent:deep`）。

### 多票 Spec

> `/to-spec` 与 `/to-tickets` 上游默认建完即贴 `ready-for-agent`。接入 `shgas-afk` 时必须覆盖该默认行为，防止常驻 `Daemon` 抢跑未完成任务图。

1. **创建父 `Spec`**：仅打 `type:spec`，暂不打 `ready-for-agent`。
2. **创建子 `Ticket`**：按 blockers-first 顺序创建，仅打 `type:ticket`（按需加 `agent:light` 或 `agent:deep`），用原生 `--parent` 与 `--blocked-by` 建边。`shgas-afk` 只认原生关系；原生 API 不可用时立即停止并报告阻塞。
3. **按需绑定分支**：若设计文档需随功能一起交付，按上节绑定并推送候选分支。
4. **原子放行**：核对依赖无环且前置产物已推送后，先给**全部子 `Ticket`** 打 `ready-for-agent`，最后给父 `Spec` 打 `ready-for-agent`。

### 授权边界

在 `shgas-afk` 启用仓库或显式触发（`shgas-afk ctl trigger --repo <repoId> [--issue <N>]` / Web 控制台 / `shgas-afk run`）即授予以下边界（架构见 [ADR-0005](../adr/0005-unprivileged-single-container-sandbox-and-pr-delivery-boundary.md)）：

- **AFK 负责**：拾取 `ready-for-agent` 队列、非强制推送精确分支 SHA、幂等创建或复用 PR（复用时仅补齐缺失的 `Closes #<number>`，不覆盖既有正文）、维护 `ready-for-agent` / `needs-attention` 标签。
- **维护者负责**：审阅与合入 PR、远端 CI 裁定与排障、手动关票与部署。

## `needs-attention` 异常回流

`shgas-afk` 在独立 `Managed Clone` 运行，不触碰开发者本地目录。暂停时保留托管分支，打上 `needs-attention` 并评论失败原因与可能回收的未盖章提交 SHA。

1. 阅读暂停评论，导出托管分支到本地核查 `git log --first-parent`：
   ```bash
   shgas-afk export-branch --repo <repoId> --issue <N> --to <local-repo>
   ```
2. 按修复性质选择收尾路径：
   - **只调整议题、任务图或标签**：解除阻塞并移除 `needs-attention`，等待 `Daemon` 自动续跑或手动 `ctl trigger`。若移出或关闭了已有未盖章提交的 `Ticket`，先清理分支上对应的未盖章提交。
   - **需要在本地改代码并提交**：`Managed Clone` 不会自动快进已有本地分支，直接推远端续跑会触发分歧暂停。经用户确认后在当前会话按 [手动 PR 交付](README.md#手动-pr-交付) 收尾，或显式同步 `Managed Clone` 后再续跑。

## GitHub CLI 约定与易踩坑

- **显式目标仓库**：所有 `gh` 命令必须带 `--repo <owner>/<repo>`，避免误发至上游仓库。
- **多行正文安全**：优先用 `--body-file <path>` 或 heredoc，避免 shell 转义破坏 Markdown。
- **先评论再关闭**：先执行 `gh issue comment`，再执行 `gh issue close`。对已关议题执行 `close --comment` 会静默丢评论。
- **原生父子与阻塞边**：GitHub 原生关系优先用 `gh` CLI 维护（`gh` 2.94+）：
  ```bash
  gh issue create --repo <owner>/<repo> --title "..." --body-file <path> --parent <spec> --blocked-by <n>,<n>
  gh issue edit <spec> --repo <owner>/<repo> --add-sub-issue <child>
  gh issue edit <child> --repo <owner>/<repo> --add-blocked-by <blocker>
  ```
  旧版 `gh` 走 REST API 时须传 numeric database id，不能传 `#number` 或 `node_id`：
  ```bash
  db_id=$(gh api repos/<owner>/<repo>/issues/<blocker> --jq .id)
  gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id="$db_id"
  ```
- **未关闭 blocker 计数与 `#42` 消歧**：
  - `gh issue view --json blockedBy` 会包含已关闭项；查未关闭数用 `gh api repos/<owner>/<repo>/issues/<n> --jq .issue_dependencies_summary.blocked_by`（`0` 表示可启动）。
  - Issue 与 PR 共用编号。遇裸 `#42` 先查 `gh pr view 42 --repo <owner>/<repo>`，非 PR 再查 `gh issue view`。仅当目标仓声明 `PRs as a request surface: yes` 时，对 `authorAssociation` 为 `CONTRIBUTOR` / `FIRST_TIME_CONTRIBUTOR` / `NONE` 的外部 PR 执行 `gh pr` triage。

### Wayfinding（`/wayfinder`）

- **Map**：创建带 `wayfinder:map` 的单 issue，正文维护 `Notes`、`Decisions so far`、`Fog`。
- **Child**：用 `--parent <map>` 挂载并打 `wayfinder:<research|prototype|grilling|task>`。
- **Frontier**：按 map 顺序取首个 `open`、`blocked_by == 0` 且无 assignee 的 child。
- **Claim & Resolve**：首次写操作用 `gh issue edit <n> --repo <owner>/<repo> --add-assignee '@me'` 认领；解决时先评论结论、再关闭 child，最后在 map 的 `Decisions so far` 追加摘要与链接。
