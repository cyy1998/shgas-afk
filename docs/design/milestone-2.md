# Milestone 2 设计文档：精简多仓后台 Daemon 与本地控制面

本文档定义 Milestone 2 的精简第一性原理设计（**方案 A**），聚焦核心目标：**将现有 AFK 编排工作流稳定后台常驻化**，把尚未存在消费方的 Web UI 数据库/SSE/远程鉴权明确推迟到 Milestone 3。领域术语以 [`GLOSSARY.md`](../../GLOSSARY.md) 为准，架构决策见 [ADR-0006](../adr/0006-in-memory-runtime-state-and-loopback-control-plane.md) 与 [ADR-0007](../adr/0007-exclusive-daemon-lock-sandbox-slots-and-shutdown-contract.md)。

---

## 1. 目标与范围边界

### 纳入范围（In Scope）

- **单进程常驻 Daemon 与 `daemon.lock` 独占契约**：通过 `dataDir/daemon.lock` 保证单 `dataDir` 独占执行权，提供 `shgas-afk daemon` 前台运行与 `shgas-afk daemon print-systemd` / `systemd --user` 托管。
- **多仓错峰 Reconciler 与轻量两类退避**：支持多 **Managed Repository** 并发巡检（每仓同时至多 1 个活跃 **Spec**）、启动错峰 + jitter 轮询；**Spec** 业务失败沿用 M1 语义打 `needs-attention`；**Forge** 限流（429）共享内存退避截止时间；仓库/基础设施失败采用单仓指数退避（成功即归零）。
- **全局 `Sandbox Slot` 并发池与不可变镜像绑定**：在 **Sandbox Session** 创建前做全局槽位门控（收敛阶段优先、同级跨仓轮转）、惰性 `autoBuild` 单并发构建门控（支持 `AbortSignal`），并在每个 **Spec Run** 中绑定校验通过的不可变 Docker `imageId`。
- **启动孤儿容器与暂存目录自愈**：所有托管容器统一注入结构化 Docker Label；**Daemon** 持有 `daemon.lock` 后启动前一次性清理本 `dataDir` 残留容器、`dataDir/runtime/codex-auth-*` 与各仓 `worktrees/.phase-*`，绝不删除 `worktrees/spec-*` 与本地 **Integration Branch**。
- **无数据库内存运行态 + `paused-repos.json` + 日志数量滚动**：运行态与近期 **Spec Run** 摘要驻留内存；仅将人工 **Repo Pause** 原子持久化到 `dataDir/paused-repos.json`；结构化事件写 stdout 交由 `journalctl` 托管；定时按 `maxLogFilesPerRepo` 清理已完成的最旧 `.log` 文件。
- **本地回环极简 JSON 控制面与 `ctl` CLI**：基于原生 `Bun.serve` 强制仅绑定回环地址（`127.0.0.1` / `::1` / `localhost`），暴露 6 个 JSON 端点与对应的 6 个 `shgas-afk ctl` 子命令（`status` / `trigger` / `pause` / `resume` / `abort` / `drain`）。
- **清晰的双模式停机契约**：全局 **Drain**（软停收敛后以退出码 `0` 退出）与 `SIGTERM` / `SIGINT`（限时硬中止、不打 `needs-attention`、真正退出前不释放 `daemon.lock`）。

### 明确不纳入（Out of Scope）

- **推迟到 Milestone 3（随 Web UI 按实际需求引入）**：`bun:sqlite` 历史指标库、事件落库与保留裁剪、内存 Ring Buffer、SSE 实时流、`/api/phases/:runId/log` 远程日志分页接口、非回环监听与 Bearer Token 鉴权、Web 控制面板界面、`shgas-iam` 旧 `.sandcastle/*.ts` 拆除。
- **从常驻核心中主动裁剪**：`SIGHUP` 在线热重载（改 `config.yaml` 后重启 `systemd` 服务即可）、单仓 `Drain`、全局 `drain --hold`、三层熔断器与半开单探针、独立 CLI（`run`/`build`）与 **Daemon** 并发共享同一 `dataDir`。
- **Milestone 4 / Later**：`GiteaForgeAdapter`、Webhook、IM 通知、OTLP/Prometheus。
- 任何突破无特权单容器沙箱或 PR 交付收尾边界的改动（受 [ADR-0005](../adr/0005-unprivileged-single-container-sandbox-and-pr-delivery-boundary.md) 约束）。

