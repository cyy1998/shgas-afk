# Milestone 1 设计文档：独立仓库骨架、无特权单容器沙箱与 Bun Docker 冒烟

本文档沉淀 `$grill-with-docs` 讨论确认并结合目标仓库无特权单容器沙箱与 PR 交付收尾精简重构（`shgas-iam` #455 / #463 / #464）更新后的 Milestone 1 具体设计，作为编码实施与验收的唯一基线。领域术语以 [`GLOSSARY.md`](../../GLOSSARY.md) 为准，关键架构权衡见 [`docs/adr/`](../adr/)。

## 1. 目标与范围边界

### 纳入范围（In Scope）

- 在独立仓库 `shgas-afk`（Bun + TypeScript + Biome + Zod）中建立通用编排引擎，迁移并解耦原 `shgas-iam/.sandcastle/` 核心能力。
- 落地 **Managed Clone**（[ADR-0001](../adr/0001-daemon-owned-detached-clones.md)）、**双层配置信任边界**（[ADR-0002](../adr/0002-two-layer-config-trust-boundary.md)）、**直连 HTTP `ForgeAdapter`（首发 GitHub）与零落盘 Git 认证**（[ADR-0003](../adr/0003-direct-http-forge-adapter-and-ephemeral-git-auth.md)）以及**无特权单容器沙箱与 PR 交付收尾边界**（[ADR-0005](../adr/0005-unprivileged-single-container-sandbox-and-pr-delivery-boundary.md)，取代已废弃的 [ADR-0004](../adr/0004-out-of-process-resource-cleanup-contract.md)）。
- 完整支持 5 阶段编排（`implement`、`merge`、`review-standards`、`review-spec`、`repair`）、`runPhase` 统一注入 `{{PHASE_BOUNDARIES}}` 公共沙箱约束、推前已有 PR 祖先提交核验与统一 PR 交付收尾（Ready 与 Draft 共用同一收尾路径）。
- 落地 `RunEvent` + `EventSink`（内置 `ConsoleJsonSink`、`FileLogSink`）、SDK `onAgentStreamEvent` 接入与二段式优雅停机（`AbortSignal`）。
- 交付单次运行 CLI（`check` / `build` / `smoke` / `run` / `export-branch`）与 per-repo 文件锁。
- 通过 **Bun 真实无特权 Docker `smoke` 硬闸门**，并以纯声明式、零代码改动的非破坏方式接入 `cyy1998/shgas-iam` 完成真实回归验收。

### 明确不纳入（Out of Scope，见 Roadmap）

- 远端 CI 等绿轮询与自动修红闭环（明确不在 AFK 职责内，见 [ADR-0005](../adr/0005-unprivileged-single-container-sandbox-and-pr-delivery-boundary.md)）。
- 常驻后台 Daemon、多仓轮询调度器、全局沙箱并发池与启动孤儿容器自愈（Milestone 2）。
- `bun:sqlite` 持久化、HTTP/SSE 服务与内置 Web 控制面板（Milestone 2–3）。
- 拆除 `shgas-iam` 旧 `.sandcastle/*.ts` 代码（Milestone 3 稳定接管后再拆除）。
- `GiteaForgeAdapter` 实现（Milestone 4，本阶段仅冻结平台无关 `ForgeAdapter` 接口与多 Host Git 校验）。
- IM 主动通知与外部 Grafana/OTLP 集成（Later）。

---

## 2. 模块边界与目录结构

