# Sandcastle AFK 交接与边界

本页定义任意接入仓库向独立多仓库编排服务 `shgas-afk` 交接 `Spec` / `Standalone Issue`、处理 `needs-attention` 异常回流以及授权与安全边界的统一规程。各业务仓库仅维护薄接入契约（`.sandcastle/repo.yaml`、沙箱 `Dockerfile`、按需基础设施脚本、prompts 与可选角色定义），架构背景见 [ADR-0005](../adr/0005-unprivileged-single-container-sandbox-and-pr-delivery-boundary.md) 与 [ADR-0010](../adr/0010-serial-work-item-execution-and-standalone-issues.md)。

## 独立 `Standalone Issue` 交接

适用于范围清晰、无需拆分子票的小型需求或缺陷修复。核对以下条件后直接添加 `ready-for-agent`（按需附加互斥的 `agent:light` / `agent:deep`）：

1. 议题正文具备客观可测的验收条件与测试边界，且**不带** `type:spec` / `type:ticket` / `wayfinder:*`、无父议题、无子议题；
2. 若需关联自定义分支（`gh issue develop` 会在远端新建分支并关联），在打 `ready-for-agent` 前按二选一绑定并确认远端分支 tip：
   - **先建关联分支再提交**：`gh issue develop <issue> --repo <owner>/<repo> --name feat/<slug> --checkout`，提交后 `git push -u origin feat/<slug>`；
   - **基于已有已推送分支派生**：若前置提交已在远端分支 `feat/<existing>`，执行 `gh issue develop <issue> --repo <owner>/<repo> --base feat/<existing> --name feat/<linked>` 派生并关联。

   未关联时 `shgas-afk` 默认从 `Trusted Baseline` 创建 `sandcastle/issue-<N>`。
3. 若存在未关闭前置 `blockedBy`（含跨仓阻塞），`Daemon` 自动巡检会自动跳过直到前置关闭，不会误标 `needs-attention`。

## 完整 `Spec` 交接

交接多票 `Spec` 时**严格按以下顺序操作**（避免常驻 `Daemon` 抢跑未完成的 `Spec`）：

1. **先建图、暂不打 `ready-for-agent`**：`/to-spec` 创建父 `Spec` 时仅应用 `type:spec`；`/to-tickets` 按 blockers-first 顺序创建全部子 `Ticket` 时仅应用 `type:ticket`（按需加互斥的 `agent:light` / `agent:deep`，缺省 `standard`）并挂好原生 `--parent` 与 `--blocked-by`。全部前置准备完成前，**不得提前给父 `Spec` 打 `ready-for-agent`**。
2. **`linkedBranches` 绑定与远端推送**：设计阶段需复用包含设计产物（`ADR`、`GLOSSARY.md` 等）的分支时，按二选一执行：
   - **推荐（先建 `Spec` 再落盘）**：创建父 `Spec`（未打 `ready-for-agent`）后执行 `gh issue develop <spec> --repo <owner>/<repo> --name feat/<slug> --checkout`，提交设计产物并 `git push -u origin feat/<slug>`；
   - **已有已推送设计分支**：若设计提交已在远端分支 `feat/<design>`，执行 `gh issue develop <spec> --repo <owner>/<repo> --base feat/<design> --name feat/<integration>` 派生关联分支（或先通过 PR 将纯设计文档合入 `<default-branch>`）。

   未关联时 `shgas-afk` 默认从 `Trusted Baseline` 创建 `sandcastle/spec-<N>`；关联多个分支、关联主基线分支或关联分支未推送到远端均会报错暂停。
3. **交接前检查**：确认每张 `Ticket` 验收条件客观可测、测试范围清晰、原生父子与阻塞关系完整无环，且阻塞实现的文档/设计产物已推送至候选 `Integration Branch`。若实现依赖修改 `Trusted Baseline` 控制资产（`.sandcastle/repo.yaml`、`Dockerfile`、`prompts/`、`.codex/agents/`），须先合入远端基线分支。
4. **原子放行打标顺序**：上述检查完成后，先为全部子 `Ticket` 添加 `ready-for-agent`，**最后一步**再为父 `Spec` 添加 `ready-for-agent`（父 `Spec` 的 `type:spec` + `ready-for-agent` 是 `Daemon` 轮询派发的总开关；子 `Ticket` 含 `type:ticket` 且有父议题，不会被误当作 `Standalone Issue` 独立拾取）。