---

## 2. 模块边界与目录结构

相比全量控制面设计，大幅收敛模块数量与职责，目标将 `src/daemon/` + `src/cli/ctl.ts` 控制在 **~800–1,000 行**以内：

```text
shgas-afk/
├── deploy/
│   └── systemd/
│       └── shgas-afk.service        # systemd --user 模板（无 ExecReload）
└── src/
    ├── config/
    │   └── control-plane.ts         # 扩展精简 daemon 段（仅回环 bind、并发/轮询/退避/停机/日志数）与 repos.<id>.enabled / pollIntervalSec
    ├── core/
    │   ├── events.ts                # 保持最小事件集（用于 stdout 结构化日志与活跃 Phase 跟踪）
    │   ├── types.ts                 # AfkOptions 新增 drainSignal，StoppedSpec 新增 "drained"
    │   └── orchestrator.ts          # 接入 drainSignal 软停边界、槽位获取/清理失败隔离、Forge 瞬时/限流错误不误挂 needs-attention
    ├── forge/
    │   ├── types.ts                 # 结构化 ForgeError（rate_limit / auth / transient / client）与限流快照
    │   └── github.ts                # 抛出结构化 ForgeError 并解析 Retry-After / X-RateLimit-Reset
    ├── sandbox/
    │   ├── codex.ts                 # stageCodexAuth 支持可选 stagingRoot（Daemon 落于 dataDir/runtime/）
    │   ├── docker.ts                # 注入结构化 Docker Labels，按 dataDir 哈希列出并强制移除容器
    │   ├── image.ts                 # checkSandboxImage / ensureSandboxImage 返回不可变 imageId 并支持 AbortSignal
    │   └── session.ts               # 透传 containerLabels 与 stagingRoot
    ├── daemon/
    │   ├── index.ts                 # 统一导出
    │   ├── daemon.ts                # 顶层生命周期：daemon.lock、启动自愈、组件装配、日志滚动、SIGTERM/SIGINT/Drain
    │   ├── slots.ts                 # 全局 Sandbox Slot 信号量（converge 优先 + 跨仓轮转 + 单并发 autoBuild 门控）
    │   ├── recovery.ts              # 启动孤儿容器清理、runtime/ 与 .phase-* 清理、已完成日志数量裁剪
    │   ├── reconciler.ts            # 多仓错峰调度、Forge 429 共享退避、单仓指数退避、paused-repos.json、abort/drain
    │   ├── http.ts                  # 原生 Bun.serve 本地回环 6 端点 JSON 控制面
    │   └── systemd.ts               # systemd --user unit 模板渲染
    ├── cli/
    │   ├── main.ts                  # 新增 daemon [print-systemd] 与 ctl 分发；run/build 检测 daemon.lock 防并发双写
    │   └── ctl.ts                   # 6 个子命令的极薄 HTTP 客户端与人类可读 / --json 输出
    └── __tests__/
        ├── daemon-slots.test.ts     # Sandbox Slot 优先级、轮转、取消与单构建门控
        ├── daemon-recovery.test.ts  # Label 定向清理、保留 spec worktree 与日志滚动保护活跃文件
        ├── daemon-reconciler.test.ts # 错峰调度、429 共享退避、单仓指数退避、pause/resume/abort/drain
        └── daemon-http-ctl.test.ts  # 6 端点控制面、回环强校验、SIGTERM/Drain 退出契约与 ctl 集成
```

---

## 3. 宿主机数据目录布局

沿用 `$XDG_DATA_HOME/shgas-afk`（或 `Control-Plane Config` 的 `dataDir`），仅增加最少的运行期文件（**无 `state.db`**）：