```text
shgas-afk/
├── AGENTS.md
├── GLOSSARY.md
├── README.md
├── package.json
├── tsconfig.json
├── biome.json
├── docs/
│   ├── adr/
│   └── design/
│       └── milestone-1.md
├── prompts/                         # 内置默认 5 阶段 Prompt 模板（配合 {{PHASE_BOUNDARIES}}）
│   ├── implement.md
│   ├── merge.md
│   ├── review-standards.md
│   ├── review-spec.md
│   └── repair-and-verify.md
└── src/
    ├── config/
    │   ├── control-plane.ts         # Control-Plane Config Schema（Zod）与加载
    │   ├── repo-manifest.ts         # Repo Manifest Schema（Zod）与共享缓存授权校验
    │   ├── credentials.ts           # tokenEnv / tokenFile / tokenCommand 解析
    │   └── roles.ts                 # Role Slot 三层合并（内置 ← 控制面 ← 目标仓，读取 model 与 effort）
    ├── core/
    │   ├── types.ts                 # SpecIssue / TicketIssue / AfkOptions / AfkResult
    │   ├── events.ts                # RunEvent 联合类型、EventSink、ConsoleJsonSink、FileLogSink
    │   ├── orchestrator.ts          # 任务图前沿调度、票级并行、串行合并与按需 Merger、双轴评审、修复与 PR 交付
    │   └── signals.ts               # 二段式 SIGINT/SIGTERM 处理与 AbortController 协调
    ├── forge/
    │   ├── types.ts                 # 平台无关 ForgeAdapter 接口
    │   └── github.ts                # GitHub GraphQL + REST（Bun fetch、有界分页与限流头解析）
    ├── git/
    │   ├── command.ts               # 宿主命令执行、临时 HTTPS 认证注入（GIT_ASKPASS / extraHeader）
    │   ├── security.ts              # 多 Host 远端 URL 校验与扩展凭据预检
    │   └── clone.ts                 # Managed Clone 初始化、Trusted Baseline 同步、worktree、trailer、合并核验
    ├── sandbox/
    │   ├── image.ts                 # Dockerfile 哈希计算、显式 build 与可选 autoBuild
    │   ├── codex.ts                 # Codex 认证校验、单向只读 auth.json 暂存与 role provider 构造
    │   └── session.ts               # 无特权单容器只读/可写 Docker bind-mount 会话工厂
    ├── cli/
    │   ├── main.ts                  # CLI 参数解析与子命令分发
    │   ├── lock.ts                  # per-repo 排他文件锁（repo.lock）
    │   └── smoke.ts                 # Bun 真实无特权 Docker 冒烟脚本（首个硬验收闸门）
    └── __tests__/                   # bun test 边界与契约单测
```

---

## 3. 宿主机数据目录布局（Managed Clone）

默认位于 `$XDG_DATA_HOME/shgas-afk`（缺省 `~/.local/share/shgas-afk`，可用 Control-Plane Config `dataDir` 覆盖）：

```text
~/.local/share/shgas-afk/
├── caches/
│   └── pnpm-store/                  # 或引用宿主已有 pnpm store 路径（全局共享）
└── repos/
    └── <repo-id>/
        ├── repo.lock                # per-repo 排他锁
        ├── repo/                    # 非 bare 克隆，主目录始终 detached HEAD 停留在 Trusted Baseline
        ├── worktrees/
        │   ├── spec-<N>/            # Spec Integration Branch 持久 worktree
        │   └── ticket-<N>/          # Ticket 临时实施 worktree
        ├── caches/
        │   └── turbo/               # 仓库级跨次缓存（按 Repo Manifest 声明创建）
        └── logs/
            └── <runId>.log          # 单阶段完整 Agent 日志
```

- **Trusted Baseline 读取**：每次运行前 `git fetch <remote> <baseBranch>`，将 `repo/` detached 切换到 `FETCH_HEAD`（且核验干净），全部执行控制资产（`.sandcastle/repo.yaml`、`Dockerfile`、`prompts/`、`.codex/agents/*.toml`）统一从该受信任快照读取。
- **零宿主机测试资源目录**：无特权单容器内启动的测试基础设施（如 `/tmp/iam-test-infra`）完全驻留在容器可写层内，容器退出即销毁；无需宿主机侧 `resources/`、`artifacts/` 目录或清理容器。

---

## 4. 两层配置契约与安全边界

配置文件采用 YAML，通过 Bun 原生 `Bun.YAML.parse` 解析并经 `zod` 强校验。

