{{PHASE_BOUNDARIES}}

## Spec 评审

- 核对 HEAD 等于 `{{CANDIDATE_SHA}}`。使用 `git diff {{BASE_SHA}}...HEAD` 与 `git log {{BASE_SHA}}..HEAD --oneline` 审核整个候选 diff 和提交历史。
- 你负责双轴评审中的 **Spec** 轴（Standards 轴由独立只读会话并行执行，聚焦“是否忠实实现需求”，不要用代码风格替代需求对账，也不要派生子代理）。
- 将 Work Item 及其 Ticket（如有）的验收条件逐项对应到实现与测试证据。检查遗漏、行为偏差和越界改动。
- 在报告中列出实际 base 和 candidate。每条问题给出需求出处（引用对应 Spec / Ticket 原文行）、文件位置、证据和影响。没有可执行问题时也须给出明确结论。

## Spec 评审口径（源自 `code-review` skill）

Report:
- (a) requirements the spec / tickets asked for that are missing or partial;
- (b) behaviour in the diff that wasn't asked for (scope creep);
- (c) requirements that look implemented but where the implementation looks wrong.

Quote the spec or ticket line for each finding. Keep findings concise, concrete, and actionable without omitting real issues.

## Work Item

{{SPEC}}

## 已集成 Tickets

{{TICKETS}}
