{{PHASE_BOUNDARIES}}

## 集成 Ticket #{{TICKET_NUMBER}}

宿主已中止发生冲突的合并。核对当前 Integration Branch 的 HEAD 等于 `{{SPEC_TIP}}`，然后在此分支执行 `git merge --no-ff --no-commit {{TICKET_TIP}}`。该提交是 Ticket 分支 `{{TICKET_BRANCH}}` 的固定候选。

阅读仓库规范和相关提交，保留双方变更的意图。解决冲突后运行受影响范围的检查，完成保留两个父提交及所需 trailer 的合并提交，并确认工作树干净。

## 父 Spec

{{SPEC}}

## Ticket

{{TICKET}}
