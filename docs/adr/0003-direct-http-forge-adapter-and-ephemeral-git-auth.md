---
status: accepted
---

# 直连 HTTP Forge 适配器与零落盘 Git 传输认证

本系统需要同时托管多个 GitHub 仓库并在未来接入内网自建 Gitea，不能受限于宿主机全局 `gh` CLI 单账号状态或硬编码 `github.com`。决定将核心编排引擎完全面向平台无关的 `ForgeAdapter`，首发 `GitHubForgeAdapter` 直接通过 HTTP `fetch` 调用 GitHub GraphQL/REST API（显式管理每个 Forge 实例的 Token 并感知限流响应头，本地 CLI 可选从 `gh auth token` 读取）；同时泛化 Git 远端 URL 校验至配置的 `forge.baseUrl + owner/repo`，HTTPS 凭据仅在宿主 `git fetch`/`push` 子进程通过临时环境变量注入，绝不写入 `.git/config` 或 `.env`。

## Considered Options

- **继续通过子进程调用 `gh` CLI**：移植旧代码最快，但强耦合 GitHub 单一工具、多账号切换脆弱、难以统一抽象内网 Gitea 且无法直接读取完整限流响应头。
- **在 Managed Clone 的 `.git/config` 写入带 Token 的 URL**：Git 操作省事，但 linked worktree 挂载 `.git` 目录进容器时存在 Token 泄漏给沙箱的风险。

## Consequences

- 后续接入内网 Gitea 只需新增实现同一 `ForgeAdapter` 契约的 REST 适配器，核心编排与 Git 安全层无需返工。
- 沙箱容器始终保持零 Git / Forge 写凭据，所有推送与议题更新严格由宿主完成。
