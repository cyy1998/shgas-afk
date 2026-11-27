# shgas-afk

独立部署的多仓库 Sandcastle AFK 后台编排服务：基于 `@ai-hero/sandcastle` 原生 Docker 沙箱，持续监控并无人值守执行多个 Git 仓库的 Spec / Ticket 任务图（票级并行实施、串行合并与按需解冲突、只读双轴评审、集中修复验证与 PR 交付），并提供内置轻量可观测性控制台。

## 核心架构方向

- **运行时**：Bun（原生 TypeScript、`bun:sqlite`、`Bun.serve` / Hono、单进程一体托管）。
- **工作区隔离（Daemon 独占克隆）**：由后台服务在独立数据目录下维护每个目标仓库的克隆、worktree、构建缓存与日志，不触碰开发者日常工作目录；每个 Agent 阶段继续在临时 Docker bind-mount 容器中隔离执行。
- **事实权威边界**：Git 提交历史（`Sandcastle-Ticket: #<N>` trailer）与 Forge（GitHub / Gitea）Issues/PR 始终作为业务事实权威来源；本地 SQLite 仅作运行态索引、实时事件流与效能统计，清空后仍可无损断点续跑。
- **Forge 平台抽象**：核心编排引擎面向平台无关的 `ForgeAdapter`，首发支持 GitHub，平滑扩展内网自建 Gitea。
- **目标仓库薄契约**：各业务仓库仅保留声明式配置、沙箱 `Dockerfile`、角色定义与仓库专属 prompts，不耦合编排引擎代码。

## Roadmap

### Milestone 1 — 独立仓库骨架、核心解耦与 Bun Docker 冒烟（设计中）

- 抽离并迁移通用编排内核、Git 宿主层与 GitHub 适配层，抽象平台无关的 `ForgeAdapter`。
- 定义目标仓库声明式接入契约（如 `.sandcastle/repo.yaml`），将宿主清理逻辑从业务仓库 JS import 解耦为通用协议。
- 泛化远端 URL 校验与宿主侧凭据注入边界（为多 Forge / 内网域名做准备）。
- 注入核心事件总线与 `AbortSignal` 支持，并在 Bun 运行时下跑通真实 Docker 冒烟测试与 `shgas-iam` 单次回归。

### Milestone 2 — 多仓后台 Daemon、调度器与运行态存储

- 实现 Daemon 独占克隆管理、多仓注册配置与错峰轮询（Reconciler）。
- 实现全局沙箱并发槽位限制、重验证全局串行锁、故障退避熔断、优雅停机与启动孤儿容器自愈。
- 落地 `bun:sqlite` 运行态与事件存储、HTTP/SSE API、控制 CLI（`shgas-afk` / `ctl`）与 `systemd --user` 托管配置。

### Milestone 3 — 内置轻量 Web UI 与 `shgas-iam` 瘦身切换

- 内置单进程托管的轻量 Web 控制面板：多仓总览、Spec/Ticket DAG 实时进度、基于 `onAgentStreamEvent` + SSE 的实时工具调用与日志流、人工干预（触发/暂停/软停/强停）与耗时/Token 基础统计。
- 稳定接管 `cyy1998/shgas-iam` 后，清理其仓库内旧的 `.sandcastle/` 编排源码与 SDK 依赖，仅保留薄接入配置与 prompts。

### Milestone 4 — 内网 Gitea 仓库适配

- 实现 Gitea REST API v1 `ForgeAdapter`（支持内网地址与自签证书、原生 Issue Dependencies 阻塞关系、约定的 Spec-Ticket 关联与集成分支解析）。
- 接入首个内网 Gitea 仓库完成端到端实施与 PR 交付验证。

### Later / 暂搁置项

- **IM 主动通知**（暂搁置）：飞书 / 企微 / 钉钉 / Slack / 通用 Webhook 推送（PR 交付、`needs-attention` 暂停、认证失效告警）。
- **Webhook 即时触发**：接收 GitHub / Gitea Webhook 驱动即时 Reconcile，降低轮询延迟。
- **多 Agent Provider 混排**：利用 Sandcastle SDK 扩展支持 Claude Code / OpenCode / Pi 等多引擎角色路由。
- **外部可观测性栈深度集成**：对接现有 Alloy / Loki / Grafana 与 OTLP Traces、Prometheus `/metrics` 面板。
- **成本与配额治理**：按仓库与周期的 Token / 运行时长配额及自动熔断。