### 4.1 Control-Plane Config（`~/.config/shgas-afk/config.yaml`）

仅保存凭据引用，**严禁明文密钥**；可用 `--config` 或 `SHGAS_AFK_CONFIG` 覆盖路径。

```yaml
version: 1
dataDir: ~/.local/share/shgas-afk

forges:
  github-main:
    kind: github
    baseUrl: https://github.com
    apiBaseUrl: https://api.github.com
    auth:
      # 三选一：tokenEnv / tokenFile / tokenCommand（本地开发便捷兜底）
      tokenEnv: GITHUB_TOKEN
      # tokenFile: ~/.config/shgas-afk/secrets/github.token
      # tokenCommand: gh auth token

codex:
  authMode: chatgpt                  # chatgpt | api-key
  authFile: ~/.codex/auth.json       # chatgpt 模式；可省略默认 ${CODEX_HOME:-~/.codex}/auth.json
  # apiKeyEnv: CODEX_API_KEY         # api-key 模式

# 可选：控制面全局默认角色覆盖（覆写内置默认，仍可被目标仓覆写；每槽位仅含 model 与 effort）
defaultRoles: {}

# 可选：允许被目标仓库挂载的宿主机全局共享缓存名映射
sharedCaches:
  pnpm-store: ~/.local/share/pnpm/store

repos:
  shgas-iam:
    forge: github-main
    repository: cyy1998/shgas-iam
    gitUrl: git@github.com:cyy1998/shgas-iam.git   # 或 https://github.com/cyy1998/shgas-iam.git
    remote: origin
    baseBranch: main
    manifestPath: .sandcastle/repo.yaml
    draftPr: false
    maxParallelTickets: 4
    autoBuild: false                 # true 时检测到 Dockerfile 哈希变更自动重建镜像
    # 宿主机路径挂载授权白名单（仅允许白名单内的共享缓存；绝不支持 docker.sock 或 host network）
    privileges:
      allowedSharedCaches:
        - pnpm-store
```

### 4.2 Repo Manifest（目标仓库 `.sandcastle/repo.yaml`）

以 `cyy1998/shgas-iam` 为例（全部路径相对目标仓库根且禁止路径逃逸）：

```yaml
version: 1

image:
  dockerfile: .sandcastle/Dockerfile
  context: .sandcastle
  tag: iam-sandcastle:local
  # 预构建镜像模式则改用：name: registry.example/my-sandbox:v1

# 可选：覆写默认约定（省略即采用现有默认值）
conventions:
  branchPrefix: sandcastle/
  ticketTrailer: Sandcastle-Ticket
  labels:
    spec: type:spec
    ticket: type:ticket
    ready: ready-for-agent
    needsAttention: needs-attention
    agentLight: agent:light
    agentDeep: agent:deep

agents:
  source: codex-toml-dir             # codex-toml-dir | inline
  dir: .codex/agents                 # 读取 5 个 toml 的 model 与 model_reasoning_effort，repair 缺省复用 deep

prompts:
  dir: .sandcastle/prompts           # 缺失某阶段文件时自动回退到 shgas-afk/prompts/
  # 可选：追加到 {{PHASE_BOUNDARIES}} 的仓库专属可写阶段约束（避免通用编排器硬编码业务仓库细节）
  writableBoundaries:
    - 保留提交 Hook，禁止使用 `--no-verify`。核对 Hook 改动并重跑失效的检查。
    - 无特权单容器沙箱在会话就绪后提供专用 PostgreSQL、Redis 和 APISIX 测试端点。沙箱无 `docker.sock`，禁止运行 `pnpm test:e2e`。
    - Bun 真实 I/O 先用普通 `await`（失败时先捕获 rejection），再做同步断言。禁止使用 `.resolves`、`.rejects` 或 async `toThrow`。

sandbox:
  env:
    IAM_TEST_POSTGRES_URL: postgresql://iam_test:iam_test@127.0.0.1:55432/iam_test
    IAM_TEST_REDIS_URL: redis://127.0.0.1:56379/0
    IAM_TEST_APISIX_ADMIN_URL: http://127.0.0.1:59180/apisix/admin
    IAM_TEST_APISIX_ADMIN_KEY: iam-gateway-integration-admin-key
    GIT_CONFIG_COUNT: "1"
    GIT_CONFIG_KEY_0: core.hooksPath
    GIT_CONFIG_VALUE_0: .husky
  caches:
    - name: pnpm-store
      scope: shared                  # 需在 Control-Plane Config privileges.allowedSharedCaches 中授权
      sandboxPath: /home/agent/.pnpm-store
    - name: turbo
      scope: repo                    # 自动落在 repos/<id>/caches/turbo
      sandboxPath: /home/agent/.turbo-cache
      envVar: TURBO_CACHE_DIR
  onSandboxReady:
    - command: HUSKY=0 pnpm install --frozen-lockfile --prefer-offline --store-dir /home/agent/.pnpm-store
      timeoutMs: 1200000
    - command: bash .sandcastle/start-test-infra.sh
      timeoutMs: 120000
  # 可选：供 `shgas-afk smoke --repo <id>` 执行的仓库级无特权端到端探针命令
  smokeCommand: >-
    pnpm test:integration --
    --file apps/admin-api/test-integration/resources/redis-resource-lifecycle.integration.test.ts
    --file apps/gateway/test-integration/preview/preview.integration.test.ts
    && test "$(redis-cli -p 56379 -n 31 PING)" = PONG
```

