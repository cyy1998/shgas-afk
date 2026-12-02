# shgas-afk

独立部署的多仓库 Sandcastle AFK 后台编排服务：基于 `@ai-hero/sandcastle` 原生无特权单容器 Docker 沙箱，持续监控并无人值守执行多个 Git 仓库的 **Spec** / **Ticket** 任务图与 **Standalone Issue**（串行实施、双轴只读评审、集中修复验证与 PR 交付），并提供内置轻量可观测性控制台。

## 核心架构方向

- **运行时**：Bun（原生 TypeScript、`Bun.serve`、单进程一体托管；Web UI 阶段按需引入轻量持久化存储）。
- **工作区隔离（Daemon 独占克隆）**：由后台服务在独立数据目录下维护每个目标仓库的克隆、worktree、构建缓存与日志，不触碰开发者日常工作目录；每个 Agent 阶段在临时无特权 Docker bind-mount 容器中隔离执行。
- **无特权单容器沙箱**：可写与只读沙箱均不挂载宿主机 `/var/run/docker.sock`、不开启 `--network=host`、不含 Docker CLI；需要数据库/缓存等依赖的目标仓库在自身沙箱镜像内预装并在 `onSandboxReady` 以非 root 启动，随容器销毁自动回收，无需宿主机侧进程外资源清理。
- **交付即收尾边界**：AFK 在完成推前轻量验证、推送精确提交并创建或复用 PR（Ready 或 Draft）后即统一完成清理收尾，不在编排器内挂等远端 CI 或自动修红；合入资格由远端 CI 与分支保护判定，CI 失败由维护者或交互会话处理。
- **事实权威边界**：Git 提交历史（`Sandcastle-Ticket: #<N>` trailer）与 Forge（GitHub / Gitea）Issues / PR 始终作为业务事实权威来源；本地控制面持久化仅保存独立 `paused-repos.json`（人工暂停状态）与可抛弃的 2 表 `bun:sqlite` 历史观测索引（`history.db`），删除本地控制面状态后仍可无损断点续跑。
- **Forge 平台抽象**：核心编排引擎面向平台无关的 `ForgeAdapter`，首发支持 GitHub，平滑扩展内网自建 Gitea。
- **目标仓库薄契约**：各业务仓库仅保留声明式 `.sandcastle/repo.yaml`、沙箱 `Dockerfile`（及按需基础设施启动脚本）、角色模型定义与仓库专属 prompts，不耦合编排引擎代码；跨仓库通用的 Agent 开发、议题跟踪、标签与 AFK 交接工作流统一维护于 [`docs/workflow/README.md`](docs/workflow/README.md)。

## Roadmap

### Milestone 1 — 独立仓库骨架、无特权单容器沙箱与 Bun Docker 冒烟（已完成）

- 抽离并迁移通用编排内核、Git 宿主层与 GitHub 适配层，抽象平台无关的 `ForgeAdapter`（直连 HTTP GraphQL/REST、有界分页与限流头解析）。
- 定义目标仓库声明式无特权接入契约（`.sandcastle/repo.yaml`），采用无特权单容器沙箱（零 `docker.sock`、零 `--network=host`、零宿主侧清理容器），并由编排器统一注入 `{{PHASE_BOUNDARIES}}` 公共沙箱约束。
- 泛化远端 URL 校验与宿主侧零落盘 Git 传输认证（为多 Forge / 内网域名做准备）。
- 注入核心事件总线（`RunEvent` / `EventSink`）与可中断 `AbortSignal` 支持，并在 Bun 运行时下跑通真实无特权 Docker 冒烟测试与 `shgas-iam` 单次回归。

### Milestone 2 — 精简多仓后台 Daemon 与本地控制面（已完成）

- 实现 `daemon.lock` 独占克隆管理、多仓错峰轮询（Reconciler）、Forge 429 共享退避与单仓指数退避。
- 实现全局沙箱并发槽位限制（`Sandbox Slot`）、不可变镜像 ID 绑定、双模式停机（全局 `Drain` / `SIGTERM` 限时硬中止）与启动孤儿容器自愈。
- 落地仅限本地回环的 6 端点 JSON 控制面、`shgas-afk daemon` / `ctl` 极简 CLI（`status` / `trigger` / `pause` / `resume` / `abort` / `drain`）与 `systemd --user` 托管配置。

### Milestone 3 — 内置轻量 Web 控制台、极简 SQLite 历史索引与 `shgas-iam` 瘦身切换（设计已定稿）

- 延续本地回环专属与零内置鉴权边界，增量引入可抛弃 2 表 `bun:sqlite` 历史索引（`history.db`）、事件驱动 Ticket DAG 快照、无状态 SSE 刷新、统一磁盘字节分片日志读取与零外部依赖内置 Web 控制台（多仓总览、拓扑分层 Ticket 进度、实时/历史日志与人工干预）。
- 稳定接管 `cyy1998/shgas-iam` 后，以独立清理 PR 移除其仓库内旧的 `.sandcastle/` 编排源码与 SDK 依赖，仅保留薄接入配置（`.sandcastle/repo.yaml`、`Dockerfile`、`start-test-infra.sh` 与 `prompts/`）。

### Milestone 4 — 内网 Gitea 仓库适配

- 实现 Gitea REST API v1 `ForgeAdapter`（支持内网地址与自签证书、原生 Issue Dependencies 阻塞关系、约定的 Spec-Ticket 关联与集成分支解析）。
- 接入首个内网 Gitea 仓库完成端到端实施与 PR 交付验证。

### Later / 暂搁置项

- **IM 主动通知**（暂搁置）：飞书 / 企微 / 钉钉 / Slack / 通用 Webhook 推送（PR 交付、`needs-attention` 暂停、认证失效告警）。
- **Webhook 即时触发**：接收 GitHub / Gitea Webhook 驱动即时 Reconcile，降低轮询延迟。
- **多 Agent Provider 混排**：利用 Sandcastle SDK 扩展支持 Claude Code / OpenCode / Pi 等多引擎角色路由。
- **外部可观测性栈深度集成**：对接现有 Alloy / Loki / Grafana 与 OTLP Traces、Prometheus `/metrics` 面板。
- **成本与配额治理**：按仓库与周期的 Token / 运行时长配额及自动熔断。
