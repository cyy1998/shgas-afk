---
status: accepted
---

# 串行实施编排、双轴只读合槽并发与单议题（Standalone Issue）统一交付流

> _更新 [ADR-0001](0001-daemon-owned-detached-clones.md) 的 worktree 布局约定，并**修订 [ADR-0007](0007-exclusive-daemon-lock-sandbox-slots-and-shutdown-contract.md)** 中 `Sandbox Slot` 的物理容器峰值计数语义；延续 [ADR-0002](0002-two-layer-config-trust-boundary.md)、[ADR-0005](0005-unprivileged-single-container-sandbox-and-pr-delivery-boundary.md)、[ADR-0006](0006-in-memory-runtime-state-and-loopback-control-plane.md)、[ADR-0008](0008-disposable-sqlite-history-stateless-sse-and-loopback-console.md) 与 [ADR-0009](0009-phase-bounds-transient-classification-and-delivery-commit-point.md) 的全部安全与事实权威边界。_

在 **Spec** 内并行实施多张 **Ticket** 会引入独立票分支与 worktree 生命周期、`git merge --no-ff` 串行合入、按需冲突解决 `merge` **Phase**、`inFlight` 并发排空与 Run 内 `slotWait` 取消链路，且并行实施中的代码分叉常造成语义冲突、上下文割裂以及单仓突发占满全局 **Sandbox Slot** 进而饿死其他托管仓库或触发上游限流。与此同时，大量范围清晰、无需拆票的小型缺陷修复或轻量改动（**Standalone Issue**）此前无法直接进入 AFK 自动化交付，只能停留在人工交互会话。

决定将实施阶段彻底收敛为**单分支线性串行**，双轴只读评审改为**合占 1 个 `converge` 槽位并发执行**，并将 **Spec** 与 **Standalone Issue** 统一为同一顶层抽象 **Work Item**（`kind: "spec" | "issue"`）：

1. **串行实施 + 宿主独占完成标记 + 单父线性历史**：
   - **Spec** 内按 `blockedBy` 依赖与议题号升序逐张串行实施 **Ticket**，每完成 1 张即刷新 **Forge** 状态；
   - 取消独立 `ticket-<N>` 分支与 worktree、`git merge --no-ff` 与 `merge` 冲突解决 **Phase**；所有可写 **Phase**（`implement` 与 `repair`）均直接在 `Integration Branch` 上经 `withPhaseRepository` 独立临时仓库隔离执行，并在回写前强制校验新增提交区间为单父线性链且**严禁沙箱自身写入保留的 `Sandcastle-Ticket:` trailer**；
   - 仅在 `implement` **Phase** 完整成功且通过中止检查后，由宿主在受控工作树给最终 tip 盖章 `Sandcastle-Ticket: #<N>`（有新提交时对本地未推送 `HEAD` 追加 trailer，合法零新提交恢复场景则写入 `--allow-empty` 确认提交，绝不改写起始提交）并以预期旧 SHA 原子推进 `Integration Branch`；失败回收只同步无完成标记的半成品进度，杜绝中断窗口误判已完成；
   - `integratedTickets` 扫描 `git log --first-parent`（不限 `--merges`），兼容历史 `--no-ff` 合并提交与新的线性提交（外部关联分支上既有提交视为维护者受信任输入；同一编号重复出现时取 `--first-parent` 最新提交）；进入评审前与推送前均校验 `mergeBase^{tree} !== head^{tree}` 杜绝空交付。
2. **双轴只读合槽并发与 ADR-0007 槽位语义修订**：
   - 双轴只读评审由宿主保持两套独立无特权只读 **Sandbox Session**（`review-standards` + `review-spec`）并发执行，但**整体合占 1 个 `converge` 优先级的 `Sandbox Slot`**；
   - **对 [ADR-0007](0007-exclusive-daemon-lock-sandbox-slots-and-shutdown-contract.md) 的显式修订**：`Sandbox Slot`（`daemon.maxConcurrentSandboxes: N`）改为管控**单仓活跃执行租约**（每仓任意时刻至多持有 1 个租约，跨仓至多 N 个仓库同时执行）：可写 **Phase** 与 `docker build` 单租约运行 1 只容器，双轴只读评审单租约并发运行 2 只轻型只读容器（无 `.phase-*` 克隆、无缓存挂载、无 `onSandboxReady` 与测试服务；但当前仍沿用同仓 `sandbox.resources` cgroup 上限）。因此当 N 个租约全部处于评审期时，宿主机最坏物理容器峰值为 `2N`，`ctl status` / Web 控制台的 `slots.used` 统计已占用租约数（`<= max`），同时 `activeRun.phases` 分别展示两路运行中的只读 **Phase**；
   - 外层共享租约在等待两轴完全 settle 且**两者的容器销毁（含创建中句柄与 `handle.close()`）及认证暂存清理（`session.cleanup()`）全部成功**后才归还唯一槽位；任一轴清理失败即隔离该槽位，完整延续 ADR-0007 防泄漏契约，同时可删除 Run 内多槽排队专用的 `ctx.slotWait`（保留跨仓排队取消信号）。