### 4.3 无特权隔离、特权裁决与零凭据边界

- **无特权单容器硬不变量（[ADR-0005](../adr/0005-unprivileged-single-container-sandbox-and-pr-delivery-boundary.md)）**：
  - 无论只读还是可写会话，均**绝不**挂载 `/var/run/docker.sock`、**绝不**开启 `--network=host`、**绝不**传入额外宿主 group、**绝不**挂载 `~/.docker/config.json` 或注入 `DOCKER_HOST`；
  - 容器运行在 Docker 默认隔离网络中，无法访问宿主机 `127.0.0.1` loopback 服务。
- **共享缓存授权校验**：
  - `Repo Manifest` 声明 `scope: shared` 缓存时，若 `Control-Plane Config` 的 `privileges.allowedSharedCaches` 未包含该缓存名或 `sharedCaches` 未配置宿主机路径，预检与启动立即失败并明确指出缺失的授权项。
- **只读评审额外收紧**：`readonly: true` 的双轴评审会话强制将工作树与 `.git` 在内的全部挂载设为 `readonly: true`，仅挂载单向只读 Codex `auth.json` 副本，**绝不挂载** `pnpm-store` 或仓库缓存目录，**绝不注入** `sandbox.env`（例如测试数据库连接串与 Git hook 变量），也不执行 `onSandboxReady`。
- **扩展零泄漏预检（`preflightCredentials`）**：
  - 扫描 `Managed Clone` 根与全部活跃 worktree 的 `.sandcastle/.env`：拒绝声明 `GH_TOKEN`、`GITHUB_TOKEN`、`GITEA_TOKEN` 及 Control-Plane Config 中所有 Forge `tokenEnv`（含空值）；
  - 扫描 `Managed Clone` 的 `.git/config`：拒绝内嵌 URL 凭据（`https://user@`）或 `extraheader = ...authorization`；
  - 校验 `remote` 的全部 fetch/push URL 精确匹配该仓库登记的 `forge.baseUrl + repository`（兼容 SSH 与 HTTPS，兼容内网域名与端口）。

---

## 5. 核心接口契约

### 5.1 `ForgeAdapter`（`src/forge/types.ts`）

