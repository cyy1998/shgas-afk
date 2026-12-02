# 串行实施编排、双轴只读合槽并发与单议题（Standalone Issue）执行流设计

本文档沉淀 **Spec** 实施阶段串行化改造、双轴只读评审合槽并发与 **Standalone Issue** 无人值守交付流程的完整设计，作为后续拆解 **Spec** / **Ticket** 及编码实施与验收的唯一设计基线。领域术语以 [`GLOSSARY.md`](../../GLOSSARY.md) 为准，核心架构决策见 [ADR-0010](../adr/0010-serial-work-item-execution-and-standalone-issues.md)。

---

## 1. 目标与范围边界

### 纳入范围（In Scope）

1. **串行实施 + 单父线性历史 + 宿主独占完成标记**：
   - 取消 **Spec** 内 **Ticket** 级并行实施，按 `blockedBy` 依赖与议题号升序逐张串行推进；
   - 取消独立 `ticket-<N>` 分支、`worktrees/ticket-<N>`、`git merge --no-ff` 与 `merge` 冲突解决 **Phase**，所有可写 **Phase**（`implement` 与 `repair`）直接在所属 **Integration Branch** 上通过 `withPhaseRepository` 隔离执行；
   - 强制校验沙箱新增历史为单父线性链且严禁沙箱自身写入保留 `Sandcastle-Ticket:` trailer，仅在实施成功且通过中止检查后由宿主原子盖章；进入评审与推送前均校验 Git tree 非空。
2. **双轴只读评审合槽并发（修订 ADR-0007 槽位口径）**：
   - 双轴只读评审保持两套独立无特权只读 **Sandbox Session**（`review-standards` + `review-spec`）并发执行，整体合占 **1 个 `converge` 优先级的 `Sandbox Slot`**（外层租约在两轴容器销毁与认证清理全部成功后才归还，任一清理失败即隔离该槽）；
   - 单仓任意时刻至多持有 1 个执行租约，彻底删除 Run 内 `ctx.slotWait` 取消链；同时在 ADR-0010 与本设计中显式声明：当 `N` 个租约同时处于双轴评审期时，宿主机最坏并发容器数为 `2N`（轻型只读容器，沿用同仓 `sandbox.resources` cgroup 上限）。
3. **单一准入入口与 `Standalone Issue` 交付流**：
   - 将 **Spec** 与 **Standalone Issue** 统一为顶层 **Work Item**（`kind: "spec" | "issue"`），以唯一纯函数 `evaluateWorkItem` 覆盖发现、显式触发、逐票刷新、评审前与推送前全部校验；
   - 开放议题具备 `ready-for-agent` 且无 `type:spec`、`type:ticket`、`needs-attention`、父议题、`wayfinder:*` 标签及子议题时进入 **Standalone Issue** 流程，按自身 `agent:light` / `agent:deep` 路由 `Role Slot` 完成单次实施后，共享双轴只读评审、`repair` 与 PR 交付提交点；
   - 钉死运行期 `{ kind, branch }` 并在评审前与推送前复核范围未漂移（拦截评审期间新挂未实施子票、变更类型、更换分支或复用 PR 越界关票）。
4. **平滑兼容、控制面演进与切换手册**：
   - `integratedTickets` 扫描 `git log --first-parent`（去掉 `--merges`），兼容历史 `--no-ff` 合并提交；
   - `Control-Plane Config` 的 `maxParallelTickets` 与 CLI `--parallel` 同步保留一个版本的废弃兼容（校验合法后忽略并向 stderr 输出提示）；
   - `history.db` 增量增加 `spec_runs.kind` 列（首次保存即初始化并纳入 UPSERT），在 `HistoryStore` 读取边界统一归一化旧 `merged`/`mergeSha` 并兼容历史 `"merge"` Phase；
   - 提供明确的升级切换步骤（接入仓库 `prompts/implement.md` 升级、存量 `ready-for-agent` 盘点与遗留 `ticket-*` 分支处置）。

### 明确不纳入（Out of Scope）

- **将双轴只读评审合并进 `repair` 内部子代理**：明确否决，详见 [ADR-0010](../adr/0010-serial-work-item-execution-and-standalone-issues.md)。
- **单议题跳过评审或修复的快速通道**：首期坚持与 **Spec** 相同的 `implement → dual-review → repair → PR` 质量闭环。
- **Gitea `ForgeAdapter` 实现**：保持在 Milestone 4，本次仅同步演进平台无关 `ForgeAdapter` 接口与 `GitHubForgeAdapter`。
- **多仓并行调度机制本身**：`daemon.maxConcurrentSandboxes` 与跨仓错峰 **Reconciler** 保持不变（`SandboxSlotPool` 无需引入引用计数）。

---

## 2. 统一领域与 Forge 接口契约（`src/forge/`）

### 2.1 `WorkItem` 类型与 `ForgeAdapter`

在 `src/forge/types.ts` 中以 `WorkItem` 取代原仅面向 **Spec** 的 `SpecIssue`，并区分轻量发现摘要（`WorkItemSummary`）与完整实施图（`WorkItem`）：

