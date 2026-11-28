---
status: accepted
---

# 无特权单容器沙箱与远端 CI Gate 限次自动修红闭环

> _Supersedes [ADR-0004](0004-out-of-process-resource-cleanup-contract.md)，并进一步收紧 [ADR-0002](0002-two-layer-config-trust-boundary.md) 的宿主机特权面。_

若在编码沙箱内挂载宿主机 `/var/run/docker.sock` 并启用 `--network=host`，不仅会引入容器逃逸至宿主机 Docker Daemon 与宿主 loopback 网络的安全面，还迫使编排器维护复杂的进程外容器注册表、短命清理容器与跨仓库重验证全局互斥锁。同时，全系统生产容器 E2E 已收敛至远端 CI 作为权威合入门禁。决定：**所有沙箱会话（含可写与只读）严格采用无特权单容器模型（Plan X）**——禁止挂载 `docker.sock`、禁止 `--network=host`、禁止额外宿主组与 Docker registry 凭据；需要数据库/缓存/网关等集成测试依赖的目标仓库在自身沙箱镜像内预装二进制并于 `onSandboxReady` 以非 root 启动，随容器销毁自动回收。同时，**编排器内核原生纳入远端 CI Gate 闭环**：推前本地验证收敛为轻量门禁，Ready PR 推送后按精确 `headSha` 轮询目标仓库配置的远端 CI Gate，失败时拉取经脱敏截断的失败日志并在预算内触发 `repair-ci` 阶段严格前推修复，支持断线重启无损续接。

## Considered Options

- **继续在沙箱内挂载 `docker.sock` + 短命清理容器（原 ADR-0004）**：可在本地沙箱内直接跑 Docker Compose / E2E，但放大宿主安全边界、引入宿主端口/网络竞争与清理状态机复杂度。
- **仅无特权沙箱但不做远端 CI Gate 闭环**：编排器更薄，但推 PR 后一旦在全量集成或生产容器 E2E 中失败，无法无人值守自动诊断修复，需要人工频繁介入。
- **引入 Sysbox 特权容器或编排器 Sidecar 网络栈**：可实现容器内嵌套 Docker，但大幅增加宿主机运维门槛与多仓并行编排复杂度。

## Consequences

- `shgas-afk` 宿主机安全边界显著收窄：仅保留 `allowedSharedCaches` 一项宿主路径挂载授权；容器之间天然网络与服务隔离，Milestone 2 后台 Daemon 只需控制全局沙箱并发槽位（且远端 CI 等待期不占用沙箱槽位），不再需要重验证全局互斥锁。
- 目标仓库（如 `cyy1998/shgas-iam`）接入 `shgas-afk` 变为零业务脚本改动的纯声明式接入（仅新增 `.sandcastle/repo.yaml`），代价是业务仓库沙箱镜像需自含 L2 集成测试所需的非 root 服务二进制。
- `ForgeAdapter` 需提供平台无关的 PR 状态读取、CI Gate 检查快照与失败日志拉取能力（未启用远端 CI 的仓库可通过 `ciGate.enabled: false` 关闭该闭环）；GitHub Token 需额外具备读取 Actions / Check Runs 与日志权限。