```ts
export type IssueState = "OPEN" | "CLOSED";

export type CommentNote = {
  author: string;
  createdAt: string;
  body: string;
};

export type TicketIssue = {
  number: number;
  title: string;
  body: string;
  state: IssueState;
  labels: string[];
  comments: CommentNote[];
  blockedBy: { number: number; state: IssueState }[];
};

export type SpecIssue = {
  number: number;
  title: string;
  body: string;
  state: IssueState;
  labels: string[];
  comments: CommentNote[];
  linkedBranches: string[];
  subIssues: TicketIssue[];
};

export type OpenPullRequest = {
  number: number;
  url: string;
  body: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  headRefOid: string;
};

export type UpsertPrInput = {
  specBranch: string;
  baseBranch: string;
  title: string;
  body: string;
  closeNums: number[];
  draft?: boolean;
};

export type ForgeHealth = {
  ok: boolean;
  login?: string;
  rateLimitRemaining?: number;
  rateLimitResetAt?: string;
  message?: string;
};

export interface ForgeAdapter {
  readonly kind: "github" | "gitea";
  readonly repo: string;
  checkHealth(): Promise<ForgeHealth>;
  listReadySpecs(): Promise<number[]>;
  readSpec(specNumber: number): Promise<SpecIssue>;
  isSpecAuthorized(specNumber: number): Promise<boolean>;
  pauseSpec(specNumber: number, reason: string): Promise<void>;
  findOpenPullRequest(specBranch: string, baseBranch: string, signal?: AbortSignal): Promise<OpenPullRequest | undefined>;
  upsertPullRequest(input: UpsertPrInput): Promise<{ number: number; url: string; reused: boolean }>;
  removeReadyLabel(issueNumber: number, signal?: AbortSignal): Promise<void>;
}
```

- **`GitHubForgeAdapter` 实现要点（`src/forge/github.ts`）**：
  - 直接使用 Bun `fetch` 调用 GraphQL（`readSpec`）与 REST（`listReadySpecs`、`isSpecAuthorized`、标签/评论、PR 查询/创建/更新），零 `gh` 子进程依赖。
  - **所需 GitHub Token 权限**：仅需 `issues: write` 与 `pull_requests: write`（采用 HTTPS 零落盘推送时另需 `contents: write`）；无需读取 Actions 或 Check Runs 权限。
  - **有界自动分页**：单连接硬上限 `500` 条，覆盖评论或子票较多的长寿 Spec，超限仍快速抛错防失控。
  - **限流头解析**：统一解析 `x-ratelimit-remaining`、`x-ratelimit-reset` 与 `retry-after`，供 `check` 展示与 Milestone 2 退避调度使用。

### 5.2 阶段约束注入与 PR 交付收尾（`src/core/orchestrator.ts`）

- **`{{PHASE_BOUNDARIES}}` 统一注入**：`runPhase` 按只读/可写自动生成公共沙箱约束块并注入 prompt 模板：
  - 通用禁止项：禁止在沙箱内调用 Forge API、推送分支或变更远端议题状态；
  - 只读阶段：严格只读，禁止修改文件、Git/Forge 状态或派生子代理；
  - 可写阶段：拼接 `Repo Manifest` 的 `prompts.writableBoundaries` 条目（未声明时仅保留通用完成规则）；
  - 统一完成契约：完成必需检查（可写阶段同时确认工作树干净）后在最后一行单独输出 `<promise>COMPLETE</promise>`，受阻时省略完成标记并报告安全恢复点。
- **固定交付顺序（Ready 与 Draft 统一收尾）**：
  1. 复核 Spec 仍获授权（`OPEN`、带 `type:spec` 与 `ready-for-agent` 且无 `needs-attention`）；
  2. 若同仓库 `<specBranch> -> <baseBranch>` 已存在 Open PR，校验其 `state === "OPEN"` 且 `headRefOid` 为 `finalSha` 的祖先（允许相等），防止覆盖外部未合入提交；
  3. 非强制推送精确提交 `git push -u <remote> <finalSha>:refs/heads/<specBranch>`，并经 `git ls-remote --heads` 核验远端 SHA 精确等于 `finalSha`；
  4. 幂等复用或创建 PR（补齐父 Spec 与全部已集成 tickets 的逐行 `Closes #<N>`；已有 PR 保持原状态，新建时按 `--draft` / `draftPr` 决定是否 Draft）；
  5. 使用独立宽限信号校验 PR 为 `OPEN` 且 `headRefOid === finalSha`，随即移除父 Spec 的 `ready-for-agent`，完成交付提交点。两次调用共享 `min(15s, shutdownTimeoutSec / 2)` 的时限。
  6. 逐项清理已集成 Ticket 的分支与 worktree、Ticket 的 `ready-for-agent` 标签及 Spec worktree，保留本地 Integration Branch ref。清理失败发出 `spec.delivery_cleanup_failed`，继续其余清理。详见 [ADR-0009](../adr/0009-phase-bounds-transient-classification-and-delivery-commit-point.md)。

