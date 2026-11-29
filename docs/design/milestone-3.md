# Milestone 3 设计文档：内置轻量 Web 控制台、极简 SQLite 历史索引与 `shgas-iam` 瘦身切换

本文档沉淀 `$grill-with-docs` 讨论确认的 Milestone 3 设计基线，遵循第一性原理与 KISS 原则：在延续 [ADR-0006](../adr/0006-in-memory-runtime-state-and-loopback-control-plane.md) 回环专属安全面与业务事实权威边界的基础上，按真实观测需求增量引入极简 2 表 `bun:sqlite` 历史索引、无状态 SSE、统一磁盘日志读取与零外部依赖 Web 控制台，并明确 `cyy1998/shgas-iam` 瘦身切换的独立交接闸门。领域术语以 [`GLOSSARY.md`](../../GLOSSARY.md) 为准，关键架构决策见 [ADR-0008](../adr/0008-disposable-sqlite-history-stateless-sse-and-loopback-console.md)。

---

## 1. 目标与范围边界

### 纳入范围（In Scope）

- **可抛弃 2 表 `bun:sqlite` 历史索引（`dataDir/history.db`）**：持久化 **Spec Run**（含最近一次 **Ticket** DAG 快照）与 **Phase** 摘要（耗时、Token `usage`、`contextWindow`、相对日志文件名），启动自愈将残留 `running` 记录置为 `interrupted`，每次 **Spec Run** 结束按 `daemon.maxHistoryRuns` 自动滚动裁剪；`paused-repos.json` 保持独立不变。
- **事件驱动 Ticket DAG 快照**：`orchestrator.ts` 新增轻量 `spec.snapshot` 事件，将 **Spec** 的子票拓扑关系（`number`、`title`、`state`、`role`、`blockedBy`、已合入集合）投射到 **Reconciler** 内存与 `history.db`，HTTP 控制面零 **Forge** API 调用。
- **4 个只读 HTTP 端点增量（100% 兼容 M2 `ctl`）**：新增 `GET /api/events`（无状态 SSE）、`GET /api/runs`（筛选分页）、`GET /api/runs/:runId`（单次详情与 DAG）、`GET /api/repos/:repoId/logs/:phaseRunId`（统一磁盘字节分片读取，支持 UTF-8 边界对齐与防符号链接逃逸）；`GET /api/status` 的 `recentRuns` 改读 `history.db` 最近 20 条。
- **回环专属、零新增依赖内置 Web 控制台**：单页 3 视角（多仓总览、**Spec Run** 详情与拓扑分层 **Ticket** 列表、**Phase** 日志面板），由 `Bun.build` 在 **Daemon** 启动时打包一次驻留内存，与 `/api/*` 共享 `fetch()` 回环 `Host` 头校验与严格 CSP；`Abort`/`Drain` 二次确认，全部不可信文本严格经 `textContent` 渲染防 XSS。
- **`cyy1998/shgas-iam` 瘦身切换交接规范**：沉淀前置稳定性验收闸门与独立清理 PR 删减清单，不将跨仓库清理脚本耦合进 `shgas-afk`。

### 明确不纳入（Out of Scope）

- **非回环网络监听与内置登录/Token/Cookie 鉴权**：继续维持 `daemon.bind` 仅允许 `127.0.0.1` / `::1` / `localhost`（远程查看使用 `ssh -L` 或 Tailscale Serve）。
- **重型前端框架与图布局库**：不引入 React/Vue/Vite/Tailwind 或 SVG/Canvas DAG 自动布局引擎。
- **高成本流式基础设施**：不维护事件落库表、内存 Ring Buffer、`Last-Event-ID` 断点续传，也不为运行中日志建立独立于磁盘 `.log` 的内存缓冲通道。
- **写配置 / 写 Forge / 在线看 Diff**：不在 Web UI 中编辑 `config.yaml`、新建或修改 **Forge** Issue、展示在线 PR Diff（通过外链直达 **Forge** 页面）。
- **新增 `shgas-afk ctl` 子命令**：保持原有 6 个 `ctl` 命令不变。
- **Milestone 4 / Later**：`GiteaForgeAdapter`、Webhook、IM 主动通知、OTLP/Prometheus。

---

## 2. 模块边界与目录结构

在 Milestone 2 目录基础上保持极简增量：