```text
~/.local/share/shgas-afk/
├── daemon.lock                      # Daemon 排他锁（flock），存活期间独占该 dataDir 执行权
├── paused-repos.json                # 原子写入；仅持久化人工 Repo Pause 状态（{ "<repoId>": { "reason": "...", "pausedAt": "..." } }）
├── runtime/                         # 0700 权限；Daemon 模式下的短命暂存根目录
│   └── codex-auth-<rand>/           # 单向只读 Codex auth.json 暂存副本（0600），随会话销毁或启动自愈回收
├── caches/
│   └── pnpm-store/
└── repos/
    └── <repo-id>/
        ├── repo.lock                # 独立 CLI 单次运行时的仓库锁（Daemon 运行期间因 daemon.lock 独占不再与独立 CLI 并发争抢）
        ├── repo/                    # 非 bare 克隆（Trusted Baseline detached HEAD）
        ├── worktrees/
        │   ├── spec-<N>/            # Spec Integration Branch worktree（崩溃自愈绝不删除）
        │   ├── ticket-<N>/
        │   └── .phase-<runId>/      # 可写 Phase 独立暂存仓（崩溃自愈可安全清理）
        ├── caches/
        └── logs/
            └── <runId>.log          # 单 Phase 完整 Agent 日志（按 maxLogFilesPerRepo 滚动清理）
```

---

## 4. `Control-Plane Config` 扩展契约

所有新增字段均带默认值，**100% 向后兼容 Milestone 1 的 `config.yaml`**（通过 `Bun.YAML.parse` + Zod `.strict()` 强校验）：

```yaml
version: 1
dataDir: ~/.local/share/shgas-afk

# 可选 Daemon 配置块（省略时全部采用默认值）
daemon:
  bind: 127.0.0.1                    # 仅允许回环地址（127.0.0.1 / ::1 / localhost），非回环地址直接校验失败
  port: 4310                         # 默认 4310（1..65535）
  maxConcurrentSandboxes: 4          # 全局 Sandbox Slot 上限（正整数）
  pollIntervalSec: 60                # 全局默认巡检周期（秒，>= 10）
  shutdownTimeoutSec: 30             # SIGTERM/SIGINT 优雅等待容器清理上限（秒，>= 5）
  baseBackoffSec: 30                 # 仓库基础设施失败初始退避（秒，正整数）
  maxBackoffSec: 900                 # 仓库基础设施失败最大退避（秒，>= baseBackoffSec）
  maxLogFilesPerRepo: 200            # 单仓 logs/ 最多保留日志文件数（正整数）

repos:
  shgas-iam:
    forge: github-main
    repository: cyy1998/shgas-iam
    gitUrl: git@github.com:cyy1998/shgas-iam.git
    enabled: true                    # 默认 true；false 时不参与自动巡检
    # pollIntervalSec: 120           # 可选（>= 10），覆盖全局 pollIntervalSec
```

### 校验与配置更新规则

- **仅允许本地回环监听**：`daemon.bind` 归一化后必须属于 `127.0.0.1`、`::1` 或 `localhost`，否则配置解析直接拒绝（在引入远程鉴权前杜绝误暴露控制面）。
- **无在线热重载**：修改 `config.yaml` 后通过 `systemctl --user restart shgas-afk`（或先 `shgas-afk ctl drain` 等在途工作完成后启动）原子生效。

---

## 5. 并发调度、锁独占与退避模型

### 5.1 `daemon.lock` 独占契约（[ADR-0007](../adr/0007-exclusive-daemon-lock-sandbox-slots-and-shutdown-contract.md)）

- **Daemon**：启动时以非阻塞 `flock(2)` 获取 `dataDir/daemon.lock`，直到进程真正退出前全程持有。
- **独立 CLI（`run` / `build`）**：在获取 `repo.lock` 前先以非阻塞方式探测 `dataDir/daemon.lock`（若已被占用，立即报错退出并提示 `Daemon 正在运行，请使用 shgas-afk ctl trigger 或先停止 Daemon`）。
- **只读运维命令（`export-branch`、`check`）**：不写入沙箱或工作树状态，不受 `daemon.lock` 阻塞。

### 5.2 全局 `Sandbox Slot` 池与不可变镜像绑定

