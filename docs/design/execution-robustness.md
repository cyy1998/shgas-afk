# 执行流程稳健性强化设计：超时边界、容器资源配额、瞬时故障归因与 PR 交付提交点

本文档沉淀 `$grill-with-docs` 讨论确认的 4 项 AFK 执行流程稳健性强化设计，作为后续拆解 **Spec** / **Ticket** 或实施验收的唯一设计基线。领域术语以 [`GLOSSARY.md`](../../GLOSSARY.md) 为准，核心架构权衡见 [ADR-0009](../adr/0009-phase-bounds-transient-classification-and-delivery-commit-point.md)。

---

## 1. 目标与范围边界

### 纳入范围（In Scope）

1. **全链路超时边界**：在 **Control-Plane Config** 统一管控单 **Phase** 总时长（`phaseTimeoutSec`）、Agent 空闲超时（`idleTimeoutSec`）、宿主远端 Git 命令超时（`gitRemoteTimeoutSec`）与 `docker build` 超时（`buildTimeoutSec`），并为宿主短 Docker 控制命令内置固定 `60s` 保护超时。
2. **无特权容器资源配额**：在 **Control-Plane Config** 统一管控所有只读与可写 **Sandbox Session** 容器的 `memoryMb`、`memorySwapMb`、`cpus`、`pidsLimit` 硬限额（默认启用保守值、默认禁额外 swap），并增强容器 OOM（`OOMKilled`）失败诊断。
3. **Codex / 运行时瞬时故障分类**：对 Sandcastle 底座异常、`AgentIdleTimeoutError` 与 `AgentError` 中的上游瞬时/认证特征采用保守白名单，归入基础设施故障并走现有单仓指数退避，避免健康 **Spec** 被误打 `needs-attention`。
4. **PR 交付提交点与收尾幂等**：更新 `milestone-1.md` §5.2 收尾顺序，将“PR 校验通过后立即摘除父 **Spec** `ready-for-agent`”确立为交付提交点，提供 `SIGTERM` / `SIGINT` 短宽限保护，并将后续子票摘标签、删 **Ticket** 分支与清理 Spec worktree 降级为 best-effort 清理。

### 明确不纳入（Out of Scope）

- **Daemon 级全局 Codex 共享退避**：不做跨仓共享的 Codex 限流冷却表，统一走现有单仓指数退避（见 [ADR-0009](../adr/0009-phase-bounds-transient-classification-and-delivery-commit-point.md)）。
- **`docker build` 硬内存配额**：构建阶段仅受 `buildTimeoutSec` 约束，避免正常镜像冷构建误 OOM。
- **重入时基于同 SHA Open PR 自动跳过评审**：不猜测维护者重贴 `ready-for-agent` 的意图，也不把交付状态写入本地 SQLite 作为调度依据。
- **Sandbox Slot 隔离自愈回收、短期 Token 刷新、DAG 静态预检、远端 `Integration Branch` 自动快进**：属其他独立稳健性议题，不混入本次范围。

---

## 2. `Control-Plane Config` 扩展契约

所有新增配置均位于 **Control-Plane Config**（`src/config/control-plane.ts`），**100% 向后兼容现有 `config.yaml`**，不开放给目标仓库的 **Repo Manifest**（遵循 [ADR-0002](../adr/0002-two-layer-config-trust-boundary.md)）。

独立 CLI（`shgas-afk run` / `build` / `smoke`）与常驻 **Daemon** 共用顶层默认值及单仓覆盖：

