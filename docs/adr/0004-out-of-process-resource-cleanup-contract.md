---
status: accepted
---

# 进程外测试资源清理契约

目标仓库的集成与 E2E 测试可能在可写沙箱内通过 `docker.sock` 拉起临时容器与网络，但编排引擎不应直接 import 某个业务仓库的内部清理脚本，宿主机也不应为每个目标仓库维护不同版本的业务语言运行时（如 Node/pnpm/Python）。决定采用基于短命清理容器的进程外清理协议：`shgas-afk` 负责为每次可写会话准备运行级 registry 文件并挂载进沙箱；在容器退出后先通过 `docker inspect` 确认原沙箱已停止，若 registry 非空，则复用目标仓库自身的沙箱镜像启动一次短命清理容器（挂载同一 worktree 与 `docker.sock`）执行获宿主授权的 `cleanupCommand` 并传入 registry 路径，依据约定退出码/标记决定是否保留或删除临时目录。

## Considered Options

- **在宿主机直接执行业务清理命令**：省去一次极短容器启动，但要求宿主机安装所有托管仓库清理脚本所需的语言运行时与依赖（例如 `shgas-iam` 的清理脚本依赖 `worktree` 内 `node_modules` 及 Node 24）。
- **由 `shgas-afk` 直接解析业务 `registry.jsonl` 并逐条调用单记录清理命令**：无需改动业务仓库，但会把特定仓库的私有 JSONL 结构与 `keep` 判定逻辑硬编码进通用编排器。
- **仅靠 Docker 清理而忽略业务 registry**：无法遵循业务测试的 `keep` 保留语义与自定义 Compose 清理顺序。

## Consequences

- `shgas-afk` 宿主机只需安装 Bun、Docker 与 Git，对业务仓库语言与测试框架保持零代码耦合。
- 已有业务仓库（如 `shgas-iam`）需提供支持按 registry 文件批量清理并返回保留状态的单命令入口（如 `--registry <file>`）。
