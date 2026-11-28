# shgas-afk

多仓库无人值守编码编排服务：监控托管代码仓库中的 Spec 与 Ticket 任务图，在无特权隔离沙箱中完成并行实施、集成、只读评审、集中修复、Pull Request 交付与远端 CI Gate 自动修红闭环。

## Language

### 托管与配置

**Forge**:
托管 Git 仓库、议题、Pull Request 与远端 CI 检查结果的外部平台实例（例如 GitHub 或内网自建 Gitea）。
_Avoid_: Platform, Git Host, Upstream

**Managed Repository**:
在控制面登记并由本系统持续编排的目标代码仓库，绑定唯一的 Forge 实例、基线分支与特权策略。
_Avoid_: Project, Target Repo, Workspace

**Control-Plane Config**:
由运维者在宿主机维护的受信任配置，用于登记 Forge 实例、Managed Repository、认证凭据引用、共享缓存授权及控制面策略覆写。
_Avoid_: Host Env, Global Settings

**Repo Manifest**:
存放在目标仓库受信任基线分支中的声明式接入契约，声明该仓库所需的沙箱镜像、角色配置、提示词、依赖与测试基础设施就绪钩子及远端 CI Gate 策略。
_Avoid_: Repo Config, Sandbox Config

**Managed Clone**:
本系统在独立数据目录中为单个 Managed Repository 独占维护的本地 Git 仓库副本，与开发者日常开发工作区完全隔离。
_Avoid_: Local Checkout, Working Repo

**Trusted Baseline**:
Managed Repository 远端基线分支的最新受信任快照；编排器仅从中读取 Repo Manifest、镜像定义、提示词与角色配置，绝不采信待评审分支中的控制面改动。
_Avoid_: Base Checkout, Main Branch

### 任务图与交付

**Spec**:
承载完整功能或修复边界的父级议题，是本系统调度、分支集成、双轴评审、Pull Request 交付与 CI Gate 跟踪的顶层工作单元。
_Avoid_: Epic, Feature Issue, Parent Task

**Ticket**:
隶属于某个 Spec 的可执行子议题，带有前置阻塞关系与执行档位标注，在独立分支完成实施后合入所属 Spec 的 Integration Branch。
_Avoid_: Sub-issue, Task, Story

**Integration Branch**:
承载同一 Spec 下所有已集成 Ticket 变更的特性分支，经评审与轻量验证后推送到远端用于创建或复用 Pull Request，并在 CI 自动修红时严格向前追加提交。
_Avoid_: Spec Branch, Feature Branch

**CI Gate**:
目标仓库在 Forge 远端执行的权威合入汇总检查；Ready Pull Request 推送后由编排器按精确提交哈希轮询其结论，确认通过后再完成交付，失败时在预算内触发自动修红。
_Avoid_: Pipeline, Workflow Check, Remote Build

### 执行与隔离

**Phase**:
编排流程中一次有界的自动化执行单元，包括票级实施、按需冲突合并、Standards 只读评审、Spec 只读评审、集中修复与 CI 自动修红。
_Avoid_: Step, Job, Stage

**Sandbox Session**:
为单个 Phase 临时创建的无特权隔离执行环境（分只读与可写两种模式），容器内所有测试服务随会话销毁自动回收。
_Avoid_: Container, Agent Process

**Role Slot**:
编排流程中具名的 Agent 能力槽位（`light`、`standard`、`deep`、`reviewStandards`、`reviewSpec`、`repair`），按内置默认、控制面默认与目标仓库定义三层解析为具体模型与角色指令。
_Avoid_: Agent Tier, Model Profile, Persona
