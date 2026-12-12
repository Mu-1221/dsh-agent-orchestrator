// dsh-agent-orchestrator v0.1.0
// 智能体分工 + 上下级模型调用。零依赖：只用注入的 ctx 服务，不 import 任何包。
// 参考架构：notes/DSH插件架构-写插件前先读.md（§零 inject、§五 Host 能挂什么）。

export const inject = ["llm", "tools"];

// 最近派发记录（内存，不落盘，重启即失）。
const recentDispatches = [];
const RECENT_LIMIT = 20;
// 单次派发默认超时；角色可用 timeoutMs 覆盖。llm 调用本身没有内建超时，不给就会挂住。
const DEFAULT_TIMEOUT_MS = 120000;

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
        const prompt = `你是「${r.id}」角色（${r.kind}）。职责：${r.description || "无"}。允许改动范围：${r.scope || "未限定"}。请完成以下任务：
${task}`;
        const timeoutMs = Number.isFinite(r.timeoutMs) && r.timeoutMs > 0 ? r.timeoutMs : DEFAULT_TIMEOUT_MS;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const textParts = [];
        const blockTexts = [];
        let finish;
        let usage;
        try {
          const stream = llm.stream({
            provider: r.provider,
            model: r.model,
            messages: [
              {
                role: "user",
                content: [{ type: "text", text: prompt }]
              }
            ],
            ...(Number.isFinite(r.maxTokens) && r.maxTokens > 0 ? { maxTokens: r.maxTokens } : {}),
            signal: controller.signal,
            purpose: "plugin-orchestration"
          });
          for await (const chunk of stream) {
            if (!chunk || typeof chunk !== "object") continue;
            if (chunk.type === "text-delta") {
              if (typeof chunk.text === "string") textParts.push(chunk.text);
            } else if (chunk.type === "block-end") {
              const block = chunk.block;
              if (block && block.type === "text" && typeof block.text === "string") blockTexts.push(block.text);
            } else if (chunk.type === "usage") {
              usage = chunk.usage;
            } else if (chunk.type === "finish") {
              finish = chunk.reason;
            }
          }
        } finally {
          clearTimeout(timer);
        }
        const ms = Date.now() - started;
        const kind = finish && typeof finish === "object" ? finish.kind : undefined;
        const text = (textParts.length > 0 ? textParts.join("") : blockTexts.join("")).trim();

        // 真实 LlmRuntime 把 provider 找不到、适配器抛错、请求中止都收敛成终止块，
        // 不从 stream() 抛出——不看 finish 就会把它们当成功。
        if (kind === "error" || kind === "aborted") {
          const failure = (finish && finish.failure) || {};
          const detail = [
            failure.code,
            failure.message,
            failure.status === undefined ? undefined : "HTTP " + failure.status
          ].filter(Boolean).join(" / ");
          const msg = detail || (kind === "aborted" ? "请求被中止" : "未知模型错误");
          recordDispatch({ role: r.id, kind: r.kind, provider: r.provider, model: r.model, task, ok: false, ms, error: msg });
          return { ok: false, text: `派发失败（${ms}ms，${kind}）：${msg}` };
        }
        if (finish === undefined) {
          recordDispatch({ role: r.id, kind: r.kind, provider: r.provider, model: r.model, task, ok: false, ms, error: "流没有终止块" });
          return { ok: false, text: `派发失败（${ms}ms）：下级模型的流没有终止块（finish），协议不完整，结果不可信。` };
        }
        if (!text) {
          recordDispatch({ role: r.id, kind: r.kind, provider: r.provider, model: r.model, task, ok: false, ms, error: "空响应（finish=" + kind + "）" });
          return { ok: false, text: `下级模型没有返回文本（${ms}ms，finish=${kind}）。检查该路由的 provider/model 是否可用。` };
        }
        const truncated = kind === "max-tokens";
        recordDispatch({ role: r.id, kind: r.kind, provider: r.provider, model: r.model, task, ok: true, ms, truncated, usage });
        const warn = truncated ? "\n（注意：达到 maxTokens 上限，输出被截断）" : "";
        return { ok: true, text: `[${r.id}/${r.model}]（${ms}ms）\n${text}${warn}` };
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
      model: typeof r.model === "string" ? r.model : "",
      timeoutMs: Number.isFinite(r.timeoutMs) ? r.timeoutMs : undefined,
      maxTokens: Number.isFinite(r.maxTokens) ? r.maxTokens : undefined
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
