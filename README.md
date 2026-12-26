# dsh-agent-orchestrator

[反 Anthropic 宣言](MANIFESTO.md) · [许可原文](LICENSE)

把「智能体分工 + 上下级模型调用」做成一个 DSH 插件：配一张角色表（决策型 / 执行型），再把任务按角色的路由派给下级模型，结果回到调用方。

零依赖，只用注入的 `llm` 与 `tools` 服务，不自建 HTTP 客户端，不碰任何密钥。

## 装

```bash
dsh plugin add github:Mu-1221/dsh-agent-orchestrator
```

本地开发用链接：

```bash
dsh plugin add link:D:/path/to/dsh-agent-orchestrator
```

## 工具

| 工具 | 作用 |
| --- | --- |
| `orch_role_list` | 列出角色表：职责、改动边界、路由的 provider/model |
| `orch_dispatch` | 按角色把任务派给下级模型，返回它的文本结果 |
| `orch_status` | 最近 20 条派发记录（内存，重启即清） |

## 配

```yaml
- id: agent-orchestrator
  name: dsh-agent-orchestrator
  config:
    roles:
      - id: decision
        kind: decision
        description: 拿主意：架构、方案、审美、审查，只出判断不改文件
        scope: ""
        provider: deepseek
        model: deepseek-chat
      - id: execution
        kind: execution
        description: 动手：改码、测试、检索
        scope: work/
        provider: deepseek
        model: deepseek-coder
        maxTokens: 8192
        timeoutMs: 120000
```

每项字段：`id`（唯一标识）、`kind`（`decision`=决策型，其他=执行型）、`description`（职责）、`scope`（允许改动的目录，仅提示，本插件不强制）、`provider` / `model`（派发路由，留空则该角色不可派）、`maxTokens`（可选）、`timeoutMs`（可选，默认 120000）。

## 它怎么判定成败（v0.1.1）

下级模型经 `ctx.get("llm").stream(...)` 真实调用。DSH 的 llm 运行时把 **provider 找不到 / 适配器抛错 / 请求中止** 都收敛成一个终止块（`finish`），不是从 `stream()` 抛异常。所以本插件显式读终止块：

- `finish.kind === "error" | "aborted"` → 返回 `ok: false`，带上 `failure.code` / `message` / HTTP 状态
- 流没有终止块 → `ok: false`（协议不完整，结果不可信）
- 拿到终止块但没文本 → `ok: false`（不把空响应当成功）
- v0.1.3 起，`max-tokens` 和 `length` 均返回 `ok: false`，保留片段供人工复核。不要自动重派。运行 `node test-finish.mjs` 验证。
- 文本优先取 `text-delta` 拼接，拿不到就用 `block-end` 里的文本块兜底

超时由插件自己的 `AbortController` 控制，通过 `signal` 传给适配器。

## 边界

- 只用注入服务，不读写凭据、不联网外传、不删文件、不改宿主。
- `scope` 只是给模型看的提示，本插件不强制隔离；真要隔离请用下层沙箱。
- 派发记录只在内存，重启即失；不落盘。

MIT

## 如何区分派发成功与工作完成

一次模型调用可能返回半段文本，也可能在结束块报告错误。先确认角色路由，再读终止状态，最后独立检查交付物。路由成功不能代替验收。

**复核方法**　先用 orch_role_list 核对角色。用不含私有信息的短任务试派，检查 orch_status 和 finish。遇到截断应复核内容完整性。需要长期接手时另存任务状态，内存记录会随重启消失。

### 研究路径与边界

先把角色和执行结果分开，再按任务阶段补充领域经验。后续可检查跨角色传递是否丢失来源。 参见[跨项目研究笔记与原始论文](https://github.com/Mu-1221/agent-workflow-kit/blob/main/recall/RESEARCH.md)。这些是可对照的方法，未接入宿主的功能不计入本版能力。


## 模型派发 · 截断转复核 · v0.1.3

模型返回 length 或 max-tokens 时返回失败并保留片段，不自动重派。
