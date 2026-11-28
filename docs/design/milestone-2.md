# Milestone 2 设计文档：多仓后台 Daemon、调度器与运行态存储

本文档沉淀 `$grill-with-docs` 讨论确认的 Milestone 2 具体设计，作为编码实施与验收的唯一基线。领域术语以 [`GLOSSARY.md`](../../GLOSSARY.md) 为准，关键架构决策见 [`docs/adr/`](../adr/)（特别是 [ADR-0006](../adr/0006-sqlite-non-authoritative-runtime-index-and-tiered-event-storage.md) 与 [ADR-0007](../adr/0007-global-sandbox-slot-gating-on-demand-repo-lock-and-shutdown-contract.md)）。

## 1. 目标与范围边界

### 纳入范围（In Scope）

- **常驻单进程 Daemon 与进程锁协同**：落地 `dataDir/daemon.lock` 排他锁与按需持有 `repos/<id>/repo.lock` 契约，支持 `shgas-afk daemon` 前台运行与 `systemd --user` 托管。
- **多仓错峰 Reconciler 与三层故障退避熔断**：支持多 `Managed Repository` 并发编排（单仓同时至多 1 个活跃 `Spec`）、启动错峰 + jitter 轮询、Spec 业务暂停 / Forge 限流与认证退避 / 仓库基础设施指数退避与熔断三层隔离。
- **全局 `Sandbox Slot` 并发池与惰性 `autoBuild` 门控**：在 `Sandbox Session` 边界做全局槽位门控（收敛阶段优先、同级跨仓轮转），并对 `autoBuild` 施加惰性触发、单构建并发与 `AbortSignal` 联动。
- **启动孤儿容器与崩溃现场自愈**：为全部沙箱容器写入结构化 Docker Label；Daemon 启动时精准回收本 `dataDir` 残留容器、清理 `dataDir/runtime/` 暂存目录与 `.phase-*` 临时目录，并将 SQLite 残留 `running` 记录收口为 `interrupted`，保留 `worktrees/spec-*` 与本地 `Integration Branch`。
- **`bun:sqlite` 非权威运行态索引与事件中心**：落地 `dataDir/state.db`（WAL 模式 + 增量迁移 + 保留裁剪）、内存有界 Ring Buffer、`phase.queued` 与 `spec.graph_updated` 事件扩展（为 Milestone 3 Web UI DAG 与日志流做好无破坏衔接）。
- **控制面 HTTP/SSE API、显式原子热重载与 `ctl` CLI**：基于 Bun 原生 `Bun.serve` 提供 `/api/*` REST 与 `/api/events` SSE 端点（默认 `127.0.0.1:4310`，非回环强制 Bearer Token 鉴权）、`SIGHUP` / API 显式原子热重载，以及 `shgas-afk ctl ...` 控制子命令与 `shgas-afk daemon print-systemd`。
- **完整停机与人工干预状态机**：明确实现并区分 `Trigger`、`Repo Pause` / `Resume`、`Drain`（单仓/全局软停）、`Abort`（强停）与 `SIGTERM`（全局快速 Abort 停机）。

### 明确不纳入（Out of Scope，见 Roadmap）

- 内置 Web 控制面板前端界面与 `shgas-iam` 旧 `.sandcastle/*.ts` 拆除（Milestone 3）。
- `GiteaForgeAdapter` 实现（Milestone 4）。
- Webhook 驱动即时触发、IM 主动通知、外部 OTLP/Prometheus 集成（Later）。
- 任何突破无特权单容器沙箱或 PR 交付收尾边界的功能（受 [ADR-0005](../adr/0005-unprivileged-single-container-sandbox-and-pr-delivery-boundary.md) 约束）。

---

## 2. 模块边界与目录结构

在 Milestone 1 源码基础上增量扩展，不破坏既有单次 CLI（`check` / `build` / `smoke` / `run` / `export-branch`）与核心编排边界：

