{{PHASE_BOUNDARIES}}

## Spec 评审

- 核对 HEAD 等于 `{{CANDIDATE_SHA}}`。从 `{{BASE_SHA}}` 审核整个候选 diff 和提交历史。
- 将 Work Item 及其 Ticket（如有）的验收条件逐项对应到实现与测试证据。检查遗漏、行为偏差和越界改动。
- 在报告中列出实际 base 和 candidate。每条问题给出需求出处、文件位置、证据和影响。没有可执行问题时也须给出结论。

## Work Item

{{SPEC}}

## 已集成 Tickets

{{TICKETS}}
