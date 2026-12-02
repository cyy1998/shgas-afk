# Forge 议题跟踪（Issue Tracker）

本页定义多仓统一的议题跟踪操作规程（当前面向 **GitHub** + `gh` CLI；后续接入内网 Gitea 时在本页补充对应命令段）。命令中的 `<owner>/<repo>` 与 `<default-branch>` 替换为目标业务仓库在自身 `AGENTS.md` / 本地指针页中声明的值。

## 靶标安全与正文规范

- **显式目标仓库**：所有 `gh` 命令必须显式传入 `--repo <owner>/<repo>`，严禁误发至 `mattpocock/skills` 或其他上游仓库；会话首次写入前如有疑虑，先用 `gh repo view --json nameWithOwner` 核对。
- **正文防转义**：多行 Markdown 正文优先使用 `--body-file <path>` 或 heredoc，避免 shell quoting 改写内容。
- **关闭前先评论**：先执行 `gh issue comment`，再执行 `gh issue close`（对已关闭 issue 执行 `gh issue close --comment` 会静默丢弃评论且返回退出码 `0`）。

## T3 Code 工具与 Worktree 约定

在 T3 Code 交互会话中操作目标仓库时遵守以下分工：

- **Issue 任务图**：涉及 GitHub 原生父子关系（`--parent` / `--add-sub-issue`）、阻塞边（`--blocked-by` / `--add-blocked-by`）及 REST API 查询的操作统一用 `gh` CLI 执行。
- **线程绑定**：接手或新建议题后（含经 `gh` CLI 创建），补调 `link_issue` 关联到当前线程。
- **PR 与 CI**：PR 读取、创建、评审、回复、合入与 CI 排查优先使用 `pull_request_*`、`ci_logs`、`ci_rerun` 等内置工具。
- **Worktree 基线**：调用 `t3_worktree_handoff` 或 `t3_thread_launch` 创建 worktree 时，独立工作默认使用远端基线 `baseRef: "origin/<default-branch>"`（`startFromOrigin: true`）；基于本地未推送提交或堆叠分支时使用本地基线并设 `startFromOrigin: false`。

## 常用 GitHub 操作

- **创建 issue**：`gh issue create --repo <owner>/<repo> --title "..." --body-file <path>`。
- **读取 issue**：`gh issue view <n> --repo <owner>/<repo> --comments`；结构化读取加 `--json number,title,body,state,labels,comments,assignees`。
- **列出 issue**：`gh issue list --repo <owner>/<repo> --state open --json number,title,body,labels,comments,assignees`（按需加 `--label` / `--jq`）。
- **原生父子与阻塞边**：优先使用 `gh issue create --repo <owner>/<repo> --parent <spec> --blocked-by <n>,<n>` 或 `gh issue edit <n> --repo <owner>/<repo> --add-sub-issue <child>` / `--add-blocked-by <blocker>`（`gh` 2.94+）。旧版 `gh` 走 REST API 时须传 numeric **database id**（`gh api repos/<owner>/<repo>/issues/<n> --jq .id`，而非 `#number` 或 `node_id`）：
  ```bash
  gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>
  ```
- **统计未关闭 blocker**：`gh issue view --json blockedBy` 会包含已关闭项；查未关闭数用：
  ```bash
  gh api repos/<owner>/<repo>/issues/<n> --jq .issue_dependencies_summary.blocked_by
  ```
  返回 `0` 表示已解阻。
- **评论 / 标签 / 认领**：
  - `gh issue comment <n> --repo <owner>/<repo> --body "..."`
  - `gh issue edit <n> --repo <owner>/<repo> --add-label "..."` / `--remove-label "..."`
  - `gh issue edit <n> --repo <owner>/<repo> --add-assignee '@me'`

