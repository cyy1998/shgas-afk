---
status: accepted
---

# 控制面授权与仅从基线读取的双层配置信任边界

将编排引擎从单仓库抽离为多仓库服务后，部分环境细节（Dockerfile、prompts、角色定义、依赖安装、测试清理）需要随业务仓库演进，但不能允许待评审的 Spec/Ticket 分支自行提权操作宿主机或注入提示词。决定采用双层信任模型：目标仓库的 Repo Manifest 及全部执行控制资产（Dockerfile、提示词与角色配置）仅从受信任的 Trusted Baseline（`origin/<baseBranch>`）读取，且任何宿主机特权能力（如挂载 `docker.sock`、`network: host`、宿主机缓存目录挂载与清理命令执行）必须由宿主机 Control-Plane Config 显式授权，越权声明直接拒绝启动。

## Considered Options

- **全部放进仓库内配置并直接生效**：接入简单，但任意未合入分支都可篡改配置在宿主机执行任意命令或获取 Docker 权限。
- **全部放进宿主机控制面配置**：安全性最高，但业务仓库升级依赖安装命令、prompts 或镜像时必须跨仓库同步修改运维配置，维护成本过高。

## Consequences

- 目标仓库新增或修改特权需求时，需先合入基线分支并在宿主机 Control-Plane Config 中开启对应能力开关。
- 业务仓库常规更新 prompts、依赖或 Dockerfile 无需改动控制面代码。