```ts
export type WorkItemKind = "spec" | "issue";

export type IssueBlocker = { number: number; state: IssueState };

export type WorkItemSummary = {
  number: number;
  title: string;
  state: IssueState;
  labels: string[];
  hasParent: boolean;
  blockedBy: IssueBlocker[];
  subIssues: { number: number; state: IssueState; labels: string[] }[];
};

export type WorkItem = {
  number: number;
  title: string;
  body: string;
  state: IssueState;
  labels: string[];
  comments: CommentNote[];
  linkedBranches: string[];
  blockedBy: IssueBlocker[];
  hasParent: boolean;
  subIssues: TicketIssue[];
};

export interface ForgeAdapter {
  readonly kind: "github" | "gitea";
  readonly repo: string;
  readonly rateLimit: ForgeRateLimit;
  checkHealth(): Promise<ForgeHealth>;
  listReadyWorkItems(): Promise<number[]>;
  readWorkItemSummary(issueNumber: number): Promise<WorkItemSummary>;
  readWorkItem(issueNumber: number): Promise<WorkItem>;
  pauseWorkItem(issueNumber: number, reason: string): Promise<void>;
  findOpenPullRequest(
    specBranch: string,
    baseBranch: string,
    signal?: AbortSignal,
  ): Promise<OpenPullRequest | undefined>;
  upsertPullRequest(
    input: UpsertPrInput,
  ): Promise<{ number: number; url: string; reused: boolean; headRefOid?: string }>;
  removeReadyLabel(issueNumber: number, signal?: AbortSignal): Promise<void>;
}
```

> **接口精简说明**：串行模式下，发现阶段按需用轻量 `readWorkItemSummary` 快速跳过阻塞/无效候选，选中后再拉取完整 `readWorkItem`；每完成 1 张 **Ticket** 刷新一次 `readWorkItem`，原单独的 `isSpecAuthorized()` 不再需要。

### 2.2 单一准入裁决函数（`evaluateWorkItem`）

所有入口（自动发现、显式触发、逐票刷新、评审前复核、推送前复核）**强制共用同一纯函数**，彻底消除多套谓词结果分歧：

```ts
export type WorkItemDecision =
  | { status: "ready"; kind: WorkItemKind }
  | { status: "skip"; reason: "unauthorized" | "child_issue" | "wayfinder" | "blocked"; detail: string }
  | { status: "pause"; reason: string };
```

**严格按以下优先级裁决**：

1. **基础授权检查**：`item.state !== "OPEN"`、缺少 `conventions.labels.ready` 或包含 `conventions.labels.needsAttention` → `{ status: "skip", reason: "unauthorized", ... }`；
2. **子议题硬排除（优先于 `type:spec` 判断）**：包含 `conventions.labels.ticket` 或 `item.hasParent === true` → `{ status: "skip", reason: "child_issue", ... }`（带 `type:spec` 的嵌套议题同样不会独立启动，同时保护“先子 Ticket 后父 Spec 打标”的原子交接窗口）；
3. **Wayfinder 标签硬排除**：任意标签以 `wayfinder:` 前缀开头（大小写不敏感，如 `wayfinder:map` / `wayfinder:task` 等）→ `{ status: "skip", reason: "wayfinder", ... }`（防止文本回退关系的 Wayfinder 议题被误拾取）；
4. **顶层外部阻塞检查**：`item.blockedBy.some((b) => b.state !== "CLOSED")`（含跨仓阻塞）→ `{ status: "skip", reason: "blocked", ... }`（自动巡检继续查下一候选，绝不误打 `needs-attention`）；
5. **Spec 分支**（包含 `conventions.labels.spec`）：
   - 若没有任何 `type:ticket` 子票（`subIssues.filter((s) => s.labels.includes(labels.ticket) && !s.labels.includes(labels.spec)).length === 0`）→ `{ status: "pause", reason: "Spec #N 没有任何可实施或已集成子票，禁止空交付。" }`；
   - 若存在任意 `OPEN` 子项缺失 `type:ticket` 标签或错误携带 `type:spec` 标签 → `{ status: "pause", reason: "Spec #N 存在未按 type:ticket 规范标注的 open 子议题：#M..." }`（不再静默忽略漏标子项）；
   - 否则 → `{ status: "ready", kind: "spec" }`。
6. **Standalone Issue 分支**（不含 `conventions.labels.spec`）：
   - 若 `item.subIssues.length > 0` → `{ status: "pause", reason: "Issue #N 挂载了子议题但缺少 type:spec 标签，请补标为 Spec 或移除子议题后重试。" }`；
   - 若同时带有 `agentLight` 与 `agentDeep` → `{ status: "pause", reason: "Issue #N 同时带有 agent:light 与 agent:deep 标签。" }`；
   - 否则 → `{ status: "ready", kind: "issue" }`。

### 2.3 `GitHubForgeAdapter` 实现要点（`src/forge/github.ts`）

