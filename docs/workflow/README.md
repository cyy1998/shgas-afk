# 多仓 Agent 工作流指南

本目录是所有接入 `shgas-afk` 业务仓库的通用开发流唯一权威。文中 `<owner>/<repo>`、`<repoId>`、`<default-branch>` 均取自目标仓库的 `AGENTS.md`。

| 触发场景 | 文档 |
| :--- | :--- |
| 选型、分支管理、提交或手动提 PR | 本页 |
| Issue、标签、AFK 交接、暂停回流或 Wayfinding | [议题、标签与 AFK 交接](issues-and-afk.md) |
| 设计取舍、排障验证、复杂度控制与委派判断 | [Engineering Principles](principles.md) |
| 新业务仓库接入 `shgas-afk` | [新仓接入模板](onboarding.md) |

## 任务选型

| 场景 | 路径 | 执行方 | 产出 |
| :--- | :--- | :--- | :--- |
| 需求模糊，需跨多会话探索 | `/wayfinder` | 交互式会话 | `wayfinder:map` 与决策子票 |
| 小型明确改动、文档/配置、紧急修复、AFK 暂停排障 | **Fast Track** | 交互式单会话 | 直接实施、验证并提 PR |
| 边界清晰、无需拆票的单功能或缺陷修复 | **Standalone Issue** | `shgas-afk` | 1 张独立议题 → 自动提 PR |
| 多模块、需分步验收或先落盘设计文档的功能 | **Spec + Tickets** | 交互式设计 → `shgas-afk` 执行 | 设计提交 + 任务图 → 自动提 PR |

高频流程 skills（`to-spec`、`to-tickets`、`wayfinder`、`grill-with-docs`、`grill-me`、`triage`、`implement`、`code-review`、`implement-spec`）由用户显式点名触发。无独立 `Skill` 工具时，直接读取目标仓库的 `.agents/skills/<name>/SKILL.md`。

## 通用不变量

- **主分支只读**：所有变更经 PR 合入 `<default-branch>`。本地不向主分支提交，不执行本地 `git merge --squash`，不强推远端分支。合入 PR、手动关票与部署由维护者执行。
- **设计随候选分支演进**：同一 feature 的 `ADR`、`GLOSSARY.md` 与设计文档提交在候选分支上，随实现一并合入。无指定分支时新建 `feat/<slug>`，纯文档改动可用 `docs/<slug>`。
- **术语与 ADR**：命名沿用目标仓库 `GLOSSARY.md`。方案若与已接受 ADR 冲突，须显式标出理由，格式为 `> _Contradicts ADR-NNNN (<title>) — but worth reopening because…_`。
- **验证以本仓为准**：本地检查命令、门禁与测试资源隔离见目标仓库测试文档。同一候选 SHA 在依赖与环境未变时可复用已有验证结果。认定基线失败须在固定基线复现并经维护者确认。

## 手动 PR 交付

适用于 Fast Track 与 AFK 暂停后的人工收尾。推送建 PR 前先向用户确认交付范围；本次指令已明确要求提 PR 时直接执行：

1. **核对基线**：执行 `git fetch <remote> <default-branch>`。若远端基线前进导致冲突或影响验收，先整合基线并重跑失效验证。
2. **非强制推送**：执行 `git push -u <remote> <branch>`。若远端同名分支非当前候选祖先则立即停止。确认工作区干净且远端 SHA 等于当前候选。
3. **创建或复用 PR**：用宿主 PR 工具或 `gh pr create` 创建 PR，同分支同 `HEAD` 的 Open PR 直接复用。按目标仓 `pr` skill 起草正文。有关联议题时逐行写 `Closes #<number>`，合并前保持议题 `open`。
4. **更新关联议题**：评论 PR 链接与验证摘要，移除 `ready-for-agent`。由 AFK 暂停转人工收尾时，一并移除 `needs-attention`。
