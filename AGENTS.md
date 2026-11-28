# shgas-afk Agent 指引

本仓库是独立的多仓库 Sandcastle AFK 后台编排服务（Bun + TypeScript）。

## 阅读顺序

1. **项目定位与路线图**：[`README.md`](README.md)
2. **领域术语（术语唯一来源）**：[`GLOSSARY.md`](GLOSSARY.md) — 代码类型、文档、issue 与测试命名须与词表保持一致，不混用已排除同义词。
3. **架构决策**：[`docs/adr/`](docs/adr/) — 涉及配置信任边界、Managed Clone 布局、Forge 适配、无特权单容器沙箱或远端 CI Gate 闭环前必读相关 ADR；不得静默推翻已接受 ADR。
4. **阶段设计**：[`docs/design/milestone-1.md`](docs/design/milestone-1.md)

## 工程与测试约束

- **运行时与工具链**：Bun + TypeScript（`strict: true`、`noUncheckedIndexedAccess: true`）+ Biome + Zod。配置文件使用 Bun 原生 `Bun.YAML` / `Bun.TOML` 解析。
- **Bun 异步测试硬约束**：对子进程、文件系统、Docker、HTTP 等真实 I/O Promise，先用普通 `await` 完成（失败路径先 `try/catch` 捕获 rejection），再做同步断言；禁止使用 `await expect(...).resolves` / `.rejects` 或 async `toThrow`。
- **安全边界**：
  - 绝不向 `.git/config` 或 `.env` 写入 Forge / Git Token；
  - 所有沙箱（含可写与只读）均为**无特权单容器**，严禁挂载宿主机 `/var/run/docker.sock`、开启 `--network=host`、加入宿主 Docker 组或挂载宿主 Docker registry 凭据；
  - 只读评审会话额外禁止挂载共享缓存、仓库缓存与可写测试环境变量，不执行就绪钩子，并将工作树与 `.git` 强制设为只读；
  - 全部执行控制资产（Repo Manifest、`Dockerfile`、`prompts/`、角色定义）仅从受信任的 `Trusted Baseline` 读取；
  - 远端 CI 失败日志注入沙箱前必须完成 VT 控制符清理、敏感凭据脱敏与尾部行/字符截断。
- **验证命令**（代码骨架初始化后生效）：
  - `bun test`：边界与契约单元测试
  - `bun run typecheck`：TypeScript 严格类型检查
  - `bun run lint`：Biome 格式与 lint 检查
  - `bun run smoke`：真实无特权 Docker 沙箱冒烟验证
