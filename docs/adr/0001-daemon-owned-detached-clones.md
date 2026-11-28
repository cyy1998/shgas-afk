---
status: accepted
---

# Daemon 独占维护 detached 非 bare 克隆

本系统需要作为长期后台服务同时编排多个仓库，不能与开发者日常本地工作目录共享 `.git` 元数据或分支检出状态。决定为每个 Managed Repository 在独立数据目录下维护一份独占的普通非 bare 克隆（主目录停留在 detached HEAD，所有 Spec/Ticket worktree 建在同级 `worktrees/` 下），而非复用开发者本地目录或使用 bare 克隆。

## Considered Options

- **复用开发者本地目录**：暂停后切出调试方便，但会与日常开发共享 `.git` 与分支占用锁，且无法脱离本机开发路径独立部署。
- **使用 bare 克隆**：省去主目录检出，但读取 `Trusted Baseline` 下的 `.sandcastle/repo.yaml`、`Dockerfile`、`prompts/` 与 `.codex/agents/*.toml` 时需额外构造临时导出目录，且不如标准 `.git` 布局与 Sandcastle bind-mount linked worktree 契约兼容。

## Consequences

- 交接给 AFK 的设计分支必须先推送到远端；`needs-attention` 暂停后由 CLI/控制台提供从 Managed Clone 拉取分支到本地的排障命令。
- 主克隆停留在 detached HEAD，避免锁定基线分支（如 `main`），同时各 Spec 与 Ticket worktree 相互隔离。