```text
shgas-afk/
├── deploy/
│   └── systemd/
│       └── shgas-afk.service        # systemd --user 参考模板
└── src/
    ├── config/
    │   └── control-plane.ts         # 扩展可选 daemon 段与 repos.<id>.enabled / pollIntervalSec、resolveDaemonDataPaths
    ├── core/
    │   ├── events.ts                # 扩展 phase.queued / spec.graph_updated / daemon.* / repo.* / forge.* 事件
    │   ├── types.ts                 # AfkOptions 新增 drainSignal，StoppedSpec 新增 "drained"
    │   └── orchestrator.ts          # 接入 drainSignal 软停边界、spec.graph_updated 快照与快速本地合并
    ├── forge/
    │   ├── types.ts                 # 导出结构化 ForgeError（rate_limit / auth / transient / client）与限流快照
    │   └── github.ts                # 抛出结构化 ForgeError 并暴露最新 RateLimit 状态
    ├── sandbox/
    │   ├── codex.ts                 # stageCodexAuth 支持可选 stagingRoot（Daemon 落于 dataDir/runtime/）
    │   ├── docker.ts                # 支持注入结构化 Docker Labels，提供按 Label 扫描/回收辅助函数
    │   ├── image.ts                 # buildSandboxImage / ensureSandboxImage 支持 AbortSignal
    │   └── session.ts               # 透传 containerLabels、stagingRoot 与槽位获取前后钩子
    ├── daemon/
    │   ├── index.ts                 # Daemon 模块统一导出
    │   ├── daemon.ts                # 顶层生命周期：daemon.lock、启动自愈、组件装配、SIGHUP/SIGTERM/Drain 协调
    │   ├── slots.ts                 # 全局 Sandbox Slot 信号量（优先级 + 跨仓轮转）与单并发镜像构建门控
    │   ├── recovery.ts              # 启动孤儿容器、.phase-* 临时目录、runtime/ 认证目录与 SQLite 崩溃态自愈
    │   ├── store.ts                 # bun:sqlite（WAL、schema_migrations、5 表 CRUD、指标汇总、保留裁剪）
    │   ├── event-hub.ts             # SQLite 落库过滤、每 runId 内存 Ring Buffer 与 SSE 订阅广播
    │   ├── reconciler.ts            # 多仓错峰调度循环、三层退避熔断、按需 repo.lock、单仓/全局 Drain 与 Abort
    │   ├── http.ts                  # 原生 Bun.serve 路由、Bearer 鉴权（timingSafeEqual）、REST 与 SSE 端点
    │   └── systemd.ts               # systemd --user unit 模板渲染与路径校验
    ├── cli/
    │   ├── main.ts                  # 新增 daemon [print-systemd] 与 ctl 分发
    │   └── ctl.ts                   # shgas-afk ctl HTTP/SSE 客户端与人类可读 / --json 输出
    └── __tests__/
        ├── daemon-store.test.ts     # SQLite 迁移、查询、裁剪与损坏/重建无损边界
        ├── daemon-slots.test.ts     # Sandbox Slot 优先级、跨仓轮转、中断取消与单构建门控
        ├── daemon-recovery.test.ts  # Label 定向孤儿清理、不误杀其他实例/活 CLI、保留 spec worktree
        ├── daemon-reconciler.test.ts # 错峰调度、三层熔断退避、Drain/Abort/Reload 完整状态转换
        └── daemon-http-ctl.test.ts  # 回环免鉴权、非回环强鉴权、SSE Last-Event-ID 续传与 ctl 集成
```

---

## 3. 宿主机数据目录布局扩展

沿用 `$XDG_DATA_HOME/shgas-afk`（或 `Control-Plane Config` 的 `dataDir`），新增 Daemon 级运行时文件与目录：

```text
~/.local/share/shgas-afk/
├── daemon.lock                      # Daemon 进程排他锁（flock），保证单 dataDir 仅一个 Daemon
├── state.db                         # bun:sqlite 运行态索引（WAL 模式：state.db-wal / state.db-shm）
├── runtime/                         # 0700 权限；Daemon 模式下的短命暂存根目录
│   └── codex-auth-<rand>/           # 单向只读 Codex auth.json 暂存副本（0600），随会话销毁或启动自愈回收
├── caches/
│   └── pnpm-store/
└── repos/
    └── <repo-id>/
        ├── repo.lock                # 按需获取：仅在 sync / reconcile / Spec Run 活跃期间持有
        ├── repo/                    # 非 bare 克隆（Trusted Baseline detached HEAD）
        ├── worktrees/
        │   ├── spec-<N>/            # Spec Integration Branch worktree（崩溃自愈绝不删除）
        │   ├── ticket-<N>/
        │   └── .phase-<runId>/      # 可写 Phase 独立暂存仓（崩溃自愈可安全清理）
        ├── caches/
        └── logs/
            └── <runId>.log          # 单 Phase 完整 Agent 日志（受 retention.maxLogFilesPerRepo 滚动清理）
```

---

## 4. `Control-Plane Config` 扩展契约

所有新增字段均带默认值，**100% 向后兼容 Milestone 1 的 `config.yaml`**（仍通过 `Bun.YAML.parse` + Zod `.strict()` 强校验）：