标签映射与准入规则见 [Triage 与 AFK 标签](triage-labels.md)，分支与 PR 交付见 [工作流总览](README.md#完成与-pr-交付)。

## Pull Request 是否进入 Triage

是否将外部 PR 纳入 `/triage` 队列（`PRs as a request surface: yes | no`）由各业务仓库在其本地指针页声明，默认为 `no`。

- GitHub Issues 与 PR 共用编号空间。遇到裸 `#42` 时先查 `gh pr view 42 --repo <owner>/<repo>`；非 PR 再查 `gh issue view 42 --repo <owner>/<repo> --comments`。
- 当目标仓库设为 `yes` 时，PR 使用相同 triage 标签和状态，改用 `gh pr view/diff/comment/edit/close`；筛选外部 PR 时读取 `authorAssociation`，仅保留 `CONTRIBUTOR`、`FIRST_TIME_CONTRIBUTOR` 或 `NONE`，排除 `OWNER`、`MEMBER`、`COLLABORATOR`。

## Skill 发布与读取约定

### 当 skill 要求 "publish to the issue tracker"

创建 GitHub Issue 并以其作为跨会话外置记忆（评论只追加关键决策、验证摘要、评审结论和下一安全动作，不复制整份正文）：

- **`/to-spec`**：发布父 `Spec` 时**先仅应用 `type:spec`**（覆盖上游 skill 建完即贴 `ready-for-agent` 的默认行为，避免常驻 `shgas-afk` 抢跑空 `Spec`）；正文记录范围、设计决策、验收边界，跨会话恢复记录目标基线、候选 `Integration Branch` 与关键链接。
- **`/to-tickets`**：按 blockers-first 顺序为每张 `Ticket` 创建独立议题，**先仅应用 `type:ticket`**（按需加互斥的 `agent:light` / `agent:deep`，缺省 `standard`）并挂好原生 `--parent` 与 `--blocked-by`。
- **放行交接**：待任务图、`Integration Branch` 绑定与远端推送、交接前检查全部完成后，再按**先全部子 `Ticket`、最后父 `Spec`** 的顺序补打 `ready-for-agent`（见 [Sandcastle AFK 交接与边界](sandcastle-afk.md#完整-spec-交接)）。
- **关票时机**：交付前保持关联 `Ticket`、`Spec`（或 `Standalone Issue`）为 `open`，在 PR 正文逐行附加 `Closes #<number>`，由 Forge 合入默认分支时自动关票。

#### Spec 任务图权威

`shgas-afk` 机器调度**仅以 GitHub 原生父子关系与阻塞边为准**，正文里的 `Part of #N` / `Blocked by: #N` 仅供阅读。原生关系或对应 API 不可用时立即报告阻塞，不静默降级为纯文本调度。

### 当 skill 要求 "fetch the relevant ticket"

运行 `gh issue view <n> --repo <owner>/<repo> --comments`，并一并读取其关联父 `Spec`、blocker 议题与标签。

## Wayfinding Operations

供 `/wayfinder` 使用（1 个 map issue + 多个 child issues，所有 `wayfinder:*` 标签由 `shgas-afk` 硬排除，不会被误拾取）：

- **Map**：带 `wayfinder:map` 标签的单 issue，正文维护 `Notes`、`Decisions so far`、`Fog`。
- **Child**：通过 `--parent <map>` 挂到 map，并打 `wayfinder:<research|prototype|grilling|task>`（无原生 sub-issues 时加入 map task list 并在首行写 `Part of #<map>`）。
- **Blocking**：复用上文原生阻塞边；全部 blocker 关闭方视为解阻。
- **Frontier**：按 map 顺序查看 open children，过滤掉仍有 open blocker（`issue_dependencies_summary.blocked_by > 0`）或已有 assignee 的项，首个命中即为前沿。
- **Claim**：`gh issue edit <n> --repo <owner>/<repo> --add-assignee '@me'`（作为会话首次写操作）。
- **Resolve**：先评论答案、再关闭 child，最后在 map 的 `Decisions so far` 追加摘要与上下文链接。
