{{PHASE_BOUNDARIES}}

## 集中修复与推前验证

- 核对 HEAD 等于 `{{CANDIDATE_SHA}}` 且工作树干净。从 `{{BASE_SHA}}` 查看已集成变更。
- 逐项处理双轴评审发现，保留已集成变更及候选提交历史。在当前 Integration Branch 提交聚焦修复，提交信息采用 Conventional Commits 格式的中文描述。
- 在最终干净候选上运行仓库要求的推前检查及受影响范围的测试，并运行 `git diff --check`。
- 报告各项发现的处置、实际验证结果和未执行项。用 `<pr-title>...</pr-title>` 包裹单行 Conventional Commits 格式的中文 PR 标题（如 `feat(core): 实现 xxx`），用 `<pr-body>...</pr-body>` 包裹 PR 正文，说明变更和验证证据。

## 双轴评审报告

{{REVIEW_REPORT}}

## Work Item

{{SPEC}}

## 已集成 Tickets

{{TICKETS}}
