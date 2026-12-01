---
status: accepted
---

# 控制面超时与容器配额边界、运行时瞬时故障归因与 PR 交付提交点

在无人值守多仓长期运行场景下，单个挂死的 **Phase**、失控的沙箱容器资源占用、上游模型服务瞬时波动或 PR 创建后收尾阶段的中断，分别会导致全局 **Sandbox Slot** 耗尽、宿主机 OOM、健康 **Spec** 被误打 `needs-attention` 或已交付 PR 被下轮重复评审修复。在延续 [ADR-0002](0002-two-layer-config-trust-boundary.md) 双层信任边界、[ADR-0005](0005-unprivileged-single-container-sandbox-and-pr-delivery-boundary.md) 无特权单容器与 PR 交付边界以及 [ADR-0006](0006-in-memory-runtime-state-and-loopback-control-plane.md) 无持久化调度状态的前提下，决定确立以下四项运行期稳健性契约：

1. **超时边界与容器资源配额由 Control-Plane Config 独占管辖**：单 **Phase** 总时长上限（`phaseTimeoutSec`，从拿到 **Sandbox Slot** 进入容器准备、就绪钩子与 Agent 执行起计时）、Agent 空闲超时（`idleTimeoutSec`）、宿主远端 Git 超时（`gitRemoteTimeoutSec`）、镜像构建超时（`buildTimeoutSec`）以及 **Sandbox Session** 容器资源配额（`memoryMb`、`memorySwapMb`、`cpus`、`pidsLimit`）均仅在 **Control-Plane Config** 声明（全局默认 + 可选 `repos.<id>` 覆盖），绝不开放给目标仓库的 **Repo Manifest**。所有只读与可写 **Sandbox Session** 默认启用保守硬配额（且默认禁用额外宿主机 swap）；`docker build` 仅受 `buildTimeoutSec` 约束，不施加硬内存上限；宿主侧短 Docker 控制命令内置固定 60s 保护超时。
2. **明确拆分 Spec 业务失败与运行时基础设施故障**：
   - 单 **Phase** wall-clock 总时长超时（`phaseTimeoutSec`）、容器 OOM、`onSandboxReady` 就绪钩子超时/失败（`HookTimeoutError`）、未输出独立完成标记、Git 历史违约及一般 `AgentError` 归为 **Spec 业务失败**（回收已产生的干净提交后立即打 `needs-attention` 暂停，避免死循环或坏钩子反复空烧 Token）；
   - 宿主远端 Git 超时、`docker build` / 短 Docker 控制命令超时、Sandcastle 底座超时/执行异常、`AgentIdleTimeoutError` 以及 `AgentError` 中保守白名单匹配的 Codex 上游瞬时/认证错误（429、5xx、网络连接重置/断流、401/认证失效）归为 **基础设施故障**，绝不打 `needs-attention`，统一并入现有单仓指数退避（不新增 Daemon 级全局 Codex 共享退避状态机）。
3. **以“PR 校验通过 + 摘除父 Spec `ready-for-agent`”为 PR 交付提交点**：更新 `milestone-1.md` §5.2 的旧收尾顺序——在非强制推送精确提交、`upsertPullRequest` 并校验远端 PR 为 `OPEN` 且 `headRefOid === finalSha` 后，**立即先摘除父 Spec 的 `ready-for-agent`**；一旦 `upsertPullRequest` 已被 **Forge** 接受，在 `shutdownTimeoutSec` 内优先完成校验与摘除父 **Spec** 标签再响应 `SIGTERM` / `SIGINT`（二次强杀除外）。提交点完成后，本次 **Spec** 在 **Forge** 侧即视为交付完成，后续移除已集成 **Ticket** 的 `ready-for-agent`、清理已合并 **Ticket** 分支与清理 Spec worktree 全部降级为 best-effort（失败仅发告警事件，不回滚、不将 **Spec** 标失败、也不打 `needs-attention`）。
4. **不基于本地状态或同 SHA Open PR 猜测人工意图**：极端断电（`SIGKILL`）或摘父标签 5xx 导致“PR 已建但父 **Spec** 仍留有 `ready-for-agent`”时，不引入本地已交付持久表，也不在重入时因 `HEAD === headRefOid` 自动跳过双轴评审与 `repair`，以免误跳过维护者主动重贴 `ready-for-agent` 发起的重跑。

## Considered Options

- **允许 Repo Manifest 声明超时与容器配额**：目标仓库可按需自调，但弱化了 [ADR-0002](0002-two-layer-config-trust-boundary.md) 对宿主机资源与槽位占用的控制面主权，存在误配拖垮同机多仓的风险。
- **为 Codex 429 引入与 `forgeBackoff` 对称的 Daemon 级全局共享退避**：可在多仓共用单一 Codex 账号限流时少撞几次墙，但增加了额外全局状态机与控制面接口复杂度；在保守单仓指数退避下已能迅速降频，保持核心调度模型极简。
- **将 `AgentIdleTimeoutError` 或 `HookTimeoutError` 全归为一类**：若将 `HookTimeoutError` 归入基础设施退避，目标仓写坏的 `onSandboxReady` 会反复重试；若将 `AgentIdleTimeoutError` 与 Codex 5xx/429 归入 Spec 业务失败，一次上游流中断就会把健康 **Spec** 永久挂起。
- **在本地 SQLite 持久化“已交付 PR”标记或在重入时自动跳过同 SHA PR 的评审**：违背 [ADR-0008](0008-disposable-sqlite-history-stateless-sse-and-loopback-console.md)“SQLite 仅作可抛弃观测索引”的原则，且无法区分崩溃遗留与维护者主动重跑。

## Consequences

- **Control-Plane Config** 100% 向后兼容旧配置文件：省略 `timeouts` 或 `sandbox.resources` 时自动启用保守默认值，独立 CLI（`shgas-afk run` / `build` / `smoke`）与常驻 **Daemon** 共享同一套超时与容器配额契约。
- `phaseTimeoutSec` 仅中止该 **Phase** 的局部超时 `AbortController`（事件 `phase.failed` 记为 `aborted: false`），不干扰同仓其余正常流程或全局 **Daemon**，且 `withPhaseRepository` 仍会尽力回收干净提交。
- 交付收尾阶段新增非致命清理告警事件（`spec.delivery_cleanup_failed`），已交付 **Spec** 不再因偶发清理失败或正常 `SIGTERM` 被下轮重复评审修复。