```yaml
version: 1
dataDir: ~/.local/share/shgas-afk

# 新增：可选 Daemon 配置块（省略时全部采用默认值）
daemon:
  bind: 127.0.0.1                    # 默认仅绑定本地回环
  port: 4310                         # 默认 4310
  # 当 bind 非回环地址（非 127.0.0.1 / ::1 / localhost）时，auth 强制必填，否则拒绝启动
  # auth:
  #   tokenEnv: SHGAS_AFK_DAEMON_TOKEN
  #   # 或 tokenFile: ~/.config/shgas-afk/secrets/daemon.token（不支持 tokenCommand）
  maxConcurrentSandboxes: 4          # 全局 Sandbox Slot 上限（正整数）
  pollIntervalSec: 60                # 全局默认巡检周期（秒，>= 10）
  shutdownTimeoutSec: 30             # SIGTERM 优雅等待容器清理上限（秒，>= 5）
  streamBufferSize: 500              # 每个活跃/近期 runId 内存 Ring Buffer 条数上限
  circuitBreaker:
    failureThreshold: 5              # 连续基础设施失败达到阈值进入仓库级 circuit-open
    baseBackoffSec: 30               # 初始退避秒数
    maxBackoffSec: 900               # 最大退避秒数（15 分钟）
  retention:
    maxDays: 30                      # SQLite 历史 runs/events 与日志文件最长保留天数
    maxEvents: 100000                # SQLite events 表最大保留行数
    maxLogFilesPerRepo: 200          # 单仓 logs/ 目录最多保留日志文件数

repos:
  shgas-iam:
    forge: github-main
    repository: cyy1998/shgas-iam
    gitUrl: git@github.com:cyy1998/shgas-iam.git
    enabled: true                    # 新增（默认 true）；false 时不参与自动巡检，热重载置为 false 触发单仓 Drain
    # pollIntervalSec: 120           # 新增（可选，>= 10），覆盖全局 pollIntervalSec
    # ... 其余字段与 Milestone 1 保持一致
```

### 校验与热重载规则

- **非回环监听硬门禁**：通过地址归一化判断 `bind` 是否严格属于回环地址（`127.0.0.1`、`::1`、`localhost`）；一旦绑定非回环地址（包括 `0.0.0.0`、`::`、局域网或 Tailscale IP）且未配置 `daemon.auth`，配置校验与 Daemon 启动立即失败。
- **凭据禁明文**：`daemon.auth` 仅接受 `tokenEnv` 或 `tokenFile`（单选其一），绝不在 YAML 中写明文 Token；同时将 `daemon.auth.tokenEnv` 自动并入 `forbiddenEnvKeys`，防止透传进任何沙箱。
- **显式原子热重载（`SIGHUP` / `POST /api/daemon/reload` / `ctl reload`）**：
  1. 重新读取并经 Zod 完整校验 `config.yaml`；若解析或校验失败，原子拒绝并保持旧配置不变，同时记录 `daemon.reload_failed` 事件并返回错误详情。
  2. 不可在线切换的进程级字段（`dataDir`、`daemon.bind`、`daemon.port`）若发生变更，拒绝本次热重载并提示需重启 Daemon。
  3. 其余变更即时平滑生效：
     - 新增且 `enabled: true` 的仓库立即纳入 Reconciler 错峰调度；
     - 已移除或改为 `enabled: false` 的仓库：若正在执行 `Spec Run`，自动触发单仓 `Drain`（等在途 `Phase` 结束后移出调度）；若空闲则立即移出调度；
     - `maxConcurrentSandboxes`、`pollIntervalSec`、`circuitBreaker`、`retention`、`defaultRoles`、`daemon.auth` 立即对后续请求/调度生效。

---

## 5. 并发调度、锁协同与故障隔离模型

### 5.1 锁边界（[ADR-0007](../adr/0007-global-sandbox-slot-gating-on-demand-repo-lock-and-shutdown-contract.md)）

- **Daemon 排他锁**：启动时通过现有 Linux `flock(2)` 原语获取 `dataDir/daemon.lock`，存活期间全程持有，防止同 `dataDir` 启动多个 Daemon。
- **仓库按需锁**：Daemon 在单仓 Reconciler 周期开始（sync `Trusted Baseline` / 检查 Ready `Spec` / 执行 `Spec Run`）时尝试非阻塞获取 `repos/<id>/repo.lock`：
  - 若该仓正被独立 CLI（如 `shgas-afk run`、`build`、`smoke`）锁定，则本次巡检记录 `repo.lock_busy` 信息日志并**温和跳过到下个周期**（**不计入**基础设施失败次数，不触发退避熔断）；
  - 巡检无 Ready `Spec` 或当前 `Spec Run` 结束时立即释放 `repo.lock`，保证空闲仓随时可执行本地运维与 `export-branch`。

### 5.2 全局 `Sandbox Slot` 池与 `autoBuild` 门控

```ts
export type SlotPriority = "converge" | "implement" | "build";

export interface SandboxSlotPool {
  acquire(req: {
    repoId: string;
    priority: SlotPriority;
    signal?: AbortSignal;
    onQueued?: () => void;
  }): Promise<{ release(): void }>;
  setCapacity(maxSlots: number): void;
  stats(): { used: number; max: number; queued: number; building: boolean };
}
```

- **槽位获取点**：包裹在 `SessionFactory` 内、实际调用 `createDockerProvider(...).create(...)` 之前申请，在容器 `close()` 与临时认证目录 `cleanup()` 完成后于 `finally` 归还。
- **优先级与防饥饿**：
  1. `converge`（`merge`、`review-standards`、`review-spec`、`repair`）严格优先于 `implement` 与 `build`；
  2. 同优先级队列按 `repoId` 轮转（round-robin），确保单仓 4 票并发不会长期阻塞其他仓库；
  3. 等待队列支持 `AbortSignal` 与 `drainSignal`：一旦触发取消或软停，立即从等待队列移除并释放承诺，不启动容器。
