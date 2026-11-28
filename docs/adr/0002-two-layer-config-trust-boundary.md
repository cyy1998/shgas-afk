---
status: accepted
---

# 控制面授权与仅从基线读取的双层配置信任边界

将编排引擎从单仓库抽离为多仓库服务后，部分环境细节（`Dockerfile`、prompts、角色定义、依赖与测试基础设施就绪钩子、远端 CI Gate 名称）需要随业务仓库演进，但不能允许待评审的 Spec/Ticket 分支自行提权挂载宿主机路径或篡改提示词与控制策略。决定采用双层信任模型：目标仓库的 Repo Manifest 及全部执行控制资产（`Dockerfile`、提示词与角色配置）仅从受信任的 Trusted Baseline（`origin/<baseBranch>`）读取；任何宿主机资源挂载（例如共享包缓存目录）与关键运行策略覆写（例如 `ciGate` 轮询/修红预算与 `autoBuild`）由宿主机 Control-Plane Config 显式授权与裁决，越权声明直接拒绝启动。沙箱本身保持严格无特权（见 [ADR-0005](0005-unprivileged-single-container-sandbox-and-remote-ci-gate.md)）。

## Considered Options

- **全部放进仓库内配置并直接生效**：接入简单，但任意未合入分支都可篡改配置注入提示词、拉长修红循环或探测宿主机共享路径。
- **全部放进宿主机控制面配置**：安全性最高，但业务仓库升级依赖安装命令、prompts、测试服务脚本或镜像时必须跨仓库同步修改运维配置，维护成本过高。

## Consequences

- 目标仓库新增共享缓存挂载或调整 CI Gate 策略时，需合入基线分支并在宿主机 Control-Plane Config 中放行对应授权或覆写。
- 业务仓库常规更新 prompts、依赖、`start-test-infra.sh` 或 `Dockerfile` 无需改动控制面代码。