1. **有界流式 REST 发现（`listReadyWorkItems`）**：
   - 查询 `GET /repos/{owner}/{name}/issues?state=open&labels={labels.ready}&sort=created&direction=asc&per_page=100`；
   - **保留状态大小写归一化**：GitHub REST 返回小写 `state: "open"`，必须沿用 `issue.state.toUpperCase() === "OPEN"` 判断；
   - 在 REST 列表层过滤：`pull_request`、非 `OPEN`、缺少 `ready`、含 `needsAttention`、含 `ticket`、含 `wayfinder:*` 前缀标签；
   - REST 快路径过滤：存在非空 `parent_issue_url` 或 `(issue.issue_dependencies_summary?.blocked_by ?? 0) > 0` 直接跳过（最终仍以 GraphQL 为权威）；
   - **避免大量 ready 子票撞翻 500 原始分页上限**：改为**按页扫描上限**（默认最多扫描 10 页 = 1,000 条原始记录）与**匹配候选上限**（最多收集 500 个过滤后的顶层候选）；达到扫描页预算时返回已收集的有序候选并记一条告警日志，而不是直接抛分页溢出导致整仓永久退避。
2. **轻量发现摘要（`readWorkItemSummary`）与完整读图（`readWorkItem`）**：
   - `readWorkItemSummary` 仅查询顶层 `issue` 的 `number title state parent { number }`、`labels`、`blockedBy` 与 `subIssues`（仅 `number state labels`），**不拉取评论与子票正文/子票阻塞边**，避免在跳过被阻塞候选时拉取整张大 Spec；
   - `readWorkItem` 在现有 `ISSUE_QUERY` 顶层补齐 `parent { number }` 与 `${connection("blockedBy", BLOCKER_FIELDS, 20)}`；当各连接首屏不超页时为单次 GraphQL 往返，超页连接按既有有界分页（单连接上限 500）逐页拉全；
   - **跨仓关系一致性**：
     - `parent` 只要非空即视为 `hasParent: true`（无论是否跨仓）；
     - 顶层 `blockedBy` 仅读取 `{ number, state }`，**允许跨仓阻塞与 REST `issue_dependencies_summary.blocked_by` 保持语义一致**（跨仓未关闭阻塞同样视为 `blocked` 跳过，不再因 `assertSameRepo` 抛错）；
     - `linkedBranches` 与 `subIssues`（以及子 Ticket 内部用于调度比对的 `blockedBy`）仍严格执行 `assertSameRepo`；
   - **限流与不完整读图保护**：任意分页过程中遇到 429 / GraphQL `RATE_LIMITED` 或传输错误，立即中止扫描进入 Forge 共享退避或单仓退避，绝不把不完整分页结果当作“无阻塞”。

### 2.4 分支解析（`resolveWorkBranch`）

