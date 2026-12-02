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

## 工作流与 Issue 路由

本仓库 [`docs/workflow/`](docs/workflow/README.md) 是所有接入 `shgas-afk` 业务仓库（含本仓）的通用 Agent 工作流唯一权威：

- 选型、分支、手动 PR 交付 → [`docs/workflow/README.md`](docs/workflow/README.md)（新仓接入见 [`onboarding.md`](docs/workflow/onboarding.md)）
- Issue、标签、`/to-spec`、`/to-tickets`、`/triage`、`/wayfinder`、AFK 交接/回流 → [`docs/workflow/issues-and-afk.md`](docs/workflow/issues-and-afk.md)
- 高层工程原则（pstack 24 条） → [`docs/workflow/principles.md`](docs/workflow/principles.md)

**本仓参数**：

- **Issue tracker**：GitHub `cyy1998/shgas-afk` · 默认分支 `main` · `PRs as a request surface: no`
- **Triage labels**：与 `shgas-afk` 默认约定一致（无仓级覆写）
- **AFK 与本地验证**：契约 [`.sandcastle/repo.yaml`](.sandcastle/repo.yaml) · 验证命令见上文[工程与测试约束](#工程与测试约束)
- **Domain docs**：单上下文布局（[`GLOSSARY.md`](GLOSSARY.md)、[`docs/adr/`](docs/adr/)、[`docs/design/`](docs/design/)），沿用 `GLOSSARY.md` 术语，冲突 ADR 显式上报

**硬护栏**：① 所有 `gh` 命令显式传 `--repo cyy1998/shgas-afk`；② 发布多票 `Spec`/`Ticket` 时先建完原生任务图并推送分支，最后按**先全部子 `Ticket`、最后父 `Spec`** 顺序补打 `ready-for-agent`。