```text
shgas-afk/
└── src/
    ├── config/
    │   └── control-plane.ts         # daemon 新增可选 maxHistoryRuns（默认 1000）；resolveDaemonDataPaths 新增 historyDbFile
    ├── core/
    │   ├── events.ts                # 新增 spec.snapshot 事件（携带 Ticket DAG 快照）
    │   └── orchestrator.ts          # 在 prepareIntegration 后及每次 runTickets 刷新 Spec 时发出 spec.snapshot
    ├── daemon/
    │   ├── history.ts               # 极简 2 表 bun:sqlite 封装（schema、startup interrupted 自愈、非致命写入、筛选分页、数量裁剪）
    │   ├── logs.ts                  # 统一安全磁盘日志字节分片读取（路径校验、防符号链接逃逸、UTF-8 边界对齐、tail/offset）
    │   ├── reconciler.ts            # 接入 HistoryStore、维护活跃 Spec Run 的 tickets/phases 投影并向事件订阅者广播状态变更
    │   ├── daemon.ts                # 装配 HistoryStore 与前端资产、启动自愈、停机前关闭全部活跃 SSE 连接并关闭 SQLite 连接
    │   └── http.ts                  # 扩展 4 个只读 API + 托管 / 与 /assets/*，全部请求统一走回环 Host 校验与安全响应头
    ├── web/
    │   ├── assets.ts                # 启动时调用 Bun.build({ target: "browser", minify: true }) 将前端打包驻留内存
    │   ├── index.html               # 极简语义化外壳（无内联脚本与内联样式，满足严格 CSP）
    │   ├── styles.css               # 轻量原生响应式样式（亮/暗跟随系统配色，零框架）
    │   └── client.ts                # 纯 TypeScript 客户端（Hash 路由、SSE 刷新、拓扑分层计算、日志增量 tail、textContent 渲染）
    └── __tests__/
        ├── daemon-history.test.ts   # 2 表 SQLite 写入、崩溃自愈 interrupted、筛选分页、级联裁剪与日志分片/UTF-8/越界安全测试
        └── daemon-http-ctl.test.ts  # 扩展覆盖 /api/events（含 Drain/SIGTERM 关闭）、/api/runs*、/api/repos/:id/logs/*、静态页 Host/CSP 与跨重启 ctl status
```

---

## 3. 宿主机数据目录与配置契约

### 3.1 数据目录增量

```text
~/.local/share/shgas-afk/
├── daemon.lock                      # Daemon 排他锁（不变）
├── paused-repos.json                # 人工 Repo Pause 持久化（保持与 history.db 独立）
├── history.db                       # 可抛弃 2 表 SQLite 历史索引（WAL 模式，0600 权限，删除无损）
├── history.db-wal                   # SQLite WAL 文件（运行期自动管理）
├── history.db-shm                   # SQLite 共享内存索引（运行期自动管理）
├── runtime/                         # 短命暂存根目录（不变）
├── caches/
└── repos/
    └── <repo-id>/
        └── logs/
            └── <runId>.log          # 单 Phase 完整磁盘日志（唯一日志事实来源）
```

### 3.2 `Control-Plane Config` 增量（100% 向后兼容 M1 / M2）

仅在 `daemon` 配置块增加 1 个可选字段：

```yaml
daemon:
  bind: 127.0.0.1
  port: 4310
  maxConcurrentSandboxes: 4
  pollIntervalSec: 60
  shutdownTimeoutSec: 30
  baseBackoffSec: 30
  maxBackoffSec: 900
  maxLogFilesPerRepo: 200
  maxHistoryRuns: 1000               # 新增：history.db 最多保留的 Spec Run 记录数（正整数，默认 1000）
```

---

## 4. 极简 2 表 `bun:sqlite` 历史索引（`src/daemon/history.ts`）

### 4.1 Schema 定义

使用 Bun 内置 `bun:sqlite`（零外部依赖），建库时配置 `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`：

