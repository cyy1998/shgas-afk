# Milestone 1 设计文档：独立仓库骨架、核心解耦与 Bun Docker 冒烟

本文档沉淀 `$grill-with-docs` 讨论确认的 Milestone 1 具体设计，作为编码实施与验收的唯一基线。领域术语以 [`GLOSSARY.md`](../../GLOSSARY.md) 为准，关键架构权衡见 [`docs/adr/`](../adr/)。

## 1. 目标与范围边界

### 纳入范围（In Scope）

- 在独立仓库 `shgas-afk`（Bun + TypeScript + Biome + Zod）中建立通用编排引擎，迁移并解耦原 `shgas-iam/.sandcastle/` 核心能力。
- 落地 **Managed Clone**（[ADR-0001](../adr/0001-daemon-owned-detached-clones.md)）、**双层配置信任边界**（[ADR-0002](../adr/0002-two-layer-config-trust-boundary.md)）、**直连 HTTP `ForgeAdapter`（首发 GitHub）与零落盘 Git 认证**（[ADR-0003](../adr/0003-direct-http-forge-adapter-and-ephemeral-git-auth.md)）以及**短命清理容器契约**（[ADR-0004](../adr/0004-out-of-process-resource-cleanup-contract.md)）。
- 落地 `RunEvent` + `EventSink`（内置 `ConsoleJsonSink`、`FileLogSink`）、SDK `onAgentStreamEvent` 接入与二段式优雅停机（`AbortSignal`）。
- 交付单次运行 CLI（`check` / `build` / `smoke` / `run` / `export-branch`）与 per-repo 文件锁。
- 通过 **Bun 真实 Docker `smoke` 硬闸门**，并以非破坏方式接入 `cyy1998/shgas-iam` 完成真实回归验收。

### 明确不纳入（Out of Scope，见 Roadmap）

- 常驻后台 Daemon、多仓轮询调度器、全局并发池与重验证全局互斥锁（Milestone 2）。
- `bun:sqlite` 持久化、HTTP/SSE 服务与内置 Web 控制面板（Milestone 2–3）。
- 拆除 `shgas-iam` 旧 `.sandcastle/*.ts` 代码（Milestone 3 稳定接管后再拆除）。
- `GiteaForgeAdapter` 实现（Milestone 4，本阶段仅冻结平台无关接口与多 Host Git 校验）。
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
├── prompts/                         # 内置默认 5 阶段 Prompt 模板
│   ├── implement.md
│   ├── merge.md
│   ├── review-standards.md
│   ├── review-spec.md
│   └── repair-and-verify.md
└── src/
    ├── config/
    │   ├── control-plane.ts         # Control-Plane Config Schema（Zod）与加载
    │   ├── repo-manifest.ts         # Repo Manifest Schema（Zod）与特权裁决校验
    │   ├── credentials.ts           # tokenEnv / tokenFile / tokenCommand 解析
    │   └── roles.ts                 # Role Slot 三层合并（内置 ← 控制面 ← 目标仓）
    ├── core/
    │   ├── types.ts                 # SpecIssue / TicketIssue / AfkOptions / AfkResult
    │   ├── events.ts                # RunEvent 联合类型、EventSink、ConsoleJsonSink、FileLogSink
    │   ├── orchestrator.ts          # 任务图前沿调度、票级并行、串行合并与按需 Merger、双轴评审、修复、交付
    │   └── signals.ts               # 二段式 SIGINT/SIGTERM 处理与 AbortController 协调
    ├── forge/
    │   ├── types.ts                 # 平台无关 ForgeAdapter 接口
    │   └── github.ts                # GitHub GraphQL + REST（Bun fetch + 有界分页 + 限流头解析）
    ├── git/
    │   ├── command.ts               # 宿主命令执行、临时 HTTPS 认证注入（GIT_ASKPASS / extraHeader）
    │   ├── security.ts              # 多 Host 远端 URL 校验与扩展凭据预检
    │   └── clone.ts                 # Managed Clone 初始化、Trusted Baseline 同步、worktree、trailer、合并核验
    ├── sandbox/
    │   ├── image.ts                 # Dockerfile 哈希计算、显式 build 与可选 autoBuild
    │   ├── codex.ts                 # Codex 认证校验、单向只读 auth.json 暂存与 role provider 构造
    │   ├── cleanup.ts               # docker inspect 停机校验 + 短命清理容器协议（0 / 20 / 非零）
    │   └── session.ts               # 只读/可写 Docker bind-mount 会话工厂与 artifactsDir 隔离挂载
    ├── cli/
    │   ├── main.ts                  # CLI 参数解析与子命令分发
    │   ├── lock.ts                  # per-repo 排他文件锁（repo.lock）
    │   └── smoke.ts                 # Bun 真实 Docker 冒烟脚本（首个硬验收闸门）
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
        │   └── turbo/               # 仓库级跨次缓存
        ├── resources/
        │   └── run-<runId>/         # 本轮可写会话 registry.jsonl 目录
        ├── artifacts/
        │   └── <runId>/             # 本轮 artifactsDir 持久留存（不污染 worktree）
        └── logs/
            └── <runId>.log          # 单阶段完整 Agent 日志
