# dsh-agent-orchestrator

把「智能体分工 + 上下级模型调用」做成 DSH 插件：配一张角色表（决策型 / 执行型），再把任务按角色的 provider/model 经 DSH 注入的 `llm` 服务派给下级模型。零依赖，只用注入的 ctx 服务。

## 功能

- **角色表**：配置里定义角色（id / kind / description / scope / provider / model），默认给 decision / execution 两个。
- **上下级调用**：`orch_dispatch` 按角色的 provider/model 调下级模型，返回结果；没配路由或 llm 不可用时报明确错误。
- **可观测**：`orch_status` 看最近 20 条派发记录（内存，重启即清）。

## 工具

| 工具 | 作用 |
|---|---|
| `orch_role_list` | 列出角色表：id、类型、职责、改动边界、路由 |
| `orch_dispatch({role, task})` | 派任务给指定角色的下级模型 |
| `orch_status` | 最近派发记录：角色、路由、成功与否、耗时 |

## 安装

```bash
# 从 GitHub 源安装（需要 git + pnpm）
dsh plugin --profile desktop add github:Mu-1221/dsh-agent-orchestrator

# 本地目录 link（开发时，改代码免重装）
dsh plugin --profile desktop add link:D:/path/to/dsh-agent-orchestrator
```

装完重启 DSH 生效。

## 配置

在插件配置里填 `roles`，例：

```json
{
  "roles": [
    { "id": "decision", "kind": "decision", "description": "拿主意，只出判断不改文件", "scope": "", "provider": "deepseek", "model": "deepseek-chat" },
    { "id": "execution", "kind": "execution", "description": "动手改码", "scope": "D:/work", "provider": "deepseek", "model": "deepseek-coder" }
  ]
}
```

provider/model 留空 = 该角色不可派（工具会提示先配）。scope 只是提示，不由本插件强制执行。

## 边界

- 零运行时依赖，不 import 任何第三方包，不发网络请求（模型调用走 DSH 注入的 llm 服务）。
- 派发记录只存内存，不落盘。
- 下级模型的 `llm.stream` 接口行为随 DSH 版本，若运行时报接口不可用，工具会返明确错误——这是运行时验证项。

## 许可

MIT