### 5.3 核心事件流与优雅停机（`src/core/events.ts` & `signals.ts`）

```ts
export type PhaseKind =
  | "implement"
  | "merge"
  | "review-standards"
  | "review-spec"
  | "repair";

export type RunEvent =
  | { type: "spec.started"; ts: string; repoId: string; spec: number; branch: string; mergeBase: string }
  | { type: "spec.delivered"; ts: string; repoId: string; spec: number; branch: string; prUrl: string; tickets: number[] }
  | { type: "spec.delivery_cleanup_failed"; ts: string; repoId: string; spec: number; step: "ticket_branch" | "ticket_label" | "spec_worktree"; target: string; error: string }
  | { type: "spec.paused"; ts: string; repoId: string; spec: number; reason: string }
  | { type: "spec.stopped"; ts: string; repoId: string; spec: number; reason: "unauthorized" | "aborted" }
  | { type: "ticket.dispatched"; ts: string; repoId: string; spec: number; ticket: number; role: string; branch: string }
  | { type: "ticket.merged"; ts: string; repoId: string; spec: number; ticket: number; mergeSha: string; viaMerger: boolean }
  | { type: "ticket.failed"; ts: string; repoId: string; spec: number; ticket: number; error: string }
  | { type: "phase.started"; ts: string; repoId: string; spec: number; ticket?: number; phase: PhaseKind; runId: string; readonly: boolean }
  | { type: "phase.sandbox_created"; ts: string; repoId: string; runId: string; sandboxId?: string }
  | { type: "phase.agent_stream"; ts: string; repoId: string; runId: string; streamType: "text" | "toolCall"; text?: string; toolName?: string; toolArgs?: string }
  | { type: "phase.completed"; ts: string; repoId: string; runId: string; durationMs: number; usage?: unknown; contextWindow?: unknown }
  | { type: "phase.failed"; ts: string; repoId: string; runId: string; durationMs: number; error: string; aborted: boolean };

export interface EventSink {
  emit(event: RunEvent): void;
}
```

- **二段式信号处理**：
  - 首次 `SIGINT` / `SIGTERM`：触发根 `AbortController.abort()`，停止新派发，并等待在途沙箱退出与单向 `auth.json` 临时目录清理。已由 Forge 接受 PR 的 Spec 在独立宽限内继续完成交付提交点，停机时保留待清理的 worktree 和本地分支。停机绝不给 Spec 添加 `needs-attention`，最终退出码为 `130`（SIGINT）或 `143`（SIGTERM）。
  - 第二次 `SIGINT`：立即强制退出。

### 5.4 CLI 命令面（Milestone 1）