```ts
export function resolveWorkBranch(
  item: Pick<WorkItem, "number" | "linkedBranches">,
  kind: WorkItemKind,
  baseBranch: string,
  conventions: RepoConventions = DEFAULT_CONVENTIONS,
): string {
  const label = kind === "spec" ? "Spec" : "Issue";
  if (item.linkedBranches.length > 1) {
    throw new Error(`${label} #${item.number} 关联了多个分支（${item.linkedBranches.join(", ")}），无法唯一确定交付分支。`);
  }
  const defaultPrefix = kind === "spec" ? "spec" : "issue";
  const branch = item.linkedBranches[0] ?? `${conventions.branchPrefix}${defaultPrefix}-${item.number}`;
  if (branch === "main" || branch === baseBranch) {
    throw new Error(`${label} #${item.number} 的交付分支不得为 main 或基线分支 ${baseBranch}。`);
  }
  return branch;
}
```

---

## 3. 串行 Git 模型、线性校验与宿主独占盖章（`src/git/clone.ts`）

### 3.1 删除的并行/合并机制

以下逻辑与函数全部移除：
- `withPhaseRepository` 的 `mergeSource` 参数及对应抓取分支逻辑；
- `assertMergeTipValid()`、`verifyMergeCommit()`、`deleteBranchCas()`；
- 独立 `sandcastle/ticket-<N>` 分支与 `worktrees/ticket-<N>` 目录。

每个 **Work Item** 在 `worktrees/` 下仅维护唯一持久化工作树：
- **Spec**：`worktrees/spec-<N>`
- **Standalone Issue**：`worktrees/issue-<N>`

### 3.2 线性进度权威（`integratedTickets`）

将 `integratedTickets` 的 `git log` 参数移除 `--merges`，仅保留 `--first-parent`：

```text
git log --first-parent --format=%H%x1f%(trailers:key=<trailerKey>,valueonly=true,separator=%x1e)%x00 <mergeBase>..<branch> --
```

- **历史与外部输入读取规则**：
  - 同时识别新的单父线性提交与历史遗留的 `--no-ff` 合并提交（均位于 `--first-parent` 链上）；
  - 外部已推送的 `linkedBranches` 上原本已存在的提交视为维护者受信任输入（延续现有 `linkedBranches` 信任边界）；
  - 若同一编号在 `--first-parent` 区间重复出现多个 trailer，取最新（最靠近 `HEAD`）的提交 SHA（因为沙箱可写阶段严禁自写该 trailer，仅可能来自人工介入或重跑场景）；
  - **Spec** 模式下返回已完成的子 **Ticket** 集合 `Map<ticketNumber, commitSha>`；**Standalone Issue** 模式下以 `done.has(issue.number)` 支持实施后中断的断点续跑。

### 3.3 沙箱可写校验与宿主原子盖章（`stampCompletedTicket`）

1. **所有可写沙箱 Phase（`implement` 与 `repair`）统一校验（`withPhaseRepository`）**：
   - 无论 Phase 成功还是失败回收，`validateFetchedTip(tip)` 在 `hostGit("fetch", scratchDir, branchRef)` 之后、fast-forward 持久分支之前，必须通过两项硬检查：
     1. **单父线性链检查**：`git rev-list --merges ${startSha}..${tip}` 必须为空（防止沙箱内私建多父合并提交破坏 `--first-parent` 语义）；
     2. **禁止沙箱自写保留 trailer**：`integratedTickets(worktree, startSha, tip, trailerKey)` 必须为空（**成功与失败路径一律禁止**沙箱内任意提交新增 `Sandcastle-Ticket:` trailer，彻底切断 `implement` / `repair` 伪造完成标记及 `syncTip` 后中止竞态误判完成）。
   - 失败/中断时，通过上述两项检查的干净提交才会回收到 `Integration Branch`；若因业务失败进入 `needs-attention` 且确实回收了未盖章提交，暂停评论中附带该提交 SHA 与归属 Ticket 编号，便于维护者核查或在跳过该票时准确清理。
2. **宿主独占原子盖章（`stampCompletedTicket`）**：
   - 仅在 `implement` Phase **完整返回成功且再次通过 `signal?.throwIfAborted()` 检查后**由宿主调用（`syncTip` 与宿主盖章之间若发生中止，持久分支上留下的严格是无 trailer 的安全未完成进度，绝不会误跳票）；
   - 宿主核对当前工作树干净、`HEAD === expectedSyncedTip` 且 `startSha` 为其祖先：
     - **情况 1：`expectedSyncedTip !== startSha`（本 Phase 产生了新提交）**：
       - 在受控宿主工作树执行 `git -c core.hooksPath=/dev/null commit --amend --only --no-verify --no-edit --trailer "<trailerKey>: #<N>"`（利用 `update-ref` 预期旧 SHA 或独占工作树洁净断言保证原子发布）；
     - **情况 2：`expectedSyncedTip === startSha`（本 Phase 零新提交）**：
       - 若 `startSha === mergeBase`（相对基线无任何前序提交）：**直接抛业务错暂停**（禁止空交付与首票零改动生成空提交）；
       - 若 `startSha !== mergeBase`（例如上次失败已回收有效提交、本次重跑仅补跑测试确认通过，或前序 Ticket 已完整涵盖）：写入 `git -c core.hooksPath=/dev/null commit --allow-empty --no-verify -m "chore(afk): 确认 #<N> 实施完成\n\n<trailerKey>: #<N>"`，绝不 amend `startSha`。
3. **非空交付 tree 校验**：
   - 进入评审前与推送前（`repair` 完成后）均校验 `git rev-parse "${mergeBase}^{tree}" !== git rev-parse "HEAD^{tree}"`，确保最终候选相对基线存在实质文件内容变更（拦截空确认提交及 `repair` 还原基线内容）。

---

## 4. 串行实施 + 双轴合槽并发编排状态机（`src/core/orchestrator.ts`）

### 4.1 阶段、事件与类型契约（`src/core/events.ts`、`src/core/types.ts`）

1. **执行阶段与历史阶段分离**：
   ```ts
   export type PhaseKind = "implement" | "review-standards" | "review-spec" | "repair";
   export type RecordedPhaseKind = PhaseKind | "merge"; // 仅用于读取升级前 history.db 中的历史 merge Phase
   ```
2. **`RunEvent` 精简与泛化**：
   - `spec.started`、`spec.delivered` 新增 `kind: WorkItemKind`；
   - `spec.stopped` 的 `reason` 扩展为 `"unauthorized" | "blocked" | "scope_changed" | "aborted" | "drained"`；
   - `ticket.merged`（含 `viaMerger`）替换为 `ticket.completed`（含 `commitSha: string`）；
     > **事件迁移说明**：外部消费 JSONL / SSE 的脚本若过滤 `ticket.merged`，升级时需切换为 `ticket.completed`（内置 Web 客户端在任意运行事件后统一拉取 `/api/status` 与 `/api/runs/:id`，天然兼容）。
   - `TicketDagNode`：规范字段为 `status: "completed" | ...` 与 `commitSha?: string`（旧 `history.db` 在 `HistoryStore` 读取边界统一归一化）；
   - `spec.delivery_cleanup_failed.step` 收敛为 `"ticket_label" | "spec_worktree"`（移除 `"ticket_branch"`）；
   - `DeliveredSpec` 新增 `kind: WorkItemKind`。
3. **`AfkOptions` 精简**：
   - 移除 `maxParallel`；
   - 目标议题参数支持 `issueNumber?: number`（保留 `specNumber?: number` 兼容别名，两者同时传入且不同时报错）。

### 4.2 统一编排执行流

```text
1. 候选发现与筛选：
   - 显式指定 targetNumber：拉取 readWorkItem(targetNumber)，调用 evaluateWorkItem(item, conventions)：
     - pause → pauseWorkItem（打 needs-attention）；
     - skip（unauthorized / child_issue / wayfinder / blocked）→ 不打 needs-attention；独立 CLI 抛明确错误退出非零，Daemon 记为正常 stopped（不累仓级退避）；
     - ready → 锁定 pinned = { kind, branch: resolveWorkBranch(...) }。
   - 自动巡检发现：拉取 listReadyWorkItems()，按序逐个调用轻量 readWorkItemSummary(n) + evaluateWorkItem：
     - skip → 跳过尝试下一候选（CLI 模式下仅对实际执行过的 delivered/paused 计数对照 maxSpecs，不再提前 slice 截断）；
     - pause → 停在该非法候选并对其打 needs-attention（如空 Spec 或漏标 type:spec 的含子票议题）；
     - ready → 拉取完整 readWorkItem(n)，再次用 evaluateWorkItem 复核后锁定 pinned = { kind, branch }。

