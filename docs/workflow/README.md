# 多仓 Agent 工作流指南

本目录是所有接入 `shgas-afk` 业务仓库（含 `shgas-afk` 自身）的通用 Agent 工作流唯一权威。文中 `<owner>/<repo>`、`<repoId>`、`<default-branch>` 均取自目标仓库的 `AGENTS.md`。

| 触发场景 | 阅读文档 |
| :--- | :--- |
| 选型、落盘、分支管理、提交或手动提 PR；新业务仓接入 | 本页 |
| GitHub Issue、标签、`/to-spec`、`/to-tickets`、`/triage`、`/wayfinder`、AFK 交接与异常回流 | [议题、标签与 AFK 交接](issues-and-afk.md) |
| 跨文件只读调查、深度反证、并发子代理或显式 `/code-review` | [代码调查与子代理协作](collaboration.md) |

## 任务选型

按任务复杂度与清晰度选择一条路径：

| 场景 | 路径 | 执行方 | 交付物 |
| :--- | :--- | :--- | :--- |
| 需求模糊、跨多会话探索 | `/wayfinder` | 交互式会话 | `wayfinder:map` 与决策子票（沉淀结论后再转 Spec/Issue） |
| 小型明确改动、文档/配置、紧急修复、UI 微调、AFK 暂停排障 | **Fast Track** | 交互式单会话 | 直接实施、验证并提 PR |
| 边界清晰、无需拆票的单功能/缺陷修复 | **Standalone Issue** | `shgas-afk` | 1 张带 `ready-for-agent` 的独立议题 → 自动提 PR |
| 涉及多模块、需分步验收或先落盘设计文档的功能 | **Spec + Tickets** | 交互式设计 → `shgas-afk` 执行 | 候选分支设计文档 + 父 `Spec` 与子 `Ticket` 任务图 → 自动提 PR |

需额外流程时由用户显式点名目标仓库 `.agents/skills/` 中的 skills（`to-spec`、`to-tickets`、`wayfinder`、`grill-with-docs`、`grill-me`、`triage`、`implement`、`code-review`、`implement-spec`）；无独立 `Skill` 工具时直接读取 `.agents/skills/<name>/SKILL.md`。

## 分支与提交纪律

- **按授权推进**：要求设计或拆票时止于设计落盘与发布议题；范围扩大、约束冲突或关键设计未定时先澄清。
- **领域术语与 ADR**：命名统一沿用 `GLOSSARY.md` 定义的领域词汇，不漂移到 `_Avoid_` 同义词（新领域缺口交 `/domain-modeling` 补齐）；产出若与已接受 ADR 冲突，须显式标出理由（`> _Contradicts ADR-NNNN (<title>) — but worth reopening because…_`），不静默覆盖。可选文档尚不存在时静默继续，不预先空建。
- **只读主分支**：所有变更经 PR 合入 `<default-branch>`，保持本地主分支只读，不本地 `git merge --squash`，不强推远端分支。合入 PR、手动关票与部署由维护者决定。
- **分支复用**：同一 feature 的设计产物（`ADR`、`GLOSSARY.md`、设计文档等）直接提交在候选 `Integration Branch` 上，随实现一起经 PR 合入。优先复用已有或指定分支，否则新建 `feat/<slug>`（纯文档可用 `docs/<slug>`）。跨会话恢复时保留未知改动。
- **验证节奏**：本地命令、分级门禁与宿主测试资源隔离以目标仓库自身测试文档为准。同一候选 SHA 在依赖、配置与环境未变时可复用已通过结果；认定基线失败须在固定基线与可比环境复现举证并经维护者接受。

## 手动 PR 交付

适用于 Fast Track 与 AFK 暂停后的人工收尾。推送并建 PR 前向用户确认交付范围（本次指令已明示提 PR 时直接执行），确认后连续执行：

1. **核对基线**：`git fetch <remote> <default-branch>`；若远端目标分支前进导致冲突或影响验收，先整合基线、复审并重跑失效验证。
2. **非强制推送**：`git push -u <remote> <branch>`（远端分支非当前候选祖先时立即停止，绝不强推），核验工作区干净且远端 SHA 精确等于候选。
3. **创建或复用 PR**：优先用当前环境内置 PR 工具（如 T3 Code 的 `pull_request_create`），否则用 `gh pr create`。按目标仓 `pr` skill 与 `GLOSSARY.md` 起草正文（`## Summary`、`## Evidence`、`## Merge Danger`），有关联议题时逐行附加 `Closes #<number>`（合并前保持议题 `open`，合入默认分支时自动关票）。同分支同 `HEAD` 幂等复用既有 Open PR。
4. **更新议题**：有关联 `Spec` / `Ticket` / `Standalone Issue` 时，评论 PR 链接与验证摘要并移除 `ready-for-agent`（由 AFK 暂停转人工收尾时一并移除 `needs-attention`）。

任一步骤失败时保留分支与进度，停止后续收尾并报告安全恢复点。

## 新业务仓库接入模板

接入 `shgas-afk` 的业务仓库不复制本目录文档，只需在自身 `AGENTS.md` 中粘贴下方卡片并替换参数：

```markdown
## 工作流与 Issue 路由

通用开发流（选型、分支与 PR 交付、Issue/标签、AFK 交接与回流、子代理协作）唯一权威在 `cyy1998/shgas-afk` 的 `docs/workflow/`（优先读同级 `../shgas-afk/docs/workflow/<file>`，否则执行 `gh api repos/cyy1998/shgas-afk/contents/docs/workflow/<file> --jq '.content | @base64d'`）：

- 选型、落盘、分支、手动 PR 交付 → `README.md`
- Issue、标签、`/to-spec`、`/to-tickets`、`/triage`、`/wayfinder`、AFK 交接/回流 → `issues-and-afk.md`
- 跨文件调查、深度反证、子代理与双轴评审 → `collaboration.md`

**本仓参数**：

- **Issue tracker**：GitHub `<owner>/<repo>` · 默认分支 `<default-branch>` · `PRs as a request surface: no`
- **Triage labels**：与 `shgas-afk` 默认约定一致（无仓级覆写）
- **AFK 与本地验证**：契约 [`.sandcastle/repo.yaml`](.sandcastle/repo.yaml) · 验证节奏见 `<本仓测试文档>`
- **Domain docs**：`<布局说明，如单上下文：GLOSSARY.md、docs/adr/、...>`（沿用 `GLOSSARY.md` 术语，冲突 ADR 显式上报）

**硬护栏**：① 所有 `gh` 命令显式传 `--repo <owner>/<repo>`；② 发布多票 `Spec`/`Ticket` 时先建完原生任务图并推送分支，最后按**先全部子 `Ticket`、最后父 `Spec`** 顺序补打 `ready-for-agent`。
```

> **沙箱隔离注意**：AFK 无特权单容器沙箱仅挂载当前业务仓工作树，读不到跨仓指针；业务仓的验证命令、分级门禁与 `.sandcastle/prompts/*.md` 引用必须落在业务仓自身工程文档中。
