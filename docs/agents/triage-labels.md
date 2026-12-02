# Triage Labels

Skills 使用五种 canonical triage roles；本仓库保持原标签字符串，不得因远端暂时缺少标签而静默改用其他名称。

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

## Work Item 与 Ticket 类型

`type:spec` 表示承载完整功能或修复边界的多票 `Spec`，`type:ticket` 表示隶属于父 `Spec` 的可执行 `Ticket`；两者互斥，独立于上表的 triage 准入状态。原生父子与阻塞关系规则见[Spec 任务图](issue-tracker.md#spec-任务图)，串行编排与单议题准入边界见 [ADR-0010](../adr/0010-serial-work-item-execution-and-standalone-issues.md)。

注意消费边界与打标顺序（单议题拾取与串行编排契约随 [ADR-0010](../adr/0010-serial-work-item-execution-and-standalone-issues.md) 实施生效）：

- **Standalone Issue（单议题）**：开放议题具备 `ready-for-agent`，且**不含** `type:spec`、`type:ticket`、`wayfinder:*`、`needs-attention`、父议题及子议题时，会被 `shgas-afk` 直接拾取进入单议题执行流（可配合 `agent:light` / `agent:deep` 指定 `Role Slot`，缺省 `standard`）；若存在未关闭外部 `blockedBy`（含跨仓阻塞），自动巡检将跳过该议题（不误打 `needs-attention`）；若缺少 `type:spec` 却挂载了子议题，将报错暂停并打 `needs-attention`。
- **多票 Spec**：须同时具备 `type:spec` + `ready-for-agent`、无父议题、至少挂载 1 张 `type:ticket` 子票，且**所有 open 子议题均须按 `type:ticket` 规范标注**（不得仅给单议题加 `type:spec` 而不拆票，空 Spec 或存在漏标 `type:ticket` 的 open 子议题均会报错暂停）；打标顺序须遵守[接入 `shgas-afk` 的设计与执行交接](issue-tracker.md#接入-shgas-afk-的设计与执行交接)（先建图、推分支并完成检查，最后先子 `Ticket` 后父 `Spec` 补打 `ready-for-agent`）。
- **子议题与 Wayfinder 排除**：带 `type:ticket`、存在父议题（无论是否带 `type:spec`）或带任意 `wayfinder:*` 前缀标签的议题，永不会被作为顶层 **Work Item** 独立拾取。

## AFK 执行档位与暂停标签

以下标签与 `shgas-afk` 内置默认约定（[`DEFAULT_CONVENTIONS.labels`](../../src/config/repo-manifest.ts)）保持一致，用于控制 **Ticket** 与 **Standalone Issue** 的 `Role Slot` 路由与异常暂停：

| Label             | Scope                              | Meaning                                                                                                                                                                  |
| ----------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agent:light`     | Ticket / Standalone Issue          | 指定 `light` Role Slot（清晰、低风险切片）；与 `agent:deep` 互斥（同时存在时暂停并报错）                                                                                 |
| `agent:deep`      | Ticket / Standalone Issue          | 指定 `deep` Role Slot（安全边界、并发、生命周期或复杂重构）；缺省时路由至 `standard` Role Slot                                                                           |
| `needs-attention` | Spec / Standalone Issue / Ticket   | 在顶层 `Spec` / `Standalone Issue` 上标记需人工介入暂停（亦可用于主动软停止）；在 `Ticket` 上排除派发并**阻断所属 `Spec` 进入评审与 PR 交付**（如需跳过须移出或关闭该 `Ticket`） |

## Wayfinder 标签

供 `/wayfinder` 使用：`wayfinder:map`、`wayfinder:research`、`wayfinder:prototype`、`wayfinder:grilling`、`wayfinder:task`（所有 `wayfinder:*` 标签均由 `shgas-afk` 硬排除，不会被拾取为 `Standalone Issue`）。
