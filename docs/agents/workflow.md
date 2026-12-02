# 开发工作流补充

本仓库采用**分析设计与执行交付分离**的三轨开发流，并将本仓库自身接入 `shgas-afk` 执行完整 `Spec`（本仓 `Repo Manifest` 见 [`.sandcastle/repo.yaml`](../../.sandcastle/repo.yaml)）：

- **Stage 1：分析与设计（T3 Code）**：负责只读代码调查、需求澄清、原型验证、在候选 `Integration Branch` 落盘设计产物（`ADR`、`GLOSSARY.md`、设计文档）并发布带原生任务图的 Spec/Tickets（交接见 [议题跟踪](issue-tracker.md#接入-shgas-afk-的设计与执行交接)）。
- **Stage 2：执行与交付（`shgas-afk`）**：负责完整 `Spec` 与独立 `Standalone Issue` 的无人值守串行实施、双轴只读评审（合占单槽并发）、集中修复验证与 PR 交付（串行与单议题契约见 [ADR-0010](../adr/0010-serial-work-item-execution-and-standalone-issues.md)，交付边界见 [ADR-0005](../adr/0005-unprivileged-single-container-sandbox-and-pr-delivery-boundary.md)）。
- **Fast Track：轻量直改与异常介入（T3 Code 单会话）**：负责小型明确改动、文档/配置修改、紧急 bugfix 及 `needs-attention` 暂停后的人工排障，在单会话内完成实施、验证与 PR 交付。

小型明确任务在单会话内直接实施并验证；需要额外流程时，由用户显式调用 [`implement`](../../.agents/skills/implement/SKILL.md)、[`code-review`](../../.agents/skills/code-review/SKILL.md) 或 [`implement-spec`](../../.agents/skills/implement-spec/SKILL.md)。高频上游流程 skills（`to-spec`、`to-tickets`、`wayfinder`、`grill-with-docs`、`grill-me`、`triage`）在无独立 `Skill` 工具的环境中直接读取对应 `.agents/skills/<name>/SKILL.md`。

## 授权与分支

- **按授权范围推进**：按用户已授权的范围连续推进。要求设计或拆票时止于设计落盘与发布 Spec/Tickets；范围扩大、需求冲突或关键设计未定时先澄清。
- **候选 `Integration Branch` 复用**：同一 feature 的设计产物（`ADR`、`GLOSSARY.md`、设计文档等）直接提交在候选 `Integration Branch` 中，待实现、评审与验证全部通过后通过 Pull Request 整体合入 `main`。首次落盘改动前核对目标分支与已有分支，优先复用已有或用户指定分支，否则创建引擎无关前缀的 `feat/<slug>`。
- **交付授权与只读主分支**：所有交付路径均通过 GitHub Pull Request 合入，保持本地 `main` 只读、不执行本地 `git merge --squash`，也不强推远端分支；合入 PR、手动关票与发布须由维护者另行授权或在 GitHub 完成。手动单会话与异常收尾在推送并建 PR 前确认交付范围（用户本次指令已明确要求提 PR 时直接执行）；在 `shgas-afk` `Daemon` 启用本仓，或显式通过 `shgas-afk ctl trigger --repo <repoId> [--spec <N> | --issue <N>]`（`--issue` 随 ADR-0010 实施生效）/ Web 控制台 / `shgas-afk run` 触发 AFK 时，统一授予该次运行的分支推送、建 PR 与标签维护权限。

## 验证节奏

- **常规代码与配置改动**：在当前工作树运行 `bun run lint`、`bun run typecheck`、`bun test` 与 `git diff --check`。
- **沙箱与 Docker 隔离改动**：涉及 `src/sandbox/`、`src/cli/smoke.ts` 或 `.sandcastle/Dockerfile` 时，除上述检查外须在宿主机运行 `bun run smoke`（真实无特权 Docker 冒烟）。无特权单容器 `Sandbox Session` 内不含 `docker.sock` 与 Docker CLI，禁止在容器内运行 `bun run smoke`。
- **纯文档改动**：运行 `git diff --check`，核对相对链接可达及术语与 [`GLOSSARY.md`](../../GLOSSARY.md) 一致。
- **Bun 异步断言硬约束**：对子进程、文件系统、Docker、HTTP 等真实 I/O Promise，先用普通 `await` 完成（失败路径先 `try/catch` 捕获 rejection），再做同步断言；禁止使用 `await expect(...).resolves` / `.rejects` 或 async `toThrow`。
- **基线失败处理**：必需检查全部通过方可视为完成；认定基线失败须在固定基线与可比环境复现并记录证据，经维护者明确接受后方可作为例外。

## 完成与 PR 交付

手动单会话（Fast Track）与 AFK 暂停后的人工收尾均通过 GitHub Pull Request 交付（GitHub 操作约定见 [议题跟踪](issue-tracker.md)）。关联的 Tickets 与父 Spec 在 PR 合并前保持 open，由 PR 正文逐行 `Closes #<number>` 在合入时自动关票。

完成适用评审与最终验证并确认交付范围后，连续执行：

1. **核对基线**：执行 `git fetch origin main` 检查远端基线 tip；若基线前进引入冲突或影响验收，先整合最新基线并重跑失效验证。
2. **非强制推送**：执行 `git push -u origin <branch>` 绑定 upstream（远端已有同名分支且非当前候选祖先时立即停止，绝不强推），确认工作区干净且远端 SHA 精确等于固定候选。
3. **创建或复用 PR**：在 T3 Code 会话中优先调用 `pull_request_create`，按 [`pr`](../../.agents/skills/pr/SKILL.md) 与 [`GLOSSARY.md`](../../GLOSSARY.md) 起草正文（`## Summary`、`## Evidence`、`## Merge Danger`），有关联 issues 时逐行附加 `Closes #<number>`（父 Spec 与已集成 Tickets 一并列出），创建以 `main` 为 base 的 Ready for Review PR（用户指定时为 Draft；同分支且 `HEAD` 一致的 Open PR 幂等复用）。
4. **更新关联议题**：有关联 Spec/Tickets 时，评论 PR 链接与验证摘要并移除 `ready-for-agent` 标签（若属 AFK 暂停转人工收尾，一并移除 `needs-attention`）。

失败时保留分支与实际进度，停止后续收尾并报告安全恢复点。
