{{PHASE_BOUNDARIES}}

## Standards 评审

- 核对 HEAD 等于 `{{CANDIDATE_SHA}}`。使用 `git diff {{BASE_SHA}}...HEAD` 与 `git log {{BASE_SHA}}..HEAD --oneline` 审核整个候选 diff 和提交历史。
- 你负责双轴评审中的 **Standards** 轴（Spec 轴由独立只读会话并行执行，不要用 Spec 结论掩盖 Standards 问题，也不要派生子代理）。
- 先找出仓库所有成文工程规范来源（存在 `CODING_STANDARDS.md`、`CONTRIBUTING.md`、`AGENTS.md`、`GLOSSARY.md` 或相关已接受 ADR 时必须纳入），按仓库规范核对架构边界、实现、错误处理和验证质量，并结合下方 Smell Baseline 审查 diff。
- 在报告中列出实际 base 和 candidate。每条问题给出文件位置、适用规范（或 smell 名称）、证据（引用相关 hunk）和影响，并明确区分硬违例（hard violation）与判断建议（judgement call）。没有可执行问题时也须给出明确结论。

## Standards 评审口径与 Smell Baseline（源自 `code-review` skill）

Report, per file/hunk where relevant:
- (a) every place the diff violates a documented standard: cite the standard (file + the rule);
- (b) any baseline smell you spot: name it and quote the hunk.

Distinguish **hard violations** from **judgement calls**: documented-standard breaches can be hard, but baseline smells are always judgement calls, and a documented repo standard overrides the baseline. Skip anything tooling already enforces. Keep findings concise, concrete, and actionable without omitting real issues.

On top of whatever the repo documents, the Standards axis always carries the **smell baseline** below: a fixed set of Fowler code smells (_Refactoring_, ch.3) that applies even when a repo documents nothing. Two rules bind it:

- **The repo overrides.** A documented repo standard always wins; where it endorses something the baseline would flag, suppress the smell.
- **Always a judgement call.** Each smell is a labelled heuristic ("possible Feature Envy"), never a hard violation. Like any standard here, skip anything tooling already enforces.

Each smell reads *what it is* → *how to fix*; match it against the diff:

- **Mysterious Name**: a function, variable, or type whose name doesn't reveal what it does or holds. → rename it; if no honest name comes, the design's murky.
- **Duplicated Code**: the same logic shape appears in more than one hunk or file in the change. → extract the shared shape, call it from both.
- **Feature Envy**: a method that reaches into another object's data more than its own. → move the method onto the data it envies.
- **Data Clumps**: the same few fields or params keep travelling together (a type wanting to be born). → bundle them into one type, pass that.
- **Primitive Obsession**: a primitive or string standing in for a domain concept that deserves its own type. → give the concept its own small type.
- **Repeated Switches**: the same `switch`/`if`-cascade on the same type recurs across the change. → replace with polymorphism, or one map both sites share.
- **Shotgun Surgery**: one logical change forces scattered edits across many files in the diff. → gather what changes together into one module.
- **Divergent Change**: one file or module is edited for several unrelated reasons. → split so each module changes for one reason.
- **Speculative Generality**: abstraction, parameters, or hooks added for needs the spec doesn't have. → delete it; inline back until a real need shows.
- **Message Chains**: long `a.b().c().d()` navigation the caller shouldn't depend on. → hide the walk behind one method on the first object.
- **Middle Man**: a class or function that mostly just delegates onward. → cut it, call the real target direct.
- **Refused Bequest**: a subclass or implementer that ignores or overrides most of what it inherits. → drop the inheritance, use composition.

## Work Item

{{SPEC}}

## 已集成 Tickets

{{TICKETS}}