## `Managed Clone` 隔离与 `needs-attention` 异常回流

`shgas-afk` 在独立数据目录的 `Managed Clone` 中拉取远端基线与关联分支，不读写也不改动开发者本地 checkout。

若运行暂停，`shgas-afk` 会保留托管工作树与分支（尚未推送远端）、打上 `needs-attention` 并评论失败阶段与原因（若回收了未盖章半成品提交，评论会记录具体 SHA 与归属票号）。切回交互式会话后按以下路径处置：

1. 阅读暂停评论，并通过以下命令将托管分支导出到本地核查 `git log --first-parent`（复杂根因交给深度只读调查）：
   ```bash
   shgas-afk export-branch --repo <repoId> --issue <N> --to <local-repo>
   ```
   （兼容 `--spec <N>`，优先按本地 `Managed Clone` 已绑定 worktree 定位故障现场。）
2. 按修复性质分流：
   - **仅调整 Issue/Ticket 或标签（不向 `Integration Branch` 推新提交）**：解除阻塞并移除 `needs-attention` 后，由 `Daemon` 自动巡检续跑（或经 `shgas-afk ctl trigger --repo <repoId> [--issue <N> | --spec <N>]` / Web 控制台触发）。若对已有未盖章半成品提交的 `Ticket` 选择移除、撤权或关闭跳过，须先核查并清理 `Integration Branch` 上对应的未盖章提交。
   - **需在本地修改并提交代码**：因 `Managed Clone` 不会自动快进已有本地分支（直接推送远端再续跑会触发“本地分支未包含远端最新提交”暂停），经用户确认后在当前单会话按 [完成与 PR 交付](README.md#完成与-pr-交付) 推 PR 收尾（或先显式同步 `Managed Clone` 后再移除 `needs-attention` 续跑）。

## 授权、沙箱与交付边界

- **授权范围**：维护者在 `shgas-afk` 中启用目标仓库，或显式触发（`shgas-afk ctl trigger --repo <repoId> [--issue <N> | --spec <N>]` / Web 控制台 / `shgas-afk run`，指定 `--issue`/`--spec` 时须同时传 `--repo`），即授权处理 `ready-for-agent` 队列、非强制推送精确 `Integration Branch` SHA、幂等创建或复用 PR（附 `Closes #<number>`）并维护 `ready-for-agent` / `needs-attention` 标签；**不包含**合入目标分支、手动关闭议题或部署。复用分支上已存在的 Open PR 时仅补齐缺失的 `Closes #<number>`，不覆盖既有 PR 正文。
- **无特权单容器沙箱**：可写与只读沙箱均无特权、不挂宿主机 `/var/run/docker.sock`、不开启 `--network=host`、不含 Docker CLI；严禁容器内推送分支、建 PR、改 issue 或部署。只读双轴评审使用独立只读容器（工作树与 `.git` 只读、不挂缓存或可写测试端点、不运行 `onSandboxReady`）。全部 Forge/Git 写凭据仅留宿主机控制面；`.sandcastle/repo.yaml`、`Dockerfile`、`prompts/` 与角色定义仅从受信任远端基线分支读取（`onSandboxReady` 命令列表来自受信任基线，在容器内挂载的候选工作树中执行）。
- **验证与收尾边界**：实施阶段仅运行目标仓库定义的受影响范围聚焦验证；集中 `repair-and-verify` 运行仓库推前轻量检查与受影响范围定向验证；AFK 推送并建/复用 PR 后即清理收尾，不在编排器内挂等远端 CI 或自动修红，最终合入资格由远端 CI 与分支保护裁定。
