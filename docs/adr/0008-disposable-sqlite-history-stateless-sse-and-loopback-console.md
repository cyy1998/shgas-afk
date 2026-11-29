---
status: accepted
---

# 可抛弃 2 表 SQLite 历史索引、无状态 SSE 与回环零依赖 Web 控制台

延续 [ADR-0006](0006-in-memory-runtime-state-and-loopback-control-plane.md) 确立的“Git 与 **Forge** 为唯一业务事实权威、控制面仅绑定本地回环且零内置鉴权”边界，Milestone 3 在不破坏回环安全面与单进程简洁性的前提下，增量引入内置轻量 Web 控制台与跨重启历史索引：
1. **可抛弃 2 表 `bun:sqlite`（`dataDir/history.db`）**：仅建 `spec_runs`（内嵌 `tickets_json` 快照）与 `phase_runs`（`ON DELETE CASCADE`，仅存相对日志文件名）两张扁平表，启用 `WAL` 与外键约束；人工 **Repo Pause** 仍独立保存于 `dataDir/paused-repos.json`。所有写入均为非致命观测操作（失败仅记 stderr，绝不中断在途 **Spec Run**），删除 `history.db` 不影响断点续跑或暂停状态。
2. **纯事件驱动 Ticket DAG 快照**：由核心编排器在读取/刷新 **Spec** 时发出轻量 `spec.snapshot` 事件，投射至 **Reconciler** 内存与 `spec_runs.tickets_json`；HTTP 控制面绝不调用 **Forge** API。
3. **无状态 SSE 通知 + 统一磁盘字节偏移日志读取**：`GET /api/events` 仅推送低频运行态变更信号（过滤高频 `phase.agent_stream` 文本），不维护内存 Ring Buffer 或 `Last-Event-ID` 游标，客户端建连/重连直接拉取 `GET /api/status`；运行中与历史 **Phase** 日志统一经 `GET /api/repos/:repoId/logs/:phaseRunId` 按字节分片读取磁盘 `repos/<id>/logs/<runId>.log`（自动对齐 UTF-8 字符边界），彻底消除内存缓冲与双路径拼接。
4. **回环专属、零新增前端依赖的内置托管**：前端采用原生 HTML/CSS/TypeScript，在 **Daemon** 启动时经 `Bun.build` 打包一次驻留内存，所有静态页面与 API 统一经过 `fetch()` 入口的回环 `Host` 头校验（防 DNS Rebinding）及严格 CSP，不引入登录态、Cookie/Token 鉴权或独立前端构建工具链；远程查看交由 `ssh -L` 或 Tailscale Serve。

## Considered Options

- **继续无 SQLite，使用有界 `run-history.json` 单文件保存最近 200 条摘要**：实现最薄，但难以长期保留上千条历史运行记录、支持按仓库/状态/Spec 编号筛选分页以及单条 `Phase` 的 Token `usage` 与 `contextWindow` 检索。
- **内置非回环监听与 Token/Cookie 鉴权**：允许直接监听局域网 IP，但迫使单运维者本地常驻服务引入登录 UI、Cookie/Session、SSE 鉴权变通、CSRF 与 TLS 维护面；在 `systemd --user` 场景下，本地回环配合 `ssh -L` / Tailscale Serve 更安全且零额外代码。
- **在 HTTP 层按需实时调用 **Forge** API 展示待排队 Spec，或为实时日志保留内存流式通道**：引入额外的 **Forge** 配额消耗与限流耦合，且实时日志与历史日志双路径易出现截断错位与内存膨胀。
- **引入 React/Vite/Tailwind SPA 与图形 DAG 布局库**：为 3 个高信息密度运维视角引入重型前端构建链与依赖树；拓扑分层列表 + `blockedBy` 依赖徽标在窄屏与长标题下更清晰且零外部运行时依赖。

## Consequences

- `history.db` 严格保持为可抛弃观测索引，**Daemon** 启动自愈会将上次异常退出遗留的 `running` 记录自动标记为 `interrupted`，并在每次 **Spec Run** 结束时按 `daemon.maxHistoryRuns` 滚动淘汰超额最旧记录。
- `GET /api/status` 的 `recentRuns` 改读 `history.db` 最近 20 条，原有 6 个端点与 6 个 `shgas-afk ctl` 命令保持 100% 向后兼容并自动获得跨重启历史展示。
- 由于不绕过 `Bun.serve({ fetch })`（不使用可能绕开 `Host` 校验的静态 `routes`），`GET /`、`/assets/*` 与 `/api/*` 共享同一道回环 `Host` 防 DNS Rebinding 校验；同时 **Daemon** 在 `Drain` / `SIGTERM` 停机前必须主动关闭全部活跃 SSE 流，避免 `http.stop()` 被长连接阻塞。
