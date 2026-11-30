# Triage Labels

Skills 使用五种 canonical triage roles；本仓库保持原标签字符串，不得因远端暂时缺少标签而静默改用其他名称。

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

## Spec 与 Ticket 类型

`type:spec` 表示承载完整功能或修复边界的 `Spec`，`type:ticket` 表示隶属于父 `Spec` 的可执行 `Ticket`；两者互斥，独立于上表的 triage 准入状态。原生父子与阻塞关系规则见[Spec 任务图](issue-tracker.md#spec-任务图)。

注意消费边界与打标顺序：

- **单独带 `ready-for-agent` 的普通 Issue**（如 `/triage` 整理的 `bug` / `enhancement`）**不会被 `shgas-afk` 拾取**，仅面向交互式 Fast Track 或显式 `/implement`；
- 交由 `shgas-afk` 执行须同时具备 `type:spec` + `ready-for-agent` 且至少挂载 1 张 `type:ticket` 子票（不得仅给单 Issue 加 `type:spec` 而不拆票）；打标顺序须遵守[接入 `shgas-afk` 的设计与执行交接](issue-tracker.md#接入-shgas-afk-的设计与执行交接)（先建图、推分支并完成检查，最后先子 `Ticket` 后父 `Spec` 补打 `ready-for-agent`）。

## AFK 执行档位与暂停标签

以下标签与 `shgas-afk` 内置默认约定（[`DEFAULT_CONVENTIONS.labels`](../../src/config/repo-manifest.ts)）保持一致，用于控制 Ticket 的 `Role Slot` 路由与异常暂停：

| Label             | Scope         | Meaning                                                                                                                                            |
| ----------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent:light`     | Ticket        | 指定 `light` Role Slot（清晰、低风险切片）；与 `agent:deep` 互斥（同时存在时暂停并报错）                                                           |
| `agent:deep`      | Ticket        | 指定 `deep` Role Slot（安全边界、并发、生命周期或复杂重构）；缺省时路由至 `standard` Role Slot                                                     |
| `needs-attention` | Spec / Ticket | 在 `Spec` 上标记需人工介入暂停（亦可用于主动软停止）；在 `Ticket` 上排除派发并**阻断该 `Spec` 进入评审与 PR 交付**（如需跳过须移出或关闭该 `Ticket`） |

## Wayfinder 标签

供 `/wayfinder` 使用：`wayfinder:map`、`wayfinder:research`、`wayfinder:prototype`、`wayfinder:grilling`、`wayfinder:task`。
