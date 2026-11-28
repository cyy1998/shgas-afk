---
status: accepted
---

# 进程内无数据库运行态与本地回环极简控制面

Milestone 2 的核心目标是将现有 AFK 工作流稳定常驻化（多仓轮询、并发限制、崩溃自愈与基础人工控制），而非提前构建远程 Web 控制面板后端。由于 Git 提交历史（`Sandcastle-Ticket` trailer）与 **Forge** Issues / PR 已经构成唯一业务事实权威，完整 **Phase** 日志已落盘在 `repos/<id>/logs/<runId>.log`，进程级事件流由 `systemd` / `journalctl` 天然托管持久化与滚动裁剪，决定在 Milestone 2 **不引入** SQLite 数据库、事件落库表、内存 Ring Buffer、SSE 流媒体与非回环远程鉴权：**Daemon** 运行态与近期 **Spec Run** 摘要仅驻留内存，唯一落盘的控制面状态为 `dataDir/paused-repos.json`（仅持久化人工 **Repo Pause** 列表）；本地控制面基于 Bun 原生 `Bun.serve` 且**强制仅绑定回环地址**（`127.0.0.1` / `::1` / `localhost`），只暴露 `status` / `trigger` / `pause` / `resume` / `abort` / `drain` 6 个 JSON 端点。

## Considered Options

- **在 Milestone 2 提前落地 5 表 `bun:sqlite` 索引、双游标 SSE、日志字节分页与非回环 Bearer 鉴权**：为尚未实现的 Milestone 3 Web UI 预铺接口，但会使后台常驻化阶段的代码与测试体量膨胀 3–4 倍，并在无真实 UI 消费者前背负重型 schema、裁剪器与流式续传维护成本。
- **零 HTTP / 零 `ctl` 的纯后台进程（完全依赖 `config.yaml` + `systemctl`）**：实现最薄，但临时暂停单个故障仓库、立刻唤醒某仓巡检或在不中断在途 **Phase** 的前提下全局 **Drain** 退出缺少顺手的命令行入口。

## Consequences

- 删除或清空 `paused-repos.json` 不会丢失任何业务进度（Git 与 **Forge** 仍为权威事实），仅清除本地人工暂停状态。
- 查看实时日志与事件直接使用 `journalctl --user -u shgas-afk -f` 与本地 `tail -f <logPath>`（`ctl status` 输出活跃 **Phase** 的 `logPath`）。
- 若 Milestone 3 落地 Web 控制面板，再基于真实 UI 需求增量引入历史指标存储、实时事件流与远端访问鉴权，不在 Milestone 2 提前假设其数据结构。