2. 分支准备（prepareIntegration）：
   - resolveWorkBranch → 远端分支祖先校验 → ensureWorktree（worktrees/spec-<N> 或 worktrees/issue-<N>）→ 计算 mergeBase 与 done（integratedTickets）。
   - 发出 spec.started（含 kind）。

3. 串行实施阶段（runImplementation）：
   - 若 pinned.kind === "issue"：
     - 若 !done.has(item.number)：
       - 解析自身 Role Slot（agent:light / agent:deep / standard）；
       - 申请 1 个 implement 槽位在唯一 worktree 运行 implement Phase（模板 implement-issue.md，runId 前缀 issue-<N>-implement-...）；
       - 通过 signal?.throwIfAborted() 后调用 stampCompletedTicket 盖章 Sandcastle-Ticket: #<N>；
     - 刷新 latest = readWorkItem(item.number)，复核 evaluateWorkItem === ready("issue") 且 resolveWorkBranch === pinned.branch。
   - 若 pinned.kind === "spec"：
     - 循环：
       a. 选出当前就绪（open、type:ticket、ready-for-agent、无 needs-attention、未在 done、blockedBy 均满足）的 Ticket 中编号最小的 1 张；
       b. 若无就绪 Ticket：
          - 查 pending = findBlockingOpenTickets(spec, done)；
          - 若 pending 为空：确认 done 非空后跳出循环进入评审前复核；
          - 否则抛业务错暂停（列出未准入/暂停/受阻的 open 子票）；
       c. 解析该 Ticket Role Slot → 发 ticket.dispatched 与 spec.snapshot；
       d. 申请 1 个 implement 槽位在 Integration Branch 上经 withPhaseRepository 运行 implement Phase（模板 implement.md）；
       e. 通过 signal?.throwIfAborted() 后由宿主 stampCompletedTicket 盖章 Sandcastle-Ticket: #<ticket> → 更新 done → 发 ticket.completed；
       f. 若 Drain 已触发：安全结束当前运行（reason: "drained"，已完成的盖章进度已落盘）；
       g. 刷新 latest = readWorkItem(spec.number) → 发 spec.snapshot → 用 evaluateWorkItem 复核仍为 ready("spec") 且 resolveWorkBranch === pinned.branch；若撤权/阻塞则软停，若结构违约或换分支则暂停；
       h. 若 d/e 失败：基础设施/Forge/系统操作故障（非 OOM）直接抛出交单仓退避；业务失败发 ticket.failed + 快照并抛出打 needs-attention（若回收了未盖章提交，暂停评论附带该 SHA 与票号）。

4. 评审前范围复核 + 双轴合槽并发只读评审 + 修复交付（reviewAndDeliver，Spec 与 Standalone Issue 共用）：
   - 评审前复核：
     - assertClean + 校验 mergeBase^{tree} !== HEAD^{tree}；
     - 确认 latest 满足 evaluateWorkItem === ready(pinned.kind)、分支未变更，且 Spec 模式下 findBlockingOpenTickets(latest, done) 为空；
   - 双轴只读评审（外层共享 1 个 converge 槽位租约）：
     a. 外层调用 acquireSandboxSlot("review", AbortSignal.any([signal, drain])) 申请唯一 converge 槽（仅删 Run 内 ctx.slotWait，保留跨仓排队取消）；
     b. 拿到该 1 槽后并发启动两路只读 runPhase（各自传 manageSlot: false、各自独立启动 phaseTimeoutSec 计时、各自独立记录日志/Token/ContextWindow、硬中止 signal 透传给两路、Drain 到达时等待两路在途只读自然结束）：
        - review-standards（readonly: true, role: reviewStandards）
        - review-spec（readonly: true, role: reviewSpec）
     c. 等待 Promise.allSettled([standards, specReview]) 两路完全 settle（含 creating 句柄、handle.close() Docker 容器销毁与 session.cleanup() 认证目录清理）；
     d. 在 finally 中统一裁决共享槽位：仅当两轴的容器销毁与认证清理均成功（teardownFailed === false）时调用一次 slot.release()；任一轴清理失败即隔离该唯一槽位，绝不提前放行；
     e. 槽位裁决完毕后再归类结果：
        - 若 signal.aborted → 记 aborted；
        - 若 drain.aborted → 跳过 repair，记 drained；
        - 若任一轴失败：优先保留清理隔离后的基础设施故障或 SandboxOomError / PhaseTimeoutError 业务失败，其次存在 InfrastructureError / ForgeError 时抛基础设施退避，否则合并报错打 needs-attention；
   - 校验 HEAD === candidate；
   - 申请 1 个 converge 槽位执行 repair Phase（readonly: false，withPhaseRepository 同样强制单父链且禁写保留 trailer）；
   - 校验 onBranch、assertClean、candidate 为 finalSha 祖先，且 mergeBase^{tree} !== finalSha^{tree}；
   - 推送前终审范围复核（刷新 latest = readWorkItem(item.number)）：
     - evaluateWorkItem 为 skip（撤权/新增外部阻塞等）→ 软停（保留现场与 ready-for-agent，不推不暂停）；
     - evaluateWorkItem 为 pause、kind 变更或 resolveWorkBranch !== pinned.branch → 打 needs-attention 暂停（不推）；
     - Spec 模式下若 findBlockingOpenTickets(latest, done).length > 0（评审/修复期间新增或重开了未实施子票）→ 拒绝推送，保留 Integration Branch 与 ready-for-agent，若新增子票均就绪则以 reason: "scope_changed" 正常停机交下轮补齐实施并重审，若存在无效/阻塞子票则暂停；
     - 确认 Spec 的 deliveryTickets 全部仍归属 latest.subIssues 且非空；
   - 复用 PR 边界校验与 ADR-0005 / ADR-0009 交付提交点：
     a. 若已存在 Open PR（existing）：核验 state === "OPEN"、headRefOid 为 finalSha 祖先，**且校验 existing.body 不含指向 closeNums 之外议题的有效关闭关键词**（越界则拒绝推送与修改人工正文，报错暂停）；
     b. pushExactSha → upsertPullRequest（Spec 关 [spec, ...deliveryTickets]；Issue 关 [issue]）；
     c. 独立宽限信号（ADR-0009）下校验 PR OPEN 且 headRefOid === finalSha → 立即摘除顶层 ready-for-agent；
     d. best-effort 清理：Spec 逐张摘除已交付 Ticket 的 ready-for-agent，再非强制移除 worktree。
