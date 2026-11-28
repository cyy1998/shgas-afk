---
status: superseded by ADR-0005
---

# 进程外测试资源清理契约

> _Superseded by [ADR-0005](0005-unprivileged-single-container-sandbox-and-remote-ci-gate.md) — 随着目标仓库测试与沙箱架构重构为无特权单容器（Plan X，在容器内以非 root 启动测试基础设施、不再挂载宿主机 `docker.sock` 与 `--network=host`，并将全系统生产容器 E2E 移交远端 CI Gate），所有测试进程与临时数据随容器退出自动回收，不再需要 `registry.jsonl`、宿主机 Docker 清理或短命清理容器。_

目标仓库的集成与 E2E 测试可能在可写沙箱内通过 `docker.sock` 拉起临时容器与网络，但编排引擎不应直接 import 某个业务仓库的内部清理脚本，宿主机也不应为每个目标仓库维护不同版本的业务语言运行时（如 Node/pnpm/Python）。原决定采用基于短命清理容器的进程外清理协议：`shgas-afk` 负责为每次可写会话准备运行级 registry 文件并挂载进沙箱；在容器退出后先通过 `docker inspect` 确认原沙箱已停止，若 registry 非空，则复用目标仓库自身的沙箱镜像启动一次短命清理容器（挂载同一 worktree 与 `docker.sock`）执行获宿主授权的 `cleanupCommand` 并传入 registry 路径，依据约定退出码/标记决定是否保留或删除临时目录。

## Considered Options

- **在宿主机直接执行业务清理命令**：省去一次极短容器启动，但要求宿主机安装所有托管仓库清理脚本所需的语言运行时与依赖。
- **由 `shgas-afk` 直接解析业务 `registry.jsonl` 并逐条调用单记录清理命令**：无需改动业务仓库，但会把特定仓库的私有 JSONL 结构与 `keep` 判定逻辑硬编码进通用编排器。
- **仅靠 Docker 清理而忽略业务 registry**：无法遵循业务测试的 `keep` 保留语义与自定义 Compose 清理顺序。

## Consequences

- 本契约已由 [ADR-0005](0005-unprivileged-single-container-sandbox-and-remote-ci-gate.md) 取代，不在 Milestone 1 中实现。
