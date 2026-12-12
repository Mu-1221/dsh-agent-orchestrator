// dsh-agent-orchestrator v0.1.0
// 智能体分工 + 上下级模型调用。零依赖：只用注入的 ctx 服务，不 import 任何包。
// 参考架构：notes/DSH插件架构-写插件前先读.md（§零 inject、§五 Host 能挂什么）。

export const inject = ["llm", "tools"];

// 最近派发记录（内存，不落盘，重启即失）。
const recentDispatches = [];
const RECENT_LIMIT = 20;

function recordDispatch(entry) {
  recentDispatches.unshift({ ...entry, at: new Date().toISOString() });
  while (recentDispatches.length > RECENT_LIMIT) recentDispatches.pop();
}

export function apply(ctx, config = {}) {
  const roles = normalizeRoles(config.roles);

  ctx.tools.register({
    name: "orch_role_list",
    description: "列出本机智能体角色表：决策型/执行型，各带职责描述、允许改动的目录边界、路由的 provider/model。改动边界只作提示，不由本插件强制执行。",
    parameters: {
      type: "object",
      properties: {},
      required: []
    },
    output: {
      schema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          text: { type: "string" }
        },
        required: ["ok", "text"]
      }
    },
    async execute() {
      const lines = roles.map((r) =>
        `- ${r.id}（${r.kind}）：${r.description || "（无描述）"}｜边界：${r.scope || "未限定"}｜路由：${r.provider || "?"}/${r.model || "?"}`
      );
      return {
        ok: true,
        text: `共 ${roles.length} 个角色：\n${lines.join("\n")}`
      };
    }
  });

  ctx.tools.register({
    name: "orch_dispatch",
    description: "把一段任务派给配置里指定角色的下级模型执行：按角色的 provider/model 经 llm 服务真实调用，返回下级模型的结果。角色未配 provider/model 或 llm 不可用时报明确错误。",
    parameters: {
      type: "object",
      properties: {
        role: { type: "string", description: "角色 id，见 orch_role_list" },
        task: { type: "string", description: "要交给下级模型的任务描述" }
      },
      required: ["role", "task"]
    },
    output: {
      schema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          text: { type: "string" }
        },
        required: ["ok", "text"]
      }
    },
    async execute({ role, task }) {
      const r = roles.find((x) => x.id === role);
      if (!r) {
        const known = roles.map((x) => x.id).join(", ") || "（空）";
        return { ok: false, text: `角色 \`${role}\` 不在角色表里。现有：${known}` };
      }
      if (!r.provider || !r.model) {
        return { ok: false, text: `角色 ${r.id}（${r.kind}）没配 provider/model，先在插件配置里填好再派。` };
      }
      let llm;
      try {
        llm = ctx.get("llm");
      } catch (e) {
        return { ok: false, text: `llm 服务取不到：${String(e?.message ?? e)}` };
      }
      if (!llm || typeof llm.stream !== "function") {
        return { ok: false, text: "llm 服务不可用或没有 stream 接口，无法派发。" };
      }

      const started = Date.now();
      try {
        const prompt = `你是「${r.id}」角色（${r.kind}）。职责：${r.description || "无"}。允许改动范围：${r.scope || "未限定"}。请完成以下任务：\n${task}`;
        const chunks = [];
        const stream = llm.stream({
          provider: r.provider,
          model: r.model,
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: prompt }]
            }
          ],
          purpose: "plugin-orchestration"
        });
        for await (const chunk of stream) {
          if (chunk?.type === "text-delta" && typeof chunk.text === "string") chunks.push(chunk.text);
        }
        const result = chunks.join("").trim();
        const ms = Date.now() - started;
        recordDispatch({ role: r.id, kind: r.kind, provider: r.provider, model: r.model, task, ok: true, ms });
        return { ok: true, text: `[${r.id}/${r.model}]（${ms}ms）\n${result || "（下级模型返回空）"}` };
      } catch (e) {
        const ms = Date.now() - started;
        recordDispatch({ role: r.id, kind: r.kind, provider: r.provider, model: r.model, task, ok: false, ms, error: String(e?.message ?? e) });
        return { ok: false, text: `派发失败（${ms}ms）：${String(e?.message ?? e)}` };
      }
    }
  });

  ctx.tools.register({
    name: "orch_status",
    description: "查看最近派发记录（内存，最多 20 条，重启即清）：角色、路由、成功与否、耗时。",
    parameters: {
      type: "object",
      properties: {},
      required: []
    },
    output: {
      schema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          text: { type: "string" }
        },
        required: ["ok", "text"]
      }
    },
    async execute() {
      if (recentDispatches.length === 0) return { ok: true, text: "还没有派发记录。" };
      const lines = recentDispatches.map((d, i) =>
        `#${i + 1} [${d.at}] ${d.role}（${d.kind}）→ ${d.provider}/${d.model}：${d.ok ? "成功" : "失败"}，${d.ms}ms${d.ok ? "" : "，" + d.error}`
      );
      return { ok: true, text: lines.join("\n") };
    }
  });

  ctx.effect(() => () => {});
}

function normalizeRoles(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r) => r && typeof r.id === "string" && r.id)
    .map((r) => ({
      id: r.id,
      kind: r.kind === "decision" ? "决策型" : "执行型",
      description: typeof r.description === "string" ? r.description : "",
      scope: typeof r.scope === "string" ? r.scope : "",
      provider: typeof r.provider === "string" ? r.provider : "",
      model: typeof r.model === "string" ? r.model : ""
    }));
}

export const Config = {
  roles: {
    description: "角色表。每项：id（唯一标识）、kind（decision=决策型 / 其他=执行型）、description（职责描述）、scope（允许改动的目录边界，仅提示）、provider / model（派发路由，留空则该角色不可派）。",
    type: "array",
    default: [
      { id: "decision", kind: "decision", description: "拿主意：架构、方案、审美、审查，只出判断不改文件", scope: "", provider: "", model: "" },
      { id: "execution", kind: "execution", description: "动手：改码、测试、检索，按任务书执行", scope: "", provider: "", model: "" }
    ]
  }
};