```

---

## 5. Prompt 契约与目标仓库兼容（`prompts/`）

1. **删除**：`prompts/merge.md`；
2. **更新内置 `prompts/implement.md`**：将“在当前 Ticket 分支”更新为“在当前工作分支（Integration Branch）实现本票变更并提交”，并明确禁止手工写入 `Sandcastle-Ticket:` trailer；
3. **新增内置 `prompts/implement-issue.md`**：使用 `{{PHASE_BOUNDARIES}}`、`{{BASE_SHA}}`、`{{ISSUE}}`；未显式提供该文件的目标仓库通过 `loadPrompt()` 自动回退至内置模板；
4. **复用既有评审与修复模板**：`review-standards.md`、`review-spec.md`、`repair-and-verify.md` 保持 `{{SPEC}}`、`{{TICKETS}}` 变量名不变（单 Issue 模式下 `{{SPEC}}` 填入 `formatIssue(item)`，`{{TICKETS}}` 填入 `"(单 Issue 独立交付，无独立子票；请按上方目标 Issue 验收条件审查)"`），外部仓库既有评审/修复模板无需改造；
5. **外部目标仓库自定义 `implement.md` 必改门禁**：已实测确认 `cyy1998/shgas-iam` 的 `.sandcastle/prompts/implement.md` 存在“仅在本票分支创建聚焦提交、不得修改 Spec 集成分支”的旧约束。**切换常驻 Daemon 前必须先将各接入仓库的自定义 `implement.md` 改为兼容当前工作分支的措辞并合入其 `Trusted Baseline`**（见 §7 切换清单）。

---

## 6. 配置、Daemon、控制面与 Web UI 变更契约

### 6.1 `Control-Plane Config` 与 CLI 过渡兼容

- `src/config/control-plane.ts`：`managedRepoConfigSchema` 将 `maxParallelTickets` 改为 `z.int().positive().optional()`（校验合法后运行时忽略），`Daemon.start` / `runRepo` 启动时若检测到配置中显式声明了该字段，向 stderr 输出一次性废弃提示；
- `src/cli/main.ts`：`shgas-afk run` 的 `--parallel <N>` 同步保留一个版本的废弃兼容（校验正整数后忽略，并向 stderr 输出提示），避免既有运维脚本直接因严格参数解析失败。

### 6.2 SQLite 历史索引（`src/daemon/history.ts`）

- `spec_runs` 表新增列 `kind TEXT NOT NULL DEFAULT 'spec'`；启动时通过 `PRAGMA table_info(spec_runs)` 检查，缺失则原地执行 `ALTER TABLE spec_runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'spec'`；
- **提前初始化与 UPSERT 一致性**：`Reconciler` 在首次创建 `SpecRun`（镜像检查、`spec.started` 之前）即按发现结果写入 `kind`（发现前失败才默认 `"spec"`），且 `saveSpecRun` 的 `ON CONFLICT (id) DO UPDATE` 同步包含 `kind = excluded.kind`，确保准备阶段失败的 **Standalone Issue** 不会误记为 Spec；
- **读取边界统一归一化**：`HistoryStore.getRun()` 在反序列化 `tickets_json` 时自动将历史 `"merged"` / `mergeSha` 归一化为 `"completed"` / `commitSha`；`PhaseRun.phase` 采用 `RecordedPhaseKind = PhaseKind | "merge"`，保证升级前遗留的 `merge` Phase 行与日志仍可正常展示；
- `listRuns` 支持 `issue` / `spec` 编号筛选（两者语义等价）。

### 6.3 `Reconciler` 调度与显式触发语义（`src/daemon/reconciler.ts`）

- **自动巡检**：按序遍历 `listReadyWorkItems()` 候选，使用轻量 `readWorkItemSummary` + `evaluateWorkItem` 跳过 `skip` 候选（含外部阻塞、子议题、Wayfinder），遇到首个 `pause` 候选则按规范暂停，遇到首个 `ready` 候选则拉取完整 `readWorkItem` 启动执行；若全部候选均为 `skip`，本轮正常空闲返回，不触发仓级退避；
- **显式触发（`trigger(repoId, { issue?, spec? })`）**：
  - HTTP 层保持 ADR-0008 零 Forge 调用约束：仅负责参数校验（`issue` 与 `spec` 同时提供且不等时返回 `422`）、归一化为单一目标编号、状态冲突返回 `409` 并异步入队；
  - 后台 cycle 读取目标议题后若 `evaluateWorkItem` 返回 `skip`（如 `blocked` / `unauthorized` / `child_issue` / `wayfinder`），将其记为可观测的正常 `stopped` Run（附具体 `reason`），**绝不累加 `consecutiveFailures` 或触发仓级退避，也不打 `needs-attention`**；
- **`projectRunEvent`**：处理 `spec.started`（同步 `kind` 与 `branch`）与 `ticket.completed`（节点置为 `completed`、记录 `commitSha` 并解锁依赖节点）。

### 6.4 CLI、HTTP API、`export-branch` 与 Web 控制台

- **CLI（`src/cli/main.ts`、`src/cli/ctl.ts`）**：
  - `shgas-afk run --repo <id> [--issue <N> | --spec <N>] [--iterations <N>] [--draft] [--json] [--config <path>]`（保留 `--parallel` 废弃兼容；显式 `--issue` / `--spec` 遇到 `skip` 时返回非零退出码并说明原因）；
  - `shgas-afk export-branch --repo <id> (--issue <N> | --spec <N>) [--to <local-repo-path>] [--config <path>]`：
    - **本地优先定位现场**：优先检查 `Managed Clone` 中已绑定的 `worktrees/issue-<N>` / `worktrees/spec-<N>` 与默认本地分支 `${branchPrefix}issue-<N>` / `${branchPrefix}spec-<N>`；唯一命中时直接导出该分支（避免暂停后议题被重分类或更换关联分支导致找不到故障现场）；本地存在多个匹配时明确列出全部候选分支并报错要求人工消歧；本地无默认匹配时再回退读取 Forge `readWorkItem` + `resolveWorkBranch`；
  - `shgas-afk ctl trigger [--repo <id>] [--issue <N> | --spec <N>]`（指定编号继续要求 `--repo`）；
  - `ctl status` 按 `run.kind` 展示 `Spec #<N>` 或 `Issue #<N>`；`slots` 计数展示租约占用（`used/max`），活跃 `phases` 列表展示两路并发只读评审。
