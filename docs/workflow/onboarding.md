# 新业务仓库接入模板

接入 `shgas-afk` 的业务仓库不复制 `docs/workflow/` 内容。只需在目标仓库的 `AGENTS.md` 中粘贴下方卡片并替换参数：

```markdown
## 工作流与 Issue 路由

通用开发流（选型、分支与 PR 交付、Issue/标签、AFK 交接与回流、工程原则）唯一权威在 [`cyy1998/shgas-afk`](https://github.com/cyy1998/shgas-afk/tree/main/docs/workflow) 的 `docs/workflow/`（优先读本机同级 `../shgas-afk/docs/workflow/<file>`，否则执行 `gh api repos/cyy1998/shgas-afk/contents/docs/workflow/<file> --jq '.content | @base64d'`）：

- 选型、分支、手动 PR 交付 → [`README.md`](https://github.com/cyy1998/shgas-afk/blob/main/docs/workflow/README.md)
- Issue、标签、`/to-spec`、`/to-tickets`、`/triage`、`/wayfinder`、AFK 交接/回流 → [`issues-and-afk.md`](https://github.com/cyy1998/shgas-afk/blob/main/docs/workflow/issues-and-afk.md)
- 高层工程原则（pstack 24 条） → [`principles.md`](https://github.com/cyy1998/shgas-afk/blob/main/docs/workflow/principles.md)

**本仓参数**：

- **Issue tracker**：GitHub `<owner>/<repo>` · 默认分支 `<default-branch>` · `PRs as a request surface: no`
- **Triage labels**：与 `shgas-afk` 默认约定一致（无仓级覆写）
- **AFK 与本地验证**：契约 [`.sandcastle/repo.yaml`](.sandcastle/repo.yaml) · 验证节奏见 `<本仓测试文档>`
- **Domain docs**：`<布局说明，如单上下文：GLOSSARY.md、docs/adr/、...>`（沿用 `GLOSSARY.md` 术语，冲突 ADR 显式上报）

**硬护栏**：① 所有 `gh` 命令显式传 `--repo <owner>/<repo>`；② 发布多票 `Spec`/`Ticket` 时先建完原生任务图并推送分支，最后按**先全部子 `Ticket`、最后父 `Spec`** 顺序补打 `ready-for-agent`。
```

## 沙箱隔离提醒

AFK 无特权单容器沙箱仅挂载当前业务仓库工作树，无法读取跨仓指针。业务仓库的本地验证命令、分级门禁与 `.sandcastle/prompts/*.md` 引用必须保留在本仓工程文档内。
