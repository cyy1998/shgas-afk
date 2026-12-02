# GitHub 议题跟踪

本仓库新建的 Spec、Ticket 和 wayfinding 记录统一存放在 [`cyy1998/shgas-afk`](https://github.com/cyy1998/shgas-afk) 的 GitHub Issues 中。默认远端 remote 为 `origin`（若本地另行命名则按实际名称传递）；所有 `gh` 命令显式传入 `--repo cyy1998/shgas-afk`。

仅在用户自有仓库创建议题，严禁误发至 `mattpocock/skills` 或其他上游仓库；会话首次创建前如有疑虑，先用 `gh repo view --json nameWithOwner` 核对目标仓库。

## T3 Code 工具与 Remote 约定

- **Issue 创建与任务图维护**：涉及 GitHub 原生父子关系（`--parent` / `--add-sub-issue`）、阻塞边（`--blocked-by` / `--add-blocked-by`）及依赖 REST API 的操作统一通过 `gh` CLI 执行。
- **T3 线程绑定**：在 T3 Code 会话中接手或新建 issue 后（包括经 `gh` CLI 操作），补调 `link_issue` 将其关联到当前线程。
- **PR 操作**：涉及 PR 读取、创建、评审、评论、合入或 CI 日志排查时，在 T3 Code 环境下优先使用 `pull_request_*`、`ci_logs`、`ci_rerun` 等内置工具。
- **Worktree Remote 基线**：调用 `t3_worktree_handoff` 或 `t3_thread_launch` 创建 worktree 时，独立工作默认使用远端基线 `baseRef: "origin/main"`，基于本地未推送提交或堆叠分支时设 `startFromOrigin: false`。

## 常用操作

- **创建 issue**：`gh issue create --repo cyy1998/shgas-afk --title "..." --body "..."`。多行正文优先使用 `--body-file <path>` 或 heredoc，避免 shell quoting 改写 Markdown。
- **读取 issue**：`gh issue view <number> --repo cyy1998/shgas-afk --comments`；结构化读取使用 `--json number,title,body,state,labels,comments,assignees`。
- **列出 issue**：`gh issue list --repo cyy1998/shgas-afk --state open --json number,title,body,labels,comments,assignees`，按需配合 `--label`、`--state` 或 `--jq` 过滤。
- **建立父子关系**：创建时传 `--parent <spec-number>`，或事后执行 `gh issue edit <spec-number> --repo cyy1998/shgas-afk --add-sub-issue <ticket-number>`。
- **建立阻塞边**：创建时传 `--blocked-by <n>,<n>`，或事后执行 `gh issue edit <ticket-number> --repo cyy1998/shgas-afk --add-blocked-by <blocker>`。
- **统计未关闭阻塞项**：`gh api repos/cyy1998/shgas-afk/issues/<n> --jq .issue_dependencies_summary.blocked_by`（`0` 表示可启动）；或 `gh issue view <n> --repo cyy1998/shgas-afk --json blockedBy --jq '[.blockedBy.nodes[] | select(.state == "OPEN")] | length'`。
- **评论**：`gh issue comment <number> --repo cyy1998/shgas-afk --body "..."`。
- **添加或移除标签**：`gh issue edit <number> --repo cyy1998/shgas-afk --add-label "..."` / `--remove-label "..."`。
- **认领**：`gh issue edit <number> --repo cyy1998/shgas-afk --add-assignee '@me'`。
- **关闭**：先执行 `gh issue comment <number> --repo cyy1998/shgas-afk --body "..."`，再执行 `gh issue close <number> --repo cyy1998/shgas-afk`（避免对已关闭 issue 使用 `--comment` 丢评论）。

标签定义与使用约束见 [triage-labels.md](triage-labels.md)，分支与 PR 交付规则见 [workflow.md](workflow.md)。

## Pull request 是否进入 triage

**PRs as a request surface: no.** 如果以后要把外部 PR 当作需求入口，可把此标志改为 `yes`；`/triage` 会读取它。

标志为 `yes` 时，PR 使用相同标签和状态，并改用 `gh pr` 对应操作：

- **读取 PR**：`gh pr view <number> --repo cyy1998/shgas-afk`、`gh pr view <number> --repo cyy1998/shgas-afk --comments`、`gh pr diff <number> --repo cyy1998/shgas-afk`。
- **列出外部 PR**：读取 `authorAssociation`，只保留 `CONTRIBUTOR`、`FIRST_TIME_CONTRIBUTOR` 或 `NONE`，排除 `OWNER`、`MEMBER` 和 `COLLABORATOR`。
- **评论、标签与关闭**：分别使用 `gh pr comment`、`gh pr edit` 和 `gh pr close`。

GitHub Issues 与 PR 共用编号空间。遇到裸 `#42` 时，先运行 `gh pr view 42 --repo cyy1998/shgas-afk`；若不是 PR，再运行 `gh issue view 42 --repo cyy1998/shgas-afk --comments`。

## 当 skill 要求“publish to the issue tracker”

创建 GitHub issue：

- `/to-spec` 把 `Spec` 发布为一个 issue，先仅应用 `type:spec`（**覆盖上游 skill 建完即贴 `ready-for-agent` 的默认行为**，避免常驻 `Daemon` 轮询抢跑空 `Spec`）；
- `/to-tickets` 按 blockers-first 顺序为每张 `Ticket` 创建独立 issue，先仅应用 `type:ticket`（并按需打 `agent:light` 或 `agent:deep`，缺省为 `standard`，两者互斥），使用原生 `--parent` 与 `--blocked-by` 表达所属 `Spec` 与前置阻塞关系；
- 待任务图、`Integration Branch` 绑定与远端推送、交接前检查全部完成后，再按**先全部 `Ticket`、最后父 `Spec`** 的顺序补打 `ready-for-agent`（见[接入 `shgas-afk` 的设计与执行交接](#接入-shgas-afk-的设计与执行交接)）；
- `/wayfinder` 按下文的 map/child issue 结构发布决策记录。

需要跨会话恢复时，GitHub issue 自身即外置记忆：

- Spec 正文保存范围、设计决策与验收边界；跨会话恢复时记录目标基线、候选 `Integration Branch` 及关键上下文链接；
- Ticket 正文保存独立切片、验收条件与测试 seam；
- assignee 表达认领，open/closed 表达是否完成，triage 标签表达当前处理角色；
- 评论只追加重要决策、验证摘要、评审结果和下一安全动作，并链接正式来源，不复制整份 Spec 或 Ticket。

交付时保持关联 Tickets 与父 Spec（或独立 `Standalone Issue`）为 open，在 PR 正文逐行附加 `Closes #<number>`，由 GitHub 在合并 PR 到仓库默认分支时自动关票（若仓库另配非默认 `baseBranch`，GitHub 不会自动关票，需由维护者合并后处理；交付边界见 [ADR-0005](../adr/0005-unprivileged-single-container-sandbox-and-pr-delivery-boundary.md) 与 [workflow.md](workflow.md#完成与-pr-交付)）。

### Spec 任务图

Spec、Standalone Issue 与 Ticket 使用[Work Item 与 Ticket 类型](triage-labels.md#work-item-与-ticket-类型)，`shgas-afk` 的 `Role Slot` 档位覆盖与异常暂停使用[AFK 执行档位与暂停标签](triage-labels.md#afk-执行档位与暂停标签)。

机器调度仅以 GitHub 原生父子关系与阻塞边为准；正文中的文字说明仅供阅读，不得据此推断或改写关系。原生关系或对应 API 不可用时立即报告阻塞。

## 接入 `shgas-afk` 的设计与执行交接

本仓库自身的开发接入 `shgas-afk` 执行完整 `Spec` 与独立的 `Standalone Issue`（`Repo Manifest` 见 [`.sandcastle/repo.yaml`](../../.sandcastle/repo.yaml)，架构决策见 [ADR-0010](../adr/0010-serial-work-item-execution-and-standalone-issues.md)）。

### 独立 `Standalone Issue` 交接（随 ADR-0010 实施生效）

对于范围清晰、无需拆分子票的小型需求或缺陷修复，核对以下条件后直接打上 `ready-for-agent`（并按需附加互斥的 `agent:light` / `agent:deep`）：

1. 议题正文具备客观可测的验收条件与测试边界，且**不带** `type:spec` / `type:ticket` / `wayfinder:*`、无父议题、无子议题；
2. 若需关联自定义分支，因 `gh issue develop` 是在 GitHub 远端新建分支并关联，按与 `Spec` 相同的二选一方式操作，并在打 `ready-for-agent` 前核对远端分支 tip：
   - **先建关联分支再提交**：执行 `gh issue develop <issue> --repo cyy1998/shgas-afk --name feat/<slug> --checkout`，提交后 `git push -u origin feat/<slug>`；
   - **基于已有已推送分支派生**：若前置提交已在远端分支 `feat/<existing>`，执行 `gh issue develop <issue> --repo cyy1998/shgas-afk --base feat/<existing> --name feat/<linked>` 派生并关联。

   未关联时 `shgas-afk` 默认从 `Trusted Baseline` 创建 `sandcastle/issue-<N>`；
3. 若存在未关闭前置 `blockedBy`（含跨仓阻塞），`Daemon` 自动巡检会自动跳过直到前置关闭，不会误标 `needs-attention`。

### 完整 `Spec` 交接

交接多票 `Spec` 时**严格按以下顺序操作**（避免常驻 `Daemon` 抢跑半成品）：

1. **先建图、暂不打 `ready-for-agent`**：创建父 `Spec`（仅 `type:spec`）与全部子 `Ticket`（仅 `type:ticket` 及可选互斥的 `agent:light` / `agent:deep`），挂好原生 `--parent` 与 `--blocked-by`。全部前置条件与检查完成前，**不得提前给父 `Spec` 打 `ready-for-agent`**。
2. **候选 `Integration Branch` 绑定与远端推送**：若设计阶段需复用包含设计产物的分支，因 `gh issue develop` 会在 GitHub 远端新建分支并关联，按二选一执行：
   - **推荐（先建 `Spec` 再落盘）**：创建父 `Spec`（未打 `ready-for-agent`）后执行 `gh issue develop <spec> --repo cyy1998/shgas-afk --name feat/<slug> --checkout`，在该分支提交设计产物并 `git push -u origin feat/<slug>`；
   - **已有已推送设计分支**：若设计提交已在远端分支 `feat/<design>`，执行 `gh issue develop <spec> --repo cyy1998/shgas-afk --base feat/<design> --name feat/<integration>` 派生关联分支（或先通过 PR 将纯设计文档合入 `Trusted Baseline`）。

   未关联时 `shgas-afk` 默认从 `Trusted Baseline` 创建 `sandcastle/spec-<N>`；关联多个分支、关联基线分支 `main` 或关联分支未推送到远端均会报错暂停。
3. **交接前检查**：确认每张 `Ticket` 验收条件客观可测、测试范围清晰、原生父子与阻塞关系完整无环，且阻塞实现的 `ADR`、`GLOSSARY.md` 与设计文档已提交并推送到候选 `Integration Branch`（若实现依赖修改 `Trusted Baseline` 控制资产如 `.sandcastle/repo.yaml`、`Dockerfile`、`prompts/` 等，须先合入远端基线分支）。
4. **原子放行打标顺序**：检查通过后，先为全部子 `Ticket` 添加 `ready-for-agent`，**最后一步**再为父 `Spec` 添加 `ready-for-agent`（父 `Spec` 的 `type:spec` + `ready-for-agent` 是 `Daemon` 轮询派发的总开关；子 `Ticket` 含 `type:ticket` 且有父议题，不会被误当作 `Standalone Issue` 独立拾取）。
5. **`Managed Clone` 隔离与异常回流**：`shgas-afk` 在独立 `Managed Clone` 中运行，不触碰开发者日常工作区。若运行暂停并标出 `needs-attention`，切回 T3 Code 阅读议题暂停评论（若回收了未盖章半成品提交，评论会记录具体 SHA 与归属票号），并通过 `shgas-afk export-branch --repo <repoId> --issue <N> --to <local-repo>`（`--issue` 随 ADR-0010 实施生效，兼容 `--spec <N>`，且优先按本地 `Managed Clone` 已绑定 worktree 定位故障现场）将托管分支导出到本地核查 `git log --first-parent`：
   - **仅调整 Issue/Ticket 或标签（不向 `Integration Branch` 推新提交）**：解除阻塞并移除 `needs-attention` 后即可续跑（注意：若对已有未盖章半成品提交的 `Ticket` 选择移除、撤权或关闭跳过，须先核查并清理 `Integration Branch` 上对应的未盖章提交）；
   - **需在本地修改并提交代码**：因 `Managed Clone` 不会自动快进已有本地分支（直接推送远端再续跑会触发“本地分支未包含远端最新提交”暂停），由维护者在 T3 单会话按 [workflow.md](workflow.md#完成与-pr-交付) 完成收尾并提 PR（或先显式同步 `Managed Clone` 后再移除 `needs-attention` 续跑）。

## 当 skill 要求“fetch the relevant ticket”

运行 `gh issue view <number> --repo cyy1998/shgas-afk --comments`，并一并读取其关联的父 Spec、blocker issues 与标签。

## Wayfinding operations

`/wayfinder` 使用一个 map issue 和多个 child issues：

- **Map**：带 `wayfinder:map` 标签的单个 issue，正文保存 Notes、Decisions so far 和 Fog：`gh issue create --repo cyy1998/shgas-afk --label wayfinder:map ...`。
- **Child**：通过 `--parent <map>` 关联到 map，并添加 `wayfinder:<type>` 标签（`research`、`prototype`、`grilling` 或 `task`）。若原生 sub-issues 不可用，将其加入 map 的 task list 并在正文首行写 `Part of #<map>`。
- **Blocking**：使用原生 `--blocked-by` / `--add-blocked-by`；不可用时退回 `gh api --method POST repos/cyy1998/shgas-afk/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`（`<blocker-db-id>` 为 `gh api repos/cyy1998/shgas-afk/issues/<n> --jq .id` 返回的数值 ID）或正文首部 `Blocked by: #<n>`。全部 blocker 关闭后视为解阻。
- **Frontier**：按 map 顺序查看 open children，排除仍有 open blocker 或已有 assignee 的 issue，第一个候选即为前沿。
- **Claim**：`gh issue edit <number> --repo cyy1998/shgas-afk --add-assignee '@me'`（会话的第一次写操作）。
- **Resolve**：先评论答案，再关闭 child，最后在 map 的 Decisions so far 追加摘要和上下文链接。
