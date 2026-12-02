# Triage 与 AFK 标签

工程 skills 使用 5 种 canonical triage roles。所有接入 `shgas-afk` 的业务仓库默认保持与上游一致的原标签字符串，不得因远端暂时缺少标签而静默改用其他名称（如个别仓库在 `.sandcastle/repo.yaml` 的 `conventions.labels` 中显式覆写，以该仓库本地指针页声明的映射为准）。

## Canonical Triage Labels

| Label in `mattpocock/skills` | Default Label in Tracker | Meaning |
| :--- | :--- | :--- |
| `needs-triage` | `needs-triage` | Maintainer needs to evaluate this issue |
| `needs-info` | `needs-info` | Waiting on reporter for more information |
| `ready-for-agent` | `ready-for-agent` | Fully specified, ready for an AFK agent |
| `ready-for-human` | `ready-for-human` | Requires human implementation |
| `wontfix` | `wontfix` | Will not be actioned |

## Work Item 与 Ticket 类型及 AFK 准入边界

`type:spec` 表示承载完整功能或修复边界的多票 `Spec`，`type:ticket` 表示隶属于父 `Spec` 的可执行 `Ticket`；两者互斥，且独立于上表 triage 状态。`shgas-afk` 按以下规则判定顶层 **Work Item**（详见 [ADR-0010](../adr/0010-serial-work-item-execution-and-standalone-issues.md)）：

- **`Standalone Issue`（单议题）**：开放议题具备 `ready-for-agent`，且**不含** `type:spec`、`type:ticket`、`wayfinder:*`、`needs-attention`、父议题及子议题时，由 `shgas-afk` 直接拾取进入单议题执行流（可配合 `agent:light` / `agent:deep` 指定 `Role Slot`，缺省 `standard`）。若存在未关闭外部 `blockedBy`（含跨仓阻塞），自动巡检跳过且不误标 `needs-attention`；若缺少 `type:spec` 却挂载了子议题，则报错暂停并打 `needs-attention`。
- **多票 `Spec`**：须同时具备 `type:spec` + `ready-for-agent`、无父议题、至少挂载 1 张 `type:ticket` 子票，且**所有 open 子议题均须标注 `type:ticket`**（空 `Spec` 或存在漏标 `type:ticket` 的 open 子议题均会报错暂停）。放行顺序须遵守 [完整 Spec 交接](sandcastle-afk.md#完整-spec-交接)（先建图、推分支并完成检查，最后先子 `Ticket` 后父 `Spec` 补打 `ready-for-agent`）。
- **硬排除项**：带 `type:ticket`、存在父议题（无论是否带 `type:spec`）或带任意 `wayfinder:*` 前缀标签的议题，永不会被作为顶层 `Work Item` 独立拾取。

## AFK 执行档位与暂停标签

以下控制标签与 `shgas-afk` 内置默认约定（[`DEFAULT_CONVENTIONS.labels`](../../src/config/repo-manifest.ts)）保持一致：

| Label | Scope | Meaning |
| :--- | :--- | :--- |
| `agent:light` | `Ticket` / `Standalone Issue` | 路由至 `light` Role Slot（清晰、低风险切片）；与 `agent:deep` 互斥（同时存在时暂停并报错） |
| `agent:deep` | `Ticket` / `Standalone Issue` | 路由至 `deep` Role Slot（安全边界、并发、生命周期或复杂重构）；缺省路由至 `standard` |
| `needs-attention` | `Spec` / `Standalone Issue` / `Ticket` | 在顶层 `Spec` / `Standalone Issue` 上标记需人工介入暂停（亦可用于主动软停止）；在 `Ticket` 上排除派发并**阻断所属 `Spec` 进入评审与 PR 交付**（如需跳过须移出或关闭该 `Ticket`） |

## Wayfinder 标签

供 `/wayfinder` 使用：`wayfinder:map`、`wayfinder:research`、`wayfinder:prototype`、`wayfinder:grilling`、`wayfinder:task`（所有 `wayfinder:*` 前缀标签均由 `shgas-afk` 硬排除）。