沿用简洁的 `SandboxSlotPool` 契约（`src/daemon/slots.ts`，~110 行）：

```ts
export type SlotPriority = "converge" | "implement" | "build";

export interface SandboxSlotPool {
  acquire(req: {
    repoId: string;
    priority: SlotPriority;
    signal?: AbortSignal;
  }): Promise<{ release(): void }>;
  stats(): { used: number; max: number; queued: number; building: boolean };
}
```

- **优先级与防饥饿**：`converge`（`merge`、`review-standards`、`review-spec`、`repair`）优先于 `implement` 与 `build`；同级按 `repoId` 轮转；等待支持 `AbortSignal` / `drainSignal` 立即取消。
- **槽位清理保护**：若 `session.cleanup()` 失败，**隔离（不归还）该 `Sandbox Slot`** 并中止该 `Spec Run` 的后续排队阶段，防止僵尸容器持续累积同时继续放行新容器。
- **惰性 `autoBuild` 与不可变 `imageId`**：仅在发现 Ready **Spec** 后校验镜像哈希；如需 `autoBuild`，先获取全局单构建门控 + 1 个 `build` 槽位并将 `AbortSignal` 透传给 `docker build`；校验/构建完成后，将该 **Spec Run** 的容器创建绑定到**不可变 Docker `imageId`**，彻底消除多仓共享 tag 的竞态。

### 5.3 简洁的两类故障隔离与退避

`src/forge/types.ts` 保留结构化 `ForgeError`（`kind: "rate_limit" | "auth" | "transient" | "client"`，携带 `rateLimitRemaining`、`rateLimitResetAt`、`retryAfterAt`）。调度器只区分三种清晰情况，不引入复杂熔断器状态机与半开单探针：

| 故障类型 | 触发条件 | 处理动作 | 恢复方式 |
| --- | --- | --- | --- |
| **1. Spec 业务失败** | Ticket 实施失败、Merger 冲突、评审/修复失败、`Repo Manifest` 校验失败、PR 祖先核验失败 | 沿用 M1 语义调用 `forge.pauseSpec`（打 `needs-attention` + 评论）；**不触发仓库退避** | 人工处理后在 **Forge** 移除 `needs-attention` |
| **2. Forge 限流（429）** | `ForgeError.kind === "rate_limit"` | 在内存中记录该 `forgeId` 的 `backoffUntil = retryAfterAt ?? rateLimitResetAt ?? now + baseBackoffSec`，跳过该 Forge 下所有仓库的自动巡检直到截止时间 | 到期自动恢复，或人工 `ctl trigger` 立即试探 |
| **3. 仓库 / 基础设施故障** | `git fetch` 失败、网络超时、`ForgeError.kind` 为 `auth` / `transient`、镜像缺失、Docker 不可达、Codex 认证不可读 | 递增该仓内存 `consecutiveFailures`，下次轮询等待 `min(baseBackoffSec * 2^(n-1), maxBackoffSec)`；**绝不对健康 Spec 打 `needs-attention`** | 到期自动重试（成功即归零），或人工 `ctl trigger` 清退避立刻重试 |

---

## 6. 人工干预、停机契约与启动自愈

### 6.1 控制与停机动作（仅保留 5 种正交语义）

