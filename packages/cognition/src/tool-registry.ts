/**
 * 工具注册与最小权限（docs/03 · 3.9 / 3.14）：
 *  - grant 引用未注册工具名直接抛错（启动期暴露配置错误）；
 *  - invoke 校验授权：未授权 → 抛错（文本含「越权」）并回调 audit；
 *  - 工具执行异常 → try/catch 转错误观察文本回灌上下文（不砸决策循环）。
 */
import type { ILogger } from "@voxmind/core";
import type { CognitionToolDef, IToolRegistry } from "./contracts";
import { errMsg } from "./util";

export function createToolRegistry(deps: {
  logger: ILogger;
  audit: (action: string, detail: Record<string, unknown>) => void;
}): IToolRegistry {
  const logger = deps.logger.child({ module: "tool-registry" });
  const tools = new Map<string, CognitionToolDef>();
  const grants = new Map<string, Set<string>>();

  return {
    register(t) {
      if (tools.has(t.name)) throw new Error(`工具重复注册：${t.name}`);
      tools.set(t.name, t);
    },

    grant(agentId, toolNames) {
      for (const n of toolNames) {
        if (!tools.has(n)) throw new Error(`授权失败：工具未注册 ${n}（agent ${agentId}）`);
      }
      let set = grants.get(agentId);
      if (set === undefined) {
        set = new Set();
        grants.set(agentId, set);
      }
      for (const n of toolNames) set.add(n);
    },

    forAgent(agentId) {
      const set = grants.get(agentId);
      if (set === undefined) return [];
      const out: CognitionToolDef[] = [];
      for (const n of set) {
        const t = tools.get(n);
        if (t !== undefined) out.push(t);
      }
      return out;
    },

    async invoke(agentId, name, args, ctx) {
      const granted = grants.get(agentId)?.has(name) === true;
      if (!granted) {
        deps.audit("tool.denied", { agentId, tool: name, correlationId: ctx.correlationId });
        throw new Error(`越权调用：agent ${agentId} 未被授权使用工具 ${name}`);
      }
      const t = tools.get(name);
      if (t === undefined) {
        // grant 已在启动期校验注册，此分支仅防注册表被并发修改等异常
        deps.audit("tool.denied", { agentId, tool: name, correlationId: ctx.correlationId });
        throw new Error(`越权调用：工具不存在 ${name}`);
      }
      try {
        return await t.execute(args, ctx);
      } catch (e) {
        const msg = errMsg(e);
        logger.warn("tool.execute-failed", { tool: name, agentId, error: msg });
        return `工具 ${name} 执行失败：${msg}`;
      }
    },
  };
}