- **惰性 `autoBuild` 门控**：
  - 仅在 `listReadySpecs()` 确认存在待执行 `Spec` 后、启动 `Spec Run` 前检查 `Trusted Baseline` 的镜像哈希；
  - 若 `repo.autoBuild: true` 且需重建镜像，先申请全局 **单并发构建锁（`maxBuilds = 1`）+ 1 个 `Sandbox Slot`**（priority `build`），并将运行 `AbortSignal` 透传给 `docker build`，确保停机时能及时中断构建。

### 5.3 三层故障退避与熔断

为让调度层精确区分故障类别，`src/forge/types.ts` 定义统一结构化错误：

```ts
export type ForgeErrorKind = "rate_limit" | "auth" | "transient" | "client";

export class ForgeError extends Error {
  constructor(
    message: string,
    readonly details: {
      kind: ForgeErrorKind;
      status?: number;
      rateLimitRemaining?: number;
      rateLimitResetAt?: string;
      retryAfterAt?: string;
    },
    options?: ErrorOptions,
  ) { ... }
}
```

调度器按三层严格隔离处理：

| 故障层级 | 典型触发条件 | 处理动作 | 恢复条件 |
| --- | --- | --- | --- |
| **1. Spec 业务失败** | Ticket 实施失败、Merger 冲突失败、双轴评审/修复失败、`Repo Manifest` 校验失败、分支/PR 祖先核验失败 | 沿用 M1 语义：对该 `Spec` 调用 `forge.pauseSpec`（打 `needs-attention` + 评论），标记 `spec_runs.status = 'paused'`；**不递增仓库基础设施失败计数** | 人工处理后在 Forge 移除 `needs-attention` |
| **2. Forge 限流 / 认证故障** | `ForgeError.kind === "rate_limit"`（HTTP 429 或 `x-ratelimit-remaining === 0`）、`kind === "auth"`（HTTP 401/403 凭据失效） | 写入 `forge_states` 并暂停**该 Forge 下所有仓库**的自动巡检：限流精确退避到 `retryAfterAt ?? rateLimitResetAt`（兜底 `baseBackoffSec`）；认证失效进入 `circuit_state = 'open'` 并按指数退避探测（上限 `30m`） | 到达重置时间自动恢复，或人工 `trigger` 强制重检成功即复位 |
| **3. 仓库 / 基础设施连续故障** | `git fetch`/网络超时、镜像缺失且 `autoBuild: false`、Docker Daemon 不可达、Codex 认证文件不可读、`ForgeError.kind === "transient"`（5xx） | 递增 `repo_states.consecutive_failures`，计算指数退避 `min(baseBackoffSec * 2^(n-1), maxBackoffSec)`；当 `n >= failureThreshold`（默认 5）置 `circuit_state = 'open'` 停止自动轮询 | 未熔断时到期自动重试并成功即归零；已熔断时由人工 `ctl resume` / `ctl trigger` 复位并立即重检 |

---

## 6. 人工干预、Drain 边界与停机自愈契约

### 6.1 五类控制与停机动作

| 动作 | 作用范围 | 持久化 | 行为与边界 |
| --- | --- | --- | --- |
| **Trigger** | 单仓（可选 `--spec <N>`）或全仓 | 否 | 立即清除目标仓的退避/熔断态并唤醒一次巡检；若仓库处于 `Repo Pause` 则返回 `409 Conflict` 提示先执行 `resume`，保持语义正交 |
| **Repo Pause / Resume** | 单仓 | 是（`repo_states.paused`） | `pause` 阻止该仓后续派发新 `Spec`，已在途 `Spec Run` 默认继续完成，绝不修改 Forge 标签；`resume` 解除暂停与熔断并重置退避，随即触发一次巡检 |
| **Drain（软停）** | 单仓 或 全局 Daemon | 单仓结束后落库为 `Repo Pause` | 立即向在途 `Spec Run` 发出 `drainSignal.abort()`：停止派发新 `Spec` / `Ticket` / `Phase`；等待当前在途 `Phase` 自然结束；**绝不打 `needs-attention`** |
| **Abort（强停）** | 单仓在途 `Spec Run` | 否 | 立即触发该 `Spec Run` 的硬 `AbortController.abort()`，中止在途 `Sandbox Session` 并回收容器与暂存认证；**绝不打 `needs-attention`**；结束后该仓自动转入 `Repo Pause`（原因 `aborted_by_operator`），避免下轮巡检立刻重拉 |
| **`SIGTERM` / `SIGINT`** | 全局 Daemon | 否 | 首次信号：停止 HTTP 接受新写操作与 Reconciler 派发，立即向所有在途 `Spec Run` 触发硬 `AbortController.abort()`，在 `shutdownTimeoutSec`（默认 `30s`）内等待容器销毁、临时目录清理与 `state.db` 收口写入，退出码 `143`（SIGTERM）/ `130`（SIGINT）；二次 `SIGINT` 立即强制退出 |

