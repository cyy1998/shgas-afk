# shgas-afk Agent 指引

本仓库是独立的多仓库 Sandcastle AFK 后台编排服务（Bun + TypeScript）。

## 阅读顺序

1. **项目定位与路线图**：[`README.md`](README.md)
2. **领域术语（术语唯一来源）**：[`GLOSSARY.md`](GLOSSARY.md) — 代码类型、文档、issue 与测试命名须与词表保持一致，不混用已排除同义词。
3. **架构决策**：[`docs/adr/`](docs/adr/) — 涉及配置信任边界、Managed Clone 布局、Forge 适配、无特权单容器沙箱或 PR 交付边界前必读相关 ADR；不得静默推翻已接受 ADR。
4. **阶段设计**：[`docs/design/milestone-1.md`](docs/design/milestone-1.md)、[`docs/design/milestone-2.md`](docs/design/milestone-2.md)、[`docs/design/milestone-3.md`](docs/design/milestone-3.md)

## 工程与测试约束

- **运行时与工具链**：Bun + TypeScript（`strict: true`、`noUncheckedIndexedAccess: true`）+ Biome + Zod。配置文件使用 Bun 原生 `Bun.YAML` / `Bun.TOML` 解析。
- **Bun 异步测试硬约束**：对子进程、文件系统、Docker、HTTP 等真实 I/O Promise，先用普通 `await` 完成（失败路径先 `try/catch` 捕获 rejection），再做同步断言；禁止使用 `await expect(...).resolves` / `.rejects` 或 async `toThrow`。
- **安全边界**：
  - 绝不向 `.git/config` 或 `.env` 写入 Forge / Git Token；
  - 所有沙箱（含可写与只读）均为**无特权单容器**，严禁挂载宿主机 `/var/run/docker.sock`、开启 `--network=host`、加入宿主 Docker 组或挂载宿主 Docker registry 凭据；
  - 只读评审会话额外禁止挂载共享缓存、仓库缓存与可写测试环境变量，不执行就绪钩子，并将工作树与 `.git` 强制设为只读；
  - 全部执行控制资产（Repo Manifest、`Dockerfile`、`prompts/`、角色定义）仅从受信任的 `Trusted Baseline` 读取。
- **验证命令与节奏**：
  - 常规代码/配置改动：`bun run lint`、`bun run typecheck`、`bun test` 与 `git diff --check`；
  - 沙箱与 Docker 隔离改动（`src/sandbox/`、`src/cli/smoke.ts`、`.sandcastle/Dockerfile`）：额外在**宿主机**运行 `bun run smoke`（真实无特权 Docker 冒烟；禁止在无特权沙箱容器内运行）；
  - 纯文档改动：`git diff --check`，核对相对链接可达及术语与 [`GLOSSARY.md`](GLOSSARY.md) 一致。

## Agent skills 与多仓统一工作流

本仓库 [`docs/workflow/`](docs/workflow/README.md) 是所有接入 `shgas-afk` 业务仓库的通用 Agent 工作流唯一权威指南（本仓自身 `Repo Manifest` 位于 [`.sandcastle/repo.yaml`](.sandcastle/repo.yaml)）。

- **本仓参数**：Forge = GitHub，仓库 = `cyy1998/shgas-afk`，默认分支 = `main`，`PRs as a request surface: no`。
- **操作硬护栏**：① 所有 `gh` 命令显式传入 `--repo cyy1998/shgas-afk`（严禁误发至上游仓库）；② 发布多票 `Spec`/`Ticket` 时先建原生任务图并推送分支，最后按**先全部子 `Ticket`、最后父 `Spec`** 顺序补打 `ready-for-agent`。

### Issue tracker

托管在 `cyy1998/shgas-afk` GitHub Issues（`PRs as a request surface: no`）。操作命令、原生任务图与 Wayfinding 规程见 [`docs/workflow/issue-tracker.md`](docs/workflow/issue-tracker.md)。

### Triage labels

采用上游 5 个 canonical triage 标签与 `shgas-afk` 默认控制标签（`type:spec`、`type:ticket`、`agent:light`、`agent:deep`、`needs-attention`、`wayfinder:*`）。准入边界与含义见 [`docs/workflow/triage-labels.md`](docs/workflow/triage-labels.md)。

### Domain docs

单上下文（single-context）布局：根目录 `GLOSSARY.md`、`docs/adr/` 与 `docs/design/`。消费规则见 [`docs/agents/domain.md`](docs/agents/domain.md)。

### Workflow

首次落盘、分支管理、提交、推送、手动 PR 交付、AFK 交接/异常回流或并发只读调查前，按需阅读 [`docs/workflow/README.md`](docs/workflow/README.md)（含[交接与边界](docs/workflow/sandcastle-afk.md)、[代码调查与子代理协作](docs/workflow/code-investigation.md)）。