```sql
CREATE TABLE IF NOT EXISTS spec_runs (
  id           TEXT PRIMARY KEY,
  repo_id      TEXT NOT NULL,
  spec_number  INTEGER NOT NULL,
  title        TEXT NOT NULL,
  branch       TEXT NOT NULL,
  status       TEXT NOT NULL,        -- running | delivered | paused | stopped | drained | failed | interrupted
  pr_url       TEXT,
  reason       TEXT,
  tickets_json TEXT NOT NULL DEFAULT '[]',
  started_at   TEXT NOT NULL,
  finished_at  TEXT
);

CREATE INDEX IF NOT EXISTS idx_spec_runs_started ON spec_runs (started_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_spec_runs_repo_started ON spec_runs (repo_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_spec_runs_status_started ON spec_runs (status, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_spec_runs_spec ON spec_runs (repo_id, spec_number, started_at DESC);

CREATE TABLE IF NOT EXISTS phase_runs (
  run_id              TEXT PRIMARY KEY,
  spec_run_id         TEXT NOT NULL REFERENCES spec_runs(id) ON DELETE CASCADE,
  repo_id             TEXT NOT NULL,
  spec_number         INTEGER NOT NULL,
  ticket_number       INTEGER,
  phase               TEXT NOT NULL, -- implement | merge | review-standards | review-spec | repair
  role                TEXT NOT NULL,
  readonly            INTEGER NOT NULL,
  status              TEXT NOT NULL, -- running | completed | failed | aborted | interrupted
  log_file            TEXT NOT NULL, -- 仅相对文件名（<runId>.log），不含宿主机路径
  duration_ms         INTEGER,
  usage_json          TEXT,
  context_window_json TEXT,
  error               TEXT,
  started_at          TEXT NOT NULL,
  finished_at         TEXT
);

CREATE INDEX IF NOT EXISTS idx_phase_runs_spec_run ON phase_runs (spec_run_id, started_at ASC);
```

### 4.2 核心不变量

1. **可抛弃非权威索引**：Git 提交历史（`Sandcastle-Ticket` trailer）与 **Forge** Issues / PR 仍是唯一业务事实权威；删除 `history.db` 后重启 **Daemon** 会自动重建空库，不影响在途断点续跑，也不影响独立的 `paused-repos.json`。
2. **启动崩溃自愈**：**Daemon** 持有 `daemon.lock` 后打开 `history.db`，立即在一个事务内将所有 `status = 'running'` 的 `spec_runs` 与 `phase_runs` 更新为 `status = 'interrupted'`（补填 `finished_at = now`、`reason = COALESCE(reason, 'daemon_interrupted')`），并按 `maxHistoryRuns` 裁剪终态记录及其关联 **Phase**。
3. **非致命观测写入**：运行期对 `HistoryStore` 的全部写操作均包裹在容错层中（出错仅输出 stderr 日志，绝不抛出打断 **Reconciler** 或改变 **Forge** 上的 **Spec** 交付结果）。
4. **数量自动裁剪**：每次 **Spec Run** 结束写入终态后，在同事务或紧随其后执行裁剪：按 `started_at DESC, id DESC` 保留最新 `maxHistoryRuns` 条非 `running` 记录（永远不裁剪活跃 `running` 记录），删除超额最旧 `spec_runs` 并通过 `ON DELETE CASCADE` 自动级联删除对应 `phase_runs`。

---

## 5. 事件驱动 Ticket DAG 快照（`src/core/events.ts` & `orchestrator.ts`）

### 5.1 新增 `spec.snapshot` 事件

为避免 HTTP 控制面直接调用 **Forge** API，`src/core/events.ts` 新增一条面向观测的轻量快照事件：

```ts
export type TicketDagNode = {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  role: RoleSlotName | null;
  blockedBy: { number: number; state: "OPEN" | "CLOSED" }[];
  status: "merged" | "running" | "ready" | "blocked" | "failed" | "unready" | "closed";
  mergeSha?: string;
  error?: string;
};

// RunEvent 新增分支：
| {
    type: "spec.snapshot";
    ts: string;
    repoId: string;
    spec: number;
    tickets: TicketDagNode[];
  }
```

### 5.2 触发时机与增量投影

- **全量快照**：`orchestrator.ts` 在 `prepareIntegration` 完成后（紧随 `spec.started`）、每次刷新 `forge.readSpec(spec.number)` 后、每批派发后及报告该轮失败前发出 `spec.snapshot`。快照结合当前 `integration.done`、在途 `inFlight` 与 `failures` 计算每个 **Ticket** 的状态：
  - 已在 `done` 中 → `merged`（带 `mergeSha`）；
  - 已在 `failures` 中 → `failed`（带 `error`）；
  - 正在 `inFlight` → `running`；
  - `state === "CLOSED"` → `closed`；
  - 满足 `isDispatchable` → `ready`；
  - 具备 `ready-for-agent` 但存在未满足 `blockedBy` → `blocked`；
  - 其余（未打 `ready-for-agent` 或带 `needs-attention`）→ `unready`。
