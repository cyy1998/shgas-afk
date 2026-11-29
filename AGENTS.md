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
- **验证命令**（代码骨架初始化后生效）：
  - `bun test`：边界与契约单元测试
  - `bun run typecheck`：TypeScript 严格类型检查
  - `bun run lint`：Biome 格式与 lint 检查
  - `bun run smoke`：真实无特权 Docker 沙箱冒烟验证

## Agent skills

### Issue tracker

本仓库的 Spec、Ticket 与 wayfinding 记录统一托管在 `cyy1998/shgas-afk` GitHub Issues（使用 `gh` CLI，并接入 `shgas-afk` 原生 Spec 任务图与 PR 交付流）。See `docs/agents/issue-tracker.md`.

### Triage labels

保留 5 个默认 triage 标签，并配套 `shgas-afk` 编排类型、Role Slot 与暂停标签（`type:spec`、`type:ticket`、`agent:light`、`agent:deep`、`needs-attention`）。See `docs/agents/triage-labels.md`.

### Domain docs

采用单上下文（single-context）领域文档布局，以根目录 `GLOSSARY.md`、`docs/adr/` 与 `docs/design/` 为事实来源。See `docs/agents/domain.md`.

### Workflow

分析设计与执行交付分离（T3 Code 负责设计/Fast Track，`shgas-afk` 负责完整 Spec 无人值守执行与 PR 交付；本仓库自身 `Repo Manifest` 位于 `.sandcastle/repo.yaml`）。See `docs/agents/workflow.md`.