```yaml
version: 1
dataDir: ~/.local/share/shgas-afk

# 可选：全局超时上限（省略时全部采用默认值）
timeouts:
  phaseTimeoutSec: 3600        # 单 Phase 总时长上限（正整数，默认 3600s = 60min）
  idleTimeoutSec: 600          # Agent 连续无输出空闲超时（正整数，默认 600s = 10min，须 <= phaseTimeoutSec）
  gitRemoteTimeoutSec: 180     # 宿主远端 Git 命令超时（正整数，默认 180s = 3min）
  buildTimeoutSec: 1800        # docker build 超时（正整数，默认 1800s = 30min）

# 可选：全局无特权 Sandbox Session 默认资源配额（省略时全部采用保守默认值）
sandbox:
  resources:
    memoryMb: 4096             # 容器内存上限 MB（正整数，默认 4096，对应 --memory=4096m）
    # memorySwapMb: 4096       # 可选；默认等于 memoryMb（禁额外 swap），显式指定时须 >= memoryMb
    cpus: 2                    # 容器 CPU 配额（有限正数，支持小数如 1.5，默认 2，对应 --cpus）
    pidsLimit: 512             # 容器内最大进程/线程数（正整数，默认 512，对应 --pids-limit）

repos:
  shgas-iam:
    forge: github-main
    repository: cyy1998/shgas-iam
    gitUrl: git@github.com:cyy1998/shgas-iam.git
    # 可选：单仓局部覆盖全局超时与容器资源配额
    timeouts:
      phaseTimeoutSec: 5400
    sandbox:
      resources:
        memoryMb: 6144
        cpus: 4
```

### 校验与合并规则

1. **三层解析（仅控制面内部）**：`内置默认值 ← 顶层配置 ← repos.<id> 局部覆盖`，合并后执行交叉校验：
   - 有效 `idleTimeoutSec <= phaseTimeoutSec`（防止 `idleTimeoutSec` 失效，违背直接配置校验失败）；
   - 有效 `memorySwapMb` 省略时取合并后的有效 `memoryMb`；显式设置时必须满足 `memorySwapMb >= memoryMb`；
   - `memoryMb >= 128`（避免不可用的极小值导致容器无法启动）、`pidsLimit >= 32`、`cpus > 0 && Number.isFinite(cpus)`。
2. **只读与可写共用一套配额**：同一仓库下的只读双轴评审与可写实施/合并/修复容器统一应用合并后的 `sandbox.resources`，不拆两套配置字段。
3. **严格模式不变**：继续使用 Zod `.strict()`，拒绝未知字段；若目标仓库在 **Repo Manifest** 中尝试填写 `timeouts` 或 `resources`，会被现有 `.strict()` Schema 直接拒绝。

---

## 3. 全链路超时边界与中断语义

### 3.1 四类可配置超时 + 一类内置宿主保护超时

| 超时项 | 作用点 | 计时起点与触发机制 | 归因分类 |
| --- | --- | --- | --- |
| `phaseTimeoutSec` | `runPhase()`（`src/core/orchestrator.ts`） | **拿到 `Sandbox Slot` 之后**、调用 `createSession()` 与 `run()` 之前启动局部 `phaseTimeout = AbortController`（排队等槽时间不计入）。覆盖容器创建、`onSandboxReady` 与 Agent 运行全过程。 | **Spec 业务失败**（打 `needs-attention`） |
| `idleTimeoutSec` | Sandcastle `run({ idleTimeoutSeconds })` | 透传给 `@ai-hero/sandcastle`，连续无流式输出超过阈值时触发 `AgentIdleTimeoutError`。 | **基础设施故障**（单仓指数退避） |
| `gitRemoteTimeoutSec` | 宿主 `gitTransport()`（`src/git/clone.ts`） | 仅作用于远端 Git 命令（`fetch`、`ls-remote`、`push`），通过局部超时 `AbortSignal.any([signal, AbortSignal.timeout(...)])` 传给 `runCommand()`。 | **基础设施故障**（单仓指数退避） |
| `buildTimeoutSec` | `spawnDockerBuild()`（`src/sandbox/image.ts`） | 与外部 `signal` 组合局部超时信号，超时后向构建进程组发送 `SIGKILL` 并归还 `build` 槽位。 | **基础设施故障**（单仓指数退避） |
| 宿主短 Docker 控制超时（内置 `60s`） | `dockerCommand` / `execDocker`（`src/sandbox/docker.ts`、`image.ts`） | 作用于 `docker info`、`image inspect`、`ps`、`run -d`、`rm -f`、`exec mkdir/chown`、`cp` 等宿主控制命令；不暴露额外配置字段。 | **基础设施故障**（单仓指数退避；`rm -f` 超时走既有槽位隔离） |

