---
status: accepted
---

# SQLite 非权威运行态索引与分级事件存储

常驻后台 **Daemon** 需要为控制 CLI 与后续 Web 控制台提供多仓运行态查询、历史 **Spec Run** / **Phase** 指标统计与实时事件流，但单个 **Phase** 的 `phase.agent_stream` 文本分片可产生数千条高频消息，若全量写入数据库或将数据库设为业务状态权威，会导致写放大、库文件膨胀以及与远端状态漂移后的恢复难题。决定使用 `bun:sqlite`（WAL 模式）维护本地 `state.db` 作为**非权威运行态索引**：仅持久化仓库/Forge 调度状态、`Spec Run`、`Phase` 效能指标（耗时、Token、上下文窗口）及低频生命周期事件与 `toolCall` 摘要（配合按天与条数上限自动裁剪）；高频完整 `agent_stream` 文本与原始日志留在 `repos/<id>/logs/<runId>.log` 并由内存有界 Ring Buffer 支撑实时 SSE 订阅与短窗口回放。

## Considered Options

- **全量事件（含全部 `agent_stream` 文本分片）写入 SQLite**：单数据源回放最简单，但高并发沙箱下写放大明显，库体积快速膨胀且需频繁 `VACUUM`。
- **仅使用内存态 + 磁盘 JSONL，不引入 SQLite**：零 schema 维护成本，但跨重启保留 **Repo Pause** 状态、按仓/状态分页查询 **Spec Run** 与聚合耗时/Token 统计成本高且易受日志截断影响。
- **将 SQLite 作为 Ticket 完成进度与暂停状态的权威来源**：查询快，但与 Git 提交历史（`Sandcastle-Ticket` trailer）和 **Forge** 标签形成双写源，清空或损坏数据库后无法安全续跑。

## Consequences

- 删除或重置 `state.db` 不会丢失业务断点进度（Git 历史与 **Forge** 仍为唯一业务事实权威），仅丢失历史指标索引与本地 **Repo Pause** / 退避状态。
- SSE 断线续传以 `events.id`（自增主键）为 `Last-Event-ID` 游标回放持久化事件，活跃 `runId` 的近期流式文本由内存 Ring Buffer 补发，更早的原始输出通过日志分页接口读取。
- `repos/<id>/logs/` 与 `events` 表均受保留策略自动裁剪，防止长期无人值守运行撑爆宿主机磁盘。
