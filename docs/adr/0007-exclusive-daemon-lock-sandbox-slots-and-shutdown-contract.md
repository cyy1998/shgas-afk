---
status: accepted
---

# Daemon 独占 dataDir 锁、全局 Sandbox Slot 门控与停机自愈契约

多仓 **Daemon** 同时编排多个 **Managed Repository** 时，需要限制宿主机容器并发峰值、杜绝多进程双写同一 `dataDir` 引发的锁与清理竞态，并在崩溃重启或 `systemd --user` 停机时保证零容器泄漏。决定采用三项协同契约：
1. **`daemon.lock` 独占 `dataDir` 执行权**：**Daemon** 启动时通过 `flock(2)` 获取并全程持有 `dataDir/daemon.lock`，不再与独立 CLI（`shgas-afk run` / `build`）并发双写同一 `dataDir`；独立执行命令启动时探测 `daemon.lock`，若 **Daemon** 正在运行则快速失败并提示改用 `ctl trigger` 或先停止 **Daemon**（只读 `export-branch` 不受影响）。
2. **全局 `Sandbox Slot` 门控与不可变镜像绑定**：每仓同时至多运行 1 个 **Spec**，跨仓共享全局 **Sandbox Slot** 池（收敛阶段 `merge` / `review-*` / `repair` 优先于新 `implement` 与 `build`，同级按仓轮转，`autoBuild` 惰性触发且全局单构建并发）；每个 **Spec Run** 在启动前校验或构建沙箱镜像并绑定不可变 Docker `imageId`，防止多仓共享 tag 时互相覆盖。
3. **双模式停机与全量标签孤儿回收**：全局 **Drain**（`POST /api/daemon/drain`）停止派发新工作并等待在途 **Phase** 自然完成（含无冲突快速本地合并）后以退出码 `0` 退出；进程级 `SIGTERM` / `SIGINT` 立即触发全局硬 `AbortController.abort()` 中止在途 **Sandbox Session**，在 `shutdownTimeoutSec` 内清理容器并退出（超时按 `143` / `130` 强制退出，真正退出前不释放 `daemon.lock`），绝不添加 `needs-attention`。因 `daemon.lock` 独占保证无其他执行进程，**Daemon** 启动拿到锁后直接按 `shgas-afk.managed=true` + `shgas-afk.data-dir-hash=<hash>` 清理本 `dataDir` 下全部残留容器、`runtime/codex-auth-*` 与 `worktrees/.phase-*`，同时绝不删除 `worktrees/spec-*` 与本地分支。

## Considered Options

- **允许 **Daemon** 与独立 `shgas-afk run` 并发共享同一 `dataDir`（按需抢 `repo.lock` + PID 存活探测）**：看似灵活，但迫使调度器、孤儿回收与日志裁剪全部处理锁争用、`repo.lock_busy` 重放与 PID 复用判断，增加大量脆弱边界。
- **支持 `SIGHUP` 在线热重载与 `drain --hold` 驻留态**：减少改配置时的重启次数，但将停机/排空/重载的状态组合维度成倍放大；在 `systemd --user` 托管下，修改 `Control-Plane Config` 后直接重启（或先 `ctl drain` 再启动）更简单且完全原子。
- **`SIGTERM` 等价于全局 **Drain****：单次 Agent **Phase** 可持续十余分钟，会导致 `systemctl --user stop/restart` 频繁超时被 `SIGKILL`，反而制造孤儿容器。

## Consequences

- 没有任何 **Phase** 持有 **Sandbox Slot** 等待另一 **Phase**，并发池天然无死锁；失败的 `session.cleanup()` 会隔离该槽位，避免向宿主机泄漏未清理容器的同时继续放行新容器。
- 启动自愈无需按仓抢锁或做宿主机 PID 存活探测，逻辑简单且无竞态。
- `systemd --user` 可配置短 `TimeoutStopSec`（默认 `35s`，略大于 `shutdownTimeoutSec: 30s`）与 `KillMode=mixed`，计划内等待当前 **Phase** 完结再维护统一使用 `shgas-afk ctl drain`。