- **增量更新**：**Reconciler** 收到 `ticket.dispatched`、`ticket.merged`、`ticket.failed` 时同步更新内存快照与 `spec_runs.tickets_json`（按 `ticket.number` 更新状态、`mergeSha`、`error`，并将新满足依赖的下游 `blocked` 节点即时刷新为 `ready`），实现毫秒级界面进度更新。
- **前端拓扑分层计算（零布局库）**：Web 客户端直接基于 `tickets` 中的 `blockedBy`（仅计算同属当前 **Spec** 的子票内部依赖边；若遇异常环路按最大深度兜底不死循环）计算每个节点的 `wave`（无内部前置依赖为 `Wave 0`，其余为 `max(blocker.wave) + 1`），按 `Wave 0 / Wave 1 / ...` 分组渲染结构化列表，外部前置依赖（非本 Spec 子票）以独立徽标标出。

---

## 6. HTTP 控制面增量、无状态 SSE 与统一日志读取

保留 Milestone 2 的全部 6 个 JSON 端点及错误响应格式 `{ "error": { "code", "message" } }`，**100% 向后兼容 `shgas-afk ctl`**。所有路由（含 `/`、`/assets/*`、`/api/*`）统一经过 `Bun.serve({ fetch })` 的回环 `Host` 头校验；所有 `POST` 保持原有回环 `Origin` 校验。