### 3.2 `phaseTimeoutSec` 触发时的精细行为

- **局部取消信号**：在 `runPhase()` 内使用 `phaseSignal = AbortSignal.any([signal, timeoutController.signal])`（若外部无 `signal` 则直接使用 `timeoutController.signal`）传给 Sandcastle `run()`。
- **容器清理与槽位归还**：超时仅终止该 **Phase** 的容器，不中止外部 `signal` 或 **Daemon**；容器在 `finally` 中正常关闭销毁后，正常释放 `Sandbox Slot`（仅在清理本身失败时才触发既有槽位隔离）。
- **干净提交回收**：`withPhaseRepository()` 的异常分支照常校验 `.phase-*` 暂存仓，若超时前 Agent 已产出合法、干净且未改写基线的提交，依然回收至对应 worktree 分支供后续续跑复用。
- **可观测事件语义**：抛出明确带时长信息的业务错误（例如 `Phase <runId> 超出最大执行时长（3600s）。`），`phase.failed` 事件中 **`aborted: false`**（严格区别于 `SIGTERM` / `ctl abort` / `Drain` 的 `aborted: true`）。

---

## 4. 无特权容器资源配额与 OOM 诊断

### 4.1 `docker run` 参数注入（`src/sandbox/docker.ts`）

`UnprivilegedDockerOptions` 新增 `resources: ResolvedSandboxResources`：

```ts
export type ResolvedSandboxResources = Readonly<{
  memoryMb: number;
  memorySwapMb: number;
  cpus: number;
  pidsLimit: number;
}>;
```

