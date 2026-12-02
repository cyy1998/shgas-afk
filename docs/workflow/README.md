# 多仓 Agent 工作流指南（唯一权威）

本目录是所有接入 `shgas-afk` 的业务仓库（含 `shgas-afk` 自身）的通用 Agent 工作流唯一权威文档。各业务仓库仅在自身 `AGENTS.md` 与薄指针页维护仓级参数、领域文档布局和本地验证命令，不重复抄写通用规程。

> 文中 `<owner>/<repo>`、`<repoId>`、`<default-branch>` 与 `PRs as a request surface` 均以目标业务仓库自身 `AGENTS.md` 或本地指针页声明的值为准。

## 文档路由（按需读取）

| 触发场景 | 必读文档 |
| :--- | :--- |
| 首次落盘、分支管理、提交、推送或手动 PR 交付 | 本页（下节[三轨开发流](#三轨开发流)至[完成与 PR 交付](#完成与-pr-交付)） |
| 创建/查询/关闭 Issue、维护父子或阻塞边、`/to-spec`、`/to-tickets`、`/triage`、`/wayfinder` | [Forge 议题跟踪](issue-tracker.md) |
| 应用 triage 标签、判定 `Standalone Issue` / `Spec` 准入、设置 `agent:*` 或 `needs-attention` | [Triage 与 AFK 标签](triage-labels.md) |
| 向 `shgas-afk` 交接 `Spec` / `Standalone Issue`、绑定 `linkedBranches` 或处理 `needs-attention` 回流 | [Sandcastle AFK 交接与边界](sandcastle-afk.md) |
| 跨文件调查、深度根因反证、并发只读子代理或显式双轴代码评审 | [代码调查与子代理协作](code-investigation.md) |

## 三轨开发流

所有接入仓库采用**分析设计与执行交付分离**的三轨开发流（采用 `mattpocock/skills` 白名单薄适配，以 Git 提交历史与 Forge Issues/PR 作为跨会话事实来源）：

- **Stage 1：分析与设计（交互式会话）**：由任意交互式 Agent 完成只读调查、需求澄清、原型验证，在候选 `Integration Branch` 落盘设计产物（`ADR`、`GLOSSARY.md`、设计文档等），并按[交接规程](sandcastle-afk.md)发布带原生任务图的 `Spec` / `Ticket` 或独立 `Standalone Issue`。
- **Stage 2：执行与交付（`shgas-afk`）**：由独立多仓库后台服务 `shgas-afk` 消费目标仓库受信任基线上的 `.sandcastle/repo.yaml`，完成 `Spec` 与 `Standalone Issue` 的无人值守串行实施、双轴只读评审、集中修复验证与 PR 交付（见 [ADR-0005](../adr/0005-unprivileged-single-container-sandbox-and-pr-delivery-boundary.md)、[ADR-0010](../adr/0010-serial-work-item-execution-and-standalone-issues.md)）。
- **Fast Track：轻量直改与异常介入（单会话）**：由任意交互式 Agent 在单会话内处理小型明确改动、文档/配置修改、紧急修复、UI 微调以及 `needs-attention` 暂停后的人工排障，直接完成实施、验证与 PR 交付。

需额外流程时由用户显式调用目标仓库 `.agents/skills/` 中的 `implement`、`code-review` 或 `implement-spec`。高频上游流程 skills（`to-spec`、`to-tickets`、`wayfinder`、`grill-with-docs`、`grill-me`、`triage`）由用户点名触发；在无独立 `Skill` 工具的环境中直接读取 `.agents/skills/<name>/SKILL.md`。

## 授权与分支

- **按授权范围推进**：在用户已授权的范围内连续推进；要求设计或拆票时止于设计落盘与发布议题；需求扩大、约束冲突或关键设计未定时先澄清。
- **候选 `Integration Branch` 复用**：同一 feature 的设计产物（`ADR`、`GLOSSARY.md`、设计文档等）直接提交在候选 `Integration Branch` 上，随实现一起经 PR 合入 `<default-branch>`。首次落盘前核对目标分支与已有分支，优先复用已有或指定分支，否则创建引擎无关前缀的 `feat/<slug>`（纯文档变更可用 `docs/<slug>`）。跨会话恢复时保留未知改动，覆盖前先解决重叠。
- **只读主分支与交付确认**：所有交付均经 PR 合入 `<default-branch>`，保持本地主分支只读、不执行本地 `git merge --squash`、不强推远端分支；合入 PR、手动关票与部署须由维护者另行授权或在 Forge 完成。手动单会话推送并建 PR 前提出一次交付确认（用户本次指令已明确要求提 PR 时直接执行）；AFK 授权在 `shgas-afk` 启用目标仓库或显式触发时统一授予。
- **验证节奏**：分级门禁、本地命令与宿主测试资源隔离属于仓库本地事实，以目标业务仓库自身的测试文档为准（不在本文重复）。通用原则：同一候选 SHA 在依赖、配置与环境未变时可复用已通过结果，仅补跑缺失或失效项；认定基线失败须在固定基线与可比环境复现举证并经维护者接受。

## 完成与 PR 交付

手动单会话（Fast Track）与 AFK 暂停后人工收尾均通过 PR 交付（关联 `Ticket`、`Spec` 或 `Standalone Issue` 合并前保持 `open`，由 PR 正文逐行 `Closes #<number>` 在合入仓库默认分支时自动关票；若目标仓配非默认 `baseBranch`，合入后由维护者手动关票）。确认交付范围（议题、分支、目标分支与固定候选 SHA）后连续执行：

1. **核对基线**：`git fetch <remote> <default-branch>`；若远端目标分支前进引起冲突或影响验收，先整合基线、复审并重跑失效验证。
2. **非强制推送**：`git push -u <remote> <branch>`（远端同名分支非当前候选祖先时立即停止，绝不强推），核验工作区干净且远端 SHA 精确等于固定候选。
3. **创建或复用 PR**：优先使用当前环境内置 PR 工具（如 T3 Code 的 `pull_request_create`），否则用 `gh pr create`，按目标仓 `pr` skill 与 `GLOSSARY.md` 起草正文（`## Summary`、`## Evidence`、`## Merge Danger` 与逐行 `Closes #<number>`），按目标仓策略创建 Ready for Review PR（用户指定或仓级策略要求时用 Draft；同分支同 `HEAD` 幂等复用）。
4. **更新关联议题**：有关联 `Spec` / `Ticket` / `Standalone Issue` 时，评论 PR 链接与验证摘要并移除 `ready-for-agent`（若属 AFK 暂停转人工收尾，一并移除 `needs-attention`）。任一步骤失败时保留分支与进度并报告安全恢复点。

## 业务仓库接入模板（薄指针）

新接入 `shgas-afk` 的业务仓库只需维护两处薄配置，不复制本目录内容：

1. **在业务仓 `AGENTS.md` 中保留入口指针与 2 条防误操作护栏**：
   - 指向本仓本地指针页（如 `docs/agents/README.md`）与领域文档消费规则（如 `docs/agents/domain.md`）；
   - 内联声明仓库坐标（`<owner>/<repo>`）、`PRs as a request surface`、以及两条硬护栏：**① 所有 `gh` 命令显式传 `--repo <owner>/<repo>`；② 发布 `Spec`/`Ticket` 时先建图并推送分支，最后按先子票后父 `Spec` 补打 `ready-for-agent`**。
2. **在业务仓保留单页薄指针（如 `docs/agents/README.md`）**：
   - 写明权威源 `cyy1998/shgas-afk` 的 `docs/workflow/` 路径与读取方式（优先读本机同级目录 `../shgas-afk/docs/workflow/<file>`，不存在时用 `gh api repos/cyy1998/shgas-afk/contents/docs/workflow/<file> --jq '.content | @base64d'`）；
   - 仅列出本仓本地参数（Forge、仓库坐标、默认分支、仓级 AFK 覆盖项如 `draftPr`、`.sandcastle/repo.yaml` 与 `.codex/agents/` 位置、本仓验证文档入口）；
   - **沙箱隔离注意**：无特权单容器沙箱仅挂载当前业务仓工作树，无法读取跨仓指针；因此本仓验证命令、测试分级与 `.sandcastle/prompts/*.md` 引用必须落在业务仓自身工程文档（如 `docs/engineering/testing.md`）内。