```

- **Trusted Baseline 读取**：每次运行前 `git fetch <remote> <baseBranch>`，将 `repo/` detached 切换到 `FETCH_HEAD`（且核验干净），全部执行控制资产（`.sandcastle/repo.yaml`、`Dockerfile`、`prompts/`、`.codex/agents/*.toml`）统一从该受信任快照读取。

---

## 4. 两层配置契约与特权裁决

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

# 可选：控制面全局默认角色覆盖（覆写内置默认，仍可被目标仓覆写）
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
    # 宿主机特权白名单（越权声明直接拒绝启动）
    privileges:
      allowDockerSocket: true
      allowHostNetwork: true
      allowCleanupContainer: true
      allowedSharedCaches:
        - pnpm-store
      dockerRegistryConfigFile: ~/.config/shgas-afk/secrets/docker-config.json # 可选只读挂载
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
  dir: .codex/agents                 # 兼容现有 5 个 toml，repair 缺省复用 deep

prompts:
  dir: .sandcastle/prompts           # 缺失某阶段文件时自动回退到 shgas-afk/prompts/

sandbox:
  network: host                      # 需 privileges.allowHostNetwork=true
  dockerSocket: true                 # 需 privileges.allowDockerSocket=true
  env:
    IAM_E2E_LIFECYCLE: fresh
    GIT_CONFIG_COUNT: "1"
    GIT_CONFIG_KEY_0: core.hooksPath
    GIT_CONFIG_VALUE_0: .husky
  caches:
    - name: pnpm-store
      scope: shared                  # 需在 privileges.allowedSharedCaches 中授权
      sandboxPath: /home/agent/.pnpm-store
    - name: turbo
      scope: repo                    # 自动落在 repos/<id>/caches/turbo
      sandboxPath: /home/agent/.turbo-cache
      envVar: TURBO_CACHE_DIR
  onSandboxReady:
    - command: HUSKY=0 pnpm install --frozen-lockfile --prefer-offline --store-dir /home/agent/.pnpm-store
      timeoutMs: 1200000
  resources:
    registryEnv: IAM_TEST_RESOURCE_REGISTRY
    artifactsDir: test-results/integration
    cleanupCommand: node scripts/run-test-resource-cleanup.mjs --registry "{{REGISTRY_FILE}}"
    cleanupTimeoutMs: 120000         # 需 privileges.allowCleanupContainer=true
```

### 4.3 特权裁决与零凭据边界

- **特权裁决**：`Repo Manifest` 要求 `dockerSocket: true`、`network: host`、`scope: shared` 缓存或 `resources.cleanupCommand` 时，若 Control-Plane Config 未对应放行，预检与启动立即失败并明确指出缺失的授权项。
- **只读评审零特权**：`readonly: true` 的双轴评审会话强制所有挂载（含工作树与 `.git`）为 `readonly: true`，仅挂单向只读 Codex 认证副本，**绝不挂载** `docker.sock`、缓存目录、Docker registry 配置与 `resources/artifacts`，也不启用 `network: host` 或 `hooks`。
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
  removeReadyLabel(issueNumber: number): Promise<void>;
  upsertPullRequest(input: UpsertPrInput): Promise<{ number: number; url: string; reused: boolean }>;
}
```

- `GitHubForgeAdapter` 直接使用 `fetch` 调用 GraphQL（`listReadySpecs`、`readSpec`、`isSpecAuthorized`）与 REST（PR 查询/创建/更新、标签与评论）。
- 所有 GraphQL 连接采用**有界自动分页**（单连接硬上限 `500` 条，覆盖评论/子票较多的长寿 Spec，超限仍快速抛错防失控）。
- HTTP 响应统一解析 `x-ratelimit-remaining`、`x-ratelimit-reset` 与 `retry-after`，便于 `check` 展示与后续 Daemon 退避。

### 5.2 短命清理容器协议（`src/sandbox/cleanup.ts`）

1. 可写沙箱退出后，先经 `docker inspect --format '{{.State.Running}}' <sandboxId>` 确认容器明确停止或已移除；若仍在运行则报错并保留 registry 目录。
2. 读取 `repos/<id>/resources/run-<runId>/registry.jsonl`：若文件为空则跳过清理容器并直接删除临时目录。
3. 若非空，使用目标仓库同一沙箱镜像启动短命容器执行清理命令：
   - 参数：`docker run --rm --network host --user <uid>:<gid> --group-add <dockerGid> -v /var/run/docker.sock:/var/run/docker.sock -v <worktree>:/home/agent/workspace -v <registryDir>:/home/agent/workspace/<registryRelDir> [-v <artifactsDir>:/home/agent/workspace/<artifactsRelDir>] -w /home/agent/workspace -e DOCKER_HOST=unix:///var/run/docker.sock -e SHGAS_AFK_REGISTRY_FILE=<registryRelFile> <image> sh -lc <renderedCleanupCommand>`
   - 默认超时 `120_000ms`（可由 Manifest `cleanupTimeoutMs` 覆盖）。
4. 退出码语义：
   - **`0`**：非保留资源均已清理且无保留项 → 删除 `registryDir` 与 worktree 空挂载点。
   - **`20`**：已清理非保留资源，但存在 `keep: true` 保留环境 → 判定清理成功，**保留** `registryDir` 并发射提示事件。
   - **其他非零或超时**：清理失败 → 保留 `registryDir` 并向上抛错。

### 5.3 核心事件流与优雅中断（`src/core/events.ts` & `signals.ts`）

```ts
export type PhaseKind = "implement" | "merge" | "review-standards" | "review-spec" | "repair";

export type RunEvent =
  | { type: "spec.started"; ts: string; repoId: string; spec: number; branch: string; mergeBase: string }
  | { type: "spec.delivered"; ts: string; repoId: string; spec: number; branch: string; prUrl: string; tickets: number[] }
  | { type: "spec.paused"; ts: string; repoId: string; spec: number; reason: string }
  | { type: "spec.stopped"; ts: string; repoId: string; spec: number; reason: "unauthorized" | "aborted" }
  | { type: "ticket.dispatched"; ts: string; repoId: string; spec: number; ticket: number; role: string; branch: string }
  | { type: "ticket.merged"; ts: string; repoId: string; spec: number; ticket: number; mergeSha: string; viaMerger: boolean }
  | { type: "ticket.failed"; ts: string; repoId: string; spec: number; ticket: number; error: string }
  | { type: "phase.started"; ts: string; repoId: string; spec: number; ticket?: number; phase: PhaseKind; runId: string; readonly: boolean }
  | { type: "phase.sandbox_created"; ts: string; repoId: string; runId: string; sandboxId?: string }
  | { type: "phase.agent_stream"; ts: string; repoId: string; runId: string; streamType: "text" | "toolCall"; text?: string; toolName?: string; toolArgs?: string }
  | { type: "phase.completed"; ts: string; repoId: string; runId: string; durationMs: number; usage?: unknown; contextWindow?: unknown }
  | { type: "phase.failed"; ts: string; repoId: string; runId: string; durationMs: number; error: string; aborted: boolean }
  | { type: "cleanup.completed"; ts: string; repoId: string; runId: string; kept: boolean };

export interface EventSink {
  emit(event: RunEvent): void;
}
```

- **二段式信号处理**：
  - 首次 `SIGINT` / `SIGTERM`：触发根 `AbortController.abort()` → 传递至所有在途 SDK `run({ signal })` → 停止新派发，等待在途 `session.cleanup()` 完成停机核验与资源清理；保留 worktree 与本地分支，**绝不给 Spec 添加 `needs-attention`**；最终退出码 `130`（SIGINT）或 `143`（SIGTERM）。
  - 第二次 `SIGINT`：立即强制退出。

### 5.4 CLI 命令面（Milestone 1）

| 命令 | 行为 |
| --- | --- |
| `shgas-afk check [--repo <id>]` | 预检 Docker、镜像与 Dockerfile 哈希（不隐式构建）、Codex 认证、Forge 连通性与限流、远端 URL、零凭据边界、Repo Manifest 与特权授权。 |
| `shgas-afk build --repo <id>` | 拉取 `Trusted Baseline`，自动透传当前宿主 UID/GID 为 `AGENT_UID`/`AGENT_GID` 构建镜像，并打上 Dockerfile 内容短哈希标签/记录。 |
| `shgas-afk smoke [--repo <id>]` | Bun 真实 Docker 冒烟：验证只读评审隔离、可写 hooks + 缓存、短命清理容器（含 `0` 与 `20` 退出码分支）、`onAgentStreamEvent` 回调与 `AbortSignal` 中断清理。 |
| `shgas-afk run --repo <id> [--spec <N>] [--iterations <N>] [--parallel <N>] [--draft] [--json]` | 获取 `repos/<id>/repo.lock` 排他锁后执行一次编排；`--json` 将 `ConsoleJsonSink` 切换为纯 JSONL 输出。 |
| `shgas-afk export-branch --repo <id> --spec <N> [--to <local-repo-path>]` | 输出从 `Managed Clone` 拉取 `Integration Branch` 到本地的精确 `git fetch` 命令；传入 `--to` 时直接执行非强制拉取（若本地已有非祖先分支则拒绝覆盖）。 |

---

## 6. `shgas-iam` 非破坏过渡改动

在 Milestone 1 回归阶段，`cyy1998/shgas-iam` 仅需一个极小的增量 PR（完整保留旧 `pnpm sandcastle` 入口不变）：

1. 新增 `.sandcastle/repo.yaml`（内容对齐 §4.2）。
2. 扩展 `scripts/run-test-resource-cleanup.mjs` 支持 `--registry <repo-relative-registry.jsonl>`：
   - 复用现有 `readManagedResourceRegistry` / `readManagedResourceRun` / `cleanupManagedResources(..., { respectKeep: true })` 逆序清理；
   - 全部成功且无 `keep: true` 时以退出码 `0` 退出；
   - 全部非保留项清理成功且至少存在一项 `keep: true` 时打印保留提示并以退出码 `20` 退出；
   - 任一清理失败时以退出码 `1` 退出。

---

## 7. 实施顺序与验收清单

建议按以下 5 步串行推进，**步骤 2 为不可逾越的 Bun 兼容硬闸门**：

1. **工程骨架与配置层**：初始化 `package.json`（Bun + `@ai-hero/sandcastle@0.14.0` + `zod` + `@biomejs/biome`）、`tsconfig.json`、`biome.json`、`src/config/*`、`src/git/*`、`src/sandbox/*`（含清理容器与单向 Codex 暂存）。
2. **硬闸门 — Bun 真实 Docker `smoke`**：优先实现 `src/cli/smoke.ts`，在 Bun 1.4.5 下实测只读隔离、可写沙箱、短命清理容器（`0`/`20`）、`onAgentStreamEvent` 实时事件流与 `AbortSignal` 中断回收。若遇 `@effect/platform-node` 兼容性阻断立即停下评估，不带病继续。
3. **Forge 与编排内核**：实现 `src/forge/github.ts`（直连 HTTP + 有界分页 500 + 限流解析）、`src/core/orchestrator.ts`（含 `RunEvent` + 二段式优雅中断）、`prompts/` 内置默认模板与 `src/cli/main.ts`。
4. **完整边界单测与静态检查**：迁移并扩展原 `boundaries.test.ts`（覆盖双层特权裁决、多 Host 远端校验、临时 HTTPS 认证、有界分页溢出、短命清理容器 `0`/`20`/失败分支、中断不打 `needs-attention`、三层角色继承），全部通过 `bun test`、`bun run typecheck`、`bun run lint`。
5. **`shgas-iam` 端到端回归**：在 `shgas-iam` 落地最小过渡 PR，使用 `shgas-afk check --repo shgas-iam`、`shgas-afk smoke --repo shgas-iam` 与至少一次真实 `--spec --draft` 回归完成 Milestone 1 验收。