3. **单一准入裁决与 **Standalone Issue** 准入契约**：
   - 由统一纯函数 `evaluateWorkItem` 在发现、显式触发、逐票刷新、评审前与推送前共用同一裁决逻辑，按严格优先级判定：
     - 非 `OPEN`、缺 `ready-for-agent` 或含 `needs-attention` → 跳过（`unauthorized`）；
     - 含 `type:ticket` 或 `hasParent === true`（优先于 `type:spec` 判断）→ 永不作为顶层单元独立拾取（`child_issue`）；
     - 含 `wayfinder:*` 前缀标签 → 硬排除（`wayfinder`），防文本回退关系的 Wayfinder 子项被误拾取；
     - 顶层存在未关闭外部 `blockedBy`（含跨仓阻塞）→ 自动巡检跳过下一候选、显式触发正常停止/CLI 报非零，绝不误打 `needs-attention`；
     - 含 `type:spec`：须至少挂载 1 张 `type:ticket` 子票，且任意 open 子项不得缺失 `type:ticket` 或兼带 `type:spec`，违背即暂停并打 `needs-attention`；
     - 不含 `type:spec`：须无 `subIssues` 且 `agent:light` / `agent:deep` 不冲突，进入 **Standalone Issue** 模式（默认分支 `sandcastle/issue-<N>`，复用自身档位标签路由 `Role Slot`）；若挂载了 `subIssues` 则暂停并打 `needs-attention`。
   - 运行启动即锁定 `{ kind, branch }`，并在进入评审前与推送前复核范围未漂移（如评审期间 Spec 新挂未实施 open 子票、议题变更类型或更换关联分支时拒绝推送）。
4. **控制面、历史与生态平滑过渡**：
   - **Control-Plane Config** 的 `maxParallelTickets` 与 CLI `--parallel` 同步保留一个版本的废弃兼容（校验合法后运行时忽略并向 stderr 输出提示）；
   - `history.db` 的 `spec_runs` 表增量追加 `kind TEXT NOT NULL DEFAULT 'spec'` 并在首次落盘即初始化；读取历史详情时在存储边界归一化旧 `merged`/`mergeSha` 并兼容展示历史 `"merge"` Phase；
   - CLI 与 HTTP API 新增 `--issue <N>` / `issue` 并保留 `--spec <N>` / `spec` 兼容别名；切换 Daemon 前须先将目标仓库自定义 `prompts/implement.md`（去除“仅在票分支提交/禁止改集成分支”的旧约束）合入其 `Trusted Baseline`，并盘点遗留票分支与存量 `ready-for-agent` 议题。

## Considered Options

- **保留 `ticket-<N>` 独立分支并改为串行 `--no-ff` 合并**：可在单票中途失败后跳过该票时不污染 `Integration Branch`，但继续背负票分支/worktree 清理、合并验证代码与 `export-branch` 看不到未合入现场的割裂，且无法与 **Standalone Issue** 共享同一线性 Git 模型。
- **将双轴只读评审合并进 `repair` 阶段由 Codex 内部派生两个子代理**：虽能将外部 Phase 数压到 2 个，但会破坏 Docker 挂载级强只读隔离、丧失评审槽位独立异构模型与 [ADR-0002](0002-two-layer-config-trust-boundary.md) 基线信任边界（或被迫引入重度耦合 Codex multi-agent TOML 的暂存胶水），同时让评审退化为提示词软约束、丢失独立 Phase 日志与 Token 观测并挤压 `repair` 上下文与空闲超时；而独立只读沙箱不克隆 `.phase-*` 且不执行 `onSandboxReady`，容器启动无依赖安装与服务冷启开销。
- **双轴只读评审也改为严格顺序执行**：保持物理容器峰值严格等于 `maxConcurrentSandboxes`，但双轴串行会拉长评审墙钟等待；采用合占 1 槽并发可在保持每仓 ≤ 1 租约且 `maxConcurrentSandboxes: 1` 下仍能并发评审的同时，明确披露 `2N` 最坏轻型只读容器预算。
- **双轴只读评审完全不占槽位（0 槽）**：评审完全不排队、不阻塞其他仓，但脱离全局槽位总闸门与容器清理失败槽位隔离闭环；合占 1 槽保留了完整的槽位隔离与总闸门机制。
- **每张 Ticket / 单议题一律追加独立的宿主空确认提交**：可省去 amend 本地未推送 tip 的分支判断，但会在每条 PR 的 Git 历史中为每个单元额外制造一条空提交噪声；采用“沙箱严禁写 trailer + 宿主仅在成功且非中止后原子盖章”兼顾历史洁净与零伪造窗口。
- **为 **Standalone Issue** 强制引入新类型标签（如 `type:issue`）**：可物理隔离旧 `ready-for-agent` 议题，但增加人工双标负担且违背 `ready-for-agent` 的原始语义；配合 `wayfinder:*` 硬排除与上线前盘点清单即可平滑切换。

## Consequences

- `src/core/orchestrator.ts` 与 `src/git/clone.ts` 彻底移除票分支、冲突合并、票级并发调度与 Run 内 `slotWait` 取消链；单仓任何时刻至多占用 1 个 **Sandbox Slot** 租约，多仓并行更加公平，同时保留双轴只读并发以降低评审墙钟等待。
- 运维者在评估弱机内存预算时需知悉：在 B2 模式下，若 `N` 个 `Sandbox Slot` 同时处于双轴只读评审阶段，宿主机并发容器数可达 `2N`（均为不含依赖安装与测试服务的轻型只读容器，沿用单仓 cgroup 上限）。
- 升级上线前需执行明确切换检查：更新外部接入仓库（如 `shgas-iam`）的 `prompts/implement.md` 至其 `Trusted Baseline`、盘点 `Managed Clone` 遗留 `sandcastle/ticket-*` 分支以及目标仓库存量 `ready-for-agent` 议题。
- 若串行实施某张 **Ticket** 时沙箱已写入干净未盖章提交后失败暂停，暂停评论将记录具体提交 SHA 与归属票号；维护者若决定移除、撤权或关闭跳过该票而非修复，需先核查并清理 `Integration Branch` 上对应的未盖章提交。