| 动作 | 作用范围 | 持久化 | 行为与边界 |
| --- | --- | --- | --- |
| **Trigger** | 单仓（可选 `--spec <N>`）或全仓 | 否 | 清除目标仓退避并立即唤醒一次巡检；若该仓处于 **Repo Pause** 返回 `409 Conflict` 提示先 `resume` |
| **Repo Pause / Resume** | 单仓 | 是（`paused-repos.json`） | `pause` 阻止该仓后续派发新 **Spec**，在途 **Spec Run** 默认继续完成，绝不修改 **Forge** 标签；`resume` 移除暂停、清退避并立即唤醒巡检 |
| **Abort** | 单仓在途 **Spec Run** | 收尾后落盘 **Repo Pause** | 触发该仓当前 **Spec Run** 的硬 `AbortController.abort()`，中止容器并清理暂存目录；**绝不打 `needs-attention`**；结束后自动置该仓为 **Repo Pause**（`reason = "aborted_by_operator"`）防止下轮自动重拉 |
| **Drain（全局软停）** | 全局 **Daemon** | 否 | 停止接收新控制写操作与新巡检派发，向全部在途 **Spec Run** 发出 `drainSignal.abort()`：在途 `implement` 完成后如无冲突执行本地快速 `git merge --no-ff`（遇冲突则跳过启动 `merge` 沙箱），跳过新 Ticket / 评审 / 修复并保留 `ready-for-agent` 与 `worktrees/spec-*`；全部收敛后关闭 HTTP、释放 `daemon.lock` 并以**退出码 `0`** 退出 |
| **`SIGTERM` / `SIGINT`** | 全局 **Daemon** | 否 | 首次信号：停止新巡检与控制写操作，立即向全部在途 **Spec Run** 触发硬 `AbortController.abort()`，在 `shutdownTimeoutSec`（默认 `30s`）内等待容器销毁与暂存清理后退出（`143` / `130`）；超时在真正退出前不释放 `daemon.lock`，由 CLI 入口按退出码终止进程；二次 `SIGINT` 立即强制退出 |

### 6.2 启动孤儿容器与暂存自愈（`src/daemon/recovery.ts`）

所有由 `shgas-afk` 创建的容器统一打只读标签：

```text
shgas-afk.managed=true
shgas-afk.data-dir-hash=<sha256(realpath(dataDir)).slice(0, 16)>
shgas-afk.repo=<repoId>
shgas-afk.run-id=<runId>
```

**Daemon** 获取 `daemon.lock` 后、启动 **Reconciler** 前执行一次同步自愈：

1. **孤儿容器回收**：查询 `shgas-afk.managed=true` 且 `shgas-afk.data-dir-hash=<hash>` 的全部容器，直接执行 `docker rm -f`（因为 `daemon.lock` 保证了当前没有任何其他本 `dataDir` 执行进程，无需按 PID 猜存活）。
2. **暂存目录清理**：
   - 清空 `dataDir/runtime/codex-auth-*` 残留目录；
   - 清理各托管仓库 `worktrees/.phase-*` 残留目录；
   - **严禁**删除 `worktrees/spec-*`、`worktrees/ticket-*` 或本地分支 ref，完整保留 Git 断点现场。
3. **日志数量滚动**：启动时及每小时扫描各仓 `logs/*.log`，仅保留最新的 `maxLogFilesPerRepo` 个文件，且永不删除当前内存活跃 **Phase** 正在写入的日志文件。

---

## 7. 本地回环 HTTP 控制面与 CLI 契约

### 7.1 端点清单（仅 6 个 JSON 端点，强制回环，零 SSE / 零鉴权）