| 命令 | 行为 |
| --- | --- |
| `shgas-afk check [--repo <id>]` | 预检 Docker、镜像与 Dockerfile 哈希（不隐式构建）、Codex 认证、Forge 连通性/限流、远端 URL、零凭据边界、Repo Manifest 与共享缓存授权。 |
| `shgas-afk build --repo <id>` | 拉取 `Trusted Baseline`，自动透传当前宿主 UID/GID 为 `AGENT_UID`/`AGENT_GID` 构建镜像，并记录 Dockerfile 内容短哈希。 |
| `shgas-afk smoke [--repo <id>]` | Bun 真实无特权 Docker 冒烟：验证只读与可写沙箱均无 `docker.sock` / `--network=host`（经宿主机 loopback HTTP 探针校验）、只读隔离边界、可写 `onSandboxReady` 与缓存挂载、零宿主 `.git/config` 篡改、`onAgentStreamEvent` 回调与 `AbortSignal` 中断清理；指定 `--repo` 且声明 `sandbox.smokeCommand` 时执行仓库级无特权端到端探针。 |
| `shgas-afk run --repo <id> [--spec <N>] [--iterations <N>] [--parallel <N>] [--draft] [--json]` | 获取 `repos/<id>/repo.lock` 排他锁后执行一次编排；`--json` 将 `ConsoleJsonSink` 切换为纯 JSONL 输出。 |
| `shgas-afk export-branch --repo <id> --spec <N> [--to <local-repo-path>]` | 输出从 `Managed Clone` 拉取 `Integration Branch` 到本地的精确 `git fetch` 命令；传入 `--to` 时直接执行非强制拉取（若本地已有非祖先分支则拒绝覆盖）。 |

---

## 6. `shgas-iam` 零代码非破坏过渡改动

在 Milestone 1 回归阶段，`cyy1998/shgas-iam` 已经完成无特权单容器沙箱与 PR 交付收尾精简（`#455` / `#463` / `#464`），因此接入 `shgas-afk` **无需改动任何 JS/TS 脚本**，仅需一个单文件 PR（完整保留旧 `pnpm sandcastle` 入口不变）：

1. 新增 `.sandcastle/repo.yaml`（内容对齐 §4.2，指向现有 `.sandcastle/Dockerfile`、`.codex/agents`、`.sandcastle/prompts` 与 `.sandcastle/start-test-infra.sh`）。

---

## 7. 实施顺序与验收清单

建议按以下 5 步串行推进，**步骤 2 为不可逾越的 Bun 兼容硬闸门**：

1. **工程骨架与配置/沙箱层**：初始化 `package.json`（Bun + `@ai-hero/sandcastle@0.14.0` + `zod` + `@biomejs/biome`）、`tsconfig.json`、`biome.json`、`src/config/*`、`src/git/*`、`src/sandbox/*`（无特权单容器 `session.ts` + `image.ts` + 单向只读 `codex.ts`）。
2. **硬闸门 — Bun 真实无特权 Docker `smoke`**：优先实现 `src/cli/smoke.ts`，在 Bun 1.4.5 下实测只读隔离、可写无特权沙箱（含宿主机 loopback 探针隔离校验、hooks 与缓存挂载）、`onAgentStreamEvent` 实时事件流与 `AbortSignal` 中断回收。若遇 `@effect/platform-node` 兼容性阻断立即停下评估，不带病继续。
3. **Forge 与编排内核**：实现 `src/forge/{types,github}.ts`（直连 HTTP + 有界分页 500 + 限流解析）、`src/core/{types,events,signals,orchestrator}.ts`（含 5 阶段、`{{PHASE_BOUNDARIES}}` 注入、推前已有 PR 祖先校验、统一 PR 交付收尾与二段式优雅中断）、`prompts/` 内置 5 阶段默认模板与 `src/cli/{lock,main}.ts`。
4. **完整边界单测与静态检查**：迁移并扩展原 `boundaries.test.ts`（覆盖无特权会话边界、共享缓存授权裁决、多 Host 远端校验、临时 HTTPS 认证、有界分页溢出、票级调度与按需冲突合并、推前 PR 祖先校验、中断不打 `needs-attention`、三层角色继承），全部通过 `bun test`、`bun run typecheck`、`bun run lint`。
5. **`shgas-iam` 端到端回归**：在 `shgas-iam` 落地单文件 `.sandcastle/repo.yaml` 过渡 PR，使用 `shgas-afk check --repo shgas-iam`、`shgas-afk smoke --repo shgas-iam` 与真实 `--spec --draft` 回归完成 Milestone 1 验收。