> 注：为避免操作意外，对处于 `Repo Pause` 的仓库调用 `trigger` 返回明确状态提示（需先 `resume`）；单仓 `Abort` 同样在收尾后转入 `Repo Pause`（与单仓 `Drain` 一致），避免运维刚强停某个 Spec，60 秒后 Reconciler 又自动拉起。

### 6.2 `Drain` 细化边界规则

1. **在途 Ticket 干净快速本地合并**：`implement` `Phase` 在 `drainSignal` 已触发后自然完成且工作树干净时，宿主仍执行无沙箱的本地 `git merge --no-ff`（将成果落入 `Integration Branch` 与 `Sandcastle-Ticket` trailer）；若合并产生冲突需要启动 `merge` 沙箱，则跳过启动并安全收敛，保留票分支供下次续跑。
2. **跳过后续阶段**：在途 `Phase` 全部收敛后，若 `drainSignal.aborted`，跳过新的 Ticket 派发、双轴评审与 `repair`，`runAfk` 返回 `stopped: [{ spec, reason: "drained" }]`，保留 `ready-for-agent` 与 `worktrees/spec-*`。
3. **单仓 vs 全局收敛稳态**：
   - **单仓 `Drain`**：在途工作收敛后自动置该仓为 `Repo Pause`（`pause_reason = "drained"`），需人工 `ctl resume` 恢复调度。
   - **全局 `daemon drain`**：默认等所有仓库收敛完成后关闭 HTTP 服务、释放 `daemon.lock` 并以 **退出码 `0`** 优雅退出（配合 systemd `Restart=on-failure` 不会自动重启）；传入 `{ hold: true }`（`ctl drain --hold`）时则将全部仓库置为 `Repo Pause` 并保持 Daemon 与 HTTP/Web UI 在线。

### 6.3 启动孤儿容器与崩溃态自愈（`src/daemon/recovery.ts`）

所有由 `shgas-afk` 创建的 Docker 容器统一携带只读元数据标签：

```text
shgas-afk.managed=true
shgas-afk.data-dir-hash=<sha256(realpath(dataDir)).slice(0, 16)>
shgas-afk.owner=daemon | cli
shgas-afk.owner-pid=<process.pid>
shgas-afk.repo=<repoId>
shgas-afk.run-id=<runId>
```

Daemon 拿到 `daemon.lock` 后、启动 Reconciler 前执行一次同步自愈：

1. **孤儿容器回收**：执行 `docker ps -a --filter label=shgas-afk.managed=true --filter label=shgas-afk.data-dir-hash=<hash> --format ...`，仅回收满足 `owner=daemon` **或** `owner-pid` 进程已不存在（经 `process.kill(pid, 0)` 判死）的容器，执行 `docker rm -f`；绝不触碰其他 `dataDir` 或存活的独立 CLI / `smoke` 容器。
2. **暂存目录清理**：
   - 清空 `dataDir/runtime/codex-auth-*` 中全部残留的 Daemon 认证暂存目录；
   - 扫描各已注册仓库的 `worktrees/`，删除残留的 `.phase-*` 独立暂存仓目录（先确认未绑定活跃容器）；
   - **严禁**删除 `worktrees/spec-*`、`worktrees/ticket-*` 或本地分支 ref，完整保留 Git 断点现场。
3. **SQLite 残留态收口**：将 `spec_runs` 与 `phase_runs` 中仍处于 `running` / `queued` 的记录统一更新为 `status = 'interrupted'`（`finished_at = now`，原因 `daemon_crash_recovered`），并写入一条 `daemon.recovered` 审计事件（记录清理容器数、暂存目录数与收口记录数）。

---

## 7. SQLite 运行态存储与事件中心（`state.db`）

### 7.1 连接与迁移策略

- 文件路径：`dataDir/state.db`，启用 `PRAGMA journal_mode = WAL`、`PRAGMA synchronous = NORMAL`、`PRAGMA busy_timeout = 5000`、`PRAGMA foreign_keys = ON`。
- 纯手写增量迁移表 `schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`，在事务内按版本号顺序执行 DDL，无 ORM 依赖。

### 7.2 核心表结构（Schema v1）