- **HTTP 控制面（`src/daemon/http.ts`）**：
  - `POST /api/repos/:repoId/trigger` 接受 `{ issue?: number, spec?: number }`（冲突返回 `422`）；
  - `GET /api/runs` 接受 `issue` 与 `spec` 查询参数（冲突返回 `422`）。
- **Web 控制台（`src/web/`）**：
  - 概览卡片、历史表与详情页按 `run.kind` 展示 `Spec` / `Issue` 徽标；单 Issue 卡片展示当前活跃 Phase 而非 `0 / 0 Tickets`；详情页 `kind === "issue"` 时隐藏 `Ticket progress` 区块；历史 `merge` Phase 与已归一化为 `completed` 的旧 Ticket 均可完整渲染。

---

## 7. 上线切换清单（Cutover Plan）

在已部署常驻 `Daemon` 的宿主机上切换到本版本前，按以下顺序执行：

1. **升级外部接入仓库的自定义 `implement.md`**：检查所有托管仓库的 `prompts/implement.md`（如 `cyy1998/shgas-iam/.sandcastle/prompts/implement.md`），移除“仅在 Ticket 分支提交 / 不得修改 Spec 集成分支”等旧约束并合入各仓 `Trusted Baseline`；
2. **盘点 `Managed Clone` 遗留票分支**：执行 `shgas-afk ctl drain` 排空在途任务后，检查各仓 `Managed Clone` 是否存在尚未合入的 `sandcastle/ticket-*` 分支与 `worktrees/ticket-*`（完成收尾或手工导出后再切换）；
3. **只读盘点存量 `ready-for-agent` 议题**：对各启用仓库执行 `gh issue list --repo <owner/name> --state open --label ready-for-agent`，核对是否存在历史遗留给 Fast Track 的普通开放议题（不需要 AFK 执行的摘除 `ready-for-agent` 或改标 `ready-for-human`）；带 `wayfinder:*` 标签的议题已由编排器硬排除；
4. **启动新版 `Daemon` 并核验**：确认 `config.yaml` 中旧 `maxParallelTickets` 仅输出废弃提示而不阻塞启动、`history.db` 原地升级成功且首轮轮询行为符合预期。

---

## 8. 涉及改动模块与验收清单

### 涉及改动模块