### 6.1 端点清单（原有 6 个 + 新增 4 个只读 API + 静态页）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /` | 返回内置 Web 控制台 `index.html`（严格 CSP + `X-Content-Type-Options: nosniff`） |
| `GET /assets/app.js`、`GET /assets/app.css` | 返回启动时由 `Bun.build` 打包驻留内存的 JS/CSS 资产（带 `Cache-Control: no-cache`） |
| `GET /api/status` | **沿用 M2 契约并轻量增强**：`repos[]` 新增 `repoUrl`（`${forge.baseUrl}/${repository}`）供前端拼装 Issue 外链；`activeRun` 新增 `tickets`（当前 `TicketDagNode[]` 快照）与已完成/运行中 `phases` 列表；`recentRuns` 改读 `history.db` 最近 20 条（重启不丢失） |
| `GET /api/events` | **无状态 SSE 实时流**：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache`、`server.timeout(request, 0)`；建连立即写入 `: connected\n\n`，每 `25s` 发送 `: keepalive\n\n`；仅广播低频控制面/生命周期事件（过滤 `phase.agent_stream` 文本），不做 Ring Buffer 与 `Last-Event-ID` 续传 |
| `GET /api/runs` | **历史检索分页**：查询参数 `repo`（可选）、`status`（可选）、`spec`（可选正整数）、`limit`（默认 `30`，上限 `100`）、`offset`（默认 `0`）；返回 `{ items, total, limit, offset }`（列表项不含大体积 `tickets_json`） |
| `GET /api/runs/:runId` | **单次 Spec Run 详情**：返回该 `Spec Run` 完整记录（含 `repoUrl`、`tickets` 数组）及按 `startedAt` 升序排列的 `phases` 数组（每条含 `durationMs`、`usage`、`contextWindow`、`error`、`logAvailable` 布尔值） |
| `GET /api/repos/:repoId/logs/:phaseRunId` | **统一磁盘日志字节分片读取**：详见 §6.2 |
| `POST /api/repos/:repoId/(trigger\|pause\|resume\|abort)`、`POST /api/daemon/drain` | **与 M2 完全一致**，操作生效后同步通过 SSE 广播状态变更 |

### 6.2 统一磁盘日志读取契约（`src/daemon/logs.ts`）

运行中与历史 **Phase** 统一读取 `repos/<repoId>/logs/<phaseRunId>.log`，避免内存缓冲与双路径拼接：

- **路径安全校验**：
  - `repoId` 必须属于 `Control-Plane Config` 已登记仓库且通过 `pathSegmentSchema`；
  - `phaseRunId` 必须通过 `pathSegmentSchema`（仅 `[a-zA-Z0-9._-]+`，无 `/`、`..`）；
  - 通过 `lstat` 核验目标文件为普通文件且非符号链接（父 `logs` 目录同样禁止符号链接逃逸）；文件不存在返回 `404 { code: "log_not_found" }`。
- **分片参数与上限**：
  - 支持两种互斥定位方式：
    1. **正向增量读取**：`?offset=<non-negative int>&limit=<1..262144>`（默认 `limit = 262144`，即 `256 KiB`），用于活跃 **Phase** 的 `1s` 增量 tail 与顺序翻页；
    2. **末尾快速打开**：`?tail=<1..262144>`（当 `offset` 与 `tail` 均未传时默认 `tail = 131072`，即末尾 `128 KiB`），用于首次打开超大日志秒开定位末尾；
    3. **向上翻看更早日志**：前端传入 `offset = Math.max(0, currentStartOffset - 131072)` 与 `limit = currentStartOffset - offset` 精确读取前一段字节。
- **UTF-8 字符边界对齐**：对任意字节区间 `[start, end)` 读取原始 `Uint8Array` 后：
  - 若 `start > 0`，跳过开头最多 3 个 UTF-8 续字节（`(byte & 0xc0) === 0x80`），将实际 `offset` 对齐到下一个完整字符首字节；
  - 若 `end < fileSize`（非文件末尾），裁去尾部不完整的 UTF-8 多字节前缀（最多 3 字节），确保 `nextOffset` 也落在完整字符边界；
  - 若正向窗口容不下首个对齐字符，返回空内容，`offset` 与 `nextOffset` 均指向该字符起点。调用方可在同一偏移将 `limit` 增至至少 4 字节后重试；
  - 彻底杜绝中文日志分片出现 `` 乱码。
- **返回结构**：
  ```json
  {
    "repoId": "shgas-iam",
    "phaseRunId": "spec-42-implement-43-...",
    "content": "...",
    "offset": 120048,
    "nextOffset": 251120,
    "size": 251120,
    "hasMoreBefore": true,
    "active": true
  }
  ```

### 6.3 SSE 优雅停机与连接上限

- **事件格式**：`EventSource.onmessage` 收到 `data:` 帧，内容为 `RunEvent` JSON，按 `type` 识别事件。人工 Trigger 对应 `repo.triggered`，可携带指定的 `spec` 编号。
- **停机与配额**：`http.ts` 维护最多 `32` 个活跃 SSE 连接，超限返回 `503` 和 `event_stream_limit`，客户端断开时立即回收配额与定时器。**Daemon** 在 **Drain** 收敛完成或收到 `SIGTERM` / `SIGINT` 时广播 `daemon.stopping`，`reason` 分别为 `drained` 或信号名。在停止 HTTP 监听前主动关闭全部 SSE 流并清理心跳定时器。
- **客户端重连策略**：浏览器 `EventSource` 断线重连后（及页面从后台切回可见时），自动调用一次 `GET /api/status`（若位于详情页则同步拉取 `GET /api/runs/:runId`），无需服务端保存重放状态。

---

## 7. 零外部依赖轻量 Web 控制台（`src/web/`）

### 7.1 资产打包与安全响应头

- `src/web/assets.ts` 在 **Daemon** 启动时调用一次 `Bun.build({ entrypoints: [clientEntry], target: "browser", minify: true })` 将 `src/web/client.ts` 编译为内存中的 `Uint8Array` / 字符串，同时读取 `index.html` 与 `styles.css` 驻留内存。无需额外构建脚本，`bun src/cli/main.ts daemon` 与 `systemd --user` 直接可用。
- 所有 HTML 响应强制下发：
  - `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`
  - `X-Content-Type-Options: nosniff`
  - `Referrer-Policy: no-referrer`
- **XSS 硬约束**：前端客户端**严禁**将后端返回的任何字段（仓库名、Spec/Ticket 标题、分支名、错误信息、Agent 日志文本）拼接进 `innerHTML`；所有文本节点一律通过 `document.createTextNode` / `element.textContent` 写入，外链 `href` 仅允许 `http:` / `https:` 协议并附加 `rel="noopener noreferrer"`。

### 7.2 3 个核心视图与交互护栏

采用轻量 Hash 路由（`#/` 与 `#/runs/<runId>`），单页内完成全部日常观测与干预：