```sql
CREATE TABLE repo_states (
  repo_id TEXT PRIMARY KEY,
  paused INTEGER NOT NULL DEFAULT 0,
  pause_reason TEXT,
  draining INTEGER NOT NULL DEFAULT 0,
  circuit_state TEXT NOT NULL DEFAULT 'closed',    -- 'closed' | 'open'
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  backoff_until TEXT,
  last_error TEXT,
  last_reconciled_at TEXT,
  last_baseline_sha TEXT,
  active_spec_run_id TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE forge_states (
  forge_id TEXT PRIMARY KEY,
  rate_limit_remaining INTEGER,
  rate_limit_reset_at TEXT,
  backoff_until TEXT,
  circuit_state TEXT NOT NULL DEFAULT 'closed',    -- 'closed' | 'open'
  last_error TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE spec_runs (
  id TEXT PRIMARY KEY,                              -- UUID
  repo_id TEXT NOT NULL,
  spec_number INTEGER NOT NULL,
  title TEXT NOT NULL,
  branch TEXT NOT NULL,
  merge_base TEXT,
  status TEXT NOT NULL,                             -- 'running'|'delivered'|'paused'|'stopped'|'drained'|'interrupted'|'failed'
  pr_url TEXT,
  stop_reason TEXT,
  graph_json TEXT,                                  -- Spec/Ticket DAG 快照 JSON，直接服务 M3 Web UI
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX idx_spec_runs_repo_started ON spec_runs(repo_id, started_at DESC);
CREATE INDEX idx_spec_runs_status ON spec_runs(status);

CREATE TABLE phase_runs (
  run_id TEXT PRIMARY KEY,
  spec_run_id TEXT NOT NULL REFERENCES spec_runs(id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL,
  spec_number INTEGER NOT NULL,
  ticket_number INTEGER,
  phase TEXT NOT NULL,                              -- 'implement'|'merge'|'review-standards'|'review-spec'|'repair'
  role TEXT NOT NULL,
  readonly INTEGER NOT NULL,
  sandbox_id TEXT,
  status TEXT NOT NULL,                             -- 'queued'|'running'|'completed'|'failed'|'aborted'|'interrupted'
  duration_ms REAL,
  input_tokens INTEGER,
  cache_creation_input_tokens INTEGER,
  cache_read_input_tokens INTEGER,
  output_tokens INTEGER,
  context_window_tokens INTEGER,
  context_window_limit INTEGER,
  log_path TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX idx_phase_runs_spec_run ON phase_runs(spec_run_id, started_at ASC);

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,             -- 同时作为 SSE Last-Event-ID 游标
  ts TEXT NOT NULL,
  repo_id TEXT,
  spec_run_id TEXT,
  spec_number INTEGER,
  run_id TEXT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX idx_events_repo_id ON events(repo_id, id DESC);
CREATE INDEX idx_events_spec_run_id ON events(spec_run_id, id ASC);
CREATE INDEX idx_events_ts ON events(ts);
```

### 7.3 `RunEvent` 扩展与分级落库策略

在 [`src/core/events.ts`](../../src/core/events.ts) 增量补充事件类型：

- `spec.graph_updated`：`{ type: "spec.graph_updated", ts, repoId, spec, title, branch, tickets: Array<{ number, title, state, role, blockedBy: number[], status: "pending" | "ready" | "running" | "merged" | "failed" | "blocked" }> }`（在 `prepareIntegration` 与 `runTickets` 每次刷新/合并后发出，同时更新 `spec_runs.graph_json`）。
- `phase.queued`：`{ type: "phase.queued", ts, repoId, spec, ticket?, phase, role, runId, readonly }`（进入 `Sandbox Slot` 等待队列时发出）。
- 调度与控制面事件（由 Daemon 发出，统一走 `EventHub`）：`daemon.started`、`daemon.recovered`、`daemon.reloaded`、`daemon.reload_failed`、`daemon.draining`、`daemon.stopping`、`repo.paused`、`repo.resumed`、`repo.draining`、`repo.aborted`、`repo.backoff`、`repo.circuit_opened`、`forge.rate_limited`、`forge.circuit_opened`。

**分级落库与裁剪规则（[ADR-0006](../adr/0006-sqlite-non-authoritative-runtime-index-and-tiered-event-storage.md)）**：

- **写入 SQLite `events`**：所有非 `phase.agent_stream` 事件 + `phase.agent_stream` 中 `streamType === "toolCall"`（`toolArgs` 截断至 `512` 字符以防大载荷）。
- **仅走内存 Ring Buffer + 实时 SSE + `.log` 文件**：`phase.agent_stream` 中 `streamType === "text"`（每 `runId` 内存保留最近 `streamBufferSize` 条，活跃与最近完成的 `runId` 保留有界 LRU 窗口，如最近 20 个 `runId`）。
- **定时保留裁剪**：Daemon 每小时（以及启动完成后）执行一次轻量裁剪：按 `retention.maxDays` 清理过期 `spec_runs`（级联删 `phase_runs`）与 `events`，按 `retention.maxEvents` 裁剪超量旧事件，并按 `retention.maxLogFilesPerRepo` 与 `maxDays` 删除最旧的 `repos/<id>/logs/*.log`（永不删除当前活跃 `Phase` 正在写入的日志文件）。

---

## 8. HTTP REST + SSE API 与 `ctl` CLI 契约

### 8.1 安全与传输约定

- 基于 Bun 1.4.5 原生 `Bun.serve`，零新增运行时依赖。
- 当配置了 `daemon.auth` 时，除 `GET /api/health` 外所有 `/api/*` 请求必须携带 `Authorization: Bearer <token>`（服务端使用 `crypto.timingSafeEqual` 对等长哈希/字节做常量时间校验）；SSE 浏览器端若后续需要鉴权，可在 M3 同源托管下结合 cookie 或 header 方案扩展，M2 统一使用 `Authorization` header。
- 统一错误响应格式：`{ "error": { "code": "<machine_code>", "message": "<human_message>" } }`。