| 模块 | 职责变更 |
| --- | --- |
| `src/forge/types.ts` / `src/forge/github.ts` | 泛化 `WorkItem` / `WorkItemSummary`、单一 `evaluateWorkItem` 裁决、`wayfinder:*` 硬排除、`resolveWorkBranch`、有界流式 `listReadyWorkItems`、轻量 `readWorkItemSummary` 与跨仓 `blockedBy` 一致化。 |
| `src/git/clone.ts` | 删除 `mergeSource`、`assertMergeTipValid`、`verifyMergeCommit`、`deleteBranchCas`；`integratedTickets` 移除 `--merges`；`withPhaseRepository` 强制新增单父线性链与全可写 Phase 禁写保留 trailer；新增 `stampCompletedTicket` 与 tree 对比辅助。 |
| `src/core/events.ts` / `src/core/types.ts` | `PhaseKind` 移除 `"merge"`、新增 `RecordedPhaseKind`；`ticket.completed` 替代 `ticket.merged`；`spec.stopped` 扩展 `blocked`/`scope_changed`；`DeliveredSpec` 与事件增加 `kind`；`AfkOptions` 移除 `maxParallel` 并支持 `issueNumber`。 |
| `src/core/orchestrator.ts` | 删除票分支/并行调度/冲突合并/`ctx.slotWait`，落地串行实施、外层共享单槽双轴只读评审、评审前与推送前范围复核及复用 PR 越界关票检查。 |
| `prompts/` | 删除 `prompts/merge.md`，更新 `prompts/implement.md`，新增 `prompts/implement-issue.md`，微调评审/修复内置模板标题。 |
| `src/config/control-plane.ts` | `maxParallelTickets` 降级为可选废弃字段（解析兼容、启动提示、运行时忽略）。 |
| `src/daemon/history.ts` / `reconciler.ts` / `http.ts` | `spec_runs.kind` 原地迁移与首次写入/UPSERT、`HistoryStore.getRun` 旧快照归一化、轻量候选跳过、显式触发 `skip` 零退避停止、HTTP `issue`/`spec` 兼容。 |
| `src/cli/main.ts` / `src/cli/ctl.ts` | 新增 `--issue`（保留 `--spec` 别名）、保留 `--parallel` 废弃兼容、`export-branch` 本地现场优先解析、按 `kind` 展示状态。 |
| `src/web/` | 概览、历史、详情区分 `Spec` / `Issue` 并兼容展示历史 `merge` Phase。 |

### 验收清单（含拆票前必须明确预期结果的 5 项核心场景）

1. **静态与全量单测**：`bun run lint`、`bun run typecheck`、`bun test` 与 `git diff --check` 全部通过（严格遵守 Bun 异步断言硬约束）。
2. **五大关键场景强验收**：
   - **场景 A（盖章发布前后中断与防伪造）**：验证 `implement` / `repair` 沙箱提交若自带保留 `Sandcastle-Ticket:` trailer 在成功与失败路径均被拒绝；验证 `syncTip` 完成但宿主盖章前触发硬中止时，持久分支仅留无 trailer 进度，重启不跳过该票；验证新增多父合并提交被拒绝；验证零改动首票与 `repair` 还原基线均被 tree 检查拦截。
   - **场景 B（评审/修复期间范围漂移）**：验证评审期间向 Spec 新挂 open Ticket（就绪/阻塞/缺 `type:ticket`）时绝不推送 PR 或摘除父 Spec `ready-for-agent`；验证 Standalone Issue 运行中变为 Spec、获父/子项、新增外部 blocker 或更换关联分支时按契约软停或暂停；验证复用 PR 含越界 `Closes` 时拒绝推送且保留原 PR 正文，同时覆盖 PR 新建、复用与 422 转复用。
   - **场景 C（双轴合槽并发与清理隔离）**：验证 `maxConcurrentSandboxes: 1` 下两只读评审合占 1 个 `converge` 槽并发启动且各自独立计时；验证“单轴超时或 OOM + 另一轴 `handle.close()`/`creating`/`session.cleanup()` 清理失败 + 同时停机”组合下，先正确隔离该共享槽位再归类运行结果；验证 `Drain` 等待两路在途只读结束后归还槽位并跳过 `repair`。
   - **场景 D（旧版升级与历史兼容）**：验证存量 `--no-ff` 合并历史可被 `integratedTickets` 无损续跑；验证旧版无 `kind` 列的 `history.db` 原地升级、含 `merged`/`mergeSha` 与历史 `"merge"` Phase 的记录可完整读取渲染；验证 `config.yaml` 含 `maxParallelTickets` 与 CLI 传 `--parallel` 平滑兼容；验证 `export-branch` 在议题摘标、重分类（Issue ↔ Spec）与更换关联分支后仍能本地优先准确导出或报错消歧。
   - **场景 E（真实自定义模板与发现边界）**：使用类似 `shgas-iam` 的自定义 `prompts/implement.md`（与回退内置 `implement-issue.md`）验证模板选择、仓库专属约束注入与变量渲染；验证 REST 小写 `state: "open"`、超过 500 个被过滤子票后仍能发现顶层候选、GraphQL 第二页才出现 open `blockedBy`、跨仓 `blockedBy`、`wayfinder:*` 硬排除以及 CLI `--iterations 1` 跳过首个阻塞候选。
