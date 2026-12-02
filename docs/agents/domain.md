# 领域文档消费规则

本仓库采用单上下文（single-context）领域布局。工程 skills 在探索代码库、撰写 Spec/Ticket 或提出架构改动前，按以下入口消费领域知识：

- **[`GLOSSARY.md`](../../GLOSSARY.md)**：本仓库领域术语唯一来源（定义 `Forge`、`Managed Repository`、`Control-Plane Config`、`Repo Manifest`、`Managed Clone`、`Trusted Baseline`、`Work Item`、`Spec`、`Standalone Issue`、`Ticket`、`Integration Branch`、`Phase`、`Sandbox Session`、`Role Slot` 等核心术语及排除同义词）。
- **[`docs/adr/`](../adr/)**：已接受的架构决策（涉及配置信任边界、Managed Clone 布局、Forge 适配、无特权单容器沙箱或 PR 交付边界前必读）。
- **[`docs/design/`](../design/)**：各里程碑的设计文档与接口契约。

若某个可选文件尚未存在，静默继续，不必提前建议空建；由 `/domain-modeling` 在实际收敛新术语或架构决策时按需补充。

## 术语与决策约束

- **术语一致**：issue 标题、重构方案、代码类型、文档与测试命名统一沿用 `GLOSSARY.md` 定义的领域词汇，不漂移到词表显式排除的同义词（如用 `Forge` 而非 `Platform`/`Git Host`，用 `Ticket` 而非 `Sub-issue`/`Task`，用 `Integration Branch` 而非 `Spec Branch`/`Feature Branch`）。若出现词表未收录的概念，先判断是同义词漂移还是真实领域缺口（后者交给 `/domain-modeling` 补齐）。
- **显式上报 ADR 冲突**：产出若与现有已接受 ADR 冲突，必须显式标出并说明理由，不得静默推翻：

  > _Contradicts ADR-0005 (unprivileged single-container sandbox and PR delivery boundary) — but worth reopening because…_