### 8.2 端点清单

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | 存活探针（免鉴权）：`{ ok: true, version, uptimeSec }` |
| `GET /api/status` | Daemon 总览：版本、PID、启动时间、draining/hold 状态、全局 `Sandbox Slot`（`used`/`max`/`queued`/`building`）、Forge 状态列表、托管仓库状态摘要 |
| `GET /api/repos` | 全部托管仓库配置摘要 + 运行态（含是否启用、是否暂停、退避/熔断、当前活跃 `Spec Run`） |
| `GET /api/repos/:repoId` | 单个仓库详情与最近若干条 `Spec Run` |
| `GET /api/runs` | 分页查询 `Spec Run` 列表（`?repo=&status=&limit=20&cursor=`） |
| `GET /api/runs/:specRunId` | 单个 `Spec Run` 详情，包含完整 `graph`（Ticket DAG）与按时间排序的 `phaseRuns`（含耗时、Token 与上下文窗口） |
| `GET /api/phases/:runId/log` | 读取指定 `Phase` 的磁盘日志文件（`?tailLines=200` 或 `?offset=0&limitBytes=65536`），严格校验 `runId` 对应 `log_path` 落在对应仓库 `logs/` 目录内防止路径遍历 |
| `GET /api/events` | SSE 实时流（`Content-Type: text/event-stream`）：支持 `?repo=&specRunId=&runId=&includeStream=true\|false` 与请求头 `Last-Event-ID` 续传。默认按游标补发 SQLite 持久化事件（若指定 `runId` 且 `includeStream=true` 再补发内存 Ring Buffer）。`replay=none` 仅推送订阅后到达的事件，适用于读取磁盘日志快照后的 `ctl logs --follow`。每 `15s` 发送 `: keepalive\n\n` |
| `POST /api/repos/:repoId/trigger` | 立即唤醒指定仓库巡检（可选 JSON body `{ spec?: number }` 定向执行单 Spec）；若仓库处于 `Repo Pause` 返回 `409`；若处于退避/熔断则清退避后立即探测 |
| `POST /api/repos/:repoId/pause` | 开启仓库级 `Repo Pause`（可选 `{ reason?: string }`），持久化至 SQLite |
| `POST /api/repos/:repoId/resume` | 解除 `Repo Pause` 并复位退避/熔断，随即唤醒一次巡检 |
| `POST /api/repos/:repoId/drain` | 启动单仓 `Drain`（收敛后自动转入 `Repo Pause`） |
| `POST /api/repos/:repoId/abort` | 强停单仓当前在途 `Spec Run`（触发硬 `AbortSignal`，不打 `needs-attention`，收尾后转入 `Repo Pause`） |
| `POST /api/daemon/drain` | 启动全局 `Drain`（可选 `{ hold?: boolean }`；默认收敛后退出码 `0` 退出，`hold: true` 则全仓暂停并保持在线） |
| `POST /api/daemon/reload` | 显式触发 `Control-Plane Config` 原子校验热重载 |

### 8.3 CLI 命令面扩展

保持 Milestone 1 全部顶层本地直跑命令不变，新增 `daemon` 与 `ctl`：

| 命令 | 行为 |
| --- | --- |
| `shgas-afk daemon [--config <path>]` | 前台启动后台编排 Daemon（供 `systemd --user` 托管） |
| `shgas-afk daemon print-systemd [--config <path>]` | 输出解析好当前绝对路径的 `systemd --user` unit 文件内容至 stdout |
| `shgas-afk ctl status [--json]` | 查看 Daemon 总览、全局 `Sandbox Slot`、Forge 与各仓状态 |
| `shgas-afk ctl repos [--json]` | 列出托管仓库详细运行态与退避/熔断状态 |
| `shgas-afk ctl runs [--repo <id>] [--status <status>] [--limit <N>] [--json]` | 查看历史与在途 `Spec Run` 列表（支持传入 `<specRunId>` 查看单条详情与 Phase/Token 统计） |
| `shgas-afk ctl logs --run <runId> [--tail <N>] [--follow]` | 查看单个 `Phase` 日志，`--follow` 叠加 SSE 实时跟踪 |
| `shgas-afk ctl events [--repo <id>] [--run <runId>] [--stream] [--json]` | 订阅实时 SSE 事件流（`--stream` 包含高频 `agent_stream` 文本） |
| `shgas-afk ctl trigger [--repo <id>] [--spec <N>]` | 立即触发指定仓库（或全部未暂停仓库）巡检 |
| `shgas-afk ctl pause --repo <id> [--reason <text>]` | 开启单仓 `Repo Pause` |
| `shgas-afk ctl resume --repo <id>` | 解除单仓 `Repo Pause` / 熔断并唤醒巡检 |
| `shgas-afk ctl drain [--repo <id>] [--hold]` | 单仓或全局 `Drain` 软停 |
| `shgas-afk ctl abort --repo <id>` | 强停单仓在途 `Spec Run` |
| `shgas-afk ctl reload` | 触发 Daemon 原子配置热重载 |