1. **多仓总览（`#/`）**：
   - **Daemon 状态条**：展示版本、PID、运行态（`running` / `draining` / `stopping`）、`uptime`、SSE 连接状态徽标、全局 **Sandbox Slot**（`used / max`、`queued`、`building`）、**Forge** 429 退避提示，以及带二次确认的全局 **`Drain`** 按钮。
   - **Managed Repository 卡片网格**：按仓库展示 `repository`、分支、启用/暂停/退避状态与 `lastError`；若有活跃 **Spec Run**，直接展示当前 Spec 编号/标题、子票完成计数、活跃 **Phase** 快捷查看日志按钮与跳转详情入口；卡片底部提供单仓操作按钮：
     - **`Trigger`**：点击可立即唤醒或输入可选 `--spec <N>` 精准触发；
     - **`Pause`**：支持填写可选暂停原因后提交；
     - **`Resume`**：一键解除暂停并唤醒巡检；
     - **`Abort`**：仅在活跃运行时可用，点击须经二次确认后强停当前 **Spec Run** 并自动暂停该仓。
   - **历史 Spec Run 表格**：调用 `GET /api/runs`，支持按仓库、状态（`delivered` / `paused` / `failed` / `stopped` / `drained` / `interrupted`）、Spec 编号筛选与上一页/下一页翻页；展示状态徽标、耗时、PR 外链与进入详情按钮。

2. **Spec Run 详情（`#/runs/<runId>`）**：
   - **元信息卡**：仓库、Spec 编号与标题（可跳转 **Forge** Issue 外链）、**Integration Branch**、开始/结束时间与总耗时、终态/暂停原因、PR 外链（如有）；若为当前活跃运行，提供快捷 **`Abort`**（二次确认）。
   - **拓扑分层 Ticket 进度表**：按前端计算出的 `Wave 0 / Wave 1 / ...` 分组展示每张 **Ticket** 的编号（链接到 **Forge** Issue）、标题、**Role Slot**、状态徽标（`merged` / `running` / `ready` / `blocked` / `failed` / `unready` / `closed`）、`blockedBy` 依赖芯片、合并短 SHA 或失败原因。
   - **Phase 时间线表**：按时间顺序列出全部 **Phase**（`implement` / `merge` / `review-standards` / `review-spec` / `repair`），展示关联 Ticket、角色、只读/可写标记、状态、耗时、Token `usage` 与 `contextWindow` 摘要及 **“查看日志”** 按钮（`logAvailable === false` 时置灰并标明“日志已滚动清理”）。

3. **Phase 日志面板（右侧抽屉 / 内嵌面板）**：
   - 首次打开调用 `GET /api/repos/:repoId/logs/:phaseRunId?tail=131072` 秒开末尾 `128 KiB`。
   - 当 `hasMoreBefore === true` 时顶部展示 **“加载更早日志”** 按钮，点击按字节偏移向前追加并保持当前滚动锚点。
   - 当 `active === true` 时开启自动跟随底部开关（用户向上滚动自动暂停跟随，点“回到底部”恢复），在页面可见（`document.visibilityState === "visible"`）时每 `1s` 按 `nextOffset` 增量拉取新内容，直到 `active === false` 或收到 `phase.completed` / `phase.failed` SSE 事件后做最后一次补拉并停止轮询。

---

## 8. `cyy1998/shgas-iam` 瘦身切换交接规范

本部分不耦合进 `shgas-afk` 代码 PR，待 `shgas-afk` Milestone 3 上线稳定后，以 `cyy1998/shgas-iam` 仓库内的**独立清理 PR** 执行。

### 8.1 前置稳定性验收闸门（满足全部条件后方可拆除旧脚本）

1. 本机 `shgas-afk` **Daemon** 通过 `systemd --user` 稳定托管运行，配置并启用 `shgas-iam` 仓库。
2. 至少完成 **1 次真实 Spec** 由 `shgas-afk` **Daemon** 端到端无人值守执行（实施 → 合并 → 只读双轴评审 → 修复验证 → PR 交付），并在内置 Web 控制台完整验证多仓总览、Ticket 拓扑进度、实时日志 tail、历史详情回放与 `ctl status` 跨重启保留。
3. 执行一次 `shgas-afk smoke --repo shgas-iam` 与一次 `shgas-afk ctl drain` 验证无特权沙箱与软停机收敛均正常。

### 8.2 `cyy1998/shgas-iam` 保留与删减清单

