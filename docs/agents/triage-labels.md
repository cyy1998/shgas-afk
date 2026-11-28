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

## AFK 执行档位与暂停标签

以下标签与 `shgas-afk` 内置默认约定（[`DEFAULT_CONVENTIONS.labels`](../../src/config/repo-manifest.ts)）保持一致，用于控制 Ticket 的 `Role Slot` 路由与异常暂停：

| Label             | Scope         | Meaning                                                                                     |
| ----------------- | ------------- | ------------------------------------------------------------------------------------------- |
| `agent:light`     | Ticket        | 指定 `light` Role Slot（清晰、低风险切片）；与 `agent:deep` 互斥（同时存在时暂停并报错）      |
| `agent:deep`      | Ticket        | 指定 `deep` Role Slot（安全边界、并发、生命周期或复杂重构）；缺省时路由至 `standard` Role Slot |
| `needs-attention` | Spec / Ticket | 标记需人工介入暂停的 Spec（也可用于主动软停止，或在 Ticket 上排除就绪派发）                   |

## Wayfinder 标签

供 `/wayfinder` 使用：`wayfinder:map`、`wayfinder:research`、`wayfinder:prototype`、`wayfinder:grilling`、`wayfinder:task`。
