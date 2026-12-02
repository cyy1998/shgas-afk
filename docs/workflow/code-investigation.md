# 代码调查与子代理协作

本页面向交互式主会话，定义跨仓库通用的只读调查分层、独立双轴评审角色与子代理协作约定，不绑定特定 Agent 客户端。

若目标仓库维护了 `.codex/agents/*.toml` 角色参考文件：Codex 可直接读取完整角色文件，其他交互式 Agent 按同职责复用；`shgas-afk` 仅从该目录读取 `model` 与 `model_reasoning_effort`（忽略其中的 `developer_instructions` / `description` / `sandbox_mode`，AFK 阶段提示词由 `.sandcastle/prompts/*.md` 与宿主注入边界提供；未单独配置 `repair.toml` 时 `repair` 槽位默认回退复用 `implementer-deep.toml` 或控制面 `defaultRoles.repair`）。

## 角色职责与评审协作

| 角色 | 适用场景 | 执行要求与隔离 |
| :--- | :--- | :--- |
| `code_researcher` | 跨文件入口定位、调用链追踪、隔离搜索噪声 | 严格只读；优先用轻/常规推理档位并行切片调查 |
| `deep_researcher` | 事务/并发/幂等/安全边界、证据冲突反证、AFK 难解失败定位 | 严格只读；优先高推理能力或异构模型复核，单次只启动一个 |
| `standards_reviewer` | 显式 `code-review` 的 Standards 轴（仓库规范 + Fowler smell） | 严格只读；固定候选 SHA 后与 `spec_reviewer` 并发执行 |
| `spec_reviewer` | 显式 `code-review` 的 Spec 轴（需求验收与 scope creep） | 严格只读；固定候选 SHA 后与 `standards_reviewer` 并发 |
| 浏览器与 UI 视觉验收（按需） | 仅用户明确要求页面检查、交互验证、截图或可视化原型时 | 使用当前环境可用的浏览器或预览工具，不未经请求触发 |

协作约定：

1. **按环境能力自适应**：宿主支持子代理或跨模型委派时，按上表角色独立/并发派发；不支持子代理时，由主会话按同等只读与分轴清单自查，或另开干净会话完成独立复核。若用户显式指定了特定引擎或模型且当前环境不可用，直接上报阻塞，不擅自替换。
2. **稀疏上下文与只读核验**：委派子代理只传稀疏指针（角色契约、`AGENTS.md`、issue/spec 编号、固定 base/candidate SHA 与单一问题边界），避免粘贴整段会话历史；只读角色须明确限定只读，返回后主会话核对工作区干净。
3. **显式双轴评审**：固定候选 SHA 后并发启动两轴只读评审；每轮复审使用全新独立上下文，findings 由主会话直接修复并验证。
4. **隔离工作树**：需要并行修改或独立分支验证时，先提交当前分支基线，再基于独立 git worktree 开展任务，避免多会话并发写同一工作区。

## 调用、升级与外置记忆

- **派发 `code_researcher`**：入口未知、跨 app/package/基础设施追踪调用链、需要带路径和符号的证据，或按独立 subsystem/concern 并行切片时派发。已知单文件、局部小改、常规测试或已覆盖范围由主会话直接处理。
- **升级 `deep_researcher`**：需证明事务/原子性、并发/幂等/跨 runtime 一致性、权限绕过或敏感数据流、隐式框架/缓存/队列控制流，或证据与文档冲突需主动反证时升级。一次只启动一个，并传入已有 evidence index 与无需重读的范围，不与 `code_researcher` 重复扫同一区域。
- **边界与外置记忆**：每个调查任务限定单一问题（included/excluded scope 与停止条件），严格只读且禁止递归委派。跨会话恢复时，由主会话将摘要、已排除假设、已覆盖文件与下一步写入 Forge issue 评论或指定报告路径。