| 分类 | 文件 / 配置项 | 说明 |
| --- | --- | --- |
| **保留（薄接入契约）** | `.sandcastle/repo.yaml` | `shgas-afk` 声明式 **Repo Manifest** |
| **保留** | `.sandcastle/Dockerfile`、`.sandcastle/.dockerignore` | 目标仓库无特权单容器沙箱镜像定义 |
| **保留** | `.sandcastle/start-test-infra.sh` | 容器内非 root 测试基础设施启动钩子 |
| **保留** | `.sandcastle/prompts/` | 目标仓库专属阶段 prompts |
| **保留** | `.codex/agents/` | 目标仓库角色模型与思考档位定义 |
| **删除（旧编排代码）** | `.sandcastle/afk.ts`、`.sandcastle/git.ts`、`.sandcastle/github.ts`、`.sandcastle/run.mts`、`.sandcastle/session.ts`、`.sandcastle/smoke.mts` | 已完整迁移至 `shgas-afk` 通用引擎 |
| **删除（旧测试与配置）** | `.sandcastle/__tests__/`、`.sandcastle/tsconfig.json`、`.sandcastle/.env.example`、`.sandcastle/README.md` | 不再由业务仓库维护编排器单测与运行说明 |
| **更新 `package.json`** | 移除 `@ai-hero/sandcastle` 依赖及 `sandcastle`、`sandcastle:check`、`sandcastle:build`、`sandcastle:smoke`、`test:unit:sandcastle` 脚本；同步清理 `test:unit` 与 `typecheck:root` 中对 `.sandcastle` 的引用 | 业务仓库彻底与编排 SDK 解耦 |
| **更新文档** | `AGENTS.md` / `README.md` 中旧 `pnpm sandcastle` 指引改指向独立 `shgas-afk` 服务与 `.sandcastle/repo.yaml` | 保持运维与开发入口一致 |

### 8.3 `shgas-iam` 清理 PR 验收

- 清理后运行 `shgas-iam` 自身全量 `pnpm typecheck`、`pnpm lint`、`pnpm test:unit` 通过。
- 在宿主执行 `shgas-afk check --repo shgas-iam` 与 `shgas-afk smoke --repo shgas-iam` 通过，确认删去旧脚本不影响任何无特权沙箱运行。

---

## 9. Milestone 3 验收标准（`shgas-afk` 仓内）

1. **静态与单元验证**：`bun run lint`、`bun run typecheck`、`bun test`、`git diff --check` 全部通过（严格遵循 `AGENTS.md` Bun 异步测试硬约束）。
2. **历史索引契约覆盖**：
   - `history.db` 2 表建表、`WAL` 与外键级联删除、重启后自动将残留 `running` 记录修复为 `interrupted`；
   - `maxHistoryRuns` 自动滚动淘汰最旧已完成记录且不误删活跃运行；
   - `history.db` 写入异常不中断在途 **Spec Run**，删除 `history.db` 重启无损重建且保留 `paused-repos.json`。
3. **事件快照、SSE 与统一日志契约覆盖**：
   - `orchestrator.ts` 发出 `spec.snapshot` 并随票级推进更新 `tickets_json`，HTTP 层零 **Forge** API 调用；
   - `GET /api/events` 推送低频变更（过滤高频 `phase.agent_stream`）、发保活心跳并在 `Drain` / `SIGTERM` 时主动关闭全部连接不阻塞停机；
   - `GET /api/runs` 筛选分页、`GET /api/runs/:runId` 详情与 `logAvailable`、`GET /api/status` 跨重启返回 `recentRuns`；
   - `GET /api/repos/:repoId/logs/:phaseRunId` 支持 `tail` / `offset` / `limit`、多字节中文 UTF-8 边界对齐、拒绝路径穿透与符号链接逃逸。
4. **Web 控制台与安全边界覆盖**：
   - `GET /`、`/assets/app.js`、`/assets/app.css` 统一强制回环 `Host` 头校验（非法 `Host` 返回 `403`）并下发严格 CSP 与 `nosniff`；
   - 客户端打包无报错，零新增外部运行时依赖（`package.json` `dependencies` 保持仅 `@ai-hero/sandcastle` 与 `zod`）；
   - 通过真实 `Daemon` 实机浏览器验收多仓总览、Spec/Ticket 分层进度、实时/历史日志查看及 `Trigger` / `Pause` / `Resume` / `Abort` / `Drain` 操作闭环。