在 `createUnprivilegedDockerProvider()` 的 `docker run` 参数列表中（[`docker.ts:281-299`](../../src/sandbox/docker.ts#L281-L299)）固定注入：

```text
--memory=<memoryMb>m
--memory-swap=<memorySwapMb>m
--cpus=<cpus>
--pids-limit=<pidsLimit>
```

- 保持 [ADR-0005](../adr/0005-unprivileged-single-container-sandbox-and-pr-delivery-boundary.md) 无特权硬不变量不变（继续携带 `--user`、`--security-opt=no-new-privileges`、`--pull=never`，无 `docker.sock`、无 `--network=host`）。
- 独立 `shgas-afk smoke`（带或不带 `--repo`）同样注入解析后的 `sandbox.resources`（无配置文件时使用默认保守配额），使冒烟验证直接覆盖宿主机 cgroup 配额兼容性。

### 4.2 容器 OOM 诊断与归因

- 当容器内进程触达 `--memory` 上限被 cgroup OOM Killer 终止时，通常表现为 `AgentError`（退出码 `137`）或 `docker exec` 退出码 `137`。
- 在 `runPhase()` 捕获非中止失败后、销毁容器前的 `finally` 之前（或容器 handle 关闭前），若本次执行失败且容器已创建，可做一次短超时（如 `5s`）的 `docker inspect --format '{{.State.OOMKilled}}'` 探查（探查失败静默忽略，不覆盖原始错误）：
  - 若 `OOMKilled === true`，将错误包装为可读的业务错误并注明当前 `memoryMb` 配额（例如 `沙箱容器触发内存上限 OOM（当前限制 4096 MiB），请检查内存占用或在 Control-Plane Config 中调大 sandbox.resources.memoryMb。`）。
  - **归因**：容器 OOM 严格归为 **Spec 业务失败**（打 `needs-attention`），绝不进入自动退避无限重试。

---

## 5. Codex / 运行时瞬时故障归因契约

### 5.1 统一错误分类器（建议位于 `src/core/errors.ts` 或 `src/sandbox/errors.ts`）

在 `runPhase()` 捕获 `run()` 抛出的错误时（且排除外部 `signal` / `drainSignal` 与局部 `phaseTimeoutSec`），按以下**保守白名单**判定是否包装为 `InfrastructureError`：

| 错误来源 | 判定条件 | 分类结果 | 处理动作 |
| --- | --- | --- | --- |
| 局部 `phaseTimeoutSec` 超时 | `timeoutController.signal.aborted` | **Spec 业务失败** | 回收干净提交 → `forge.pauseSpec()`（`needs-attention`） |
| 容器创建/销毁/Auth 暂存失败 | 已有 `setupError` / `finally` cleanup | **基础设施故障** | `InfrastructureError` → 单仓指数退避（清理失败额外隔离槽位） |
| Sandcastle 底座 TaggedError | `_tag` 属于 `ContainerStartTimeoutError`、`GitSetupTimeoutError`、`SyncInTimeoutError`、`CopyToWorktreeTimeoutError`、`CommitCollectionTimeoutError`、`MergeToHostTimeoutError`、`WorktreeTimeoutError`、`ExecError` | **基础设施故障** | `InfrastructureError` → 单仓指数退避 |
| Agent 空闲挂起 | `_tag === "AgentIdleTimeoutError"` | **基础设施故障** | `InfrastructureError` → 单仓指数退避 |
| `onSandboxReady` 钩子失败/超时 | `_tag === "HookTimeoutError"` 或钩子退出非零 | **Spec 业务失败** | `forge.pauseSpec()`（`needs-attention`） |
| Codex `AgentError`（上游/网络/认证白名单） | `_tag === "AgentError"`（且未检测到容器 `OOMKilled`），错误文本匹配保守特征集合（见 §5.2） | **基础设施故障** | `InfrastructureError` → 单仓指数退避 |
| 其他所有 `AgentError` / 缺少 `<promise>COMPLETE</promise>` / Git 历史违约 / 脏工作树 | 不命中以上白名单 | **Spec 业务失败** | `forge.pauseSpec()`（`needs-attention`） |

### 5.2 `AgentError` 上游/网络/认证保守特征白名单

仅匹配明确属于供应商 API 限流、服务端异常、传输层断连或认证失效的模式（大小写不敏感），避免误匹配代码编译或单测日志：

1. **上游限流 / 配额**：`/\b429\b/`、`too many requests`、`rate[ _-]?limit`、`usage limit`、`quota exceeded`；
2. **上游服务端 5xx / 过载**：`/\b50[0234]\b/`、`status(?: code)?\s*[:=]?\s*5\d\d`、`bad gateway`、`service unavailable`、`gateway timeout`、`internal server error`、`overloaded`；
3. **网络传输与流中断**：`ECONNRESET`、`ECONNREFUSED`、`ETIMEDOUT`、`EPIPE`、`EAI_AGAIN`、`ENOTFOUND`、`socket hang up`、`network error`、`stream disconnected`、`connection (?:reset|closed|refused|timed out)`、`tls handshake timeout`；
4. **Codex 认证失效**：`/\b401\b/`、`invalid[ _-]?api[ _-]?key`、`incorrect api key`、`unauthorized`、`authentication failed`、`token (?:expired|revoked|invalid)`、`refresh token`。

> **防误判约束**：只检查 `AgentError` 的错误摘要/stderr/stream error 部分（Sandcastle 仅将 stderr 或最后 20 行与 `turn.failed` 的 `streamError` 写入 `AgentError.message`），不扫描完整 Agent 对话正文；且 `OOMKilled === true` 优先级高于文本白名单，始终判为业务失败。

### 5.3 Daemon 与独立 CLI 的行为一致性

- **Daemon 模式（`throwInfrastructureErrors: true`）**：`InfrastructureError` 跳过 `forge.pauseSpec()`，向上抛给 `Reconciler.recordFailure()`，触发该仓库既有内存指数退避（`baseBackoffSec` → `maxBackoffSec`），绝不给健康 **Spec** 打 `needs-attention`。
- **独立 CLI 模式（`shgas-afk run`）**：沿用现有契约（`throwInfrastructureErrors` 默认不开启或由调用方控制）；当未开启 Daemon 退避时，CLI 单次运行应直接以非零退出码返回错误并保留现场，同样不误把明确基础设施故障当作 Spec 业务失败打 `needs-attention`（建议在 `runRepo()` 中也启用基础设施错误识别，使 CLI 遇到 429/5xx 时直接退出报错而非污染议题标签）。

---

## 6. PR 交付提交点、停机宽限与 Best-Effort 收尾

### 6.1 新的固定交付顺序（取代 `milestone-1.md` §5.2 第 5 步）

在 `reviewAndDeliver()`（`src/core/orchestrator.ts`）中调整为严格两段式收尾：

```text
阶段 A：交付提交前（可中止、失败按原语义处理）
  1. 复核 Spec 仍获授权且存在归属当前 Spec 的已集成子票；
  2. 若存在同分支 Open PR，校验 state === "OPEN" 且 headRefOid 为 finalSha 祖先；
  3. 非强制推送精确提交 pushExactSha(branch, finalSha) 并经 ls-remote 核验；
  4. 调用 forge.upsertPullRequest(...) 创建或复用 PR。

================ [PR 已被 Forge 接受：进入提交点宽限窗口] ================

阶段 B：交付提交点（在 shutdownTimeoutSec 内优先完成，不因 SIGTERM/SIGINT 中断）
  5. 调用 forge.findOpenPullRequest(...) 校验 PR 处于 OPEN 且 headRefOid === finalSha；
  6. 立即调用 forge.removeReadyLabel(spec.number) 摘除父 Spec 的 ready-for-agent。

================ [交付提交点完成：Spec 正式判定为 delivered] ================

阶段 C：Best-Effort 收尾清理（失败不回滚、不标失败、不打 needs-attention）
  7. 若未处于硬停机（!signal?.aborted），逐项执行以下清理，每项独立 try/catch：
     a. 清理已集成 Ticket 的本地 worktree 与 CAS 删除对应 Ticket 分支；
     b. 逐个移除已集成 Ticket 的 ready-for-agent 标签；
     c. 非强制移除 Spec worktree（保留本地 Integration Branch ref）。
  8. 任意第 7 步子项失败时，发出 `spec.delivery_cleanup_failed` 告警事件并继续执行其余子项；
  9. 返回 DeliveredSpec 并照常发出 `spec.delivered` 事件。
```

### 6.2 停机信号宽限细节

- **Forge 请求信号隔离**：在阶段 B（第 5–6 步），不再将外部 `signal`（`SIGTERM`/`SIGINT`）传递给 `findOpenPullRequest` 和 `removeReadyLabel(spec.number)`，而是改用独立短超时信号（例如沿用 `GitHubForgeAdapter` 既有单请求 `30s` 超时，或取 `min(15s, shutdownTimeoutSec / 2)`），确保正常 `SIGTERM` 在 PR 刚建好的一瞬间不会打断摘除父 Spec 标签，同时总耗时远低于 `shutdownTimeoutSec`（默认 `30s`）。
- **二次 `SIGINT` 强杀**：保持既有二段式信号处理不变（二次 `SIGINT` 立刻强退进程）。
- **阶段 B 本身失败**：如果第 5 步 PR 校验失败（业务不一致）或第 6 步摘父 Spec 标签遇到 Forge 基础设施错误，尚未越过提交点，按原有错误处理（基础设施错误抛给退避，业务校验错误暂停 Spec）。

### 6.3 新增告警事件（`src/core/events.ts`）

新增单条非致命观测事件，不破坏现有事件消费方与 SQLite 2 表结构：

```ts
| {
    type: "spec.delivery_cleanup_failed";
    ts: string;
    repoId: string;
    spec: number;
    step: "ticket_branch" | "ticket_label" | "spec_worktree";
    target: string;
    error: string;
  }
```

- `Reconciler` 与 Web 控制台/SSE 透传该事件到结构化日志（stdout / `journalctl`），不改变 `SpecRun.status === "delivered"`。

---

## 7. 涉及模块与验收清单

### 涉及改动模块

| 模块 | 职责变更 |
| --- | --- |
| `src/config/control-plane.ts` | 新增顶层 `timeouts`、`sandbox.resources` 与 `repos.<id>` 覆盖 Schema、默认值合并及交叉校验。 |
| `src/git/command.ts` / `src/git/clone.ts` | `gitTransport()` 接入 `gitRemoteTimeoutSec` 局部超时信号，超时映射为可识别的基础设施超时错误。 |
| `src/sandbox/image.ts` | `execDocker` 内置 `60s` 控制超时；`spawnDockerBuild()` 接入 `buildTimeoutSec` 局部超时并强杀构建进程组。 |
| `src/sandbox/docker.ts` / `src/sandbox/session.ts` | `dockerCommand` 内置 `60s` 控制超时；`docker run` 注入 `--memory` / `--memory-swap` / `--cpus` / `--pids-limit`；新增可选容器 `OOMKilled` 检查辅助。 |
| `src/core/errors.ts`（或并入 `orchestrator.ts`） | 集中实现 Sandcastle TaggedError、`AgentIdleTimeoutError`、`AgentError` 保守白名单与 `OOMKilled` 归因分类器。 |
| `src/core/events.ts` / `src/core/types.ts` | 扩展 `AfkOptions` 超时参数与 `spec.delivery_cleanup_failed` 告警事件。 |
| `src/core/orchestrator.ts` | 接入 `phaseTimeoutSec` 局部信号与 `idleTimeoutSeconds` 透传；接入运行时错误分类；重构 `reviewAndDeliver()` 交付提交点、宽限信号与 best-effort 清理。 |
| `src/forge/types.ts` / `src/forge/github.ts` | 支持在提交点宽限窗口以无外部 `SIGTERM` 中断的受控短超时调用 `findOpenPullRequest` 与 `removeReadyLabel`（如传入可选 `signal` 参数覆盖默认 adapter signal）。 |
| `src/daemon/reconciler.ts` / `src/cli/main.ts` / `src/cli/smoke.ts` | 透传解析后的 `timeouts` 与 `sandbox.resources` 到编排器、镜像构建、沙箱会话与 `smoke`。 |

### 验收清单

1. **静态与单元验证**：`bun run lint`、`bun run typecheck`、`bun test` 全部通过（严格遵守 `AGENTS.md` 的 Bun 异步测试硬约束）。
2. **契约与边界单测覆盖**：
   - **配置校验**：旧版无 `timeouts` / `sandbox` 的 `config.yaml` 向后兼容并落默认值；`idleTimeoutSec > phaseTimeoutSec`、`memorySwapMb < memoryMb`、非正数配额均被拒绝；单仓覆盖合并正确；
   - **超时归因**：`phaseTimeoutSec` 触发时仅中止当前 Phase、回收干净提交、`phase.failed` 为 `aborted: false`、打 `needs-attention` 且释放槽位；`gitRemoteTimeoutSec` / `buildTimeoutSec` / 宿主短 Docker 超时归基础设施退避、不打 `needs-attention`；
   - **容器配额**：`docker run` 精确拼接 `--memory`、`--memory-swap`、`--cpus`、`--pids-limit`（只读与可写均生效）；模拟 `OOMKilled=true` 归 Spec 业务失败且提示当前 `memoryMb`；
   - **运行时错误分类**：`AgentIdleTimeoutError`、Sandcastle 底座 TaggedError、Codex 429/5xx/断流/401 均不打 `needs-attention` 而进入单仓退避；`HookTimeoutError`、缺少 `<promise>COMPLETE</promise>` 与普通测试失败的 `AgentError` 仍立即打 `needs-attention`；
   - **交付提交点**：PR 校验通过后先调用 `removeReadyLabel(spec)` 再清理子票与 worktree；模拟清理 Ticket 分支 / 摘子票标签 / 删 Spec worktree 抛错时，仍返回 `DeliveredSpec`、发出 `spec.delivery_cleanup_failed`、不打 `needs-attention`；模拟 `upsertPullRequest` 刚返回即触发 `SIGTERM` 时，仍先完成 PR 校验与摘父 Spec 标签再结束。
3. **宿主机真实 Docker 冒烟**：`bun run smoke`（以及可选 `--repo`）在真实无特权 cgroup v2 容器下通过，确认新资源配额参数可正常启动并回收容器。
