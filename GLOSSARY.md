# shgas-afk

多仓库无人值守编码编排服务：监控托管代码仓库中的 **Spec** / **Ticket** 任务图与 **Standalone Issue**，在无特权隔离沙箱中完成串行实施、双轴只读评审、集中修复验证与 Pull Request 交付。

## Language

### 托管与配置

**Forge**:
托管 Git 仓库、议题与 Pull Request 的外部平台实例（例如 GitHub 或内网自建 Gitea）。
_Avoid_: Platform, Git Host, Upstream

**Managed Repository**:
在控制面登记并由本系统持续编排的目标代码仓库，绑定唯一的 Forge 实例、基线分支与特权策略。
_Avoid_: Project, Target Repo, Workspace

**Control-Plane Config**:
由运维者在宿主机维护的受信任配置，用于登记 Forge 实例、Managed Repository、认证凭据引用及允许挂载的宿主机共享缓存白名单。
_Avoid_: Host Env, Global Settings

**Repo Manifest**:
存放在目标仓库受信任基线分支中的声明式接入契约，声明该仓库所需的沙箱镜像、角色配置、提示词、依赖与测试基础设施就绪钩子及仓库专属约束。
_Avoid_: Repo Config, Sandbox Config

**Managed Clone**:
本系统在独立数据目录中为单个 Managed Repository 独占维护的本地 Git 仓库副本，与开发者日常开发工作区完全隔离。
_Avoid_: Local Checkout, Working Repo

**Trusted Baseline**:
Managed Repository 远端基线分支的最新受信任快照；编排器仅从中读取 Repo Manifest、镜像定义、提示词与角色配置，绝不采信待评审分支中的控制面改动。
_Avoid_: Base Checkout, Main Branch

### 任务图与交付

**Work Item**:
编排器可直接拾取、排期、双轴只读评审并交付 Pull Request 的顶层工作单元抽象，包含多票 **Spec** 与独立 **Standalone Issue** 两种形态（`kind: "spec" | "issue"`）。
_Avoid_: Job, Top-Level Task

**Spec**:
承载完整功能或修复边界的父级议题（带 `type:spec` 标签），通过若干子 **Ticket** 串行实施并在同一 **Integration Branch** 上完成双轴只读评审与 Pull Request 交付。
_Avoid_: Epic, Feature Issue, Parent Task

**Standalone Issue**:
不拆分子票、独立具备完整验收边界的顶层议题（带 `ready-for-agent` 且不含 `type:spec`、`type:ticket`、`wayfinder:*`、父议题及子议题）；按自身 `agent:light` / `agent:deep` 路由 `Role Slot` 完成单次实施后，复用与 **Spec** 相同的双轴只读评审、集中修复验证与 Pull Request 交付流程。
_Avoid_: Plain Issue, Direct Task, Mini-Spec

**Ticket**:
隶属于某个 **Spec** 的可执行子议题（带 `type:ticket` 标签），带有前置阻塞关系与执行档位标注，按依赖顺序直接在所属 **Spec** 的 **Integration Branch** 上串行实施并由宿主盖章完成 trailer。
_Avoid_: Sub-issue, Task, Story

**Integration Branch**:
承载单个 **Work Item**（某个 **Spec** 下所有已实施 **Ticket**，或某个 **Standalone Issue**）全部变更的唯一交付分支，经双轴只读评审与集中修复验证后推送到远端用于创建或复用 Pull Request。
_Avoid_: Spec Branch, Feature Branch

### 执行与隔离

**Phase**:
编排流程中一次有界的自动化执行单元，包括实施（`implement`）、Standards 只读评审（`review-standards`）、Spec 只读评审（`review-spec`）与集中修复验证（`repair`）；实施与修复严格串行推进，双轴只读评审合占 1 个 **Sandbox Slot** 并发执行。
_Avoid_: Step, Job, Stage

**Sandbox Session**:
为单个 Phase 临时创建的无特权隔离执行环境（分只读与可写两种模式），容器内所有测试服务随会话销毁自动回收。
_Avoid_: Container, Agent Process

**Role Slot**:
编排流程中具名的 Agent 能力槽位（`light`、`standard`、`deep`、`reviewStandards`、`reviewSpec`、`repair`），按内置默认、控制面默认与目标仓库定义三层解析为具体模型与思考档位。
_Avoid_: Agent Tier, Model Profile, Persona

### 调度与运行态

**Daemon**:
长期常驻的单进程后台编排服务，独占 `dataDir` 统筹多个 **Managed Repository** 的周期调度、全局 **Sandbox Slot** 配额与本地回环控制面接口。
_Avoid_: Worker, Server, Background Runner

**Reconciler**:
**Daemon** 内按错峰周期或人工触发巡检 **Managed Repository** 的调度循环，将 **Forge** 上就绪的 **Work Item**（**Spec** 或 **Standalone Issue**）与本地运行态对齐并驱动编排执行。
_Avoid_: Poller, Watcher, Sync Loop

**Sandbox Slot**:
跨所有 **Managed Repository** 共享的全局单仓执行租约配额单位，申请于创建隔离环境之前，归还于全部受管容器销毁与认证清理之后；可写 **Phase** 与镜像构建单租约运行 1 只容器，双轴只读评审单租约并发运行 2 只轻型只读容器（`maxConcurrentSandboxes: N` 时最坏物理容器峰值为 `2N`），单仓任意时刻至多持有 1 个租约。
_Avoid_: Concurrency Permit, Worker Slot

**Spec Run**:
单次针对某个 **Work Item**（**Spec** 或 **Standalone Issue**，通过 `kind` 区分）的编排执行周期，由 **Daemon** 追踪其当前 **Phase**、**Ticket** 依赖进度与历史执行摘要，仅用于观测，不作为断点续跑权威事实。
_Avoid_: Job Run, Execution, Session

**Repo Pause**:
在控制面本地持久化的 **Managed Repository** 级调度暂停状态，阻止新 **Work Item** 派发且不修改 **Forge** 标签，区别于 **Work Item** 级的 `needs-attention` 暂停。
_Avoid_: Repo Hold, Freeze

**Drain**:
作用于整个 **Daemon** 的全局软停状态，立即停止派发新工作并等待已在途 **Phase** 自然结束，保留现场且不添加 `needs-attention`，收敛后以退出码 `0` 优雅退出。
_Avoid_: Soft Cancel, Graceful Pause