基于 Bun 原生 `Bun.serve`，统一错误格式 `{ "error": { "code": "<machine_code>", "message": "<human_message>" } }`：

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/status` | 返回 Daemon 摘要（`version`、`pid`、`uptimeSec`、`startedAt`、`draining`、`stopping`）、`slots`（`used`/`max`/`queued`/`building`）、`forges`（限流退避态）、`repos`（每仓配置、暂停态、退避态、当前活跃 `Spec Run` 与活跃 `Phase` 含 `logPath`）以及 `recentRuns`（内存中最近 50 条 **Spec Run** 摘要） |
| `POST /api/repos/:repoId/trigger` | 立即唤醒指定仓库巡检（可选 body `{ spec?: number }`）；若仓库处于 **Repo Pause** 返回 `409` |
| `POST /api/repos/:repoId/pause` | 开启单仓 **Repo Pause**（可选 body `{ reason?: string }`），原子写入 `paused-repos.json` |
| `POST /api/repos/:repoId/resume` | 解除单仓 **Repo Pause**、清除退避并立即唤醒一次巡检 |
| `POST /api/repos/:repoId/abort` | 强停单仓当前在途 **Spec Run**（不打 `needs-attention`），收敛后自动转入 **Repo Pause** |
| `POST /api/daemon/drain` | 启动全局 **Drain**，立即返回 `202 Accepted` 及当前状态快照，随后等待在途 **Phase** 收敛并以退出码 `0` 退出 |

### 7.2 CLI 命令面

保持 Milestone 1 全部本地直跑命令（`check` / `build` / `smoke` / `run` / `export-branch`）不变，新增精简的 `daemon` 与 `ctl`：

| 命令 | 行为 |
| --- | --- |
| `shgas-afk daemon [--config <path>]` | 前台启动后台编排 **Daemon**（stdout 输出结构化事件日志，供 `systemd --user` / `journalctl` 收集） |
| `shgas-afk daemon print-systemd [--config <path>]` | 输出解析好绝对路径的 `systemd --user` unit 文件内容至 stdout |
| `shgas-afk ctl status [--json]` | 查看 Daemon 总览、`Sandbox Slot`、各仓状态、活跃 **Phase** 的 `logPath` 与近期 **Spec Run** 摘要 |
| `shgas-afk ctl trigger [--repo <id>] [--spec <N>] [--json]` | 立即触发指定仓库（或全部启用且未暂停仓库）巡检 |
| `shgas-afk ctl pause --repo <id> [--reason <text>] [--json]` | 开启单仓 **Repo Pause** |
| `shgas-afk ctl resume --repo <id> [--json]` | 解除单仓 **Repo Pause** 并唤醒巡检 |
| `shgas-afk ctl abort --repo <id> [--json]` | 强停单仓在途 **Spec Run** 并自动暂停该仓 |
| `shgas-afk ctl drain [--json]` | 触发全局 **Drain**，等在途 **Phase** 自然收敛后退出 Daemon |

`ctl` 自动从 `--config` / `SHGAS_AFK_CONFIG` / `~/.config/shgas-afk/config.yaml` 读取 `daemon.bind` 与 `daemon.port`（支持 `--url` / `SHGAS_AFK_URL` 覆盖）。查看实时运行日志直接使用 `journalctl --user -u shgas-afk -f` 或 `tail -f <logPath>`。

---

## 8. `systemd --user` 托管方案

参考模板位于 [`deploy/systemd/shgas-afk.service`](../../deploy/systemd/shgas-afk.service)，`shgas-afk daemon print-systemd` 按本机实际 `process.execPath`（Bun 绝对路径）、入口脚本与配置路径渲染：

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
- **凭据注入**：推荐在 `config.yaml` 使用 `tokenFile`（`0600`），或将 `GITHUB_TOKEN` / `CODEX_API_KEY` 写入 `0600` 权限的 `~/.config/shgas-afk/daemon.env`。
- **注销后常驻**：一次性执行 `loginctl enable-linger "$USER"`。
- **日常操作**：`systemctl --user enable --now shgas-afk`、`systemctl --user restart shgas-afk`（变更配置后重启）、`journalctl --user -u shgas-afk -f`（实时日志）。

---

## 9. 验收标准

1. **静态与单元验证**：`bun run lint`、`bun run typecheck`、`bun test` 全部通过（遵循 `AGENTS.md` Bun 异步测试硬约束）。
2. **核心契约覆盖**：
   - `daemon.lock` 独占与独立 `run`/`build` 冲突拒绝；
   - `Sandbox Slot` 收敛优先、跨仓轮转、单构建门控、清理失败槽位隔离与不可变 `imageId` 绑定；
   - 启动孤儿容器/暂存目录清理（绝不删 `worktrees/spec-*`）与日志数量滚动；
   - Forge 429 共享退避、单仓指数退避、Spec 业务失败独立打 `needs-attention`、基础设施失败不误暂停 Spec；
   - `paused-repos.json` 跨重启持久化、`ctl status/trigger/pause/resume/abort/drain` 闭环、非回环 `bind` 配置拒绝、`SIGTERM`/`SIGINT` 限时硬停机（退出码 `143`/`130`，退出前保持 `daemon.lock`）。
3. **实机验证**：真实无特权 Docker 冒烟 `bun run smoke` 通过；`daemon print-systemd` 输出通过 `systemd-analyze --user verify`。