**`ctl` 连接发现**：默认读取 `--config` / `SHGAS_AFK_CONFIG` / `~/.config/shgas-afk/config.yaml` 中的 `daemon.bind`、`daemon.port` 与 `daemon.auth` 自动构造 URL 与 Bearer Token；同时支持 `--url <url>` / `SHGAS_AFK_URL` 与 `--token-env` 覆盖。

---

## 9. `systemd --user` 托管方案

仓库内提供标准参考模板 [`deploy/systemd/shgas-afk.service`](../../deploy/systemd/shgas-afk.service)，同时 `shgas-afk daemon print-systemd [--config <path>]` 按本机实际 `process.execPath`（Bun 绝对路径）、入口路径与配置路径输出即用 unit：

```ini
[Unit]
Description=shgas-afk multi-repository Sandcastle AFK orchestration daemon
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=%h
EnvironmentFile=-%h/.config/shgas-afk/daemon.env
ExecStart=/abs/path/to/bun /abs/path/to/shgas-afk/src/cli/main.ts daemon --config %h/.config/shgas-afk/config.yaml
ExecReload=/bin/kill -HUP $MAINPID
Restart=on-failure
RestartSec=5
TimeoutStopSec=35
KillMode=mixed
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
```

运维要点：
- **凭据注入**：推荐在 `config.yaml` 中使用 `tokenFile`（`0600` 权限独立密钥文件），或将 `GITHUB_TOKEN` / `CODEX_API_KEY` / `SHGAS_AFK_DAEMON_TOKEN` 写入 `0600` 权限的 `~/.config/shgas-afk/daemon.env`（`EnvironmentFile=-...` 允许缺省）。
- **注销后常驻**：长期无人值守需一次性启用 `loginctl enable-linger "$USER"`。
- **日常操作**：`systemctl --user enable --now shgas-afk`、`systemctl --user reload shgas-afk`（原子热重载）、`journalctl --user -u shgas-afk -f`。

---

## 10. 实施顺序与验收清单

建议按以下 6 步推进，每步补齐对应单元测试（遵循 `AGENTS.md` 中的 Bun 异步测试硬约束：真实 I/O Promise 先 `await` / `try-catch` 再做同步断言，禁止 `.resolves` / `.rejects` / async `toThrow`）：

1. **配置与底层可观测/可中断接口补齐**：
   - 扩展 `src/config/control-plane.ts`（`daemon` 段、`enabled`、`pollIntervalSec`、非回环强鉴权校验、`resolveDaemonDataPaths`）。
   - 扩展 `src/forge/{types,github}.ts`（抛出结构化 `ForgeError` 与限流信息）。
   - 扩展 `src/sandbox/{codex,docker,image,session}.ts`（容器 Label 注入与查询、`stagingRoot`、`autoBuild` `AbortSignal` 支持）。
   - 扩展 `src/core/{events,types,orchestrator}.ts`（`drainSignal` 软停 + 干净快速本地合并、`phase.queued`、`spec.graph_updated`）。
2. **`bun:sqlite` 运行态存储与事件中心**：
   - 实现 `src/daemon/store.ts`（WAL、迁移、5 表操作、分页/详情/指标查询、保留裁剪）与 `src/daemon/event-hub.ts`（分级落库、Ring Buffer、SSE 订阅广播与过滤）。
3. **全局 `Sandbox Slot` 池与启动自愈**：
   - 实现 `src/daemon/slots.ts`（`converge` 优先 + 跨仓轮转 + 取消唤醒 + 单并发构建锁）与 `src/daemon/recovery.ts`（Docker Label 精准清理、`dataDir/runtime/` 与 `.phase-*` 清理、SQLite `interrupted` 收口）。
4. **多仓错峰 Reconciler 与 Daemon 生命周期**：
   - 实现 `src/daemon/reconciler.ts`（错峰 + jitter、按需 `repo.lock`、三层退避熔断、惰性 `autoBuild`、`Trigger` / `Repo Pause` / `Resume` / `Drain` / `Abort`）与 `src/daemon/daemon.ts`（`daemon.lock`、启动自愈、`SIGHUP` 热重载、`SIGTERM` 快速 Abort 停机、定时保留裁剪）。
5. **HTTP/SSE 控制面、`ctl` CLI 与 `systemd --user`**：
   - 实现 `src/daemon/http.ts`（原生 `Bun.serve`、Bearer 常量时间鉴权、REST + SSE `Last-Event-ID` 与路径防遍历日志读取）、`src/daemon/systemd.ts`、`deploy/systemd/shgas-afk.service` 与 `src/cli/{ctl,main}.ts`。
6. **全量验证与实机冒烟**：
   - 全部通过 `bun test`、`bun run typecheck`、`bun run lint`；
   - 在真实 Docker 环境下验证：Daemon 启动孤儿容器自愈（不误杀其他标记容器）、多仓错峰运行与 `Sandbox Slot` 限流、`ctl status/runs/events/logs/trigger/pause/resume/drain/abort/reload` 端到端闭环，以及 `systemd --user` 启动/热重载/`SIGTERM` 秒级收尾验证。
