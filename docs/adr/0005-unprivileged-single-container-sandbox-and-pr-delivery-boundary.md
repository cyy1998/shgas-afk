---
status: accepted
---

# 无特权单容器沙箱与 PR 交付收尾边界

> _Supersedes [ADR-0004](0004-out-of-process-resource-cleanup-contract.md)，并进一步收紧 [ADR-0002](0002-two-layer-config-trust-boundary.md) 的宿主机特权面。_

若在编码沙箱内挂载宿主机 `/var/run/docker.sock` 并启用 `--network=host`，会引入容器逃逸至宿主机 Docker Daemon 与宿主 loopback 网络的安全风险，并迫使编排器维护复杂的进程外容器注册表、短命清理容器与跨仓库重验证互斥锁。同时，若让无人值守编排器在提 PR 后继续长时间挂等远端 CI 并循环自动修红，会显著增加状态机复杂度、Token 权限面（需读 Actions/Checks 日志）与脱敏维护成本，且在非确定性 CI 失败时收益有限。决定：**所有沙箱会话（含可写与只读）严格采用无特权单容器模型**——禁止挂载 `docker.sock`、禁止 `--network=host`、禁止额外宿主组与 Docker registry 凭据；需要数据库/缓存/网关等依赖的目标仓库在自身沙箱镜像内预装二进制并于 `onSandboxReady` 以非 root 启动，随容器销毁自动回收。同时，**AFK 职责严格止步于 PR 交付**：完成推前轻量验证、校验已有 Open PR 的祖先提交关系、非强制推送精确提交并创建或复用 PR（Ready 或 Draft 共用同一收尾路径）后，立即摘除 `ready-for-agent` 标签并清理 Spec 工作树；合入资格由远端 CI 与分支保护裁定，CI 失败由维护者或交互式会话处理。

## Considered Options

- **在沙箱内挂载 `docker.sock` + 短命清理容器（原 ADR-0004）**：可在沙箱内直接跑 Docker Compose / E2E，但放大宿主安全面并引入宿主端口竞争与清理状态机复杂度。
- **在编排器内维护远端 CI 等绿与限次自动修红闭环**：能在部分 CI 失败时自动补推，但引入长时间轮询状态、额外 Token 读权限、多平台 CI 日志拉取与敏感信息脱敏复杂度，与 `shgas-iam` #457 的精简收敛方向相悖。
- **引入 Sysbox 特权容器或编排器 Sidecar 网络栈**：可实现容器内嵌套 Docker，但大幅增加宿主机运维门槛与多仓并行编排复杂度。

## Consequences

- `shgas-afk` 宿主机安全边界与代码体积大幅收窄：宿主路径挂载授权仅剩 `allowedSharedCaches`，Forge Token 仅需议题与 PR 读写权限；多仓并发调度只需控制全局沙箱并发槽位，不再需要重验证全局互斥锁。
- 目标仓库（如 `cyy1998/shgas-iam`）接入 `shgas-afk` 为零业务脚本改动的纯声明式接入（仅新增 `.sandcastle/repo.yaml`），代价是沙箱镜像需自含本地集成测试所需的非 root 服务二进制。
- 推送 PR 后的远端 CI 失败不会由 `shgas-afk` 自动重跑修复，需维护者查看 CI 结果后人工或经交互式 Agent 会话处理。
