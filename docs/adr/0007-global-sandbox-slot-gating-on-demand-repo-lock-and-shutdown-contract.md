---
status: accepted
---

# 全局 Sandbox Slot 门控、按需仓库锁与 SIGTERM 立即中止停机契约

多仓 **Daemon** 同时编排多个 **Managed Repository** 时，既需要限制宿主机总体容器并发并防止单仓饥饿，又要保证空闲仓库仍可运行本地运维命令（如 `check` / `build` / `export-branch`），并在 `systemd --user` 执行 `stop` 或 `restart` 时于可控时间内完成停机回收。决定采用三项协同契约：
1. **按需仓库锁**：以 `dataDir/daemon.lock` 保证单 `dataDir` 单 **Daemon**，但每个 **Managed Repository** 的 `repo.lock` 仅在实际执行同步、巡检或 **Spec Run** 期间持有，空闲即释放。
2. **全局 `Sandbox Slot` 门控**：每仓同时至多运行 1 个 **Spec**，跨仓共享全局 `Sandbox Slot` 池；槽位在创建 **Sandbox Session** 容器前申请、容器销毁与临时认证清理后立即归还（且镜像 `autoBuild` 惰性触发并受单构建并发与槽位约束），排队时收敛阶段（`merge` / `review-*` / `repair`）优先于新 `implement`，同级跨仓轮转。
3. **`Drain` 与 `SIGTERM` 职责分离**：**Drain**（单仓或全局软停）停止派发新工作并等待在途 **Phase** 自然结束（单仓收敛后自动转入 **Repo Pause**，全局默认以退出码 `0` 退出）；进程级 `SIGTERM` / `SIGINT` 则立即触发全局 `AbortController.abort()` 中止在途 **Sandbox Session** 并在 `shutdownTimeoutSec` 内完成容器销毁与清理，保留 worktree 与 `ready-for-agent` 标签以便重启后无损续跑，绝不添加 `needs-attention`。

## Considered Options

- **Daemon 启动后永久占住全部启用仓库的 `repo.lock`**：隔离简单，但 Daemon 运行期间无法对空闲仓库执行本地 `build`、`smoke` 或 `export-branch`。
- **按仓库数或 Spec 级别做全局并发限制**：无法精确控制实际 Docker 容器峰值（一个 Spec 可能并发 4 个 `implement` 或 2 个只读评审），且按 Spec 占满槽位会造成多仓饥饿。
- **`SIGTERM` 等价于全局 `Drain`**：单次 Agent `Phase` 可能持续十余分钟，会导致 `systemctl --user restart` 频繁超时被 `SIGKILL`，反而制造孤儿容器。

## Consequences

- 没有任何 **Phase** 会持有 `Sandbox Slot` 去等待另一 **Phase**，全局槽位池天然无死锁，且收敛优先可加快在途 **Spec** 交付释放资源。
- `systemd --user` 可配置较短的 `TimeoutStopSec`（默认 `35s`，略大于 `shutdownTimeoutSec: 30s`）与 `KillMode=mixed`，日常重启可在数秒内干净收尾；需要等待在途工作自然结束的计划维护统一通过 `shgas-afk ctl drain` 执行。
- 若 **Daemon** 遭遇 `SIGKILL` 或断电重启，启动阶段依据容器上的 `shgas-afk.managed` + `shgas-afk.data-dir-hash` + `shgas-afk.owner` Docker Label 精准回收孤儿容器并清理 `dataDir/runtime/` 残留认证目录，绝不误杀同机其他实例或独立 CLI 会话。
